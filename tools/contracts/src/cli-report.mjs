import { writeJsonReport } from "./json-report.mjs";

function mutationReport(report, details) {
  const rate = value => value.percent === null ? "без оценки" : value.percent.toFixed(2) + "%";
  const summary = value => value.detected + "/" + value.total + " (" + rate(value) + ")" +
    ", пропущено " + value.survived + ", без проверки " + value.untested + ", исключено " + value.skipped;
  console.log("Мутации (" + report.status + ") — обнаружено " + summary(report));
  const budget = report.budget === Number.MAX_SAFE_INTEGER ? ", без стандартной отсечки" : "/" + report.budget;
  console.log("  Повторов " + report.replays + budget + (report.truncated ? ", достигнут лимит" : ""));
  for (const [kind, value] of Object.entries(report.byKind)) {
    if (details || value.total || value.skipped) console.log("  " + kind + " — " + summary(value));
  }
  if (details) {
    for (const item of report.results) {
      if (item.status === "detected") continue;
      console.log("  " + [item.status, item.kind, item.rule, item.reason].filter(Boolean).join(" "));
    }
  }
}

function formalizationReport(report) {
  if (report.status !== "evaluated") return console.log("Формализация — " + report.reason);
  for (const [key, name] of [["operations", "операции"], ["models", "модели"], ["properties", "свойства"]]) {
    const { covered, total, percent, missing, exempt } = report[key];
    const rate = percent === null ? "нет требований" : percent.toFixed(2) + "%";
    console.log("Формализация, " + name + " — " + covered + "/" + total + " (" + rate +
      "), пропущено " + missing.length + ", исключено " + exempt.length);
    for (const { id, reason } of exempt.slice(0, 5)) console.log("  Исключение " + id + " — " + reason);
    for (const { id, source } of missing.slice(0, 5)) {
      const location = source ? [source.file, source.line, source.column].join(":") : "";
      console.log("  Нет правила " + id + " " + location);
    }
    if (missing.length > 5 || exempt.length > 5) console.log("  Все записи — --format json");
  }
}

function* diagnosticLines(diagnostics) {
  const groups = new Map();
  for (const [index, d] of diagnostics.entries()) {
    const {owner, source, message, severity, code} = d;
    const prefix = owner + " — ";
    const cause = owner && message.startsWith(prefix) ? message.slice(prefix.length) : undefined;
    const key = cause && source?.file && source.line && source.column
      ? JSON.stringify([severity, code, source.file, source.line, source.column, cause]) : index;
    if (!groups.has(key)) groups.set(key, {first:d, cause, owners:new Set(), unchecked:0});
    const group = groups.get(key);
    group.owners.add(owner);
    group.unchecked += d.uncheckedPaths?.length ?? 0;
  }
  for (const {first, cause, owners, unchecked} of groups.values()) {
    const {source, severity, code} = first;
    const place = source ? [source.file, source.line, source.column].filter(Boolean).join(":") : "";
    let message = owners.size > 1 ? cause + ". Специализаций " + owners.size + ", пример — " + first.owner : first.message;
    if (unchecked) message += ". Непроверенных путей " + unchecked;
    yield [severity, code, place, message].filter(Boolean).join(" ");
  }
}

function textReport(report) {
  const {ok, diagnostics, metrics, stage, coverage, scenarios, sensitivity} = report;
  console.log((ok ? "OK " : "FAIL ") + stage);
  if (report.cache) {
    const {status, file} = report.cache;
    console.log("Кеш (" + status + ") — " + file);
    if (status === "cleared") return;
  }
  if (metrics.operations !== undefined) {
    console.log("Операций " + metrics.operations + ", типов " + metrics.types + ", правил " + metrics.rules);
  }
  if (report.formalization) formalizationReport(report.formalization);
  const graphLine = (label, m) => console.log(label + " — узлов " + m.nodes + ", рёбер " + m.edges +
    ", ветвлений " + m.branches + ", циклических компонент " + m.cyclic + ", ранг " + m.rank);
  for (const kind of ["structural", "data", "behavior", "scenarios"]) {
    if (metrics[kind]) graphLine(kind, metrics[kind]);
  }
  for (const [name, m] of Object.entries(metrics.protocols ?? {})) graphLine("Протокол " + name, m);
  if (scenarios.length) console.log("Сценариев " + scenarios.length);
  for (const line of diagnosticLines(diagnostics)) console.error(line);
  if (coverage.status === "evaluated") {
    for (const [metric, value] of Object.entries(coverage)) {
      if (metric === "status") continue;
      const percent = value.percent === null ? "нет требований" : value.percent.toFixed(2) + "%";
      console.log(metric + " — " + value.covered + "/" + value.total + " (" + percent + ")");
      if (value.missing.length) console.log("  Пропущено — " + value.missing.join(", "));
    }
  } else console.log("Покрытие не оценивалось");
  if (sensitivity.status !== "not-evaluated") {
    console.log("Подмены состояний (" + sensitivity.status + ") — обнаружено " + sensitivity.detected + " из " + sensitivity.total +
      ", пропущено " + sensitivity.survived + ", без проверки " + sensitivity.untested);
  }
  if (report.mutations.results) mutationReport(report.mutations, stage === "mutations");
  for (const [name, summary] of Object.entries(designSummary)) {
    const data = report[name];
    if (!data) continue;
    const info = data.status === "not-evaluated" && !data.mode ? "" : " — " + summary(data);
    console.log(name + " (" + [data.status, data.reason].filter(Boolean).join(", ")+")"+info);
  }
  if (stage === "impact" && report.impact?.results) {
    for (const line of impactLines(report.impact)) console.log(line);
  }
  if (report.strong || ["boundaries","reachability","counterexamples"].includes(stage)) {
    printLimits("Ограничения анализа границ", report.boundaries?.unsupported);
    printLimits("Ограничения подбора значений", (report.reachability ?? report.counterexamples)?.sampleLimits);
  }
  const {lines, total} = detailLines(report, 20);
  for (const line of lines) console.log("  "+line);
  if (total > lines.length) console.log("  Ещё строк "+(total-lines.length)+", полный отчёт — --format json");
  if (report.strong || report.gherkin?.reason === "spec-only") {
    for (const key of ["gherkin","coverage","mutations","sensitivity"]) {
      if (report[key]?.reason) console.log(key+" — "+report[key].reason);
    }
  }
  if (report.graphs) console.log("Графы\n" + JSON.stringify(report.graphs));
}

function* impactLines({results, mode}) {
  const limit = 20;
  let total = 0;
  for (const row of results) {
    if (total++ < limit) {
      if (row.counts) {
        yield "  "+row.target+" → прямых операций "+row.counts.direct+
          ", косвенных "+row.counts.indirect+", сценариев "+row.counts.scenarios;
      } else {
        const ops = row.operations.slice(0, 10).join(", ") || "нет операций";
        const tail = row.operations.length > 10 ? ", ещё "+(row.operations.length-10) : "";
        yield "  "+row.target+" → "+ops+tail;
      }
    }
    if (!row.chains) continue;
    for (let i=0; i<row.chains.length && total+i<limit; i++) {
      const c = row.chains[i];
      yield "    "+c.caller+" — "+c.origin+" → "+c.parameter+" ("+c.observations.length+" наблюдений)";
    }
    total += row.chains.length;
  }
  if (total > limit) yield "  Ещё строк "+(total-limit)+", полный отчёт — --format json";
  if (mode === "compact") yield "  Общий граф доступен в JSON. Для отдельной цели используйте --target.";
}

function printLimits(title, items) {
  if (!items?.length) return;
  const max = 5;
  console.log("  "+title+" ("+items.length+")");
  for (const {operation,path,paths,rule,limit,reason,size,value} of items.slice(0,max)) {
    const details = [limit, reason];
    if (size !== undefined) details.push("размер "+size);
    if (value !== undefined) details.push("значение "+value);
    const focus = path ?? (paths?.length ? paths.slice(0,3).join(", ") : rule);
    console.log("    "+[operation,focus].filter(Boolean).join(" ")+" — "+details.filter(Boolean).join(", "));
  }
  if (items.length > max) console.log("    Ещё "+(items.length-max)+", полный отчёт — --format json");
}

function detailLines(report, limit) {
  const {stage, boundaries, termination, reachability, counterexamples, complexity, minimize} = report;
  const show = key => report.strong || key === stage;
  const lines = [];
  if (show("counterexamples")) for (const c of counterexamples?.results ?? []) {
    const path = c.steps.map(s => s.operation+"("+JSON.stringify(s.arguments)+")");
    lines.push(c.code+" — "+[c.initial,...path].join(" → "));
  }
  if (show("termination")) for (const p of Object.values(termination?.protocols ?? {})) {
    if (p.withoutExit.length) lines.push("Нет выхода — "+p.withoutExit.join(", "));
  }
  if (show("reachability")) for (const p of Object.values(reachability?.protocols ?? {})) {
    if (p.unknown.length) lines.push("Путь не подтверждён (unknown) — "+p.unknown.join(", "));
    if (p.unreachable.length) lines.push("Недостижимо — "+p.unreachable.join(", "));
  }
  if (show("complexity") && complexity?.articulations?.length) {
    lines.push("Точки сочленения — "+complexity.articulations.join(", "));
  }
  if (show("complexity")) for (const group of complexity?.cycles ?? []) {
    lines.push("Циклическая компонента — "+group.join(", "));
  }
  if (show("minimize") && minimize?.verified) {
    lines.push("Сохранить — "+minimize.kept.join(", "));
    if (minimize.removed.length) lines.push("Кандидаты на исключение — "+minimize.removed.join(", "));
  }
  const missing = show("boundaries") ? boundaries?.missing?.length ?? 0 : 0;
  const total = lines.length + missing;
  if (missing) for (const p of boundaries.points) {
    if (lines.length >= limit) break;
    if (!p.available || p.evidence.length) continue;
    const label = p.measure === "value" ? p.path : p.measure+"("+p.path+")";
    const place = [p.source?.file, p.source?.line, p.source?.column].filter(Boolean).join(":");
    const detail = [p.position, p.operator+" "+(p.threshold?.$integer ?? p.threshold), place].filter(Boolean).join(", ");
    lines.push("Без наблюдения — "+p.operation+" "+label+" = "+(p.value?.$integer ?? p.value)+" ("+detail+")");
  }
  return {lines:lines.slice(0,limit), total};
}

const designSummary = {
  impact: v => "обработано целей " + v.processed + "/" + v.total + ", формат " + v.mode +
    ", операций " + v.operations.length + ", сценариев " + v.scenarios.length,
  complexity: v => "вызовов " + v.calls + ", циклов " + v.cyclic + ", точек сочленения " + v.articulations.length,
  termination: v => "без выхода " + v.withoutExit + ", замкнутых циклов " + v.closedCycles,
  reachability: v => "подтверждено " + v.confirmed + "/" + v.total + ", неизвестно " + v.unknown,
  counterexamples: v => "примеров " + v.total,
  boundaries: v => "граничных точек " + v.covered + "/" + v.total,
  minimize: v => "оставить " + v.kept.length + "/" + v.total + ", проверено " + (v.verified ? "да" : "нет"),
};

// Внутренний обмен с Python CLI. Сводка содержит только данные для summary(),
// включая все диагностики. Полный JSON при запросе идёт отдельным потоком.
function pythonSummary(report) {
  const {ok, stage, strong, diagnostics, metrics, coverage, mutations, formalization} = report;
  const counts = data => Object.fromEntries(Object.entries(data)
    .filter(([, value]) => value === null || typeof value !== "object"));
  const brief = {ok, stage, strong, metrics: counts(metrics), coverage: counts(coverage),
    diagnostics:diagnostics.map(({severity, code, message, source, owner, uncheckedPaths,
      stage, phase, timeoutSeconds}) =>
      ({severity, code, message, source, owner, uncheckedCount:uncheckedPaths?.length, stage, phase, timeoutSeconds}))};
  for (const key of ["structural", "data", "behavior", "scenarios"]) {
    if (metrics[key]) brief.metrics[key] = counts(metrics[key]);
  }
  if (coverage.status === "evaluated") {
    for (const [key, data] of Object.entries(coverage)) {
      if (key !== "status") brief.coverage[key] = counts(data);
    }
  }
  for (const key of ["cache", "gherkin", "sensitivity", "mutations", "impact", "complexity", "termination",
    "reachability", "counterexamples", "boundaries", "minimize", "formalization"]) {
    if (report[key]) brief[key] = counts(report[key]);
  }
  if (stage === "impact" && report.impact?.results) brief.impact.lines = [...impactLines(report.impact)];
  if (report.minimize?.kept) brief.minimize.keptCount = report.minimize.kept.length;
  if (mutations.results) {
    brief.mutations.byKind = mutations.byKind;
    brief.mutations.results = [];
    if (stage === "mutations") for (const {status, kind, rule, reason} of mutations.results) {
      if (status !== "detected") brief.mutations.results.push({status, kind, rule, reason});
    }
  }
  if (formalization?.status === "evaluated") {
    for (const key of ["operations", "models", "properties"]) {
      const {missing, exempt} = formalization[key];
      brief.formalization[key] = {...counts(formalization[key]), missing:missing.slice(0,5),
        exempt:exempt.slice(0,5), missingCount:missing.length, exemptCount:exempt.length};
    }
  }
  return brief;
}

async function writeReport(report) {
  const bridge = process.env.SPEC_VALIDATION_PYTHON_BRIDGE;
  if (!bridge) return writeJsonReport(report, process.stdout);
  const {format, overrides} = JSON.parse(bridge);
  const summary = pythonSummary(report);
  if (format === "text") return writeJsonReport({...summary, graphs:report.graphs}, process.stdout);
  if (overrides?.length) report.overrides = overrides;
  console.log(JSON.stringify({summary}));
  return writeJsonReport(report, process.stdout);
}

export function renderReport(report, format) {
  return format === "json" ? writeReport(report) : textReport(report);
}
