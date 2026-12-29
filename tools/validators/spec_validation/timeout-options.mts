import { inspect } from "node:util";

// Лимит setTimeout — 2^31 - 1 миллисекунд.
export const MAX_SECONDS = 2_147_483;
export const CONTRACT_PHASES = [
  "input", "cache", "compile", "check", "graphs", "formalization", "scenarios", "sensitivity",
  "mutations", "dataflow", "resources", "system", "completeness", "boundaries", "termination", "exploration",
  "impact", "complexity", "minimize", "quality",
  "gherkin", "coverage", "reachability", "counterexamples", "structural", "data", "behavior",
] as const;
export const NAMES = ["schema", "typespec", "structurizr", "links", "contracts", ...CONTRACT_PHASES] as const;
export type TimeoutName = typeof NAMES[number];
export type ContractPhase = typeof CONTRACT_PHASES[number];
export type Timeouts = Partial<Record<TimeoutName, number>>;

const names = new Set<string>(NAMES);
const phases = new Set<string>(CONTRACT_PHASES);

export function isContractPhase(name: string): name is ContractPhase {
  return phases.has(name);
}

export function validateTimeouts(settings: unknown, fractional?: ReadonlySet<string>): asserts settings is Timeouts {
  if (!settings || typeof settings !== "object" || Array.isArray(settings) || !Object.keys(settings).length) {
    throw new Error("timeouts — требуется непустой объект");
  }
  for (const [name, value] of Object.entries(settings)) {
    if (!names.has(name)) throw new Error("timeouts — неизвестная проверка или этап " + inspect(name));
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_SECONDS || fractional?.has(name)) {
      throw new Error(`timeouts.${name} — нужны целые секунды от 0 до ${MAX_SECONDS}`);
    }
  }
}

export function parseTimeouts(values: readonly string[]): Timeouts {
  const settings = new Map<string, number>();
  for (const value of values) {
    const index = value.indexOf("=");
    const name = value.slice(0, index);
    const seconds = value.slice(index + 1);
    if (index <= 0 || !/^[0-9]+$/.test(seconds)) {
      throw new Error("Ожидается --timeout NAME=SECONDS, получено " + inspect(value));
    }
    if (settings.has(name)) throw new Error("Повтор --timeout для " + name);
    const digits = seconds.replace(/^0+/, "");
    if (digits.length > String(MAX_SECONDS).length) {
      throw new Error(`--timeout ${name} — максимум ${MAX_SECONDS} секунд`);
    }
    settings.set(name, Number(digits));
  }
  const limits = Object.fromEntries(settings);
  if (settings.size) validateTimeouts(limits);
  return limits;
}
