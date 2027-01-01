import type { AddEdge, ScenarioGraph } from './scenario-model.mjs';

type Attributes = NonNullable<Parameters<AddEdge>[3]> & { kind: string };
interface Edge { source: string; target: string; attrs: Attributes }

export const stateReference = (target: string, parameter: string | undefined, reference: string, targetField?: string) =>
  JSON.stringify([target, parameter, reference, targetField]);

function evidence(graph: ScenarioGraph) {
  const incoming = new Map<string, Edge[]>(), outgoing = new Map<string, Edge[]>();
  const steps = new Map<string, string[]>(), closes: Edge[] = [], opens: Edge[] = [];
  const references = new Map<string, number>();
  const key = (kind: string, node: string, rule?: string) => JSON.stringify([kind, node, rule]);
  function collect(map: Map<string, Edge[]>, key: string, edge: Edge) {
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(edge);
  }
  graph.forEachEdge((_, attrs, source, target, from) => {
    const { kind, rule, rules } = attrs;
    if (kind === 'dataFlow') {
      const alias = source.slice(source.lastIndexOf('/') + 1);
      const reference = alias + (attrs.argument === undefined ? '' : '::arg.' + attrs.argument) +
        (attrs.field ? '.' + attrs.field : '');
      const key = stateReference(target, attrs.parameter, reference, attrs.targetField);
      references.set(key, (references.get(key) ?? 0) + 1);
    } else if (kind === 'step') {
      if (!steps.has(target)) steps.set(target, []);
      steps.get(target)!.push(JSON.stringify([source, attrs.site, rule, attrs.iteration,
        from.kind === 'invocation' ? from.operation : from.kind]));
    } else if (kind === 'stateFlowStore' || kind === 'stateFlowCarry' || kind === 'stateFlowClose' || kind === 'stateFlowOpen') {
      const edge = { source, target, attrs };
      collect(incoming, key(kind, target, rule), edge);
      collect(outgoing, key(kind, source, kind === 'stateFlowCarry' ? rules?.[0] : rule), edge);
      if (kind === 'stateFlowClose') closes.push(edge);
      if (kind === 'stateFlowOpen') opens.push(edge);
    }
  });
  const fingerprints = new Map<string, string | undefined>();
  function node(id: string): string | undefined {
    if (fingerprints.has(id)) return fingerprints.get(id);
    const attrs = graph.hasNode(id) ? graph.getNodeAttributes(id) : undefined;
    const owner = id.slice(0, -4);
    const signature = attrs?.kind === 'snapshot' && (id.endsWith(':new') || id.endsWith(':old')) &&
      graph.hasNode(owner) && graph.getNodeAttribute(owner, 'kind') === 'invocation' ? [attrs.kind, attrs.type, node(owner)] :
      attrs?.kind === 'invocation' && attrs.status === 'passed' && steps.get(id)?.length === 1 ?
        [attrs.kind, attrs.operation, attrs.outcome, attrs.outcomeValue, attrs.receiver, steps.get(id)![0]] : undefined;
    const fingerprint = signature && JSON.stringify(signature);
    fingerprints.set(id, fingerprint);
    return fingerprint;
  }
  const exactlyOne = (edges?: Edge[]) => edges?.length === 1 ? edges[0] : undefined;
  return { closes, opens, references, node,
    incoming: (kind: string, id: string, rule?: string) => exactlyOne(incoming.get(key(kind, id, rule))),
    outgoing: (kind: string, id: string, rule?: string) => exactlyOne(outgoing.get(key(kind, id, rule))),
    hasIncoming: (kind: string, id: string, rule?: string) => incoming.has(key(kind, id, rule)),
    hasOutgoing: (kind: string, id: string, rule?: string) => outgoing.has(key(kind, id, rule)),
  };
}

// Повтор сценария устанавливает ключ и происхождение независимо от
// полученного от вызывающей стороны графа. Сверяем всю цепочку наблюдений.
export function auditStateFlows(expectedGraph: ScenarioGraph, actualGraph: ScenarioGraph, selected?: ReadonlySet<string>) {
  const expected = evidence(expectedGraph), actual = expectedGraph === actualGraph ? expected : evidence(actualGraph);
  function matches(one: Edge | undefined, two: Edge | undefined) {
    if (!one || !two || one.source !== two.source || one.target !== two.target) return false;
    const facts = ({ kind, rule, rules, slot, field, parameter, reference, targetField }: Attributes) =>
      JSON.stringify([kind, rule, rules, slot, field, parameter, reference, targetField]);
    return facts(one.attrs) === facts(two.attrs) && [one.source, one.target].every(id => {
      const node = expected.node(id);
      return node !== undefined && node === actual.node(id);
    });
  }
  const transfers = new Map<string, { rule: string; verified: boolean }>();
  for (const close of expected.closes) {
    const { rule, rules, parameter, reference, targetField } = close.attrs;
    if (!rule || !parameter || !reference) continue;
    const [storeRule] = rules ?? [];
    const carry = expected.incoming('stateFlowCarry', close.source, rule);
    const store = carry && expected.incoming('stateFlowStore', carry.source, storeRule);
    const key = stateReference(close.target, parameter, reference, targetField);
    const verified = actual.references.get(key) === 1 &&
      matches(close, actual.outgoing('stateFlowClose', close.source, rule)) &&
      matches(carry, actual.incoming('stateFlowCarry', close.source, rule)) &&
      !!carry && matches(carry, actual.outgoing('stateFlowCarry', carry.source, storeRule)) &&
      matches(store, actual.incoming('stateFlowStore', carry.source, storeRule)) &&
      !actual.hasIncoming('stateFlowOpen', carry.source.slice(0, -4), storeRule);
    // Один аргумент по ссылке может закрывать несколько полей. В отчёте
    // ссылка учитывается один раз и требует подтверждения всех её закрытий.
    const previous = transfers.get(key);
    if (!previous || previous.verified && !verified) transfers.set(key, { rule, verified });
  }
  const inSelectedScenario = (id: string) => selected?.has(id.slice(0, id.lastIndexOf('/')));
  const opens = selected ? actual.opens.filter(open => inSelectedScenario(open.target) || inSelectedScenario(open.source)) : actual.opens;
  const complete = opens.length === expected.opens.length && expected.opens.every(open => {
    const { rule } = open.attrs, stored = open.target + ':new';
    return matches(open, actual.incoming('stateFlowOpen', open.target, rule)) &&
      matches(expected.incoming('stateFlowStore', stored, rule), actual.incoming('stateFlowStore', stored, rule)) &&
      !actual.hasOutgoing('stateFlowCarry', stored, rule);
  });
  return { transfers, complete };
}
