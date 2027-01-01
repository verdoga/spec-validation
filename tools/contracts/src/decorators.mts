import type { DecoratorApplication, DecoratorArgument, DecoratorContext, Type } from "@typespec/compiler";

// Компилятор может загрузить библиотеку из собственного node_modules проекта.
// Символ даёт доступ к данным в той же программе при двух экземплярах пакета.
export const ruleKey = Symbol.for("@spec-validation/contracts/rules/v1");

const names = [
  "snapshot", "receiver", "stateFlow", "recoveryPlan",
  "protocol", "transition", "outcome", "call", "flow", "derive", "inputFlow", "returnFlow",
  "requires", "ensures", "invariant", "formalizationException",
  "reads", "writes", "creates", "consumes", "invalidates",
  "acquires", "releases", "exclusive", "atomic",
  "emits", "handles", "trigger", "authorizedBy",
  "forbids", "finally", "compensates", "waitsFor",
  "async", "idempotent", "cancellable", "timeout", "retry", "scheduled",
  "parallel", "join", "delivers",
] as const;

export interface CapturedRule {
  kind: typeof names[number];
  args: DecoratorArgument["jsValue"][];
  node: NonNullable<DecoratorApplication["node"]>;
}

// Разрешение ссылок и проверки выполняются после связывания всех файлов.
// Не сериализуем неполные типы и не сохраняем состояние между компиляциями.
function capture(kind: CapturedRule["kind"]) {
  return ({ program, decoratorTarget }: DecoratorContext, target: Type, ...args: CapturedRule["args"]) => {
    const rules: Map<Type, CapturedRule[]> = program.stateMap(ruleKey);
    let records = rules.get(target);
    if (!records) rules.set(target, records = []);
    // Для @ и @@ из TypeSpec это узел применения. Более широкий тип
    // decoratorTarget учитывает также программный вызов декоратора из JS.
    records.push({kind, args, node: decoratorTarget as CapturedRule["node"]});
  };
}

export const $decorators = {
  Spec: Object.fromEntries(names.map(name => [name, capture(name)])),
};
