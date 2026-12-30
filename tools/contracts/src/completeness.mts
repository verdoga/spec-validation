import { behaviorCompleteness } from './completeness-behavior.mjs';
import { analyzeSpec } from './analysis.mjs';
import { structuralCompleteness } from './completeness-structural.mjs';
import { metric, section, type CompletenessGap, type CompletenessOptions,
  type CompletenessReport } from './completeness-model.mjs';
import { analyzeDataFlow, type DataFlowReport } from './dataflow.mjs';
import { analyzeResources } from './resources.mjs';
import type { Diagnostic, Spec } from './model.mjs';

export type { CompletenessGap, CompletenessGraph, CompletenessMetric, CompletenessOptions,
  CompletenessReport, CompletenessSection, CompletenessStatus } from './completeness-model.mjs';

// После лимита поиска незакрытые концы затронутой группы могут ещё
// иметь связь. Не возвращаем их как доказанные пропуски и через индекс.
function confirmedIndex(index: NonNullable<DataFlowReport['missingIndex']>, inputs: boolean, results: boolean) {
  if (inputs && results) return index;
  const signatures = Object.fromEntries(Object.entries(index.signatures).map(([id, signature]) => [id, {
    required: inputs ? signature.required : [], nonVoidOutcomes: results ? signature.nonVoidOutcomes : [],
  }]));
  const sites = index.sites.filter(site => {
    const signature = index.signatures[site.operation];
    return inputs && signature.required.length > site.linkedInputs.length ||
      results && signature.nonVoidOutcomes.length > site.linkedResults.length;
  }).map(site => ({ ...site, linkedInputs: inputs ? site.linkedInputs : [], linkedResults: results ? site.linkedResults : [] }));
  return { signatures, sites };
}

function dataCompleteness(report: DataFlowReport | undefined, traceReason: string | undefined,
    gaps: CompletenessGap[]): CompletenessReport['data'] {
  if (!report) {
    const skip = () => metric(0, 0, 'skip:dataflow');
    return section({ inputs: skip(), results: skip(), transfers: skip() }, [], 'skip:dataflow');
  }
  const start = gaps.length;
  const count = (value: DataFlowReport['inputs']) => {
    if (value.total && value.percent === null) return metric(value.total, value.linked, 'empty', 'limit', value.missing);
    return metric(value.total, value.linked, report.status === 'not-evaluated' ? report.reason : 'empty');
  };
  const inputs = count(report.inputs), results = count(report.results);
  const observed = report.transfers;
  const transfers = traceReason ? metric(0, 0, traceReason) : metric(observed.total, observed.linked, observed.reason,
    observed.status === 'partial' ? observed.reason ?? 'incomplete-graph' : undefined);
  const categories = { inputs, results, transfers };
  for (const { code, ...finding } of report.findings) {
    const check = code === 'DATAFLOW_INPUT_MISSING' ? 'inputs' :
      code === 'DATAFLOW_RESULT_MISSING' ? 'results' : 'transfers';
    if (categories[check].status === 'not-evaluated' || categories[check].reason === 'limit') continue;
    const reason = check === 'inputs' ? 'no-source' : check === 'results' ? 'no-consumer' : 'no-transfer-rule';
    gaps.push({ graph: 'data', check, reason, ...finding });
  }
  // Число повторов и выбор сценариев не меняют полноту описания контракта.
  const compact = inputs.missing + results.missing + transfers.missing > gaps.length - start;
  const data: CompletenessReport['data'] = section(categories, [inputs, results],
    report.status === 'not-evaluated' ? report.reason : 'empty', compact);
  if (compact && report.missingIndex) {
    data.missingIndex = confirmedIndex(report.missingIndex, inputs.status !== 'partial', results.status !== 'partial');
  }
  if (transfers.status === 'partial' && data.status !== 'partial') {
    data.status = 'partial';
    data.reason = transfers.reason;
  }
  return data;
}

// При ошибке статической проверки сохраняем вопросы у @call. Ошибочное
// правило передачи не подтверждает ни вход, ни использование результата.
function checkedLinks(ir: Spec, diagnostics: readonly Diagnostic[]) {
  const invalid = new Set<string>();
  for (const { severity, code, rule } of diagnostics) {
    if (severity === 'error' && rule && (code.startsWith('flow.') ||
        code.startsWith('condition.') && code !== 'condition.contradiction')) invalid.add(rule);
  }
  if (!invalid.size) return ir;
  const rules = ir.rules.filter(r => !invalid.has(r.id) || !['inputFlow', 'returnFlow', 'flow', 'derive'].includes(r.kind));
  return rules.length === ir.rules.length ? ir : { ...ir, rules };
}

/** Информация для проверок по трём графам. Диагностики зависимостей сюда не переносятся. */
export function analyzeCompleteness(ir: Spec, options: CompletenessOptions = {}): CompletenessReport {
  const gaps: CompletenessGap[] = [], skip = new Set(options.skip);
  const disabled = skip.has('gherkin') ? 'skip:gherkin' : skip.has('scenarios') ? 'skip:scenarios'
    : options.checkError ? 'check-error' : options.specOnly ? 'spec-only' : undefined;
  const traces = disabled ? {} : { graph: options.graph, scenarios: options.scenarios };
  const diagnostics = options.diagnostics ?? [];
  const model = options.checkError ? checkedLinks(ir, diagnostics) : ir;
  const dataflow = skip.has('dataflow') ? undefined :
    (model === ir ? options.dataflow : undefined) ?? analyzeDataFlow(model, traces);
  const resources = skip.has('resources') ? undefined :
    (model === ir ? options.resources : undefined) ??
      analyzeResources(model, {...traces, ...(model === ir && {replaySpec:options.replaySpec})});
  const absent = !traces.scenarios?.length && !traces.graph?.order && !dataflow?.transfers.total &&
    dataflow?.transfers.status !== 'partial';
  const structural = structuralCompleteness(ir, gaps);
  const data = dataCompleteness(dataflow, disabled ?? (absent ? 'no-scenarios' : undefined), gaps);
  const transitionOutcomes = options.transitionOutcomes ?? (ir.rules.some(r => r.kind === 'protocol') &&
      ir.rules.some(r => !r.subject && ['outcome', 'requires', 'ensures', 'invariant'].includes(r.kind))
    ? analyzeSpec(ir).transitionOutcomes ?? [] : []);
  const behavior = behaviorCompleteness(ir, diagnostics, resources, !disabled, gaps, transitionOutcomes);
  const groups = [structural, data, behavior];
  const partial = groups.find(group => group.status === 'partial');
  const gapCount = structural.missing + data.missing + data.categories.transfers.missing + behavior.missing;
  const result = { structural, data, behavior, gaps, gapCount, ...(gapCount > gaps.length && { examplesTruncated: true as const }) };
  if (options.checkError) return { ...result, status: 'partial', reason: 'check-error' };
  if (partial) return { ...result, status: 'partial', reason: partial.reason };
  return groups.some(group => group.total) ? { ...result, status: 'evaluated' }
    : { ...result, status: 'not-evaluated', reason: 'empty' };
}
