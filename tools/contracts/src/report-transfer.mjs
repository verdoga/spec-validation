import { exactOps, isNumeric, parseInteger } from "./exact.mjs";
import { explicitType, fixtureType, isOpaque, opaqueValue, typedModel } from "./fixture-values.mjs";

// Только для JS API. postMessage сохраняет общие ссылки, но не прототипы,
// приватные поля Exact и типы фикстур из WeakMap. Помечаем исходные объекты
// по ссылкам, чтобы одноимённые поля произвольного JSON остались данными.
export function reportTypes(report) {
  const dictionaries = [], models = [], values = new Map();
  const seen = new WeakSet(), stack = [report];
  while (stack.length) {
    const object = stack.pop();
    if (seen.has(object)) continue;
    seen.add(object);
    if (Object.getPrototypeOf(object) === null) dictionaries.push(object);
    const type = fixtureType(object);
    if (type) models.push([object, type, explicitType(object)]);
    for (const key of Object.keys(object)) {
      const child = object[key];
      if (!child || typeof child !== "object") continue;
      if (isNumeric(child) || isOpaque(child)) {
        if (!values.has(child)) values.set(child, {type:fixtureType(child), refs:[]});
        values.get(child).refs.push([object, key]);
      } else stack.push(child);
    }
  }
  return {dictionaries, models, values};
}

export function restoreTypes({dictionaries, models, values}) {
  for (const object of dictionaries) Object.setPrototypeOf(object, null);
  for (const model of models) typedModel(...model);
  for (const [value, {type, refs}] of values) {
    const restored = type ? opaqueValue(value, type) : value.$integer !== undefined
      ? parseInteger(value.$integer) : exactOps.rational.run([value.$rational.join("/")], {spend:() => true});
    for (const [object, key] of refs) object[key] = restored;
  }
}
