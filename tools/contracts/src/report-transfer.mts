import { exactOps, isNumeric, parseInteger, type Numeric } from "./exact.mjs";
import { explicitType, fixtureType, isOpaque, opaqueValue, typedModel } from "./fixture-values.mjs";

// Через structured clone передаются только собственные поля объектов.
type WireValue = Pick<Exclude<Numeric, number>, "$integer" | "$rational">
  | Pick<NonNullable<ReturnType<typeof opaqueValue>>, "$opaque">;
type Reference = [owner: Record<string, unknown>, key: string];
interface ValueMetadata {
  type?: string;
  refs: Reference[];
}
export interface ReportTypes {
  dictionaries: object[];
  models: [model: object, type: string, explicit?: string][];
  values: Map<WireValue, ValueMetadata>;
}

// Только для JS API. postMessage сохраняет общие ссылки, но не прототипы,
// приватные поля Exact и типы фикстур из WeakMap. Помечаем исходные объекты
// по ссылкам, чтобы одноимённые поля произвольного JSON остались данными.
export function reportTypes(report: object): ReportTypes {
  const dictionaries: object[] = [], models: ReportTypes["models"] = [], values = new Map<WireValue, ValueMetadata>();
  const seen = new WeakSet<object>(), stack = [report];
  while (stack.length) {
    const object = stack.pop() as Record<string, unknown>;
    if (seen.has(object)) continue;
    seen.add(object);
    if (Object.getPrototypeOf(object) === null) dictionaries.push(object);
    const type = fixtureType(object);
    if (type) models.push([object, type, explicitType(object)]);
    for (const key of Object.keys(object)) {
      const child = object[key];
      if (!child || typeof child !== "object") continue;
      if (isNumeric(child) || isOpaque(child)) {
        let metadata = values.get(child);
        if (!metadata) {
          metadata = {type:fixtureType(child), refs:[]};
          values.set(child, metadata);
        }
        metadata.refs.push([object, key]);
      } else stack.push(child);
    }
  }
  return {dictionaries, models, values};
}

export function restoreTypes({dictionaries, models, values}: ReportTypes) {
  for (const object of dictionaries) Object.setPrototypeOf(object, null);
  for (const model of models) typedModel(...model);
  for (const [value, {type, refs}] of values) {
    const restored = "$opaque" in value ? opaqueValue(value, type!) : value.$integer !== undefined
      ? parseInteger(value.$integer) : exactOps.rational.run([value.$rational!.join("/")], {spend:() => true});
    for (const [object, key] of refs) object[key] = restored;
  }
}
