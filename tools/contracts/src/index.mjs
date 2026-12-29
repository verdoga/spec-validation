import { compileSpec } from "./compiler.mjs";
import { analyzeSpec, graphMetrics } from "./analysis.mjs";
import { analyzeFormalization } from "./formalization.mjs";
import { runScenarios } from "./gherkin.mjs";
import { assessSensitivity } from "./sensitivity.mjs";
import { assessMutations, mutationKinds } from "./mutations.mjs";
import { discoveryStages, fullStages, scoringStages, input } from "./pipeline-options.mjs";
import { graphStages } from "./stages.mjs";
import { designFields, qualityChecks } from "./quality.mjs";
import { exploreBehavior } from "./exploration.mjs";
import { analyzeBoundaries } from "./boundaries.mjs";
import { minimizeScenarios } from "./minimize.mjs";
import { analyzeImpact } from "./impact.mjs";
export { expandImpact } from "./impact.mjs";
import { analyzeComplexity } from "./complexity.mjs";
import { phaseLimits, runTimed } from "./timeouts.mjs";

export { compileSpec, analyzeSpec, graphMetrics, runScenarios, assessSensitivity, assessMutations, mutationKinds };
export { analyzeFormalization };
export { exploreBehavior, analyzeBoundaries, minimizeScenarios, analyzeImpact, analyzeComplexity };
export { analysisStages } from "./stages.mjs";
export { InputError } from "./pipeline-options.mjs";
export { evaluateCondition, validateCondition, analyzeCondition, conditionPaths } from "./conditions.mjs";
export { validateExpression, expressionType, evaluateExpression, unknown } from "./conditions.mjs";
export { parseFeature } from "./gherkin.mjs";
export { simulate } from "./trace.mjs";
export { vocabulary } from "./vocabulary.mjs";

const failed = diagnostics => diagnostics.some(d => d.severity === "error");
const skipped = reason => ({status: "not-evaluated", reason});

/** Пропуски независимых этапов имеют собственные причины. */
export async function runValidation(options = {}, {phase = () => {}, requestTemporary, beforeCommit} = {}) {
  const limits = phaseLimits(options);
  // При каждой подготовке нужен свежий кеш модулей Node.js. Рабочий
  // поток запрашивает временный файл у родителя и не запускает второй поток.
  if (limits || (typeof options.prepare === "string" && !requestTemporary)) {
    return runTimed(options, limits, undefined, phase);
  }
  phase("input");
  const opts = await input(options);
  const { root, stage, entries, features, strong, targets, prepare, prepared, clearCache } = opts;
  const full = fullStages.includes(stage);
  const wants = key => full || stage === key;
  const score = scoringStages.includes(stage);
  const compileOnly = !opts.requireFormalization && (stage === "compile" || stage === "structural");
  const formalize = wants("formalization") || opts.requireFormalization;
  const discover = full || discoveryStages.includes(stage);
  const withBoundaries = wants("boundaries") || stage === "minimize" || (discover && stage !== "termination");
  const projection = compileOnly ? "structural" : graphStages.includes(stage) ? stage : undefined;
  const exportGraph = name => opts.graphs && (!projection || name === projection);
  // Метрики и диагностики читаются независимо от живых графов.
  const needsGraph = name => exportGraph(name) || wants("impact") ||
    (name === "structural" && (formalize || withBoundaries)) || (name === "behavior" && wants("complexity"));
  const diagnostics = [], metrics = {}, graphs = {};
  const append = entries => { for (const entry of entries) diagnostics.push(entry); };
  const result = {
    stage, strong, ok: false, diagnostics, metrics, entries, features, scenarios: [],
    coverage: {status: "not-evaluated"}, sensitivity: {status: "not-evaluated"}, mutations: {status: "not-evaluated"},
  };
  if (opts.graphs) result.graphs = {};
  function finish() {
    if (opts.graphs && Object.keys(graphs).length) {
      phase("graphs");
      for (const [name, value] of Object.entries(graphs)) {
        if (exportGraph(name)) result.graphs[name] = value.export();
      }
    }
    return result;
  }
  let cache, fingerprint, ir, analysis, blocker;
  if (prepare || clearCache || (prepared && stage !== "gherkin")) {
    phase("cache");
    cache = await import("./prepared-cache.mjs");
    if (clearCache) {
      await cache.clearPrepared(clearCache, {root, beforeCommit});
      result.cache = {status:"cleared", file:clearCache};
      result.ok = true;
      return result;
    }
    if (prepare) {
      await cache.assertAvailable(prepare);
      fingerprint = await cache.fingerprint(root, entries);
    }
  }
  if (stage !== "gherkin") {
    if (prepared) {
      ({ir, analysis} = await cache.readPrepared(prepared, {root, entries, graphs:graphStages.filter(needsGraph)}));
      result.cache = {status:"reused", file:prepared};
    }
    else if (!entries.length) diagnostics.push({severity:"error", code:"MISSING_SPEC", message:"Нет точек входа .tsp"});
    else {
      phase("compile");
      ir = await compileSpec(opts);
    }
    if (ir) append(ir.diagnostics);
    if (failed(diagnostics)) blocker = "compile-error";
    else {
      metrics.operations = ir.operations.length;
      metrics.types = ir.types.length;
      metrics.rules = ir.rules.length;
      if (ir.structural) graphs.structural = ir.structural;
      if (compileOnly) {
        metrics.structural = prepared ? analysis.metrics.structural : graphMetrics(ir.structural);
      }
      else {
        if (!prepared) {
          phase("check");
          analysis = analyzeSpec(ir);
        }
        append(analysis.diagnostics);
        Object.assign(metrics, analysis.metrics);
        if (analysis.data) graphs.data = analysis.data;
        if (analysis.behavior) graphs.behavior = analysis.behavior;
        // Логическое противоречие оставляет структуру связей пригодной
        // для поиска свидетельств. Ошибка всё равно блокирует успех.
        const inspect = strong || designFields.includes(stage);
        const unsafe = diagnostics.some(d => d.severity === "error" &&
          (!inspect || !["condition.contradiction","transition.overlap"].includes(d.code)));
        if (unsafe) blocker = "check-error";
      }
    }
  }
  // Отсутствие обязательств не мешает проверять имеющиеся правила и трассы.
  if (formalize) {
    if (blocker !== "compile-error") phase("formalization");
    const report = blocker === "compile-error" ? skipped(blocker) : analyzeFormalization(ir, diagnostics);
    result.formalization = { required: opts.requireFormalization, ...report };
    if (opts.requireFormalization) for (const { id, source, reason } of report.operations?.missing ?? []) {
      diagnostics.push({ severity: "error", code: "formalization.missing", operation: id, source, reason,
        message: id + " — нет проверяемого поведенческого правила или обоснованного исключения" });
    }
  }
  if (blocker && !strong) return finish();
  const {sensitivity, mutations, boundaries, ...thresholds} = opts.thresholds;
  const needsTrace = score || features.length > 0;
  let invalid = false;
  if (needsTrace) {
    phase("scenarios");
    const run = await runScenarios(blocker ? null : ir, {root:opts.root, features, thresholds: blocker ? {} : thresholds});
    append(run.diagnostics);
    result.scenarios = run.scenarios;
    result.coverage = run.coverage;
    invalid = run.diagnostics.some(d => d.severity === "error" &&
      !["COVERAGE_LOW","COVERAGE_EMPTY","COVERAGE_MISSING"].includes(d.code));
    if (features.length && ir && !blocker) {
      metrics.scenarios = graphMetrics(run.graph);
      graphs.scenarios = run.graph;
    }
  }
  const reason = opts.specOnly ? "spec-only" : blocker ?? (invalid ? "scenario-error" : !features.length ? "no-scenarios" : undefined);
  if (opts.specOnly) {
    result.gherkin = result.coverage = result.mutations = result.sensitivity = skipped(reason);
  }
  if (strong) {
    result.gherkin = !features.length ? skipped("no-scenarios") :
      { status: invalid ? "failed" : "evaluated", linked: !blocker };
    if (blocker || !features.length) result.coverage = skipped(reason);
    if (reason) result.sensitivity = result.mutations = skipped(reason);
  }
  if (blocker) {
    for (const key of designFields) result[key] = skipped(blocker);
    return finish();
  }
  const scenarios = result.scenarios.filter(s => s.status === "passed" || s.status === "negative");
  if ((score || stage === "sensitivity") && !reason) {
    phase("sensitivity");
    result.sensitivity = assessSensitivity(ir, scenarios, strong ? {budget:Number.MAX_SAFE_INTEGER} : {});
    if (score) {
      phase("mutations");
      result.mutations = assessMutations(ir, scenarios, opts.mutations);
    }
    for (const section of score ? [result.sensitivity, result.mutations] : [result.sensitivity]) {
      if (section.status === "not-evaluated") {
        section.reason = !section.total ? "no-applicable-rules" : section.truncated ? "budget" : "no-observations";
      }
    }
  }
  const add = (name, section) => {
    result[name] = section;
    append(section.diagnostics ?? []);
  };
  if (withBoundaries) {
    phase("boundaries");
    add("boundaries", analyzeBoundaries(ir, scenarios, {strong}));
  }
  if (discover) {
    phase("termination");
    const data = exploreBehavior(ir, {boundaries:result.boundaries, scenarios, strong, stage,
      depth:opts.depth, budget:opts.explorationBudget}, () => phase("exploration"));
    append(data.diagnostics);
    for (const key of discoveryStages) if (wants(key)) result[key] = data[key];
  }
  if (wants("impact")) {
    phase("impact");
    add("impact", analyzeImpact(ir, {targets, graphs, scenarios}));
  }
  if (wants("complexity")) {
    phase("complexity");
    add("complexity", analyzeComplexity(ir, {graphs}));
  }
  if (wants("minimize")) {
    if (!reason) phase("minimize");
    add("minimize", reason ? skipped(reason) : minimizeScenarios(ir, scenarios, {
      strong, boundaries:result.boundaries, mutations:result.mutations, sensitivity:result.sensitivity,
    }));
  }
  phase("quality");
  qualityChecks(result, opts);
  result.ok = !failed(diagnostics);
  finish();
  if (prepare && result.ok) {
    phase("cache");
    await cache.writePrepared(prepare, {root, entries, fingerprint, ir, analysis, requestTemporary, beforeCommit});
    result.cache = {status:"created", file:prepare};
  }
  return result;
}
