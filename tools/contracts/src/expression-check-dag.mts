import { conditionDag } from './condition-dag.mjs';
import { primitive } from './expression-values.mjs';
import type { ExpressionInfo, ExpressionOptions } from './expression-model.mjs';

const schemaObservations = new WeakMap<ExpressionOptions, () => number>();

/** Факты об операндах и ветвях в проверенном вхождении выражения. */
export interface AssertionTruth {
  fixed?: boolean;
  test?: boolean | null;
  children?: Map<number, AssertionTruth>;
}

export interface AssertionInspection {
  root?: AssertionTruth;
  checked?: boolean;
}

/** Схема стабильна в пределах обхода. Наблюдение, зависящее от адреса
 * выражения, меняет версию и требует повторной проверки этого фрагмента. */
export function useInspectionSchema(options: ExpressionOptions, observations: () => number) {
  schemaObservations.set(options, observations);
  return options;
}

export const inspectionSchemaObservations = (options: ExpressionOptions) => schemaObservations.get(options);

export function inspectionDagNodes() {
  const objects = new WeakSet<object>();
  const slots = new WeakMap<object, Set<string>>();
  return function first(x: unknown, owner?: object, slot?: string) {
    if (x && typeof x === 'object' && conditionDag(x)) {
      if (objects.has(x)) return false;
      objects.add(x);
      return true;
    }
    // Примитив является частью поля или позиции. Его значение само по
    // себе ничего не говорит об идентичности синтаксического узла.
    if (!owner || slot === undefined || !conditionDag(owner)) return true;
    let fields = slots.get(owner);
    if (!fields) slots.set(owner, fields = new Set());
    if (fields.has(slot)) return false;
    fields.add(slot);
    return true;
  };
}

export function reusableScalar(info: ExpressionInfo) {
  return !info.path && !info.selector && !info.binding && !info.guards && !info.elementGuards && !info.sources &&
    !info.sourceShape && !info.choice && !info.test?.binding && !info.test?.variable && !info.test?.access &&
    !info.trueEqualities && !info.membership && !info.presencePath && !info.presenceTest &&
    !info.element && !info.fields && !info.items &&
    (!info.fixed || primitive(info.fixed.value)) && (info.constant === undefined || primitive(info.constant));
}

// Даже равные результаты отдельных вычислений могут обозначать разные
// значения. common, проекции и факты используют идентичность описаний.
export function copyScalar(info: ExpressionInfo): ExpressionInfo {
  const { branches, checked, kinds, excluded, fixed, test } = info;
  return { ...info,
    ...(branches && { branches: { ...branches, yes: [...branches.yes], no: [...branches.no], excluded: [...branches.excluded] } }),
    ...(checked && { checked: [...checked] }),
    ...(kinds && { kinds: [...kinds] }),
    ...(excluded && { excluded: [...excluded] }),
    ...(fixed && { fixed: { ...fixed } }),
    ...(test && { test: { ...test } }),
  };
}
