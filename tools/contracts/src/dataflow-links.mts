import { receiverRules } from './receiver.mjs';
import { pathAnalysis } from './analysis-paths.mjs';
import { predicate } from './coverage.mjs';
import { checkIteration } from './iteration-analysis.mjs';
import { checkSequences } from './sequence-analysis.mjs';
import { argumentDestinations, availableOutcomeIndex, checkParentFlow, destinationTypes,
  dynamicReturnIndex, parameterName, returnDestinations } from './parent-flow.mjs';
import { checkStateFlows, type StateFlowLink } from './state-flow-analysis.mjs';
import { acceptsFlowOutcomes, flowOutcomes, flowSelector } from './flow-outcomes.mjs';
import { validateCondition } from './conditions.mjs';
import { typeIndex, type TypeIndex } from './trace-types.mjs';
import type { Diagnostic, Operation, ReportRule, Rule, Spec } from './model.mjs';

interface Signature {
  op: Operation;
  parameters: Map<string, string>;
  inputs: Set<string>;
  results: Set<string>;
  outcomes: Set<string>;
}
interface Link { conditional: boolean; valueOnly: boolean }
export interface Site {
  rule: Rule;
  signature: Signature;
  conditional: boolean;
  inputs: Map<string, Link>;
  results: Map<string, Link>;
  dynamicReturn?: boolean;
  plan?: { prefix: string; argument?: string; source?: Site; outcomes?: ReadonlySet<string> };
}
interface Scope {
  sites: Map<string, Site>;
  byOperation: Map<string, Site[]>;
  connected: boolean;
  sequences?: Rule[];
}
export type DataFlowIndex = ReturnType<typeof indexDataFlow>;

function signature(op: Operation): Signature {
  return { op, parameters: new Map(op.parameters.map(p => [op.id + '::parameters.' + p.name, p.type])),
    inputs: new Set(op.parameters.filter(p => !p.optional).map(p => p.name)),
    results: new Set(op.returns.filter(type => type !== 'void')), outcomes: new Set(op.returns) };
}

function connect(site: Site, kind: 'inputs' | 'results', name: string, conditional: boolean, valueOnly = false) {
  if (!site.signature[kind].has(name)) return;
  const previous = site[kind].get(name);
  site[kind].set(name, { conditional: (previous?.conditional ?? true) && (conditional || site.conditional),
    valueOnly: (previous?.valueOnly ?? true) && valueOnly });
}

export function indexDataFlow(ir: Spec) {
  const scopes = new Map<string, Scope>(), signatures = new Map<string, Signature>();
  const rules = new Map<string, Rule>(), snapshots = new Map<string, Rule>();
  const flows = new Map<string, NonNullable<ReturnType<typeof flowOutcomes>>>();
  const inputFlows = new Set<string>();
  const returnFlows = new Set<string>();
  const ops = new Map(ir.operations.map(op => [op.id, op]));
  function get(name: string) {
    const op = ops.get(name);
    if (op && !signatures.has(name)) signatures.set(name, signature(op));
    return signatures.get(name);
  }
  for (const rule of ir.rules) {
    const { owner, kind, args: [name, operation, options] } = rule;
    rules.set(rule.id, rule);
    if (kind === 'snapshot') snapshots.set(owner, rule);
    if (kind !== 'call') continue;
    const callee = get(operation);
    if (!callee) continue;
    if (!scopes.has(owner)) scopes.set(owner, { sites: new Map(), byOperation: new Map(), connected: false });
    const scope = scopes.get(owner)!;
    if (options?.sequence !== undefined) (scope.sequences ??= []).push(rule);
    const site = { rule, signature: callee, conditional: predicate(rule) !== undefined || options?.on !== undefined,
      inputs: new Map(), results: new Map() };
    scope.sites.set(name, site);
    if (!scope.byOperation.has(operation)) scope.byOperation.set(operation, []);
    scope.byOperation.get(operation)!.push(site);
  }

  let types: TypeIndex | undefined;
  function index() { return types ??= typeIndex(ir); }
  const accepts = (expected: string, actual: string) => index().accepts(expected, actual);
  const mapped = new Map<Site, Map<string, boolean>>(), readAll = new Map<Site, boolean>();
  const diagnostics: Diagnostic[] = [];
  const report: ReportRule = (r, code, message, severity = 'error', details) => diagnostics.push({
    ...details, code, severity, owner: r.owner, rule: r.id, source: r.source, message: r.owner + ' — ' + message,
  });
  const returnDestination = returnDestinations(report);
  const argumentDestination = argumentDestinations(report);
  // Преобразователь с множеством исходов и вычисляемый обход могут
  // повторно раскрывать широкие типы. Не выдаём усечение за доказательство.
  let remaining = 250_000, limited = false;
  function inspectIteration(site: Site, scope: Scope) {
    // Даже простой путь должен вести к подходящему массиву. Проверка
    // типов может вернуть происхождение вместе с ошибкой call.element.
    // До завершения проверки ни один конец передачи не засчитываем.
    const { rule } = site, before = diagnostics.length;
    const sources = new Map<Site, Set<string>>();
    const lookup = (name: string) => scope.sites.get(name)?.rule;
    const { base } = pathAnalysis(index(), { ops, protocols: new Map(), snapshots, call: (_, name) => lookup(name), report });
    checkIteration(rule, { ...index(), ops, lookup, snapshot: snapshots.get(rule.owner), base, report,
      link(origin) {
        if (origin.name !== undefined) sources.set(scope.sites.get(origin.name)!, origin.results);
      },
    });
    if (diagnostics.length !== before) return;
    scope.connected = true;
    connect(site, 'inputs', parameterName(rule.args[2].parameter), false, true);
    for (const [source, outcomes] of sources) {
      if (readAll.get(source) === false || site.conditional && readAll.has(source)) continue;
      if (outcomes.size === source.signature.op.returns.length) readAll.set(source, site.conditional);
      for (const outcome of outcomes) {
        if (--remaining < 0) { limited = true; return; }
        connect(source, 'results', outcome, site.conditional, true);
      }
    }
  }

  for (const rule of ir.rules) {
    const { kind, owner, args: [a, b, c, d, via] } = rule;
    const scope = scopes.get(owner);
    if (!scope) continue;
    const { sites } = scope;
    if (kind === 'call') {
      if (c?.sequence === undefined && c?.forEach !== undefined && sites.has(a)) inspectIteration(sites.get(a)!, scope);
      continue;
    }
    const conditional = predicate(rule) !== undefined;
    if (kind === 'inputFlow') {
      const child = sites.get(b);
      if (!child) continue;
      checkParentFlow(rule, { ...index(), ops, lookup: name => sites.get(name)?.rule, report,
        link(name, details) {
          argumentDestination.add(rule, name, details.target, details.targetField, () => {
            inputFlows.add(rule.id);
            if (details.targetField === undefined) connect(child, 'inputs', parameterName(c), conditional);
            scope.connected = true;
          });
        },
      });
      continue;
    } else if (kind === 'returnFlow') {
      if (d?.targetField === undefined && !availableOutcomeIndex(d?.index)) {
        const child = sites.get(a), parent = get(owner);
        if (!child?.signature.results.has(b) || !parent?.results.has(c) || !returnDestination(rule)) continue;
        returnFlows.add(rule.id);
        if (dynamicReturnIndex(d?.index)) child.dynamicReturn = true;
        connect(child, 'results', b, conditional || parent.op.returns.length > 1);
        scope.connected = true;
        continue;
      }
      checkParentFlow(rule, { ...index(), ops, lookup: name => sites.get(name)?.rule, report,
        link(name, details) {
          if (!returnDestination(rule, details.targetField)) return;
          const child = sites.get(name)!;
          returnFlows.add(rule.id);
          if (dynamicReturnIndex(details.index)) child.dynamicReturn = true;
          if (details.targetField === undefined || details.field === undefined) {
            connect(child, 'results', b, conditional || get(owner)!.op.returns.length > 1);
          }
          scope.connected = true;
        },
      });
      continue;
    } else if (kind === 'flow' || kind === 'derive') {
      const source = sites.get(a), target = sites.get(c);
      const expected = target?.signature.parameters.get(d);
      if (!source || !target || source === target || !expected) continue;
      const selection = flowOutcomes(index(), rule, source.signature.outcomes);
      if (!selection || !acceptsFlowOutcomes(flowSelector(a, target.rule), selection.outcomes)) continue;
      const targetField = kind === 'flow' ? via?.targetField : undefined;
      if (kind === 'flow') {
        const provided = index().flowTypes(b, via?.field);
        const targets = destinationTypes(index().targetTypes, expected, targetField);
        if (!targets?.length) {
          report(rule, 'flow.target-field', 'Неизвестный путь назначения ' + String(targetField) + ' в ' + expected);
          continue;
        }
        if (!provided?.every(type => targets.every(target => accepts(target, type)))) {
          if (targetField !== undefined) report(rule, provided ? 'flow.type' : 'flow.field',
            'Нельзя передать ' + (provided?.join(' | ') ?? b) + ' в ' + expected + '.' + targetField);
          continue;
        }
      }
      argumentDestination.add(rule, c, d, targetField, () => {
        flows.set(rule.id, selection);
        const when = conditional || source.conditional || target.conditional || selection.partial;
        if (targetField === undefined || via?.field === undefined) {
          for (const outcome of selection.outcomes) connect(source, 'results', outcome, when);
        }
        if (targetField === undefined) connect(target, 'inputs', parameterName(d), when);
        if (kind === 'derive') {
          // В правиле указана операция, а не место преобразования. Из
          // кандидатов могут исключаться лишь два конца этого же правила.
          const candidates = scope.byOperation.get(via) ?? [];
          const count = candidates.length - Number(source.signature.op.id === via) - Number(target.signature.op.id === via);
          if (count === 1) {
            const mapper = candidates.find(site => site !== source && site !== target)!;
            const { inputs, results } = mapper.signature;
            if (inputs.size === 1) connect(mapper, 'inputs', inputs.values().next().value!, when);
            if (!mapped.has(mapper)) mapped.set(mapper, new Map());
            const seen = mapped.get(mapper)!;
            if (!seen.has(expected) || seen.get(expected) && !when) {
              seen.set(expected, when);
              for (const outcome of results) {
                if (--remaining < 0) { limited = true; break; }
                if (accepts(expected, outcome)) connect(mapper, 'results', outcome, when);
              }
            }
          }
        }
        scope.connected = true;
      }, selection.grouped ? { source: a, outcomes: selection.outcomes } : undefined);
    }
  }
  argumentDestination.finish(ir.rules);
  // Тот же анализ группы, что при построении графа. Один источник
  // плана обслуживает разные ключи. В трассе ключу отвечает свой @call.
  const outcomes = new Map<string[], Set<string>>();
  for (const [owner, scope] of scopes) {
    if (!scope.sequences) continue;
    const { sites } = scope;
    checkSequences(scope.sequences, {
      index: index(), ops, lookup: name => sites.get(name)?.rule, snapshot: snapshots.get(owner), report,
      link(rule, _, path, results) {
        const site = sites.get(rule.args[0])!;
        const prefix = path.fields.length ? path.fields.join('.') + '.' : '';
        const source = path.name === undefined ? undefined : sites.get(path.name);
        if (source) {
          if (!outcomes.has(results)) outcomes.set(results, new Set(results));
          site.plan = { prefix, source, outcomes: outcomes.get(results) };
          for (const outcome of results) connect(source, 'results', outcome, site.conditional);
        } else site.plan = { prefix, argument: path.parameter };
        for (const name of site.signature.inputs) connect(site, 'inputs', name, !!source?.conditional);
        scope.connected = true;
      },
    });
  }

  const stateFlows = new Map<string, StateFlowLink>();
  const stateRules = ir.rules.filter(rule => rule.kind === 'stateFlow');
  if (stateRules.length) checkStateFlows(stateRules.filter(rule => {
    const guard = predicate(rule);
    return guard === undefined || !validateCondition(guard).length;
  }), {
    index: index(), ops, snapshots, receivers: receiverRules(ir.rules), report,
    call: (owner, name) => scopes.get(owner)?.sites.get(name)?.rule,
    link(info) {
      stateFlows.set(info.rule.id, info);
      const scope = scopes.get(info.rule.owner), name = info.access.site;
      if (!scope || name === undefined) return;
      const site = scope.sites.get(name)!;
      const conditional = predicate(info.rule) !== undefined;
      if (info.access.root === 'result') {
        for (const outcome of info.outcomes) connect(site, 'results', outcome, conditional);
      } else if (!info.access.fields.length) connect(site, 'inputs', info.access.parameter, conditional);
      scope.connected = true;
    },
  });
  return { scopes, rules, accepts, limited, diagnostics, stateFlows, flows, inputFlows, returnFlows };
}
