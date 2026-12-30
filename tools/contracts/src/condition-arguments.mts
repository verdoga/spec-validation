import { conditionDag } from "./condition-dag.mjs";
import type { Rule } from "./model.mjs";
import { predicatePosition } from "./rule-predicate.mjs";

type RuleArguments = Pick<Rule, "kind" | "args">;

export function conditionWhen({kind, args}: RuleArguments) {
  const position = predicatePosition(kind, args);
  if (position?.[1] !== "when") return;
  const [index] = position;
  const options: unknown = args[index];
  if (options && typeof options === "object" && !Array.isArray(options) && Object.hasOwn(options, "when")) {
    return {index, options:options as Record<string, unknown>};
  }
}

export function* markedConditionArguments(rule: RuleArguments): Generator<[index: number, value: object, member?: "when"]> {
  const when = conditionWhen(rule);
  for (const [index, value] of rule.args.entries()) {
    if (conditionDag(value)) yield [index, value];
    else if (when?.index === index && conditionDag(when.options.when)) yield [index, when.options.when as object, "when"];
  }
}
