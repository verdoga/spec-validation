import { createHash } from "node:crypto";
import { conditionDag } from "./condition-dag.mjs";
import { metrics as coverageMetrics } from "./coverage.mjs";
import { comparisonSubgoals, type ComparisonSubgoals } from "./report-comparison-subgoals.mjs";
import type { Diagnostic, Rule, Spec } from "./model.mjs";
import type { ProjectOptions } from "./pipeline-options.mjs";
import type { PartialAnalysisReport } from "./partial-validation.mjs";
import { predicatePosition } from "./rule-predicate.mjs";
import { timingPolicy } from "./timing.mjs";
import type { ValidationReport } from "./validation-report.mjs";

export interface ComparisonContext {
  diagnosticChecks?: ReadonlyMap<Diagnostic, string>;
  settings?: Pick<ProjectOptions, "targets" | "depth" | "explorationBudget" | "specOnly" | "thresholds" | "mutations">;
  /** Только фактически проверенные цели локального этапа. Ключи — имена этапов. */
  evaluatedTargets?: ReadonlyMap<string, ReadonlySet<string>>;
}

export type IndexedRule = [id: string, anchor: string | null, content: string | null, hasCondition: boolean];

export interface ComparisonIndex {
  version: 1;
  /** Имена целей храним как отпечатки, чтобы не повторять длинные имена специализаций. */
  targets: string[];
  rules: IndexedRule[];
  /** Заполняется, когда одно имя диагностики используется разными фазами. */
  diagnosticChecks?: [diagnosticIndex: number, check: string][];
  settings?: Record<string, string>;
  evaluatedTargets?: [check: string, targets: string[]][];
  subgoals?: ComparisonSubgoals;
}

/** Ограничиваем даже развернутый размер вложенных объектов с общими ссылками. */
export function comparisonHash(value: unknown, maxNodes = 100_000, maxText = 16_777_216): string | undefined {
  return hashValue(value, maxNodes, maxText);
}

// Отпечаток каждого контейнера зависит от содержимого, даже если та же форма
// в другой модели разбита на несколько одинаковых контейнеров.
function hashConditionDag(root: object): string {
  const expressions = new WeakMap<object, string>(), literals = new WeakMap<object, string>();
  function digest(node: object, literal: boolean): string {
    const cache = literal ? literals : expressions;
    const previous = cache.get(node);
    if (previous !== undefined) return previous;
    function child(value: unknown, raw: boolean): unknown {
      if (value !== null && typeof value === "object") return [digest(value, raw)];
      return Object.is(value, -0) ? [] : value;
    }
    let content: unknown;
    if (Array.isArray(node)) {
      const values: unknown[] = [];
      for (let i = 0; i < node.length; i++) values.push(Object.hasOwn(node, i) ? child(node[i], literal) : [null]);
      content = [0, values];
    } else {
      const keys = Object.keys(node);
      if (!literal) keys.sort();
      const raw = literal || keys.length === 1 && keys[0] === "literal";
      content = [1, keys.map(key => [key, child((node as Record<string, unknown>)[key], raw)])];
    }
    const hash = createHash("sha256").update(JSON.stringify(content)).digest("base64url");
    cache.set(node, hash);
    return hash;
  }
  return digest(root, false);
}

function hashValue(value: unknown, maxNodes = 100_000, maxText = 16_777_216,
    mode: "classic" | "check-dag" | "compact" = "classic"): string | undefined {
  const active = new Set<object>();
  const chunks: string[] = [];
  function write(chunk: string) {
    maxText -= chunk.length;
    if (maxText < 0) return false;
    chunks.push(chunk);
    return true;
  }
  function append(item: unknown, depth: number): boolean {
    if (--maxNodes < 0 || depth > 256) return false;
    if (item === null || item === undefined) return write("null");
    if (typeof item === "string") return item.length <= maxText && write(JSON.stringify(item));
    if (typeof item === "boolean" || typeof item === "number" && Number.isFinite(item)) return write(String(item));
    if (typeof item !== "object" || active.has(item)) return false;
    const dag = mode === "classic" ? undefined : conditionDag(item);
    if (dag) {
      if (mode === "compact") return write("!dag:" + hashConditionDag(item));
      if (dag.expandedNodes > maxNodes + 1 || dag.expandedText > maxText) return false;
    }
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (!array && prototype !== Object.prototype && prototype !== null || array && item.length > maxNodes) return false;
    const keys = array ? undefined : Object.keys(item);
    if (keys && keys.length > maxNodes) return false;
    active.add(item);
    if (!write(array ? "[" : "{")) return false;
    if (array) {
      for (let i = 0; i < item.length; i++) {
        const field = Object.getOwnPropertyDescriptor(item, i);
        if (!field || !Object.hasOwn(field, "value") || !append(field.value, depth + 1) || !write(",")) return false;
      }
    } else {
      for (const key of keys!.sort()) {
        const field = Object.getOwnPropertyDescriptor(item, key)!;
        if (!Object.hasOwn(field, "value")) return false;
        if (field.value === undefined) continue;
        if (key.length > maxText || !write(JSON.stringify(key)) || !write(":") ||
            !append(field.value, depth + 1) || !write(",")) return false;
      }
    }
    active.delete(item);
    return write(array ? "]" : "}");
  }
  if (!append(value, 0)) return;
  return createHash("sha256").update(chunks.join("")).digest().subarray(0, 16).toString("base64url");
}

export function stableName(name: string) {
  // Анонимный тип включает координаты исходного узла даже внутри специализации.
  return !!name && !/anonymous:[^\s<>]+:\d+:\d+/.test(name);
}

function indexRule(rule: Rule): IndexedRule {
  const {id, owner, kind, args, source, subject} = rule;
  const position = timingPolicy(kind) ? [0] as const : predicatePosition(kind, args);
  const [i, member] = position ?? [];
  const option: unknown = i === undefined ? undefined : args[i];
  const container = option && typeof option === "object" && !Array.isArray(option)
    ? option as Record<string, unknown> : undefined;
  const condition = member === undefined ? option : container?.[member];
  const hasCondition = condition !== undefined;
  const compact = args.some(value => conditionDag(value) !== undefined) ||
    member === "when" && container && Object.hasOwn(container, member) && conditionDag(condition) !== undefined;
  const hash = compact ? (value: unknown) => hashValue(value, undefined, undefined, "check-dag") ??
    hashValue(value, undefined, undefined, "compact") : comparisonHash;
  let anchor: string | undefined;
  if (stableName(owner) && source.file) {
    // Остальные аргументы отличают, например, одно и то же условие
    // для разных исходов перехода или разных мест вызова.
    const scaffold = args.map((value: unknown, index) => {
      if (index !== i) return value;
      if (member === undefined) return null;
      if (!container) return value;
      return Object.fromEntries(Object.entries(container).filter(([key]) => key !== member));
    });
    const identity = [owner, kind, source.file, subject, position, scaffold];
    anchor = hash(identity);
  }
  return [id, anchor ?? null, anchor === undefined ? null : hash(args) ?? null, hasCondition];
}

function settingsByCheck(settings: ComparisonContext["settings"], strong: boolean): Record<string, string> | undefined {
  if (!settings) return;
  const {specOnly, targets, depth, explorationBudget, thresholds, mutations} = settings;
  const impacts = targets?.slice().sort();
  const exploration = [depth, explorationBudget, !!specOnly];
  const result: Record<string, string> = {};
  const scores = Object.fromEntries(coverageMetrics.map(key => [key, thresholds[key] ?? (strong ? 100 : undefined)]));
  for (const [check, value] of Object.entries({
    gherkin: !!specOnly, scenarios: !!specOnly, coverage: [!!specOnly, scores],
    sensitivity: [!!specOnly, thresholds.sensitivity ?? (strong ? 100 : undefined)],
    mutations: [!!specOnly, thresholds.mutations ?? (strong ? 100 : undefined),
      mutations.budget, mutations.kinds?.slice().sort()], boundaries: thresholds.boundaries,
    impact: impacts, termination: exploration, reachability: exploration, counterexamples: exploration,
    minimize: [!!specOnly, mutations.budget, mutations.kinds?.slice().sort()],
  })) {
    const hash = comparisonHash(value);
    if (hash !== undefined) result[check] = hash;
  }
  return result;
}

export function diagnosticCheck(diagnostic: Diagnostic): string | undefined {
  const {code, scenario, source, rule, owner, operation, protocol} = diagnostic;
  if (code === "TIMEOUT") return;
  if (code.startsWith("feasibility.")) return "feasibility";
  if (code.startsWith("changes.")) return "changes";
  if (code.startsWith("formalization.")) return code === "formalization.missing" ? "formalization" : "compile";
  if (code.startsWith("impact.")) return "impact";
  if (/^(?:resource[.]|RESOURCE_)/.test(code)) return "resources";
  if (/^system[.]/.test(code)) return "system";
  if (/^DATAFLOW_/.test(code)) return "dataflow";
  if (/^BOUNDAR(?:Y|IES)_/.test(code)) return "boundaries";
  if (/^COVERAGE_/.test(code)) return "coverage";
  if (/^SENSITIVITY_/.test(code)) return "sensitivity";
  if (/^MUTATIONS_/.test(code)) return "mutations";
  if (/^termination[.]/.test(code)) return "termination";
  if (/^reachability[.]/.test(code)) return "reachability";
  if (/^counterexample[.]/.test(code)) return "counterexamples";
  if (/^minimize[.]/.test(code)) return "minimize";
  if (/^(?:GHERKIN_|FEATURE_FILE$)/.test(code)) return "gherkin";
  if (scenario) return "scenarios";
  if (source?.file.endsWith(".feature")) return "gherkin";
  if (rule || owner || operation || protocol || code.startsWith("condition.")) return "check";
  if (source?.file.endsWith(".tsp") || code === "MISSING_SPEC") return "compile";
}

/** Статус завершённого анализа проекции относится только к её проверенным целям. */
export function comparisonTargets(report: ValidationReport): ComparisonContext["evaluatedTargets"] {
  const partial = report.partialAnalysis;
  if (!partial) return;
  const evaluated = new Map<string, ReadonlySet<string>>();
  const absent = new Set<string>();
  const scenarios = new Set(report.scenarios.filter(item => item.status === "passed" || item.status === "negative").map(item => item.id));

  function collect(scope: PartialAnalysisReport, sections: readonly string[]) {
    if (!sections.length) return;
    const targets = new Set([...scope.operations, ...scope.protocols, ...scope.rules]);
    let traceTargets: ReadonlySet<string> | undefined;
    for (const key of sections) {
      evaluated.set(key, absent);
      if (scope.status !== "partial" || scope.scope !== "local") continue;
      if (key === "scenarios") {
        evaluated.set(key, scenarios);
        continue;
      }
      const section = key === "coverage" ? partial?.coverage : report[key as keyof ValidationReport];
      if (!section || typeof section !== "object" || !("status" in section) || section.status !== "evaluated" ||
          "truncated" in section && section.truncated || "gapSearchLimited" in section && section.gapSearchLimited) continue;
      if (key === "impact" && report.impact && "results" in report.impact) {
        evaluated.set(key, new Set(report.impact.results.map(item => item.target)));
      } else if (key === "system" && report.system && "scenarios" in report.system) {
        evaluated.set(key, new Set(report.system.scenarios.map(item => item.id)));
      } else if (key === "resources" || key === "dataflow") {
        traceTargets ??= new Set([...targets, ...scenarios]);
        evaluated.set(key, traceTargets);
      } else if (key === "changes" && report.changes && "diagnostics" in report.changes) {
        if (!report.changes.diagnostics.some(item => item.code === "changes.diagnostics-limit" || item.code === "changes.unknown-fields")) {
          evaluated.set(key, targets);
        }
      } else if (key === "feasibility" && report.feasibility && "diagnostics" in report.feasibility) {
        if (!report.feasibility.diagnostics.some(item => item.code === "feasibility.impossible" && !item.operation)) {
          evaluated.set(key, targets);
        }
      } else if (["boundaries", "termination", "reachability", "counterexamples"].includes(key)) {
        evaluated.set(key, targets);
      }
    }
  }
  collect(partial, partial.sections);
  if (partial.local && partial.localSections) collect(partial.local, partial.localSections);
  return evaluated;
}

export function createComparisonIndex(ir: Spec | undefined, report: ValidationReport,
    context: ComparisonContext = {}): ComparisonIndex {
  const targets = new Set<string>();
  const partialRules = report.focus ? new Set([...report.focus.selectedRules, ...report.focus.dependencies.rules])
    : report.requestedFocus ? new Set<string>() : undefined;
  const partialTargets = partialRules ? new Set<string>() : undefined;
  if (partialTargets && report.focus) {
    for (const id of [...report.focus.dependencies.operations, ...report.focus.dependencies.protocols,
      report.focus.scope.operation, report.focus.scope.protocol, report.focus.scope.state]) if (id) partialTargets.add(id);
  }
  if (partialTargets) for (const item of report.diagnostics) {
    for (const id of [item.owner, item.operation, item.protocol, item.state]) if (id) partialTargets.add(id);
    for (const id of [item.rule, item.otherRule, ...(item.rules ?? [])]) if (id) partialRules!.add(id);
  }
  function add(name: string) {
    if (partialTargets && !partialTargets.has(name)) return;
    const hash = stableName(name) && comparisonHash(name);
    if (hash) targets.add(hash);
  }
  const rules: IndexedRule[] = [];
  if (ir && !ir.diagnostics.some(item => item.severity === "error")) {
    for (const rule of ir.rules) {
      if (partialRules && !partialRules.has(rule.id)) continue;
      partialTargets?.add(rule.owner);
      rules.push(indexRule(rule));
    }
    for (const {id} of ir.operations) add(id);
    for (const {id, members, properties} of ir.types) {
      add(id);
      for (const member of members ?? []) add(member);
      for (const {name} of properties ?? []) add(id + "." + name);
    }
  }
  const diagnosticChecks: NonNullable<ComparisonIndex["diagnosticChecks"]> = [];
  if (context.diagnosticChecks) for (const [index, diagnostic] of report.diagnostics.entries()) {
    const actual = context.diagnosticChecks.get(diagnostic);
    if (actual && actual !== diagnosticCheck(diagnostic)) diagnosticChecks.push([index, actual]);
  }
  const snapshots = new Map<string, string | null>();
  if (report.changes && "mode" in report.changes && ir) for (const rule of ir.rules) {
    if (rule.kind !== "snapshot") continue;
    const [type, scope] = rule.args;
    const key = typeof type === "string" && stableName(type) &&
      (scope === undefined || typeof scope === "string" && stableName(scope)) ? comparisonHash([type, scope]) : undefined;
    snapshots.set(rule.owner, snapshots.has(rule.owner) ? null : key ?? null);
  }
  const subgoals = comparisonSubgoals(report, comparisonHash, snapshots);
  return {version:1, targets:[...targets], rules,
    ...(diagnosticChecks.length && {diagnosticChecks}), settings:settingsByCheck(context.settings, report.strong),
    ...(subgoals && {subgoals}),
    ...(context.evaluatedTargets?.size && {evaluatedTargets:[...context.evaluatedTargets].map(([check, values]) =>
      [check, [...values]])})};
}
