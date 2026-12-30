import type { Rule } from "./model.mjs";

export const optionPositions = new Map([
  ["call", 2], ["transition", 3], ["flow", 4], ["derive", 5], ["inputFlow", 3], ["returnFlow", 3],
]);
const conditional = new Set([
  "reads", "writes", "creates", "invalidates", "consumes", "acquires", "releases", "exclusive",
  "atomic", "emits", "handles", "trigger", "authorizedBy", "forbids", "finally", "waitsFor", "compensates",
]);

export function predicatePosition(kind: string, args: Rule["args"]): [argument: number, member?: string] | undefined {
  if (["requires", "ensures", "invariant"].includes(kind)) return [0];
  if (kind === "stateFlow") return [0, "when"];
  const i = optionPositions.get(kind);
  if (i !== undefined) return args[i + 1] === undefined ? [i, "when"] : [i + 1];
  if (conditional.has(kind)) return [1];
}

export function predicate({ kind, args }: Rule): unknown {
  const position = predicatePosition(kind, args);
  if (!position) return;
  const [i, member] = position;
  return member === undefined ? args[i] : args[i]?.[member];
}
