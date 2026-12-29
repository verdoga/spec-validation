import { skipLines } from "../skips.mjs";

/** Данные общей сводки. В кратком отчёте вместо длинных списков приходят счётчики. */
interface Source {
  file?: string;
  line?: number;
  column?: number;
}

interface Diagnostic {
  severity: string;
  code: string;
  message: string;
  owner?: string;
  source?: Source;
  uncheckedCount?: number;
  uncheckedPaths?: unknown[];
  phase?: string;
  timeoutSeconds?: number;
}

interface FormalizationGroup {
  covered: number;
  total: number;
  percent: number | null;
  missing: { id: string; source?: Source }[];
  exempt: { id: string; reason: string }[];
  missingCount?: number;
  exemptCount?: number;
}

interface Detection {
  detected: number;
  total: number;
  survived: number;
  untested: number;
}

interface MutationCounts extends Detection {
  skipped: number;
  percent: number | null;
}

interface Mutations extends MutationCounts {
  status: string;
  reason?: string;
  results: { status: string; kind: string; rule: string; reason?: string }[];
  byKind: Record<string, MutationCounts>;
  replays: number;
  budget: number;
  truncated: boolean;
}

const graphs = ["structural", "data", "behavior", "scenarios"] as const;
const sections = ["impact", "complexity", "termination", "reachability", "counterexamples", "boundaries", "minimize"] as const;
const counters = ["total", "withoutExit", "confirmed", "unknown", "covered", "calls", "cyclic"] as const;
type Graph = { nodes: number; edges: number; branches: number; cyclic: number; rank: number };
type Skipped = { status: "not-evaluated"; reason?: string };
type Section = Partial<Record<typeof counters[number], number>> & {
  status: string;
  reason?: string;
  verified?: boolean;
  keptCount?: number;
  kept?: string[];
  mode?: string;
  processed?: number;
  lines?: string[];
};

export interface ContractReport extends Partial<Record<typeof sections[number], Section>> {
  [key: string]: unknown;
  ok: boolean;
  stage?: string;
  strong?: boolean;
  skipped?: string[];
  skipReasons?: Record<string, string>;
  overrides?: string[];
  cache?: { status: string; file: string };
  metrics?: Partial<Record<typeof graphs[number], Graph>> & { operations?: number; rules?: number };
  formalization?: Skipped | {
    status: "evaluated";
    operations: FormalizationGroup;
    models: FormalizationGroup;
    properties: FormalizationGroup;
  };
  gherkin?: { reason?: string };
  coverage?: Skipped | { status: "evaluated"; [name: string]: string | { covered: number; total: number } };
  sensitivity?: Skipped | (Detection & { status: "evaluated" | "partial"; reason?: string });
  mutations?: Skipped | Mutations;
  diagnostics?: Diagnostic[];
}

function location(source?: Source): string {
  return [source?.file, source?.line, source?.column].filter(value => value !== undefined).join(":");
}

function* diagnosticLines(diagnostics: Diagnostic[]) {
  interface Group { first: Diagnostic; cause?: string; owners: Set<string>; unchecked: number }
  const groups = new Map<string | number, Group>();
  for (const [index, item] of diagnostics.entries()) {
    const { severity, code, owner, source, message } = item;
    const prefix = owner + " — ";
    const cause = owner && message.startsWith(prefix) ? message.slice(prefix.length) : undefined;
    // Объединяем только специализации с одной причиной в точно известном месте.
    const key = cause && source?.file && source.line && source.column
      ? JSON.stringify([severity, code, source.file, source.line, source.column, cause]) : index;
    let group = groups.get(key);
    if (!group) {
      group = { first: item, cause, owners: new Set(), unchecked: 0 };
      groups.set(key, group);
    }
    if (owner) group.owners.add(owner);
    group.unchecked += item.uncheckedCount ?? item.uncheckedPaths?.length ?? 0;
  }
  for (const { first, cause, owners, unchecked } of groups.values()) {
    let message = owners.size > 1
      ? `${cause}. Специализаций ${owners.size}, пример — ${first.owner}` : first.message;
    if (unchecked) message += `. Непроверенных путей ${unchecked}`;
    yield [first.severity, first.code, location(first.source), message].filter(Boolean).join(" ");
  }
}

function percent(value: number): string {
  // Сохраняем округление двоичного значения до чётной сотой. Из точных середин
  // только .125 и .625 округляются вниз, остальные случаи совпадают с toFixed.
  const fraction = value % 1;
  if (fraction === 0.125 || fraction === 0.625) value = Math.floor(value * 100) / 100;
  return value.toFixed(2) + "%";
}

function* formalizationLines(report: NonNullable<ContractReport["formalization"]>) {
  if (report.status !== "evaluated") {
    yield "Формализация — " + report.reason;
    return;
  }
  const labels = [["operations", "операции"], ["models", "модели"], ["properties", "свойства"]] as const;
  for (const [key, name] of labels) {
    const group = report[key];
    const rate = group.percent === null ? "нет требований" : percent(group.percent);
    const missing = group.missingCount ?? group.missing.length;
    const exempt = group.exemptCount ?? group.exempt.length;
    yield `Формализация, ${name} — ${group.covered}/${group.total} (${rate}), пропущено ${missing}, исключено ${exempt}`;
    for (const item of group.exempt.slice(0, 5)) yield `  Исключение ${item.id} — ${item.reason}`;
    for (const item of group.missing.slice(0, 5)) yield `  Нет правила ${item.id} ${location(item.source)}`;
    if (missing > 5 || exempt > 5) yield "  Все записи — --format json";
  }
}

function mutationLine(data: MutationCounts): string {
  const rate = data.percent === null ? "без оценки" : percent(data.percent);
  return `${data.detected}/${data.total} (${rate}), пропущено ${data.survived}, ` +
    `без проверки ${data.untested}, исключено ${data.skipped}`;
}

function* mutationLines(data: Mutations, details: boolean, strong = false) {
  yield `Мутации (${data.status}) — обнаружено ${mutationLine(data)}`;
  const budget = strong ? ", без стандартной отсечки" : "/" + data.budget;
  yield `  Повторов ${data.replays}${budget}${data.truncated ? ", достигнут лимит" : ""}`;
  for (const [kind, counts] of Object.entries(data.byKind)) {
    if (details || counts.total || counts.skipped) yield `  ${kind} — ${mutationLine(counts)}`;
  }
  if (details) for (const { status, kind, rule, reason } of data.results) {
    if (status !== "detected") yield "  " + [status, kind, rule, reason].filter(Boolean).join(" ");
  }
}

function* analysisLines(report: ContractReport) {
  for (const name of sections) {
    const section = report[name];
    if (!section || report.skipReasons?.[name]) continue;
    const labels = [section.status];
    if (section.reason) labels.push(section.reason);
    const impact = name === "impact" && section.mode !== undefined;
    if (impact) labels.push(`формат ${section.mode}`, `обработано ${section.processed}/${section.total}`);
    for (const key of counters) {
      if (section[key] !== undefined && !(impact && key === "total")) labels.push(`${key}=${section[key]}`);
    }
    if (section.verified !== undefined) labels.push("verified=" + (section.verified ? "True" : "False"));
    const kept = section.keptCount ?? section.kept?.length;
    if (kept !== undefined) labels.push("kept=" + kept);
    yield name + " — " + labels.join(", ");
    if (name === "impact" && section.lines) yield* section.lines;
  }
}

function* reportLines(report: ContractReport) {
  if (report.stage !== undefined) yield "Этап " + report.stage;
  yield* skipLines(report);
  if (report.overrides?.length) yield "Изменены настройки набора — " + report.overrides.join(", ");
  if (report.cache) yield `Кеш (${report.cache.status}) — ${report.cache.file}`;
  if (report.stage === "clear-cache" || "error" in report) return;
  const { metrics, coverage, sensitivity, mutations } = report;
  if (metrics?.operations !== undefined) yield `операций ${metrics.operations}, правил ${metrics.rules}`;
  if (report.formalization && !report.skipReasons?.formalization) yield* formalizationLines(report.formalization);
  for (const name of graphs) {
    const graph = metrics?.[name];
    if (graph) yield `${name} — узлов ${graph.nodes}, рёбер ${graph.edges}, ` +
      `ветвлений ${graph.branches}, циклических компонент ${graph.cyclic}, ранг ${graph.rank}`;
  }
  if (coverage?.status === "evaluated") {
    const ratios = [];
    for (const [key, data] of Object.entries(coverage)) {
      if (typeof data !== "string") ratios.push(`${key} ${data.covered}/${data.total}`);
    }
    yield "Покрытие — " + ratios.join(", ");
  } else if (!report.skipReasons?.coverage) yield "Покрытие не оценивалось";
  if (sensitivity && sensitivity.status !== "not-evaluated") {
    yield `Подмены состояний (${sensitivity.status}) — обнаружено ${sensitivity.detected} из ${sensitivity.total}, ` +
      `пропущено ${sensitivity.survived}, без проверки ${sensitivity.untested}`;
  }
  if (mutations && "results" in mutations) yield* mutationLines(mutations, report.stage === "mutations", report.strong);
  yield* analysisLines(report);
  for (const key of ["gherkin", "coverage", "mutations", "sensitivity"] as const) {
    const reason = report[key]?.reason;
    if (reason && !report.skipReasons?.[key]) yield key + " — " + reason;
  }
}

export function summary(report: ContractReport): string {
  return [...reportLines(report), ...diagnosticLines(report.diagnostics ?? [])].join("\n");
}
