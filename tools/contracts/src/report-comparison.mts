import { groupConditionDiagnostics } from "./diagnostic-groups.mjs";
import type { Diagnostic, SourceLocation } from "./model.mjs";
import { comparisonHash, diagnosticCheck, stableName, type IndexedRule } from "./report-comparison-index.mjs";
import { savedReport, stepPosition, type ComparedScenario, type SavedReport, type ScenarioStep } from "./report-comparison-input.mjs";
import type { SkipName } from "./skip-plan.mjs";

export { createComparisonIndex, type ComparisonContext, type ComparisonIndex } from "./report-comparison-index.mjs";

export type ComparisonReason = "legacy-report" | "identity-unavailable" | "identity-ambiguous" | "target-missing" |
  "check-not-evaluated" | "scope-changed" | "timeout" | "analysis-incomplete" | "target-blocked" | "not-previously-checked";

export interface ComparisonApplication { before?: number; after?: number; reason?: ComparisonReason }
type Status = "retained" | "introduced" | "resolved" | "notRechecked" | "ambiguous";

export interface ComparisonGroup {
  code: string;
  beforeDefinition?: SourceLocation;
  afterDefinition?: SourceLocation;
  counts: Record<Status, number>;
  applications: ComparisonApplication[];
}

/** Индексы before и after относятся к массивам diagnostics исходных отчётов. */
export interface ReportComparison extends Record<Status, ComparisonApplication[]> {
  groups: ComparisonGroup[];
  resolvedGroups: number;
  limitations: ("legacy-report")[];
}

interface RuleMatch { key: string; counterpart?: IndexedRule }
type RuleMatches = Map<string, RuleMatch | "ambiguous">;

function matchRules(before: IndexedRule[], after: IndexedRule[]): [RuleMatches, RuleMatches] {
  const left: RuleMatches = new Map(), right: RuleMatches = new Map();
  const old = Map.groupBy(before.filter(rule => rule[1] !== null), rule => rule[1]!);
  const current = Map.groupBy(after.filter(rule => rule[1] !== null), rule => rule[1]!);
  const anchors = new Set([...old.keys(), ...current.keys()]);
  for (const anchor of anchors) {
    const a = old.get(anchor) ?? [], b = current.get(anchor) ?? [];
    if (a.length === 1 && b.length === 1 && a[0][2] !== null && b[0][2] !== null) {
      left.set(a[0][0], {key:anchor, counterpart:b[0]});
      right.set(b[0][0], {key:anchor, counterpart:a[0]});
      continue;
    }
    const signaturesA = Map.groupBy(a, rule => rule[2]), signaturesB = Map.groupBy(b, rule => rule[2]);
    function complete(own: typeof signaturesA, other: typeof signaturesA) {
      for (const [content, entries] of own) if (content === null || entries.length !== 1 || other.get(content)?.length !== 1) return false;
      return true;
    }
    function assign(own: IndexedRule[], signatures: typeof signaturesA, other: typeof signaturesA,
        output: RuleMatches) {
      const allMatched = complete(other, signatures);
      for (const [id, , content] of own) {
        const match = other.get(content);
        if (content === null) continue;
        if (signatures.get(content)?.length === 1 && (match?.length === 1 || allMatched)) {
          output.set(id, {key:anchor + content, ...(match && {counterpart:match[0]})});
        } else output.set(id, "ambiguous");
      }
    }
    assign(a, signaturesA, signaturesB, left);
    assign(b, signaturesB, signaturesA, right);
  }
  return [left, right];
}

function legacyRule(id: string, owner?: string) {
  const start = owner && id.startsWith(owner + "@") ? owner.length : -1;
  if (start !== -1) {
    const end = id.slice(start + 1).match(/^([^:]+):(.+):[1-9]\d*:[1-9]\d*$/);
    if (end && stableName(owner!)) return comparisonHash([owner, end[1], end[2]]);
  } else {
    const parts = id.match(/^(.+?)@([^@:]+):(.+):[1-9]\d*:[1-9]\d*$/);
    if (parts && stableName(parts[1])) return comparisonHash(parts.slice(1));
  }
}

function diagnosticRules({rule, otherRule, rules}: Diagnostic) {
  const ids = new Set(rules);
  if (rule) ids.add(rule);
  if (otherRule) ids.add(otherRule);
  return ids;
}

function diagnosticTargets({owner, operation, protocol, state}: Diagnostic) {
  const targets = new Set<string>();
  for (const id of [owner, operation, protocol, state]) if (id) targets.add(id);
  return targets;
}

function scenarioMatches({report}: SavedReport) {
  const matches = new Map<string, string | "ambiguous">();
  const byKey = new Map<string, ComparedScenario[]>(), byId = new Map<string, ComparedScenario>();
  for (const scenario of report.scenarios) {
    byId.set(scenario.id, scenario);
    if (!scenario.source || !scenario.name) continue;
    const key = comparisonHash([scenario.source.file, scenario.name]);
    if (!key) continue;
    let rows = byKey.get(key);
    if (!rows) byKey.set(key, rows = []);
    rows.push(scenario);
  }
  for (const [key, rows] of byKey) for (const {id} of rows) matches.set(id, rows.length === 1 ? key : "ambiguous");
  return {matches, byKey, byId};
}

interface Row {
  diagnostic: Diagnostic;
  index: number;
  check?: string;
  rules: Set<string>;
  targets: Set<string>;
  scenario?: string;
  scenarioOperation?: string;
  scenarioStep?: ScenarioStep & {operation:string};
  expression?: string;
  key?: string;
  ambiguous?: boolean;
}

function rows(saved: SavedReport, ruleMatches: RuleMatches, scenarios: ReturnType<typeof scenarioMatches>, legacy: boolean) {
  const origins = new Map(saved.index?.diagnosticChecks);
  return saved.report.diagnostics.map((diagnostic, index): Row => {
    const {code, severity, conditionPath, conditionOrigin, conditionLimit, source, owner, operation, scenario, path} = diagnostic;
    const check = origins.get(index) ?? diagnosticCheck(diagnostic);
    const rules = diagnosticRules(diagnostic), targets = diagnosticTargets(diagnostic);
    const scenarioKey = scenario && scenarios.matches.get(scenario);
    const row: Row = {diagnostic, index, check, rules, targets, ...(scenarioKey && {scenario:scenarioKey})};
    if (scenario) {
      const item = scenarios.byId.get(scenario), step = source && item?.steps?.get(stepPosition(source));
      const call = step && item?.calls?.get(step.alias);
      if (step && call) row.scenarioStep = {...step, operation:call.operation};
      row.scenarioOperation = operation ?? row.scenarioStep?.operation;
    }
    const prefix = owner && owner + " — ";
    let message = prefix && diagnostic.message.startsWith(prefix) ? diagnostic.message.slice(prefix.length) : diagnostic.message;
    const expression = conditionOrigin?.expressionPath ?? conditionLimit?.path ?? /^(\$\S*)(?: |$)/.exec(message)?.[1];
    row.expression = expression && expression.length <= 8192 ? expression : undefined;
    if (!check || [...targets].some(id => !stableName(id))) return row;
    const ruleKeys: string[] = [];
    function ruleKey(id: string) {
      if (legacy) return legacyRule(id, owner);
      const rule = ruleMatches.get(id);
      return rule === "ambiguous" ? rule : rule?.key;
    }
    for (const rule of rules) {
      const key = ruleKey(rule);
      if (key === "ambiguous") return {...row, ambiguous:true};
      if (key === undefined) return row;
      ruleKeys.push(key);
    }
    if (scenarioKey === "ambiguous") return {...row, ambiguous:true};
    if (scenario && !scenarioKey || !rules.size && !targets.size && !scenarioKey && !source) return row;
    if (code === "condition.path" && (!conditionPath?.context || conditionPath.context.startsWith("anonymous:"))) return row;
    // Симулятор вставляет известные идентификаторы в текст. Номера и пути
    // вне этих идентификаторов остаются частью диагностической причины.
    if (scenario && scenarioKey) message = message.replaceAll(scenario, () => scenarioKey);
    for (const id of [diagnostic.rule, diagnostic.otherRule, ...[...rules].slice(0, 16)]) {
      const key = id && ruleKey(id);
      if (id && key) message = message.replaceAll(id, () => key);
    }
    const cause = expression && message.startsWith(expression + " ") ? message.slice(expression.length + 1) : message;
    // Фрагмент задаёт позицию внутри правила, а не положение декоратора в файле.
    row.key = comparisonHash([check, severity, code, owner, operation, diagnostic.protocol, diagnostic.state,
      ruleKeys.sort(), diagnostic.rule && ruleKey(diagnostic.rule), diagnostic.otherRule && ruleKey(diagnostic.otherRule),
      scenarioKey, row.scenarioOperation, row.scenarioStep?.alias, row.scenarioStep?.action,
      source?.file, expression, path, conditionPath?.path, conditionPath?.selector, conditionPath?.context,
      conditionLimit?.kind, diagnostic.reason, cause]);
    return row;
  });
}

const usesFeatures = new Set(["gherkin", "scenarios", "coverage", "sensitivity", "mutations", "dataflow", "resources",
  "system", "boundaries", "impact", "reachability", "counterexamples", "minimize"]);
const usesLimits = new Set(["check", "feasibility", "changes", ...usesFeatures].filter(key => key !== "gherkin"));
const blocksChildren = new Set(["condition.arity", "condition.shape", "condition.operator"]);

interface ExpressionScope { blocked?: true; issue?: true; children?: Map<string, ExpressionScope> }
const expressionParts = (path: string) => path.split(/(?=[.\[])/);

function recordExpressionIssue(node: ExpressionScope, path: string, blocksDescendants: boolean) {
  for (const part of expressionParts(path)) {
    if (node.blocked) return;
    const children = node.children ??= new Map();
    let next = children.get(part);
    if (!next) children.set(part, next = {});
    node = next;
  }
  node.issue = true;
  if (blocksDescendants) {
    node.blocked = true;
    delete node.children;
  }
}

function blockedExpression(node: ExpressionScope | undefined, path: string, needsCheckedOperands: boolean) {
  if (!node) return false;
  for (const part of expressionParts(path)) {
    if (node.blocked) return true;
    node = node.children?.get(part);
    if (!node) return false;
  }
  // Проверка сигнатуры оператора выполняется только после успешной проверки его операндов.
  return !!node.blocked || needsCheckedOperands && (!!node.issue || !!node.children?.size);
}

function inspection(saved: SavedReport, rows: Row[]) {
  const {report, index} = saved;
  const blockers = new Map<string, Set<string>>(), incomplete = new Map<string, Set<string>>();
  const unvisited = new Map<string, ExpressionScope>();
  const staticGaps = new Set<string>();
  let staticGapWithoutTarget = false, sawStaticGap = false;
  for (const {check, rules, targets, scenario, expression, diagnostic} of rows) {
    const limited = limitsAnalysis(diagnostic);
    if (!check || !limited && diagnostic.severity !== "error") continue;
    let found = blockers.get(check);
    if (!found) blockers.set(check, found = new Set());
    const localExpression = check === "check" && !!expression?.startsWith("$") && diagnostic.code.startsWith("condition.") &&
      !!diagnostic.rule && diagnostic.severity === "error";
    const blocksDescendants = blocksChildren.has(diagnostic.code);
    if (localExpression) {
      let positions = unvisited.get(diagnostic.rule!);
      if (!positions) unvisited.set(diagnostic.rule!, positions = {});
      recordExpressionIssue(positions, expression!, blocksDescendants);
    }
    if (!localExpression || !blocksDescendants && diagnostic.code !== "condition.type") {
      for (const id of rules.size ? rules : targets) found.add(id);
    }
    if (scenario) found.add(scenario);
    if (!limited) continue;
    let near = incomplete.get(check);
    if (!near) incomplete.set(check, near = new Set());
    for (const id of [...rules, ...targets]) near.add(id);
    if (scenario) near.add(scenario);
    if (check === "check") {
      sawStaticGap = true;
      if (!targets.size) staticGapWithoutTarget = true;
      for (const id of targets) staticGaps.add(id);
    }
  }
  return {
    blockers, incomplete, unvisited, staticGaps, localStaticGaps: sawStaticGap && !staticGapWithoutTarget &&
      ["condition.limit", "transition-limit", "limit", "enumeration-unavailable", "incomplete-input", "unchecked-paths"]
        .includes(saved.checkReasons?.get("check") ?? ""),
    entries: comparisonHash(report.entries.slice().sort()),
    features: comparisonHash(report.features.slice().sort()),
    limits: comparisonHash(report.limits),
    targets: new Set(index?.targets),
    focused: report.focus && new Set(report.focus.selectedRules),
    evaluated: new Map(index?.evaluatedTargets?.map(([check, targets]) => [check, new Set(targets)])),
    feasibility: new Set(index?.subgoals?.feasibility),
    changes: new Map(index?.subgoals?.changes?.map(([op, branches, paths]) => [op, {branches, paths:new Set(paths)}])),
    timedOut: rows.some(({diagnostic}) => diagnostic.code === "TIMEOUT"),
    compileFailed: saved.checks.get("compile") !== "evaluated" || rows.some(row =>
      row.check === "compile" && row.diagnostic.severity === "error"),
  };
}

function limitsAnalysis(diagnostic: Diagnostic) {
  return !!diagnostic.conditionLimit || !!diagnostic.uncheckedPaths?.length || diagnostic.transitionOverlap?.status === "unknown" ||
    diagnostic.reason === "limit" || diagnostic.reason === "incomplete-input" || diagnostic.reason === "output-limit" ||
    diagnostic.code === "changes.unknown-fields" || /(?:[.]limit|_LIMIT)$/.test(diagnostic.code);
}

function sameFocus(before: SavedReport, after: SavedReport, oldRules: RuleMatches, newRules: RuleMatches, legacy: boolean) {
  const a = before.report.focus?.scope ?? before.report.requestedFocus;
  const b = after.report.focus?.scope ?? after.report.requestedFocus;
  if (!a || !b) return !a && !b;
  if (!before.report.focus || !after.report.focus) return false;
  if (a.operation !== b.operation || a.state !== b.state || a.outcome !== b.outcome ||
      before.report.focus.scope.kind !== after.report.focus.scope.kind ||
      before.report.focus.scope.protocol !== after.report.focus.scope.protocol) return false;
  if (!a.rule || !b.rule) return !a.rule && !b.rule;
  if (legacy) return a.rule === b.rule;
  const old = oldRules.get(a.rule), current = newRules.get(b.rule);
  return !!old && old !== "ambiguous" && !!current && current !== "ambiguous" && old.counterpart?.[0] === b.rule;
}

export function compareReports(before: unknown, after: unknown): ReportComparison {
  return compareSavedReports(savedReport(before, "Исходный отчёт"), savedReport(after, "Новый отчёт"));
}

export function compareSavedReports(old: SavedReport, current: SavedReport): ReportComparison {
  const legacy = !old.index || !current.index;
  const [oldRules, newRules] = legacy ? [new Map<string, RuleMatch>(), new Map<string, RuleMatch>()]
    : matchRules(old.index!.rules, current.index!.rules);
  const oldScenarios = scenarioMatches(old), newScenarios = scenarioMatches(current);
  const a = rows(old, oldRules, oldScenarios, legacy), b = rows(current, newRules, newScenarios, legacy);
  const oldState = inspection(old, a), newState = inspection(current, b);
  const scope = sameFocus(old, current, oldRules, newRules, legacy);
  const result: ReportComparison = {retained:[], introduced:[], resolved:[], notRechecked:[], ambiguous:[], groups:[],
    resolvedGroups:0, limitations:legacy ? ["legacy-report"] : []};

  function sameScope(check: string) {
    if (!scope || old.report.strong !== current.report.strong) return false;
    if (check !== "gherkin" && (!oldState.entries || oldState.entries !== newState.entries)) return false;
    if (usesFeatures.has(check) && (!oldState.features || oldState.features !== newState.features)) return false;
    if (usesLimits.has(check) && (!oldState.limits || oldState.limits !== newState.limits)) return false;
    if (old.index?.settings?.[check] !== current.index?.settings?.[check]) return false;
    return check !== "formalization" || old.report.formalization?.required === current.report.formalization?.required;
  }

  function coverage(row: Row, reverse = false): ComparisonReason | undefined {
    const [sourceState, destination, state, ruleMatches, scenarios] = reverse
      ? [newState, old, oldState, newRules, oldScenarios] as const
      : [oldState, current, newState, oldRules, newScenarios] as const;
    const {check, diagnostic, rules, targets, scenario} = row;
    if (state.timedOut) return "timeout";
    if (!check) return "identity-unavailable";
    const status = destination.checks.get(check);
    if (!status || status === "not-evaluated" || destination.report.skipped?.includes(check as SkipName) ||
        destination.report.skipReasons?.[check as SkipName]) return "check-not-evaluated";
    if (legacy) {
      if (!reverse || status !== "evaluated") return "legacy-report";
      return sameScope(check) ? undefined : "scope-changed";
    }
    if (!sameScope(check)) return "scope-changed";
    if (!reverse && limitsAnalysis(diagnostic)) return "analysis-incomplete";
    if (check !== "gherkin" && state.compileFailed) return "target-blocked";

    let specific = false;
    const {operation, path, value} = diagnostic;
    if (diagnostic.code === "changes.unknown") {
      const operationKey = operation && comparisonHash(operation), pathKey = path && comparisonHash(path);
      const compared = operationKey && state.changes.get(operationKey);
      const reported = operationKey && sourceState.changes.get(operationKey);
      if (!compared || !reported || compared.branches !== reported.branches || !pathKey || !compared.paths.has(pathKey)) {
        return "analysis-incomplete";
      }
      specific = true;
    } else if (diagnostic.code === "feasibility.impossible") {
      const key = operation && typeof value === "string" && comparisonHash([operation, value]);
      if (!key || !state.feasibility.has(key)) return "analysis-incomplete";
      specific = true;
    }

    const local = state.evaluated.get(check);
    const staticallyChecked = check === "check" && state.localStaticGaps && targets.size > 0 &&
      [...targets].every(id => !state.staticGaps.has(id));
    const canAdd = reverse && (status === "evaluated" || staticallyChecked) && !local && !scenario && !specific;

    const mapped = new Set<string>();
    for (const id of rules) {
      const rule = ruleMatches.get(id);
      if (!rule || rule === "ambiguous") return "identity-ambiguous";
      if (!rule.counterpart) {
        if (canAdd) continue;
        return "target-missing";
      }
      if (diagnostic.conditionOrigin && !rule.counterpart[3]) return "target-missing";
      if (check === "check" && row.expression &&
          blockedExpression(state.unvisited.get(rule.counterpart[0]), row.expression, diagnostic.code === "condition.type")) {
        return "analysis-incomplete";
      }
      if (state.focused && !state.focused.has(rule.counterpart[0]) && !local?.has(rule.counterpart[0])) return "analysis-incomplete";
      mapped.add(rule.counterpart[0]);
    }
    for (const id of targets) {
      const key = comparisonHash(id);
      if (!canAdd && (!key || !state.targets.has(key))) return "target-missing";
    }
    if (scenario) {
      const candidate = scenarios.byKey.get(scenario);
      if (!candidate) return "target-missing";
      if (candidate.length !== 1) return "identity-ambiguous";
      const {id, status:scenarioStatus, rules:hits, operations, rejection, calls} = candidate[0];
      if (scenarioStatus === "invalid" || scenarioStatus === "unknown" || check === "scenarios" && scenarioStatus === "parsed") return "target-blocked";
      if (check !== "gherkin") {
        const seen = row.scenarioOperation;
        const step = row.scenarioStep, call = step && calls?.get(step.alias);
        if (step && (!call || call.operation !== step.operation || !call.actions.has(step.action)) ||
            !step && check === "scenarios" || scenarioStatus === "negative" && rejection?.alias !== step?.alias) {
          return "analysis-incomplete";
        }
        if (seen && !operations?.has(seen) && rejection?.operation !== seen ||
            mapped.size && ![...mapped].every(rule => hits?.has(rule)) || !seen && !mapped.size ||
            rejection?.code === diagnostic.code) return "analysis-incomplete";
      }
      if (local && !local.has(id)) return "analysis-incomplete";
      mapped.add(id);
      specific = true;
    }
    if (!mapped.size && !targets.size && !(canAdd && rules.size)) return "identity-unavailable";
    const ids = [...mapped, ...targets];
    const locallyChecked = local && (ids.every(id => local.has(id)) ||
      mapped.size > 0 && [...mapped].every(id => local.has(id)) || targets.size > 0 && [...targets].every(id => local.has(id)));
    if (local ? !locallyChecked && !specific : status !== "evaluated" && !specific && !staticallyChecked) return "analysis-incomplete";
    const blockers = (reverse ? state.incomplete : state.blockers).get(check);
    if (blockers && (ids.some(id => blockers.has(id)) || !!scenario && blockers.has(scenario))) {
      return "target-blocked";
    }
  }

  const oldKeys = Map.groupBy(a.filter(row => row.key), row => row.key!);
  const newKeys = Map.groupBy(b.filter(row => row.key), row => row.key!);
  function withoutKey(row: Row, side: "before" | "after") {
    const application = {[side]:row.index};
    if (row.diagnostic.code === "TIMEOUT") result.notRechecked.push({...application, reason:"timeout"});
    else result.ambiguous.push({...application, reason:row.ambiguous ? "identity-ambiguous" : "identity-unavailable"});
  }
  for (const row of a) {
    if (!row.key) { withoutKey(row, "before"); continue; }
    const matches = newKeys.get(row.key);
    if (oldKeys.get(row.key)!.length > 1 || (matches?.length ?? 0) > 1) {
      result.ambiguous.push({before:row.index, reason:"identity-ambiguous"});
    } else if (matches) result.retained.push({before:row.index, after:matches[0].index});
    else {
      const reason = coverage(row);
      if (reason === "identity-unavailable" || reason === "identity-ambiguous") result.ambiguous.push({before:row.index, reason});
      else if (reason) result.notRechecked.push({before:row.index, reason});
      else result.resolved.push({before:row.index});
    }
  }
  for (const row of b) {
    if (!row.key) { withoutKey(row, "after"); continue; }
    const matches = oldKeys.get(row.key);
    if (newKeys.get(row.key)!.length > 1 || (matches?.length ?? 0) > 1) {
      result.ambiguous.push({after:row.index, reason:"identity-ambiguous"});
    } else if (!matches) {
      if (coverage(row, true)) {
        result.notRechecked.push({after:row.index, reason:"not-previously-checked"});
      } else result.introduced.push({after:row.index});
    }
  }
  groupApplications(result, old, current);
  return result;
}

function groupApplications(result: ReportComparison, before: SavedReport, after: SavedReport) {
  const size = before.report.diagnostics.length;
  const parents = Array.from({length:size + after.report.diagnostics.length}, (_, index) => index);
  function root(index: number) {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }
  for (const [offset, saved] of [[0, before], [size, after]] as const) {
    for (const {diagnosticIndices} of groupConditionDiagnostics(saved.report.diagnostics)) {
      const first = offset + diagnosticIndices[0];
      for (const index of diagnosticIndices) parents[offset + index] = first;
    }
  }
  for (const {before, after} of result.retained) parents[root(size + after!)] = root(before!);
  const groups = new Map<number, ComparisonGroup>();
  const statuses = ["retained", "introduced", "resolved", "notRechecked", "ambiguous"] as const;
  for (const status of statuses) for (const application of result[status]) {
    const old = application.before === undefined ? undefined : before.report.diagnostics[application.before];
    const current = application.after === undefined ? undefined : after.report.diagnostics[application.after];
    const key = root(application.before ?? size + application.after!);
    let group = groups.get(key);
    if (!group) {
      group = {code:(old ?? current)!.code, counts:{retained:0, introduced:0, resolved:0, notRechecked:0, ambiguous:0}, applications:[]};
      groups.set(key, group);
    }
    const beforeDefinition = old?.conditionOrigin?.definition;
    const afterDefinition = current?.conditionOrigin?.definition;
    if (beforeDefinition && !group.beforeDefinition) group.beforeDefinition = beforeDefinition;
    if (afterDefinition && !group.afterDefinition) group.afterDefinition = afterDefinition;
    group.counts[status]++;
    group.applications.push(application);
  }
  result.groups = [...groups.values()];
  result.resolvedGroups = result.groups.filter(({counts}) => counts.resolved > 0 &&
    !counts.retained && !counts.notRechecked && !counts.ambiguous && !counts.introduced).length;
}

export function* comparisonLines(result: ReportComparison): Iterable<string> {
  yield `Сохранено сообщений — ${result.retained.length}, новых — ${result.introduced.length}`;
  yield `Исправлено причин — ${result.resolvedGroups}, снято сообщений — ${result.resolved.length}`;
  yield `Не перепроверено — ${result.notRechecked.length}, неоднозначно — ${result.ambiguous.length}`;
  if (result.limitations.length) yield "В одном из отчётов нет индекса модели. Совпадения предварительны, исправления требуют подтверждения.";
  let shown = 0, changes = 0;
  for (const {code, beforeDefinition, afterDefinition, counts} of result.groups) {
    if (!counts.introduced && !counts.resolved && !counts.notRechecked && !counts.ambiguous) continue;
    changes++;
    if (shown >= 8) continue;
    shown++;
    const place = afterDefinition ?? beforeDefinition;
    const location = place ? ` (${place.file}:${place.line}:${place.column})` : "";
    yield `  ${code}${location} — снято ${counts.resolved}, новых ${counts.introduced}, не перепроверено ${counts.notRechecked}, неоднозначно ${counts.ambiguous}`;
  }
  if (changes > shown) yield `  Других причин — ${changes - shown}. Полный результат доступен в JSON.`;
}
