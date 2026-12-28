// Компилятор может загрузить библиотеку из собственного node_modules проекта.
// Символ даёт доступ к данным в той же программе при двух экземплярах пакета.
export const ruleKey = Symbol.for("@spec-validation/contracts/rules/v1");

const names = [
  "snapshot",
  "protocol", "transition", "call", "flow", "derive", "inputFlow", "returnFlow",
  "requires", "ensures", "invariant", "formalizationException",
  "reads", "writes", "creates", "consumes", "invalidates",
  "acquires", "releases", "exclusive", "atomic",
  "emits", "handles", "trigger", "authorizedBy",
  "forbids", "finally", "compensates", "waitsFor",
  "async", "idempotent", "cancellable", "timeout", "retry", "scheduled",
  "parallel", "join", "delivers",
];

// Разрешение ссылок и проверки выполняются после связывания всех файлов.
// Не сериализуем неполные типы и не сохраняем состояние между компиляциями.
function capture(kind) {
  return ({ program, decoratorTarget }, target, ...args) => {
    const rules = program.stateMap(ruleKey);
    if (!rules.has(target)) rules.set(target, []);
    rules.get(target).push({kind, args, node: decoratorTarget});
  };
}

export const $decorators = {
  Spec: Object.fromEntries(names.map(name => [name, capture(name)])),
};
