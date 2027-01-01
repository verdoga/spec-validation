import { sourceExtension, walkFiles } from "./checks/files.mjs";
import type { StructurizrOptions } from "./checks/structurizr.mjs";
import { type ContractOptions, type ContractSettings, fromCli, merge } from "./contract-options.mjs";
import { type Args, type Check, checkNames, isolated } from "./options.mjs";
import type { Timeouts } from "./timeout-options.mjs";
import type { TypeSpecOptions } from "./typespec-options.mjs";

export { CHECKS, CliSyntaxError, formatOf, help, list, listSkips, parse, type Args, type Check, type Format } from "./options.mjs";
export type { ContractOptions, ContractSettings, StructurizrOptions, Timeouts, TypeSpecOptions };

export interface Config {
  version?: 1;
  timeouts?: Timeouts;
  typespec?: TypeSpecOptions;
  contracts?: ContractSettings;
  fixtureRoot?: string;
  structurizr?: StructurizrOptions;
  links?: true;
}

export type PlannedCheck =
  | ["typespec", TypeSpecOptions]
  | ["contracts", ContractOptions]
  | ["structurizr", StructurizrOptions]
  | ["links", true];

export interface RunPlan {
  checks: PlannedCheck[];
  skipReasons: Record<string, string>;
}

function selection(args: Args, root: string, config: Config) {
  if (isolated(args)) return { selected: new Set<Check>(["contracts"]), gherkin: false };
  if (args.check) {
    const selected = new Set(args.check);
    if (args.suite !== undefined) {
      const missing = [...selected].filter(name => !config[name] && !(name === "contracts" && config.typespec));
      if (missing.length) throw new Error("В наборе отсутствуют проверки — " + missing.join(", "));
    }
    return { selected, gherkin: false };
  }
  if (args.suite !== undefined) {
    const selected = new Set(checkNames.filter(name => config[name] ||
      (name === "contracts" && config.typespec && !walkFiles(root, ".tsp").next().done)));
    return { selected, gherkin: false };
  }

  // Определяем все применимые проверки за один обход без чтения содержимого файлов.
  const found = new Set(args.entry?.map(sourceExtension));
  const needed = new Set([".tsp", ".feature", ".dsl", ".md"]);
  for (const path of walkFiles(root, needed)) {
    const suffix = sourceExtension(path);
    found.add(suffix);
    needed.delete(suffix);
    if (found.has(".tsp")) needed.delete(".feature");
    if (!needed.size) break;
  }
  const selected = new Set<Check>();
  if (found.has(".tsp")) selected.add("typespec");
  if (found.has(".tsp") || found.has(".feature")) selected.add("contracts");
  if (found.has(".dsl")) selected.add("structurizr");
  if (found.has(".md")) selected.add("links");
  // Автоматический выбор синтаксиса Gherkin не должен отменить явный strong.
  return { selected, gherkin: !args.strong && !found.has(".tsp") && found.has(".feature") };
}

function inputs(entries: string[], selected: Set<Check>) {
  const tsp: string[] = [], dsl: string[] = [];
  const onlyContracts = selected.size === 1 && selected.has("contracts");
  for (const path of entries) {
    if (sourceExtension(path) === ".dsl") {
      if (onlyContracts) throw new Error("Этап контрактов не поддерживает точки входа .dsl");
      if (!selected.has("structurizr")) throw new Error("Для --entry " + path + " нужна проверка structurizr");
      dsl.push(path);
    } else if (onlyContracts || sourceExtension(path) === ".tsp") {
      if (!selected.has("typespec") && !selected.has("contracts")) {
        throw new Error("Для --entry " + path + " нужна проверка typespec или contracts");
      }
      tsp.push(path);
    } else {
      throw new Error("Точка входа должна иметь расширение .tsp или .dsl — " + path);
    }
  }
  return { tsp, dsl };
}

export function plan(args: Args, root: string, config: Config): RunPlan {
  const skipReasons: Record<string, string> = {};
  if (args.clearCache !== undefined) return { checks: [["contracts", { clearCache: args.clearCache }]], skipReasons };
  const explicit = fromCli(args);
  if (explicit.fixtures && config.contracts?.fixtures) {
    throw new Error("Выберите один источник фикстур — --fixture или contracts.fixtures в --suite");
  }
  const { selected, gherkin } = selection(args, root, config);
  for (const name of args.skipChecks ?? []) {
    if (selected.delete(name)) skipReasons[name] = "skip:" + name;
  }
  if (gherkin && args.skip?.includes("gherkin")) {
    selected.delete("contracts");
    skipReasons.contracts = "skip:gherkin";
    delete explicit.skip;
  }
  const { tsp, dsl } = inputs(args.entry ?? [], selected);
  if (!selected.size) {
    if (Object.keys(skipReasons).length) throw new Error("После --skip не осталось проверок для запуска");
    throw new Error("Не найдены .tsp, .dsl, .md или .feature. Укажите --check или --suite.");
  }
  if (!selected.has("contracts") && Object.keys(explicit).length) {
    throw new Error("Параметры контрактов требуют включённой проверки contracts");
  }

  const checks = Array.from(selected, (name): PlannedCheck => {
    switch (name) {
      case "typespec": return [name, withEntries(config.typespec ?? {}, tsp)];
      case "structurizr": return [name, withEntries(config.structurizr ?? {}, dsl)];
      case "links": return [name, true];
      case "contracts": {
        // --strong усиливает выбранные контракты и сам по себе не добавляет проверку.
        if (gherkin) explicit.stage = "gherkin";
        else if (args.strong) explicit.stage = "strong";
        const inherited = { ...config.contracts };
        if (!inherited.entries && config.typespec?.entries && (explicit.stage ?? inherited.stage) !== "gherkin") {
          inherited.entries = config.typespec.entries;
        }
        if (tsp.length) explicit.entries = tsp;
        const options = merge(inherited, explicit);
        if (inherited.fixtures && config.fixtureRoot !== undefined) options.fixtureRoot = config.fixtureRoot;
        if (args.suite !== undefined && !isolated(args) && options.strong && args.feature) {
          throw new Error("Нельзя менять выбор сценариев набора через --feature при полном запуске strong");
        }
        return [name, options];
      }
    }
  });
  return { checks, skipReasons };
}

function withEntries<T extends { entries?: string[] }>(options: T, paths: string[]): T {
  return paths.length ? { ...options, entries: [...(options.entries ?? []), ...paths] } : options;
}
