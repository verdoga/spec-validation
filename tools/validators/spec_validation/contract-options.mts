import { isDeepStrictEqual } from "node:util";
import type { Args } from "./options.mjs";
import { buildSkipPlan, validationMode, type SkipName, type SkipPlan } from "./skips.mjs";

// Числа набора уже прошли проверку схемы. Строки CLI разбирает сам инструмент контрактов.
export interface ContractSettings<T extends number | string = number> {
  stage?: string;
  strong?: boolean;
  requireFormalization?: boolean;
  specOnly?: boolean;
  graphs?: boolean;
  entries?: string[];
  features?: string[];
  targets?: string[];
  depth?: T;
  explorationBudget?: T;
  mutationKinds?: string[];
  mutationBudget?: T;
  thresholds?: Record<string, T>;
}

export interface ContractOptions extends ContractSettings<number | string> {
  prepare?: string;
  prepared?: string;
  clearCache?: string;
  skip?: readonly SkipName[];
  overrides?: string[];
}

export function fromCli(args: Args): ContractOptions {
  const options: ContractOptions = {};
  if (args.stage !== undefined) options.stage = args.stage;
  if (args.prepare !== undefined) {
    options.prepare = args.prepare;
    options.stage = "check";
  }
  if (args.prepared !== undefined) options.prepared = args.prepared;
  if (args.skip) options.skip = args.skip;
  if (args.graphs) options.graphs = true;
  if (args.specOnly) options.specOnly = true;
  if (args.requireFormalization) options.requireFormalization = true;
  if (args.feature) options.features = args.feature;
  if (args.target) options.targets = args.target;
  if (args.mutationKind) options.mutationKinds = args.mutationKind;
  if (args.depth !== undefined) options.depth = args.depth;
  if (args.explorationBudget !== undefined) options.explorationBudget = args.explorationBudget;
  if (args.mutationBudget !== undefined) options.mutationBudget = args.mutationBudget;
  if (args.threshold) {
    const thresholds = new Map<string, string>();
    for (const raw of args.threshold) {
      const index = raw.indexOf("=");
      const metric = raw.slice(0, index);
      if (index <= 0 || thresholds.has(metric)) throw new Error("Неверный или повторный порог " + raw);
      thresholds.set(metric, raw.slice(index + 1));
    }
    options.thresholds = Object.fromEntries(thresholds);
  }
  return options;
}

function removeSkipped(options: ContractOptions, skip: SkipPlan, specOnly: boolean): void {
  if (skip["require-formalization"]) delete options.requireFormalization;
  if (skip.gherkin) {
    delete options.features;
    delete options.specOnly;
  }
  if (skip.impact) delete options.targets;
  if (skip.reachability && skip.counterexamples) {
    delete options.depth;
    delete options.explorationBudget;
  }
  if (specOnly || skip.mutations) {
    delete options.mutationBudget;
    delete options.mutationKinds;
  }
  // Без исполнения сценариев нет измерений ни для одного порога набора.
  // Сами граничные точки остаются доступны для статического анализа.
  if (specOnly || skip.scenarios) delete options.thresholds;
  if (options.thresholds) for (const metric of Object.keys(options.thresholds)) {
    const section = metric === "boundaries" || metric === "sensitivity" || metric === "mutations" ? metric : "coverage";
    if (skip[section]) delete options.thresholds[metric];
  }
}

// Удаляем только унаследованные параметры. Явное несовместимое значение должно дойти до проверки.
function forStage(options: ContractOptions, stage: string, specOnly: boolean): void {
  const thresholds = options.thresholds ?? {};
  if (stage === "strong") {
    delete options.mutationBudget;
    delete options.mutationKinds;
    delete options.targets;
    delete options.depth;
    delete options.explorationBudget;
    delete options.specOnly;
    options.strong = true;
    for (const name of Object.keys(thresholds)) thresholds[name] = 100;
    return;
  }
  if (options.strong) delete options.strong;
  if (stage === "gherkin") {
    delete options.entries;
    delete options.requireFormalization;
  }
  if (specOnly || ["compile", "check", "formalization", "graphs", "structural", "data", "behavior",
    "complexity", "termination"].includes(stage)) delete options.features;
  if (!["all", "impact", "boundaries", "reachability", "counterexamples",
    "dataflow", "resources", "system", "completeness"].includes(stage)) {
    delete options.specOnly;
  }
  if (!["all", "impact"].includes(stage)) delete options.targets;
  if (!["all", "reachability", "counterexamples"].includes(stage)) {
    delete options.depth;
    delete options.explorationBudget;
  }
  if (!["coverage", "mutations", "minimize", "all"].includes(stage)) {
    delete options.mutationKinds;
    delete options.mutationBudget;
    for (const name of Object.keys(thresholds)) {
      if (!["boundaries", "sensitivity"].includes(stage) || name !== stage) delete thresholds[name];
    }
  }
  if (stage === "coverage" || stage === "mutations") delete thresholds.boundaries;
}

function changes(original: ContractSettings, merged: ContractOptions): string[] {
  const result: string[] = [];
  for (const key of Object.keys(original) as (keyof ContractSettings)[]) {
    if (key === "thresholds") {
      for (const [name, minimum] of Object.entries(original.thresholds ?? {})) {
        if (String(merged.thresholds?.[name]) !== String(minimum)) result.push("thresholds." + name);
      }
    } else if (!isDeepStrictEqual(original[key], merged[key])) {
      result.push(key);
    }
  }
  return result;
}

export function merge(original: ContractSettings, explicit: ContractOptions): ContractOptions {
  const inherited: ContractOptions = { ...original, thresholds: { ...original.thresholds } };
  const skip = buildSkipPlan(explicit.skip);
  if (explicit.specOnly && explicit.stage === "strong") throw new Error("--spec-only несовместим с режимом strong");
  const preset = original.strong ? "strong" : original.stage ?? (original.strong === false ? "all" : undefined);
  const stage = explicit.stage ?? (preset === "strong" && (skip.strong || explicit.specOnly) ? "all" : preset);
  const {stage: effective, requireFormalization} = validationMode({
    stage, prepare: explicit.prepare,
    specOnly: explicit.specOnly ?? original.specOnly,
    requireFormalization: explicit.requireFormalization ?? original.requireFormalization,
  }, skip);
  if (explicit.skip && !["strong", "all"].includes(effective)) {
    throw new Error("--skip для контрактов допустим только на этапах strong и all");
  }
  forStage(inherited, effective, !!explicit.specOnly);
  removeSkipped(inherited, skip, !!explicit.specOnly);
  if (explicit.features) delete inherited.specOnly;
  const thresholds = { ...inherited.thresholds, ...explicit.thresholds };
  const merged: ContractOptions = { ...inherited, ...explicit, stage: effective, thresholds };
  if (effective === "strong" && !skip["require-formalization"]) {
    if (requireFormalization) merged.requireFormalization = true;
    else merged.skip = [...(explicit.skip ?? []), "require-formalization"];
  }
  if (!Object.keys(thresholds).length) delete merged.thresholds;
  const overrides = changes(original, merged);
  if (overrides.length) merged.overrides = overrides;
  return merged;
}
