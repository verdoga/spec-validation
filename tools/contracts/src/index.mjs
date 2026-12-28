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
export async function runValidation(options = {}) {
  const opts = await input(options);
  const { stage, entries, features, strong, targets } = opts;
  const full = fullStages.includes(stage);
  const wants = key => full || stage === key;
  const score = scoringStages.includes(stage);
  const diagnostics = [], metrics = {}, graphs = {};
  const append = entries => { for (const entry of entries) diagnostics.push(entry); };
  const result = {
    stage, strong, ok: false, diagnostics, metrics, entries, features, scenarios: [],
    coverage: {status: "not-evaluated"}, sensitivity: {status: "not-evaluated"}, mutations: {status: "not-evaluated"},
  };
  if (opts.graphs) result.graphs = {};
  function graph(name, value) {
    graphs[name] = value;
    if (opts.graphs && (!graphStages.includes(stage) || stage === name)) result.graphs[name] = value.export();
  }
  let ir, blocker;
  if (stage !== "gherkin") {
    if (!entries.length) diagnostics.push({severity:"error", code:"MISSING_SPEC", message:"Нет точек входа .tsp"});
    else {
      ir = await compileSpec(opts);
    append(ir.diagnostics);
    }
    if (failed(diagnostics)) blocker = "compile-error";
    else {
      metrics.operations = ir.operations.length;
      metrics.types = ir.types.length;
      metrics.rules = ir.rules.length;
      graph("structural", ir.structural);
      if (!opts.requireFormalization && (stage === "compile" || stage === "structural")) {
        metrics.structural = graphMetrics(ir.structural);
      }
      else {
        const analysis = analyzeSpec(ir);
        append(analysis.diagnostics);
        Object.assign(metrics, analysis.metrics);
        graph("data", analysis.data);
        graph("behavior", analysis.behavior);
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
  if (wants("formalization") || opts.requireFormalization) {
    const report = blocker === "compile-error" ? skipped(blocker) : analyzeFormalization(ir, diagnostics);
    result.formalization = { required: opts.requireFormalization, ...report };
    if (opts.requireFormalization) for (const { id, source, reason } of report.operations?.missing ?? []) {
      diagnostics.push({ severity: "error", code: "formalization.missing", operation: id, source, reason,
        message: id + " — нет проверяемого поведенческого правила или обоснованного исключения" });
    }
  }
  if (blocker && !strong) return result;
  const {sensitivity, mutations, boundaries, ...thresholds} = opts.thresholds;
  const needsTrace = score || features.length > 0;
  let invalid = false;
  if (needsTrace) {
    const run = await runScenarios(blocker ? null : ir, {root:opts.root, features, thresholds: blocker ? {} : thresholds});
    append(run.diagnostics);
    result.scenarios = run.scenarios;
    result.coverage = run.coverage;
    invalid = run.diagnostics.some(d => d.severity === "error" &&
      !["COVERAGE_LOW","COVERAGE_EMPTY","COVERAGE_MISSING"].includes(d.code));
    if (features.length && ir && !blocker) {
      metrics.scenarios = graphMetrics(run.graph);
      graph("scenarios", run.graph);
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
    return result;
  }
  const scenarios = result.scenarios.filter(s => s.status === "passed" || s.status === "negative");
  if ((score || stage === "sensitivity") && !reason) {
    result.sensitivity = assessSensitivity(ir, scenarios, strong ? {budget:Number.MAX_SAFE_INTEGER} : {});
    if (score) result.mutations = assessMutations(ir, scenarios, opts.mutations);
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
  const discover = full || discoveryStages.includes(stage);
  if (wants("boundaries") || stage === "minimize" || (discover && stage !== "termination")) {
    add("boundaries", analyzeBoundaries(ir, scenarios, {strong}));
  }
  if (discover) {
    const data = exploreBehavior(ir, {boundaries:result.boundaries, scenarios, strong, stage,
      depth:opts.depth, budget:opts.explorationBudget});
    append(data.diagnostics);
    for (const key of discoveryStages) if (wants(key)) result[key] = data[key];
  }
  if (wants("impact")) add("impact", analyzeImpact(ir, {targets, graphs, scenarios}));
  if (wants("complexity")) add("complexity", analyzeComplexity(ir, {graphs}));
  if (wants("minimize")) {
    add("minimize", reason ? skipped(reason) : minimizeScenarios(ir, scenarios, {
      strong, boundaries:result.boundaries, mutations:result.mutations, sensitivity:result.sensitivity,
    }));
  }
  qualityChecks(result, opts);
  result.ok = !failed(diagnostics);
  return result;
}
