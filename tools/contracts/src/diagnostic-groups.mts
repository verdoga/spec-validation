import type { Diagnostic, SourceLocation } from "./model.mjs";

/** Индексы в diagnostics текущего отчёта в порядке исходных сообщений. */
export interface ConditionDiagnosticGroup {
  definition: SourceLocation;
  diagnosticIndices: number[];
}

interface Place { file?: string; line?: number; column?: number }

/** Поля полной диагностики и её представления во внутреннем обмене CLI. */
export interface ReportDiagnostic extends Pick<Diagnostic, "code" | "message" | "owner" |
    "conditionOrigin" | "conditionPath" | "phase" | "timeoutSeconds"> {
  severity: string;
  source?: Place;
  uncheckedCount?: number;
  uncheckedPaths?: readonly unknown[];
}

function ownerlessMessage({ owner, message }: ReportDiagnostic): string | undefined {
  const prefix = owner + " — ";
  if (owner && message.startsWith(prefix)) return message.slice(prefix.length);
}

function conditionCause(item: ReportDiagnostic): string {
  const message = ownerlessMessage(item) ?? item.message;
  const prefix = item.conditionOrigin!.expressionPath + " ";
  return message.startsWith(prefix) ? message.slice(prefix.length) : message;
}

function conditionKey(item: ReportDiagnostic, definition: SourceLocation): string | undefined {
  const { severity, code, conditionPath } = item;
  const cause = conditionCause(item);
  const key = [severity, code, definition.file, definition.line, definition.column, cause];
  if (code === "condition.path" && conditionPath?.context) {
    return JSON.stringify([...key, conditionPath.path, conditionPath.selector, conditionPath.context]);
  }
  // Арность встроенного оператора известна без схемы. Арность call
  // определяется локальной функцией, найденной в области вызова.
  if (code === "condition.arity" && cause !== "Неверное количество операндов call") return JSON.stringify(key);
}

export function groupConditionDiagnostics(diagnostics: readonly ReportDiagnostic[]): ConditionDiagnosticGroup[] {
  const groups = new Map<string | number, ConditionDiagnosticGroup>();
  for (const [index, item] of diagnostics.entries()) {
    const definition = item.conditionOrigin?.definition;
    if (!definition) continue;
    const key = conditionKey(item, definition) ?? index;
    const existing = groups.get(key);
    if (existing) existing.diagnosticIndices.push(index);
    else groups.set(key, { definition, diagnosticIndices: [index] });
  }
  return [...groups.values()];
}

function location(source?: Place): string {
  return [source?.file, source?.line, source?.column].filter(value => value !== undefined).join(":");
}

function uncheckedCount(item: ReportDiagnostic): number {
  return item.uncheckedCount ?? item.uncheckedPaths?.length ?? 0;
}

interface Application {
  place: string;
  expressionPath: string;
  references: string[];
  owners: Set<string>;
}

function commonReferences(applications: Iterable<Application>, first: string[]): number {
  let shared = first.length;
  for (const { references } of applications) {
    let count = 0;
    while (count < shared && count < references.length && first.at(-1 - count) === references.at(-1 - count)) count++;
    shared = count;
    if (!shared) break;
  }
  return shared;
}

function* conditionLines(group: ConditionDiagnosticGroup, diagnostics: readonly ReportDiagnostic[]) {
  const { definition, diagnosticIndices } = group;
  const first = diagnostics[diagnosticIndices[0]];
  const applications = new Map<string, Application>();
  let unchecked = 0;
  for (const index of diagnosticIndices) {
    const item = diagnostics[index];
    const { use, expressionPath, references } = item.conditionOrigin!;
    const place = location(use), chain = references.map(location);
    const key = JSON.stringify([place, expressionPath, chain]);
    let application = applications.get(key);
    if (!application) {
      application = { place, expressionPath, references: chain, owners: new Set() };
      applications.set(key, application);
    }
    if (item.owner) application.owners.add(item.owner);
    unchecked += uncheckedCount(item);
  }
  let message = conditionCause(first);
  if (diagnosticIndices.length > 1) message += `. Сообщений ${diagnosticIndices.length}`;
  if (unchecked) message += `. Непроверенных путей ${unchecked}`;
  yield [first.severity, first.code, location(definition), message].join(" ");
  const chain = applications.values().next().value?.references ?? [];
  const shared = applications.size > 1 ? commonReferences(applications.values(), chain) : 0;
  for (const { place, expressionPath, references, owners } of applications.values()) {
    const via = references.slice(0, references.length - shared);
    const owner = owners.size ? " — " + [...owners].join(", ") : "";
    yield `  Применение ${place} (${expressionPath})${owner}` + (via.length ? ", ссылки " + via.join(" → ") : "");
  }
  if (shared) yield "  Общая часть цепочек ссылок — " + chain.slice(-shared).join(" → ");
}

interface Specializations {
  first: ReportDiagnostic;
  cause?: string;
  owners: Set<string>;
  unchecked: number;
}

export function* diagnosticLines(diagnostics: readonly ReportDiagnostic[],
    conditions = groupConditionDiagnostics(diagnostics)) {
  const conditionByIndex = new Map<number, ConditionDiagnosticGroup>();
  for (const group of conditions) for (const index of group.diagnosticIndices) conditionByIndex.set(index, group);
  const groups: (ConditionDiagnosticGroup | Specializations)[] = [];
  const specializations = new Map<string, Specializations>();
  for (const [index, item] of diagnostics.entries()) {
    const condition = conditionByIndex.get(index);
    if (condition) {
      if (condition.diagnosticIndices[0] === index) groups.push(condition);
      continue;
    }
    const { severity, code, owner, source } = item;
    const cause = ownerlessMessage(item);
    const key = code !== "condition.path" && cause && source?.file && source.line && source.column
      ? JSON.stringify([severity, code, source.file, source.line, source.column, cause]) : undefined;
    let group = key ? specializations.get(key) : undefined;
    if (!group) {
      group = { first: item, cause, owners: new Set(), unchecked: 0 };
      groups.push(group);
      if (key) specializations.set(key, group);
    }
    if (owner) group.owners.add(owner);
    group.unchecked += uncheckedCount(item);
  }
  for (const group of groups) {
    if ("definition" in group) {
      yield* conditionLines(group, diagnostics);
      continue;
    }
    const { first, cause, owners, unchecked } = group;
    let message = owners.size > 1
      ? `${cause}. Специализаций ${owners.size}, пример — ${first.owner}` : first.message;
    if (unchecked) message += `. Непроверенных путей ${unchecked}`;
    yield [first.severity, first.code, location(first.source), message].filter(Boolean).join(" ");
  }
}
