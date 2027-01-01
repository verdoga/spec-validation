import type { MultiDirectedGraph } from 'graphology';
import { readAnalysis } from './analysis-reads.mjs';
import { dependencyGraph } from './partial-causes.mjs';
import { historyOps, orderOps, stateOps, temporalOps } from './expression-operators.mjs';
import { collectionExpr } from './iterations.mjs';
import { predicate } from './rule-predicate.mjs';
import { timingPolicy } from './timing.mjs';
import { arrayType } from './trace-types.mjs';
import { protocolOf } from './termination.mjs';
import type { Diagnostic, Rule, SourceLocation, Spec } from './model.mjs';

const references = new Set(['finally', 'forbids', 'waitsFor', 'compensates']);
const resourceKinds = new Set(['reads', 'writes', 'creates', 'invalidates', 'consumes', 'emits', 'handles', 'trigger',
  'acquires', 'releases', 'exclusive', 'atomic', 'authorizedBy', 'delivers']);
const dataConnections = new Set(['flow', 'derive', 'transform', 'transformed', 'inputFlow', 'returnFlow',
  'stateFlowStore', 'stateFlowClose']);
const stateRoots = new Set(['state', 'old', 'new']);
const shellKinds = new Set(['Namespace', 'Interface']);
const containment = new Set(['contains', 'declares', 'inherits']);

const own = (value: unknown, key: PropertyKey): unknown => value && typeof value === 'object' ?
  Object.getOwnPropertyDescriptor(value, key)?.value : undefined;

const literal = (value: unknown) => own(value, 'literal') ?? value;
const sourceKey = ({ file, line, column }: NonNullable<Diagnostic['source']>) => JSON.stringify([file, line, column]);

function forExpression(value: unknown, visit: (operator: string, value: unknown) => void) {
  // Ссылки на одни и те же выражения и циклы возможны у прямого вызова API.
  const seen = new Set<object>();
  function enter(item: unknown) {
    if (item && typeof item === 'object' && !Object.hasOwn(item, 'literal')) seen.add(item);
  }
  enter(value);
  for (const item of seen) for (const key of Object.keys(item)) {
    const argument = own(item, key);
    visit(key, argument);
    enter(argument);
  }
}

export function contractDependencies(ir: Spec, data?: MultiDirectedGraph, behavior?: MultiDirectedGraph) {
  const connected = dependencyGraph(), local = dependencyGraph();
  const graph = {
    node() { local.node(); return connected.node(); },
    link(from: number, to: number | undefined) { connected.link(from, to); local.link(from, to); },
    join(left: number, right: number | undefined) { connected.join(left, right); local.join(left, right); },
  };
  const entities = new Map<string, number>(), operations = new Map<string, number>(), types = new Map<string, number>();
  const definitions = new Map<string, number>();
  const protocols = new Map<string, number>(), topologies = new Map<string, number>(), rules = new Map<string, number>();
  const signatures = new Map<string, number>(), parameterOwner = new Map<string, number>();
  const referencesBySource = new Map<string, Set<number>>(), ruleOwner = new Map<Rule, number>();
  const hubs = new Map<string, number>(), snapshots = new Map<string, number>();
  const structuralOwners = new Map<string, number>(), operationGraphOwners = new Map<string, number>();
  function put(index: Map<string, number>, id: string) {
    let node = index.get(id);
    if (node === undefined) index.set(id, node = graph.node());
    return node;
  }
  const entity = (id: string) => put(entities, id);
  const hub = (kind: string, id: string) => put(hubs, kind + ':' + id);
  const known = (id: unknown) => typeof id === 'string' ? entities.get(id) : undefined;
  function source(location: SourceLocation | undefined, target: number) {
    if (!location) return;
    const id = sourceKey(location);
    let targets = referencesBySource.get(id);
    if (!targets) referencesBySource.set(id, targets = new Set());
    targets.add(target);
  }
  function typeLink(from: number, type: unknown, declarationOnly = false) {
    if (typeof type !== 'string' || !type) return;
    const index = declarationOnly ? definitions : entities;
    let name: string | undefined = type;
    let parent = from;
    // В IR прямого API массив может быть задан ссылкой T[], без узла Array.
    while (name !== undefined) {
      const resolved = (declarationOnly ? undefined : parameterOwner.get(name)) ?? index.get(name);
      const dependency = resolved ?? put(index, name);
      graph.link(parent, dependency);
      if (resolved !== undefined) break;
      parent = dependency;
      name = arrayType(name);
    }
  }

  for (const op of ir.operations) {
    const id = entity(op.id), signature = graph.node();
    operations.set(op.id, id);
    signatures.set(op.id, signature);
    graph.link(id, signature);
    entities.set(op.id + '::parameters', id);
    parameterOwner.set(op.id + '::parameters', signature);
    for (const parameter of op.parameters) {
      const name = op.id + '::parameters.' + parameter.name;
      entities.set(name, id);
      parameterOwner.set(name, signature);
    }
    source(op.source, id);
  }
  for (const type of ir.types) {
    const id = entity(type.id), declaration = put(definitions, type.id);
    types.set(type.id, id);
    graph.link(id, declaration);
    function field(name: string) {
      entities.set(name, id);
      definitions.set(name, declaration);
    }
    for (const parameter of type.properties ?? []) field(type.id + '.' + parameter.name);
    for (const member of type.members ?? []) field(member);
    source(type.source, declaration);
  }
  for (const [name, target] of Object.entries(ir.operationAliases)) {
    const node = operations.get(target);
    if (node !== undefined && !entities.has(name)) entities.set(name, node);
  }
  for (const rule of ir.rules) {
    if (rule.kind === 'protocol') {
      const declaration = put(protocols, rule.owner), topology = put(topologies, rule.owner);
      graph.link(declaration, entity(rule.owner));
      graph.link(topology, declaration);
    }
    if (rule.kind === 'snapshot') snapshots.set(rule.owner, put(rules, rule.id));
  }
  for (const rule of ir.rules) {
    const node = put(rules, rule.id);
    const owner = rule.subject?.model ?? rule.subject?.type ?? rule.owner;
    const subject = rule.kind === 'protocol' ? protocols.get(owner)! : entity(owner);
    ruleOwner.set(rule, subject);
    connected.join(node, subject);
    local.link(subject, node);
    if (!entities.has(rule.owner)) entities.set(rule.owner, subject);
    source(rule.source, subject);
    if (rule.subject) typeLink(node, rule.subject.type);
  }

  const structural = ir.structural;
  structural?.forEachNode((id, attributes) => {
    if (attributes.kind === 'Namespace') return;
    const node = entity(id);
    structuralOwners.set(id, node);
    source(attributes.source, definitions.get(id) ?? node);
  });
  structural?.forEachEdge((_, attributes, from, to) => {
    if (containment.has(attributes.kind)) return;
    const start = signatures.get(from) ?? parameterOwner.get(from) ?? structuralOwners.get(from);
    const end = signatures.get(to) ?? parameterOwner.get(to) ?? structuralOwners.get(to);
    if (start !== undefined) graph.link(start, end);
  });

  for (const op of ir.operations) {
    const id = signatures.get(op.id)!;
    for (const parameter of op.parameters) typeLink(id, parameter.type);
    for (const type of op.returns) typeLink(id, type);
  }
  for (const type of ir.types) {
    const id = types.get(type.id)!, declaration = definitions.get(type.id)!;
    function use(dependency: string | undefined) {
      typeLink(id, dependency);
      typeLink(declaration, dependency, true);
    }
    use(type.base);
    use(type.element);
    for (const dependency of type.intersections ?? []) use(dependency);
    for (const dependency of type.elements ?? type.variants ?? []) use(dependency);
    for (const parameter of type.properties ?? []) use(parameter.type);
  }

  const allProtocols = hub('protocols', ''), allOperations = hub('operations', ''), allTypes = hub('types', '');
  for (const node of operations.values()) connected.link(allOperations, node);
  for (const { id } of ir.types) graph.link(allTypes, definitions.get(id));
  const dataProtocols = hub('snapshots/protocols', 'data');
  let reservedData = false;
  for (const [name, node] of protocols) {
    const topology = topologies.get(name)!;
    local.link(allProtocols, node);
    connected.link(allProtocols, topology);
    let parent = name;
    let localChild = node, connectedChild = topology;
    // Префикс хранит дочерние протоколы через соседние уровни, по одному ребру.
    for (let end = parent.lastIndexOf('.'); end > 0; end = parent.lastIndexOf('.')) {
      parent = parent.slice(0, end);
      const knownPrefix = hubs.has('protocol-prefix:' + parent);
      const prefix = hub('protocol-prefix', parent);
      connected.link(prefix, connectedChild);
      local.link(prefix, localChild);
      if (knownPrefix) break;
      connectedChild = localChild = prefix;
    }
    if (name === 'data' || name.startsWith('data.')) {
      reservedData = true;
      connected.join(dataProtocols, topology);
    }
  }
  function readProtocol(node: number, name: string) {
    const prefix = hubs.get('protocol-prefix:' + name);
    local.link(node, protocols.get(name) ?? prefix);
    connected.link(node, topologies.get(name) ?? prefix);
  }
  function path(node: number, owner: string, value: unknown, history = false) {
    if (typeof value !== 'string') return false;
    const dot = value.indexOf('.');
    const root = dot === -1 ? value : value.slice(0, dot);
    if (!history && !stateRoots.has(root)) return false;
    const name = history ? value : dot === -1 ? '' : value.slice(dot + 1);
    const snapshot = (history || root !== 'state') && (!name || name === 'data' || name.startsWith('data.'));
    if (snapshot) local.link(node, snapshots.get(owner));
    if (!name) graph.link(node, allProtocols);
    else if (!snapshot || !snapshots.has(owner)) readProtocol(node, name);
    return true;
  }
  let reads: ReturnType<typeof readAnalysis> | undefined;
  function semanticReads() {
    if (reads) return reads;
    const declaredOperations = new Map(ir.operations.map(operation => [operation.id, operation]));
    const calls = new Map<string, Map<string, Rule>>();
    for (const rule of ir.rules) if (rule.kind === 'call') {
      let sites = calls.get(rule.owner);
      if (!sites) calls.set(rule.owner, sites = new Map());
      sites.set(rule.args[0], rule);
    }
    return reads = readAnalysis(ir, declaredOperations, protocols, (owner, site) => calls.get(owner)?.get(site));
  }
  function event(node: number, name: string) {
    local.link(node, signatures.get(name));
    connected.link(node, operations.get(name));
  }
  function expression(node: number, rule: Rule, value: unknown, captured = false) {
    const { owner } = rule;
    let temporal = false, statePath = false;
    forExpression(value, (operator, operand) => {
      if (operator === 'path' && path(node, owner, operand)) statePath = true;
      if (stateOps.has(operator) && typeof operand === 'string') readProtocol(node, protocolOf(operand));
      if (historyOps.has(operator) && path(node, owner, operand, true)) statePath = true;
      if (temporalOps.has(operator)) {
        temporal = true;
        connected.link(node, allOperations);
      }
      if (orderOps.has(operator) && Array.isArray(operand)) for (let i = 0; i < 2; i++) {
        const name = literal(own(operand, i));
        if (typeof name === 'string') event(node, name);
        else connected.link(node, allOperations);
      }
      if ((operator === 'is' || operator === 'isAssignable') && Array.isArray(operand)) {
        const type = literal(own(operand, 1));
        // Тип сравнивается по имени и наследованию. Здесь не проверяется
        // значение правого операнда на соответствие инвариантам этого типа.
        if (typeof type === 'string') typeLink(node, type, true);
        else graph.link(node, allTypes);
      }
    });
    // На другом шаге event и old/new могут обратиться к чужой сигнатуре и
    // снимку. В остальных условиях хватает явных ссылок и готовых рёбер.
    if (!temporal || (captured && !statePath)) return;
    const resolved = semanticReads()(value, rule);
    for (const name of resolved.events) event(node, name);
    for (const [selector, owners] of resolved.paths) for (const usedBy of owners) {
      path(node, usedBy, selector);
      if (usedBy !== owner) event(node, usedBy);
    }
  }

  for (const rule of ir.rules) {
    const { id, owner, kind, args: [a, b, c, d, e] } = rule, node = rules.get(id)!;
    const subject = ruleOwner.get(rule)!;
    if (kind === 'protocol') typeLink(node, b);
    if (kind === 'receiver') typeLink(node, a);
    if (kind === 'transition' || kind === 'outcome') {
      function transition(state: unknown) {
        if (typeof state !== 'string') return;
        const name = protocolOf(state);
        local.link(node, protocols.get(name));
        connected.join(node, topologies.get(name));
      }
      transition(a);
      if (kind === 'transition') transition(b);
      typeLink(node, a);
      typeLink(node, b);
      if (kind === 'transition') typeLink(node, c);
    }
    if (kind === 'snapshot') {
      typeLink(node, a);
      typeLink(node, b);
      if (typeof a === 'string') connected.join(node, hub('snapshot', a));
      if (reservedData) connected.join(node, dataProtocols);
    }
    if (kind === 'call') {
      typeLink(node, a);
      if (typeof b === 'string') {
        connected.join(node, entity(b));
        local.link(node, signatures.get(b));
      }
      if (typeof a === 'string') operationGraphOwners.set(owner + '#' + a, subject);
      typeLink(node, own(c, 'parameter'));
      typeLink(node, own(c, 'on'));
      typeLink(node, own(c, 'pauseOn'));
      const stopOn = own(c, 'stopOn');
      if (Array.isArray(stopOn)) for (const outcome of stopOn) typeLink(node, outcome);
      expression(node, rule, collectionExpr(own(c, 'forEach')));
    }
    if (references.has(kind) && typeof a === 'string') {
      connected.link(node, entity(a));
      local.link(node, signatures.get(a));
    }
    if (kind === 'derive' && typeof e === 'string') {
      connected.join(node, entity(e));
      local.link(node, signatures.get(e));
    }
    if (kind === 'returnFlow' || kind === 'inputFlow' || kind === 'flow' || kind === 'derive') {
      typeLink(node, a);
      typeLink(node, b);
      typeLink(node, c);
      if (kind === 'flow' || kind === 'derive') typeLink(node, d);
      if (kind === 'returnFlow') expression(node, rule, own(d, 'index'));
    }
    if (kind === 'parallel' || kind === 'join') {
      typeLink(node, a);
      typeLink(node, b);
    }
    if (resourceKinds.has(kind) && typeof a === 'string' && a && !['""', 'void', 'null', 'never'].includes(a)) {
      connected.join(node, hub('resource', a));
      typeLink(node, a);
    }
    expression(node, rule, timingPolicy(kind) ? a : predicate(rule), behavior?.hasNode(id) === true);
  }

  function graphOwner(id: string, attributes: Record<string, unknown>) {
    if (attributes.kind === 'Resource' && typeof attributes.ref === 'string') return hub('resource', attributes.ref);
    if (attributes.kind === 'StateFlowSlot' && typeof attributes.type === 'string') return hub('snapshot', attributes.type);
    if (attributes.kind === 'State' && typeof attributes.protocol === 'string') return protocols.get(attributes.protocol);
    const direct = rules.get(id) ?? known(id) ?? known(attributes.owner) ?? known(attributes.protocol) ??
      operationGraphOwners.get(id);
    if (direct !== undefined) return direct;
    const qualified = id.indexOf('::');
    if (qualified !== -1) return known(id.slice(0, qualified));
  }
  for (const source of [data, behavior]) source?.forEachEdge((_, attributes, from, to, fromAttrs, toAttrs) => {
    const rule = rules.get(attributes.rule);
    if (rule === undefined) return;
    if (attributes.kind === 'event') event(rule, from);
    if (attributes.kind === 'operand') {
      const separator = from.lastIndexOf('::');
      if (separator !== -1) {
        const owner = from.slice(0, separator);
        if (operations.has(owner) && owner !== attributes.owner) event(rule, owner);
        path(rule, owner, fromAttrs.path ?? from.slice(separator + 2));
      }
    }
    // Графы разрешают скрытые в выражении ссылки на событие и владельца
    // фактического операнда. Обратная связь нужна у настоящей передачи,
    // но не при чтении типа, запрете входа или проверке его имени.
    const resolve = attributes.kind === 'event' || attributes.kind === 'operand' ? connected.link :
      dataConnections.has(attributes.kind) ? connected.join : undefined;
    if (resolve) {
      resolve(rule, graphOwner(from, fromAttrs));
      resolve(rule, graphOwner(to, toAttrs));
    }
  });

  function targets(diagnostic: Diagnostic) {
    const result = new Set<number>();
    for (const id of [diagnostic.rule, diagnostic.otherRule, ...(diagnostic.rules ?? [])]) {
      const target = id === undefined ? undefined : rules.get(id);
      if (target !== undefined) result.add(target);
    }
    if (result.size) return result;
    for (const id of [diagnostic.owner, diagnostic.operation]) {
      if (id === undefined) continue;
      const target = operations.get(id) ?? definitions.get(id) ?? known(id);
      if (target !== undefined) result.add(target);
    }
    if (!result.size) {
      const name = diagnostic.protocol ?? (diagnostic.state && protocolOf(diagnostic.state));
      const target = name && protocols.get(name);
      if (typeof target === 'number') result.add(target);
    }
    if (!result.size && diagnostic.source) {
      const candidates = referencesBySource.get(sourceKey(diagnostic.source));
      if (candidates?.size === 1) for (const target of candidates) result.add(target);
    }
    return result;
  }

  function graphTarget(id: string) {
    const site = operationGraphOwners.get(id);
    if (site !== undefined) return site;
    if (data?.hasNode(id)) return graphOwner(id, data.getNodeAttributes(id));
    if (behavior?.hasNode(id)) return graphOwner(id, behavior.getNodeAttributes(id));
  }
  return { connected, local, operations, types, definitions, protocols, topologies, signatures, rules,
    known, targets, ruleOwner, structuralOwners, graphOwner, graphTarget, shellKinds, containment };
}
