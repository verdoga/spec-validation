import { indexDataFlow, type DataFlowIndex, type Site } from './dataflow-links.mjs';
import { auditTransfers } from './dataflow-trace.mjs';
import type { CallOutcome } from './call-outcomes.mjs';
import type { Diagnostic, SourceLocation, Spec } from './model.mjs';
import type { Scenario, ScenarioGraph } from './scenario-model.mjs';

interface Metric {
  total: number;
  linked: number;
  missing: number;
  percent: number | null;
}

interface StaticMetric extends Metric {
  conditional: number;
  valueOnly: number;
}

export interface DataFlowFinding {
  code: 'DATAFLOW_INPUT_MISSING' | 'DATAFLOW_RESULT_MISSING' | 'DATAFLOW_UNDECLARED';
  message: string;
  owner: string;
  site: string;
  operation: string;
  rule: string;
  source?: SourceLocation;
  parameter?: string;
  outcome?: string;
  scenario?: string;
  from?: string;
  to?: string;
  argument?: string;
  field?: string;
  targetField?: string;
}

export interface DataFlowReport {
  status: 'evaluated' | 'partial' | 'not-evaluated';
  reason?: string;
  mode: 'detailed' | 'compact';
  missingIndex?: MissingIndex;
  gapSearchLimited?: true;
  inputs: StaticMetric;
  results: StaticMetric;
  transfers: Metric & { status: 'evaluated' | 'partial' | 'not-evaluated'; reason?: string };
  findings: DataFlowFinding[];
  diagnostics: Diagnostic[];
}

interface Options {
  scenarios?: readonly Scenario[];
  graph?: ScenarioGraph;
}

function metric(total: number, linked: number): Metric {
  return { total, linked, missing: total - linked, percent: total ? 100 * linked / total : null };
}

function location({ rule, signature }: Site) {
  return { owner: rule.owner, site: rule.args[0] as string, operation: signature.op.id,
    rule: rule.id, source: rule.source };
}

interface MissingIndex {
  signatures: Record<string, { required: string[]; nonVoidOutcomes: string[] }>;
  sites: (ReturnType<typeof location> & { linkedInputs: string[]; linkedResults: string[] })[];
}

// Один общий список параметров и исходов для всех вызовов операции.
// Храним лишь места с пробелами и явно объявленные у них связи.
function missingIndex(index: DataFlowIndex): MissingIndex {
  const signatures = new Map<string, MissingIndex['signatures'][string]>();
  const sites: MissingIndex['sites'] = [];
  for (const scope of index.scopes.values()) for (const site of scope.sites.values()) {
    const { signature, inputs, results } = site;
    if (signature.inputs.size === inputs.size && signature.results.size === results.size) continue;
    const operation = signature.op.id;
    if (!signatures.has(operation)) signatures.set(operation, {
      required: [...signature.inputs], nonVoidOutcomes: [...signature.results],
    });
    sites.push({ ...location(site), linkedInputs: [...inputs.keys()], linkedResults: [...results.keys()] });
  }
  return { signatures: Object.fromEntries(signatures), sites };
}

function* expand({ signatures, sites }: MissingIndex): Generator<DataFlowFinding> {
  for (const input of [true, false]) for (const { linkedInputs, linkedResults, ...site } of sites) {
    const signature = signatures[site.operation];
    const names = input ? signature.required : signature.nonVoidOutcomes;
    const links = input ? linkedInputs : linkedResults;
    if (links.length === names.length) continue;
    const linked = new Set(links);
    for (const name of names) {
      if (linked.has(name)) continue;
      yield input
        ? { ...site, code: 'DATAFLOW_INPUT_MISSING', parameter: name,
          message: 'Не указан источник обязательного параметра ' + name }
        : { ...site, code: 'DATAFLOW_RESULT_MISSING', outcome: name,
          message: 'Не указан получатель исхода ' + name };
    }
  }
}

/** Все статические пропуски, включая не показанные среди примеров в compact. */
export function* missingDataFlow(report: DataFlowReport | { missingIndex: NonNullable<DataFlowReport['missingIndex']> }):
    Generator<DataFlowFinding> {
  if (report.missingIndex) yield* expand(report.missingIndex);
  else if ('findings' in report) for (const row of report.findings) if (row.code !== 'DATAFLOW_UNDECLARED') yield row;
}

/** Считаем места вызова, а не набор разных сигнатур и не число итераций. */
export function analyzeDataFlow(ir: Spec, options: Options = {}): DataFlowReport {
  const index = indexDataFlow(ir);
  const { diagnostics } = index;

  function count(kind: 'inputs' | 'results'): StaticMetric {
    let total = 0, linked = 0, conditional = 0, valueOnly = 0;
    for (const { sites } of index.scopes.values()) for (const site of sites.values()) {
      const ports = site.signature[kind], links = site[kind];
      total += ports.size;
      linked += links.size;
      for (const link of links.values()) {
        if (link.conditional) conditional++;
        if (link.valueOnly) valueOnly++;
      }
    }
    return { ...metric(total, linked), conditional, valueOnly };
  }

  // Совпадение типов помогает выбрать пример для предупреждения.
  // Оно не меняет меры связности и перечень открытых концов.
  const gaps = gapSearch();
  for (const { sites, connected } of index.scopes.values()) {
    if (!connected) continue;
    for (const site of sites.values()) {
      const { after, on } = site.rule.args[2] ?? {};
      const before = sites.get(after);
      if (!before || site.inputs.size === site.signature.inputs.size || before.results.size === before.signature.results.size) continue;
      const gap = gaps.find(before, site, on);
      if (!gap) continue;
      const { outcome, parameter } = gap;
      const { rule, source, owner, site: name } = location(site);
      const warning: Diagnostic = { code: 'DATAFLOW_GAP', severity: 'warning', owner, rule, source,
        otherRule: before.rule.id, path: parameter,
        message: owner + ' — у исхода ' + after + ' (' + outcome + ') нет получателя, у параметра ' +
          name + '.' + parameter + ' нет источника. Проверьте, нужна ли передача данных.' };
      diagnostics.push(warning);
    }
  }

  const inputs = count('inputs'), results = count('results');
  // Бюджет примеров относится только к статическим пропускам. Ссылки
  // и предупреждения линейны по числу наблюдений и мест вызова.
  const missing = missingIndex(index), findings: DataFlowFinding[] = [];
  let compact = inputs.missing + results.missing > 10_000;
  let remaining = 8 * 1024 * 1024;
  const examples = 32;
  for (const row of expand(missing)) {
    if (compact && findings.length === examples) break;
    if ((remaining -= JSON.stringify(row).length) < 0) { compact = true; break; }
    findings.push(row);
  }
  if (compact && findings.length > examples) findings.length = examples;
  const observed = auditTransfers(ir, index, options, row => {
    findings.push(row);
    const { code, message, owner, rule, source, scenario, parameter } = row;
    diagnostics.push({ severity: 'warning', code, message, owner, rule, source, scenario, path: parameter });
  });
  const transferReason = observed.incomplete ? 'incomplete-graph' : observed.total ? undefined : 'no-observations';
  const transfers: DataFlowReport['transfers'] = {
    ...metric(observed.total, observed.linked),
    status: observed.incomplete ? 'partial' : observed.total ? 'evaluated' : 'not-evaluated',
    ...(transferReason && { reason: transferReason }),
  };
  if (observed.incomplete) {
    transfers.percent = null;
    diagnostics.push({ severity: 'warning', code: 'DATAFLOW_GRAPH',
      message: 'Граф не подтверждает все вызовы и ссылки прошедших сценариев.' });
  }
  if (index.limited) {
    results.percent = null;
    diagnostics.push({ severity: 'warning', code: 'DATAFLOW_LIMIT',
      message: 'Превышен лимит анализа исходов преобразования или обхода.' });
  }
  const reason = index.limited ? 'limit' : observed.incomplete ? 'incomplete-graph'
    : !index.scopes.size && !observed.total ? 'no-calls' : undefined;
  return { status: reason === 'no-calls' ? 'not-evaluated' : reason ? 'partial' : 'evaluated',
    ...(reason && { reason }), mode: compact ? 'compact' : 'detailed', ...(compact && { missingIndex: missing }),
    ...(gaps.limited && { gapSearchLimited: true }), inputs, results, transfers, findings, diagnostics };
}

// Индекс и пересечение общие для повторных вызовов одной сигнатуры.
// Занятые концы проверяем для конкретных мест у конкретного владельца.
function gapSearch() {
  type Signature = Site['signature'];
  const byType = new Map<Signature, Map<string, string[]>>();
  const common = new Map<Signature, Map<Signature, string[]>>();
  let remaining = 500_000;
  function find(before: Site, after: Site, on?: CallOutcome) {
    const source = before.signature, target = after.signature;
    let inputs = byType.get(target);
    if (!inputs) {
      inputs = new Map();
      for (const { name, type, optional } of target.op.parameters) {
        if (optional || type === 'unknown' || type === 'never' || type === 'void') continue;
        if (!inputs.has(type)) inputs.set(type, []);
        inputs.get(type)!.push(name);
      }
      byType.set(target, inputs);
    }
    function candidate(outcome: string) {
      if (!source.results.has(outcome) || before.results.has(outcome)) return;
      const parameter = inputs!.get(outcome)?.find(name => !after.inputs.has(name));
      if (parameter !== undefined) return { outcome, parameter };
    }
    if (on !== undefined) {
      return typeof on === 'string' ? candidate(on) : candidate(String(on)) ?? candidate('boolean');
    }
    if (!common.has(source)) common.set(source, new Map());
    const pairs = common.get(source)!;
    if (!pairs.has(target)) {
      const choices: string[] = [];
      const small = source.results.size < inputs.size ? source.results : inputs;
      for (const type of small.keys()) {
        if (--remaining < 0) return;
        if (source.results.has(type) && inputs.has(type)) choices.push(type);
      }
      pairs.set(target, choices);
    }
    for (const type of pairs.get(target)!) {
      if (--remaining < 0) return;
      const match = candidate(type);
      if (match) return match;
    }
  }
  return { find, get limited() { return remaining < 0; } };
}
