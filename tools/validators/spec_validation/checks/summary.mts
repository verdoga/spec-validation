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
  missing: { id: string; source?: Source; reason?: string; dependsOn?: string[] }[];
  exempt: { id: string; reason: string }[];
  unchecked?: { id: string; rule: string }[];
  missingCount?: number;
  exemptCount?: number;
  uncheckedCount?: number;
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
const sections = ["dataflow", "resources", "system", "completeness", "impact", "complexity", "termination", "reachability",
  "counterexamples", "boundaries", "minimize"] as const;
const counters = ["total", "withoutExit", "confirmed", "unknown", "covered", "calls", "cyclic",
  "acquired", "released", "leaks", "changes"] as const;
const links = ["inputs", "results", "transfers"] as const;
type Graph = { nodes: number; edges: number; branches: number; cyclic: number; rank: number };
type Skipped = { status: "not-evaluated"; reason?: string };
interface CompletenessMetric {
  checked: number;
  total: number;
  unchecked?: number;
  percent: number | null;
  status: string;
  reason?: string;
}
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
  dataflow?: Section & Partial<Record<typeof links[number], {
    linked: number; total: number; missing: number; percent: number | null; reason?: string;
  }>>;
  resources?: Section & { contracts?: { paths: number; leaks: number } };
  system?: Section & { initial?: unknown[]; initialCount?: number; scenarios?: unknown[]; scenarioCount?: number; resourceEvents?: string };
  completeness?: Section & {
    structural?: CompletenessMetric;
    data?: CompletenessMetric & { categories: { transfers: CompletenessMetric } };
    behavior?: CompletenessMetric;
    gaps?: { graph: string; check: string; source?: Source; owner: string; message: string }[];
    gapCount?: number;
    examplesTruncated?: boolean;
  };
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
    const unchecked = group.uncheckedCount ?? group.unchecked?.length ?? 0;
    const pending = unchecked ? `, не проверено ${unchecked}` : "";
    yield `Формализация, ${name} — ${group.covered}/${group.total} (${rate}), пропущено ${missing}, исключено ${exempt}${pending}`;
    for (const item of group.exempt.slice(0, 5)) yield `  Исключение ${item.id} — ${item.reason}`;
    for (const item of group.missing.slice(0, 5)) {
      const label = item.dependsOn?.length ? "Правила отклонены у "
        : item.reason === "no-checkable-rule" ? "Нет применимого правила у " : "Нет правила у ";
      yield `  ${label}${item.id} ${location(item.source)}`;
    }
    for (const item of group.unchecked?.slice(0, 5) ?? []) yield `  Не проверено ${item.id} — предел анализа правила ${item.rule}`;
    if (missing > 5 || exempt > 5 || unchecked > 5) yield "  Все записи — --format json";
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
    if (name === "dataflow") for (const key of links) {
      const group = report.dataflow?.[key];
      if (group) labels.push(`${key}=${group.linked}/${group.total}` + (group.reason ? " (" + group.reason + ")" : ""));
    }
    if (name === "dataflow" && report.dataflow?.inputs && report.dataflow.results && report.dataflow.transfers) {
      const { inputs, results, transfers, mode } = report.dataflow;
      const unchecked = (inputs.percent === null ? inputs.missing : 0) + (results.percent === null ? results.missing : 0);
      labels.push("пропусков в контракте " + (inputs.missing + results.missing - unchecked),
        "передач без правила " + transfers.missing);
      if (unchecked) labels.push("не проверено " + unchecked);
      if (mode === "compact") labels.push("примеры сокращены");
    }
    if (name === "resources" && report.resources?.contracts) {
      const { paths, leaks } = report.resources.contracts;
      labels.push("contracts.paths=" + paths, "contracts.leaks=" + leaks);
    }
    if (name === "system") {
      const initial = report.system?.initialCount ?? report.system?.initial?.length;
      const count = report.system?.scenarioCount ?? report.system?.scenarios?.length;
      if (initial !== undefined) labels.push("protocols=" + initial);
      if (count !== undefined) labels.push("scenarios=" + count);
      if (report.system?.resourceEvents) labels.push("resourceEvents=" + report.system.resourceEvents);
    }
    if (name === "completeness" && report.completeness) {
      const { structural, data, behavior, gapCount, examplesTruncated } = report.completeness;
      for (const [key, metric] of Object.entries({ structural, data, transfers: data?.categories.transfers, behavior })) {
        if (!metric) continue;
        const rate = metric.percent === null ? metric.reason ?? metric.status : percent(metric.percent);
        labels.push(`${key}=${metric.checked}/${metric.total} (${rate})`);
        if (metric.unchecked) labels.push("не проверено " + metric.unchecked);
      }
      if (gapCount !== undefined) labels.push("gapCount=" + gapCount);
      if (examplesTruncated) labels.push("примеры сокращены");
    }
    for (const key of counters) {
      if (section[key] !== undefined && !(impact && key === "total")) labels.push(`${key}=${section[key]}`);
    }
    if (section.verified !== undefined) labels.push("verified=" + (section.verified ? "True" : "False"));
    const kept = section.keptCount ?? section.kept?.length;
    if (kept !== undefined) labels.push("kept=" + kept);
    yield name + " — " + labels.join(", ");
    if (name === "completeness" && report.stage === name && report.completeness?.gaps) {
      const { gaps, gapCount = gaps.length } = report.completeness;
      for (const { graph, check, source, owner, message } of gaps.slice(0, 20)) {
        yield "  " + [graph, check, location(source), owner].filter(Boolean).join(" ") + " — " + message;
      }
      const more = gapCount - Math.min(20, gaps.length);
      if (more > 0) yield "  Ещё пропусков " + more + ". Подробности — --format json";
    }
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
