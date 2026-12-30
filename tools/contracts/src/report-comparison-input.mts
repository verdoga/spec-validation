import type { Diagnostic } from "./model.mjs";
import type { ComparisonIndex } from "./report-comparison-index.mjs";
import { analysisStages } from "./stages.mjs";
import type { ValidationReport } from "./validation-report.mjs";

const maxRows = 500_000;
const maxText = 134_217_728;
const stageNames = new Set<string>([...analysisStages.map(({id}) => id), "clear-cache"]);
type RecordData = Record<string, unknown>;

type Scenario = ValidationReport["scenarios"][number];
type CallStep = "call" | "result" | "snapshot-initial" | "snapshot-final";
export interface ScenarioStep { alias: string; action: CallStep }
export type ComparedScenario = Pick<Scenario, "id" | "name" | "source" | "status"> & {
  steps?: Map<string, ScenarioStep | null>;
  calls?: Map<string, {operation: string; actions: Set<CallStep>} | null>;
  operations?: Set<string>;
  rules?: Set<string>;
  rejection?: Pick<NonNullable<Scenario["rejection"]>, "alias" | "operation" | "code">;
};

export function stepPosition({file, line, column}: NonNullable<Diagnostic["source"]>) {
  return JSON.stringify([file, line, column]);
}

export interface SavedReport {
  report: Pick<ValidationReport, "strong" | "stage" | "diagnostics" | "entries" | "features" | "skipped" | "skipReasons" |
    "limits" | "requestedFocus"> & {
      scenarios: ComparedScenario[];
      focus?: Pick<NonNullable<ValidationReport["focus"]>, "scope" | "selectedRules">;
      formalization?: Pick<NonNullable<ValidationReport["formalization"]>, "required">;
    };
  checks: Map<string, string>;
  checkReasons?: Map<string, string>;
  index?: ComparisonIndex;
}

/** Проверяем только читаемые части полного отчёта. Графы и трассы могут быть очень большими. */
export function savedReport(value: unknown, label: string): SavedReport {
  let remainingText = maxText;
  let remainingRows = 4 * maxRows;
  function invalid(field: string): never { throw new TypeError(`${label} — неверное поле ${field}`); }
  function object(input: unknown, field: string): RecordData {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(input))) return invalid(field);
    return input as RecordData;
  }
  function own(object: object, key: string | number): unknown {
    const item = Object.getOwnPropertyDescriptor(object, key);
    if (item && !Object.hasOwn(item, "value")) invalid(String(key));
    return item?.value;
  }
  function string(input: unknown, field: string, empty = false): string {
    if (typeof input !== "string" || !empty && !input.length || (remainingText -= input.length) < 0) {
      return invalid(field);
    }
    return input;
  }
  function optionalString(input: unknown, field: string) {
    return input === undefined ? undefined : string(input, field, true);
  }
  function bool(input: unknown, field: string): boolean {
    return typeof input === "boolean" ? input : invalid(field);
  }
  function integer(input: unknown, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
    return typeof input === "number" && Number.isSafeInteger(input) && input >= min && input <= max ? input : invalid(field);
  }
  function array(input: unknown, field: string): unknown[] {
    if (!Array.isArray(input) || input.length > maxRows || (remainingRows -= input.length) < 0) return invalid(field);
    return input;
  }
  function each(input: unknown, field: string, visit: (item: unknown, index: number) => void) {
    const values = array(input, field);
    for (let i = 0; i < values.length; i++) visit(own(values, i), i);
  }
  function unique(input: unknown, field: string, read: (item: unknown) => string) {
    const used = new Set<string>();
    each(input, field, item => {
      const key = read(item);
      if (used.has(key)) invalid(field);
      used.add(key);
    });
  }
  function list(input: unknown, field: string) {
    each(input, field, item => { string(item, field); });
  }
  function place(input: unknown, field: string, columnRequired = false) {
    const row = object(input, field);
    string(own(row, "file"), field + ".file");
    integer(own(row, "line"), field + ".line", 1);
    const column = own(row, "column");
    if (columnRequired || column !== undefined) integer(column, field + ".column", 1);
  }
  function namedFields(row: RecordData, fields: readonly string[]) {
    for (const name of fields) optionalString(own(row, name), name);
  }
  function status(input: unknown, field: string, states = ["evaluated", "partial", "not-evaluated"]): string {
    const row = object(input, field);
    const state = string(own(row, "status"), field + ".status");
    if (!states.includes(state)) return invalid(field + ".status");
    optionalString(own(row, "reason"), field + ".reason");
    return state;
  }

  let root = object(value, "report");
  const wrapper = own(root, "results");
  if (wrapper !== undefined) {
    bool(own(root, "ok"), "ok");
    let contract: RecordData | undefined;
    each(wrapper, "results", input => {
      const item = object(input, "results[]");
      if (string(own(item, "id"), "results[].id") !== "contracts") return;
      if (contract) invalid("results (несколько результатов contracts)");
      contract = item;
    });
    if (!contract) invalid("results (нет результата contracts)");
    const item = contract!;
    const nested = own(item, "report");
    if (nested === undefined && own(item, "code") === "TIMEOUT" && own(item, "ok") === false) {
      const phase = optionalString(own(item, "activePhase"), "activePhase") ?? optionalString(own(item, "phase"), "phase");
      const message = string(own(item, "message"), "message");
      const diagnostics: Diagnostic[] = [{code:"TIMEOUT", severity:"error", message, ...(phase && {phase})}];
      return {report:{strong:false, stage:"all", diagnostics, entries:[], features:[], scenarios:[]}, checks:new Map()};
    }
    root = object(nested, "results.contracts.report");
    if (bool(own(item, "ok"), "results.contracts.ok") !== own(root, "ok")) invalid("results.contracts.ok");
  }
  bool(own(root, "ok"), "ok");
  bool(own(root, "strong"), "strong");
  const stage = string(own(root, "stage"), "stage");
  if (!stageNames.has(stage)) invalid("stage");
  object(own(root, "metrics"), "metrics");
  for (const key of ["entries", "features", "skipped"]) {
    const input = own(root, key);
    if (key !== "skipped" || input !== undefined) unique(input, key, item => string(item, key));
  }
  const skipReasons = own(root, "skipReasons");
  if (skipReasons !== undefined) {
    const reasons = object(skipReasons, "skipReasons");
    for (const name of Object.keys(reasons)) string(own(reasons, name), "skipReasons." + name);
  }
  const diagnosticRows = array(own(root, "diagnostics"), "diagnostics");
  for (let i = 0; i < diagnosticRows.length; i++) {
    const row = object(own(diagnosticRows, i), "diagnostics[]");
    string(own(row, "code"), "diagnostics[].code");
    string(own(row, "message"), "diagnostics[].message", true);
    const severity = own(row, "severity");
    if (severity !== "warning" && severity !== "error") invalid("diagnostics[].severity");
    namedFields(row, ["owner", "operation", "rule", "otherRule", "scenario", "protocol", "state", "path", "phase", "reason"]);
    const rules = own(row, "rules"), unchecked = own(row, "uncheckedPaths");
    if (rules !== undefined) list(rules, "diagnostics[].rules");
    if (unchecked !== undefined) array(unchecked, "diagnostics[].uncheckedPaths");
    const source = own(row, "source"), origin = own(row, "conditionOrigin"), path = own(row, "conditionPath");
    if (source !== undefined) place(source, "diagnostics[].source");
    if (origin !== undefined) {
      const condition = object(origin, "conditionOrigin");
      string(own(condition, "expressionPath"), "conditionOrigin.expressionPath");
      place(own(condition, "definition"), "conditionOrigin.definition", true);
      place(own(condition, "use"), "conditionOrigin.use", true);
      each(own(condition, "references"), "conditionOrigin.references", ref => place(ref, "conditionOrigin.references[]", true));
    }
    if (path !== undefined) {
      const condition = object(path, "conditionPath");
      string(own(condition, "path"), "conditionPath.path");
      string(own(condition, "selector"), "conditionPath.selector");
      optionalString(own(condition, "context"), "conditionPath.context");
    }
    const limit = own(row, "conditionLimit"), overlap = own(row, "transitionOverlap");
    if (own(row, "code") === "feasibility.impossible" && own(row, "operation") !== undefined) {
      string(own(row, "value"), "diagnostics[].value");
    }
    if (limit !== undefined) {
      const details = object(limit, "conditionLimit");
      string(own(details, "path"), "conditionLimit.path");
      string(own(details, "kind"), "conditionLimit.kind");
    }
    if (overlap !== undefined) status(overlap, "transitionOverlap", ["confirmed", "unknown"]);
  }
  const scenarioIds = new Set<string>();
  const scenarios: SavedReport["report"]["scenarios"] = [];
  each(own(root, "scenarios"), "scenarios", input => {
    const row = object(input, "scenarios[]"), id = string(own(row, "id"), "scenarios[].id");
    if (scenarioIds.has(id)) invalid("scenarios[].id");
    scenarioIds.add(id);
    optionalString(own(row, "name"), "scenarios[].name");
    const source = own(row, "source");
    if (source !== undefined) place(source, "scenarios[].source", true);
    if (own(row, "status") !== undefined) status(row, "scenarios[]", ["parsed", "passed", "negative", "invalid", "unknown"]);
    const {name, status:state} = row as unknown as Scenario;
    const saved: ComparedScenario = {id, name, source:source as Scenario["source"], status:state};
    const steps: {alias: string; action: CallStep; position?: string}[] = [];
    each(own(row, "steps"), "scenarios[].steps", input => {
      const step = object(input, "scenarios[].steps[]"), action = own(step, "action");
      if (action !== "call" && action !== "result" && action !== "snapshot") return;
      const kind = action === "snapshot" ? own(step, "initial") ? "snapshot-initial" : "snapshot-final" : action;
      const position = own(step, "source"), alias = string(own(step, "alias"), "scenarios[].steps[].alias");
      if (action === "call") {
        saved.calls ??= new Map();
        const operation = string(own(step, "op"), "scenarios[].steps[].op");
        saved.calls.set(alias, saved.calls.has(alias) ? null : {operation, actions:new Set()});
      }
      if (position !== undefined) place(position, "scenarios[].steps[].source", true);
      steps.push({alias, action:kind, position:position === undefined ? undefined :
        stepPosition(position as NonNullable<Diagnostic["source"]>)});
    });
    // Начальный снимок в Gherkin предшествует объявлению вызова с тем же псевдонимом.
    for (const {alias, action, position} of steps) {
      const call = saved.calls?.get(alias);
      if (!call) continue;
      if (call.actions.has(action)) saved.calls!.set(alias, null);
      else call.actions.add(action);
      if (position !== undefined) {
        saved.steps ??= new Map();
        saved.steps.set(position, saved.steps.has(position) ? null : {alias, action});
      }
    }
    const hits = own(row, "hits");
    if (hits !== undefined) {
      const data = object(hits, "scenarios[].hits");
      saved.operations = new Set();
      saved.rules = new Set();
      for (const metric of ["operations", "conditions", "calls", "transitions", "flows"]) {
        const targets = metric === "operations" ? saved.operations : saved.rules;
        const ids = own(data, metric);
        if (ids !== undefined) each(ids, `scenarios[].hits.${metric}`, input => { targets.add(string(input, metric)); });
      }
    }
    const rejected = own(row, "rejection");
    if (rejected !== undefined) {
      const data = object(rejected, "scenarios[].rejection");
      saved.rejection = {operation:string(own(data, "operation"), "rejection.operation"), code:string(own(data, "code"), "rejection.code"),
        alias:string(own(data, "alias"), "rejection.alias")};
    }
    scenarios.push(saved);
  });

  const focus = own(root, "focus"), requestedFocus = own(root, "requestedFocus");
  if (requestedFocus !== undefined) namedFields(object(requestedFocus, "requestedFocus"), ["operation", "state", "outcome", "rule"]);
  if (focus !== undefined) {
    const row = object(focus, "focus"), scope = object(own(row, "scope"), "focus.scope");
    if (own(row, "partial") !== true) invalid("focus.partial");
    const kind = string(own(scope, "kind"), "focus.scope.kind");
    if (!["operation", "state", "outcome", "rule"].includes(kind)) invalid("focus.scope.kind");
    namedFields(scope, ["operation", "state", "outcome", "rule", "protocol"]);
    list(own(row, "selectedRules"), "focus.selectedRules");
    list(own(row, "dependencyErrors"), "focus.dependencyErrors");
  }
  const limits = own(root, "limits");
  if (limits !== undefined) {
    const row = object(limits, "limits");
    for (const key of ["condition-nodes", "condition-depth", "condition-work", "outcome-work"]) integer(own(row, key), key, 1);
  }

  const checks = new Map<string, string>();
  const checkReasons = new Map<string, string>();
  for (const name of ["coverage", "sensitivity", "mutations", "formalization", "completeness", "dataflow", "resources",
    "system", "boundaries", "impact", "complexity", "minimize", "termination", "reachability", "counterexamples", "gherkin",
    "feasibility", "changes"]) {
    const input = own(root, name);
    if (input === undefined && !["coverage", "sensitivity", "mutations"].includes(name)) continue;
    const state = status(input, name, ["evaluated", "partial", "not-evaluated", "failed"]);
    checks.set(name, state);
    if (name === "formalization") bool(own(object(input, name), "required"), "formalization.required");
  }
  const summary = own(root, "summary");
  if (summary !== undefined) {
    const verification = object(own(object(summary, "summary"), "verification"), "summary.verification");
    const items = object(own(verification, "checks"), "summary.verification.checks");
    if (Object.keys(items).length > 100) invalid("summary.verification.checks");
    for (const key of Object.keys(items)) {
      const item = own(items, key), state = status(item, key);
      const reason = own(item as object, "reason");
      if (typeof reason === "string") checkReasons.set(key, reason);
      if (checks.has(key) && checks.get(key) !== state) {
        if (checks.get(key) === "failed" || state !== "evaluated") checks.set(key, state === "evaluated" ? "partial" : state);
      } else checks.set(key, state);
    }
  }

  const index = own(root, "comparisonIndex");
  if (index !== undefined) {
    const row = object(index, "comparisonIndex");
    function hash(input: unknown): string {
      const key = string(input, "comparisonIndex (отпечаток)");
      return /^[A-Za-z0-9_-]{22}$/.test(key) ? key : invalid("comparisonIndex (отпечаток)");
    }
    function tuple(input: unknown, size: number): unknown[] {
      return Array.isArray(input) && input.length === size ? input : invalid("comparisonIndex (запись)");
    }
    if (own(row, "version") !== 1) invalid("comparisonIndex.version");
    unique(own(row, "targets"), "comparisonIndex.targets", hash);
    unique(own(row, "rules"), "comparisonIndex.rules", input => {
      const rule = tuple(input, 4);
      for (const i of [1, 2]) if (own(rule, i) !== null) hash(own(rule, i));
      bool(own(rule, 3), "comparisonIndex.rules (условие)");
      return string(own(rule, 0), "comparisonIndex.rules (идентификатор)");
    });
    const origins = own(row, "diagnosticChecks"), settings = own(row, "settings"), evaluated = own(row, "evaluatedTargets");
    if (origins !== undefined) unique(origins, "comparisonIndex.diagnosticChecks", input => {
      const record = tuple(input, 2);
      string(own(record, 1), "comparisonIndex.diagnosticChecks (проверка)");
      return String(integer(own(record, 0), "comparisonIndex.diagnosticChecks (индекс)", 0, diagnosticRows.length - 1));
    });
    if (settings !== undefined) {
      const settingsRow = object(settings, "comparisonIndex.settings");
      if (Object.keys(settingsRow).length > 100) invalid("comparisonIndex.settings");
      for (const key of Object.keys(settingsRow)) hash(own(settingsRow, key));
    }
    if (evaluated !== undefined) unique(evaluated, "comparisonIndex.evaluatedTargets", input => {
      const record = tuple(input, 2);
      unique(own(record, 1), "comparisonIndex.evaluatedTargets (цели)", id => string(id, "comparisonIndex (цель)"));
      const check = string(own(record, 0), "comparisonIndex.evaluatedTargets (проверка)");
      if (checks.get(check) === "evaluated") checks.set(check, "partial");
      return check;
    });
    const subgoals = own(row, "subgoals");
    if (subgoals !== undefined) {
      const facts = object(subgoals, "comparisonIndex.subgoals");
      const changes = own(facts, "changes"), feasibility = own(facts, "feasibility");
      if (feasibility !== undefined) unique(feasibility, "comparisonIndex.subgoals.feasibility", hash);
      if (changes !== undefined) unique(changes, "comparisonIndex.subgoals.changes", input => {
        const [operation, branches, paths] = [0, 1, 2].map(key => own(tuple(input, 3), key));
        hash(branches);
        unique(paths, "comparisonIndex.subgoals.changes (пути)", hash);
        return hash(operation);
      });
    }
  }
  const {strong, diagnostics, entries, features, skipped, skipReasons:reasons, limits:limitsUsed, focus:chosen,
    requestedFocus:requested, formalization} = root as unknown as ValidationReport;
  // Большие необязательные разделы не удерживаются при загрузке следующего отчёта.
  return {report:{strong, stage, diagnostics, entries, features, skipped, skipReasons:reasons, limits:limitsUsed,
    focus:chosen && {scope:chosen.scope, selectedRules:chosen.selectedRules}, requestedFocus:requested,
    formalization:formalization && {required:formalization.required}, scenarios}, checks, checkReasons,
    index:index as ComparisonIndex | undefined};
}
