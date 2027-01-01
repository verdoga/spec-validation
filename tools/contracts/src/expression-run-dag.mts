import { types } from 'node:util';
import { conditionArgumentLimits, conditionDag } from './condition-dag.mjs';
import { missing, primitive, read, unknown } from './expression-values.mjs';
import type { Numeric } from './exact.mjs';
import type { EvaluationObserver, SourceSlot } from './expression-run.mjs';

type Observe = (path: string, expr: object, left: Numeric, right: Numeric) => void;
const observers = new WeakMap<EvaluationObserver, Observe>();

// Внутренние наблюдатели сохраняют значения без вызова кода проекта.
export function observeOccurrences(observer: EvaluationObserver, add: Observe) {
  observers.set(observer, add);
  return observer;
}

export function occurrenceObserver(observed?: EvaluationObserver) {
  return observed && observers.get(observed);
}

interface Comparison {
  expr: object;
  left: Numeric;
  right: Numeric;
}

interface Branch {
  suffix: string;
  absolute: boolean;
  occurrence: Occurrence;
}

type Observation = Comparison | Branch;
interface Journal {
  origin: string;
  count: number;
}

export const maxJournalEntries = 524_288;

export function observationRecording(limit: number) {
  let entries: WeakMap<Journal, Observation[]> | undefined = new WeakMap();
  let countEntries = 0, full = false;
  return {
    get full() { return full; },
    get: (journal: Journal) => entries?.get(journal),
    reserve(count: number) {
      if (count > limit) entries = undefined;
      if (!entries) return false;
      if (countEntries === maxJournalEntries) {
        entries = undefined;
        full = true;
        return false;
      }
      countEntries++;
      return true;
    },
    add(journal: Journal, entry: Observation) {
      if (!entries) return;
      const found = entries.get(journal);
      if (found) found.push(entry);
      else entries.set(journal, [entry]);
    },
  };
}

export interface Occurrence {
  path: string;
  journal: Journal;
  recording?: ReturnType<typeof observationRecording>;
}

export function atOccurrence(path: string, recording?: Occurrence['recording']): Occurrence {
  return { path, journal: { origin: path, count: 0 }, recording };
}

export function recordComparison({ journal, recording }: Occurrence, expr: object, left: Numeric, right: Numeric) {
  journal.count++;
  if (recording?.reserve(journal.count)) recording.add(journal, { expr, left, right });
}

export function attach(parent: Occurrence, child: Occurrence, suffix: string, absolute: boolean) {
  if (!child.journal.count) return;
  parent.journal.count = Math.min(conditionArgumentLimits.expandedNodes + 1, parent.journal.count + child.journal.count);
  if (parent.recording?.reserve(parent.journal.count)) parent.recording.add(parent.journal, { suffix, occurrence: child, absolute });
}

interface Rebase {
  origin: string;
  target: string;
  outer?: Rebase;
}

function atDeclaration(path: string, rebase?: Rebase): { path: string; rebase?: Rebase } {
  if (!rebase) return { path };
  const { origin, target, outer } = rebase;
  // Вызов внешней функции покидает перенесённое поддерево. При обходе
  // её тела учитываем только переносы, охватывающие место объявления.
  if (path !== origin && !path.startsWith(origin + '.') && !path.startsWith(origin + '[')) {
    return atDeclaration(path, outer);
  }
  const parent = atDeclaration(target + path.slice(origin.length), outer);
  return { path: parent.path, rebase: parent.rebase === outer ? rebase : { origin, target, outer: parent.rebase } };
}

export function replay(root: Occurrence, observe: Observe) {
  function visit({ path: target, journal, recording }: Occurrence, path: string, outer?: Rebase) {
    // Вызов записывает сравнения в месте объявления. Если общее
    // поддерево перенеслось, сдвигаем только объявления внутри него.
    const rebase = target === journal.origin ? outer : { origin: journal.origin, target, outer };
    for (const entry of recording?.get(journal) ?? []) {
      if ('occurrence' in entry) {
        const child = entry.absolute ? atDeclaration(entry.suffix, rebase) : { path: path + entry.suffix, rebase };
        visit(entry.occurrence, child.path, child.rebase);
      } else {
        observe(path, entry.expr, entry.left, entry.right);
      }
    }
  }
  visit(root, root.path);
}

interface Reused {
  value: unknown;
  provenance?: SourceSlot;
  tracePath?: string;
  journal?: Journal;
}

type Depths = Map<number, Reused>;
type Nodes = WeakMap<object, Depths>;

export function evaluationMemo() {
  let contexts = new WeakMap<object, WeakMap<object, Nodes>>();
  let generation = 0, limits = 0;
  return {
    get generation() { return generation; },
    get limits() { return limits; },
    limit() { limits++; },
    invalidate() {
      contexts = new WeakMap();
      generation++;
    },
    node(expr: unknown, context: object, scope: object) {
      if (!expr || typeof expr !== 'object' || !conditionDag(expr)) return;
      let scopes = contexts.get(context);
      if (!scopes) contexts.set(context, scopes = new WeakMap());
      let nodes = scopes.get(scope);
      if (!nodes) scopes.set(scope, nodes = new WeakMap());
      let depths = nodes.get(expr);
      if (!depths) nodes.set(expr, depths = new Map());
      return depths;
    },
  };
}

export type EvaluationMemo = ReturnType<typeof evaluationMemo>;

export const scalar = (value: unknown) => primitive(value) || value === missing || value === unknown;

function ordinaryPrototype(value: object): object | null | undefined {
  if (types.isProxy(value)) return;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto === null || proto === Object.prototype || proto === Array.prototype) return proto;
}

export function dataAccess(value: unknown, key?: string): boolean {
  if (value === null || typeof value !== 'object' && typeof value !== 'function') {
    return key === undefined;
  }
  const proto = ordinaryPrototype(value);
  if (proto === undefined) return false;
  if (key === undefined) {
    return Reflect.ownKeys(value).every(field => {
      const property = Object.getOwnPropertyDescriptor(value, field)!;
      return !property.enumerable || 'value' in property;
    });
  }
  const property = Object.getOwnPropertyDescriptor(value, key) ?? (proto && Object.getOwnPropertyDescriptor(proto, key)) ??
    (proto === Array.prototype && Object.getOwnPropertyDescriptor(Object.prototype, key));
  return !property || 'value' in property;
}

export function watchEvaluationAccess(memo: EvaluationMemo, value: unknown, key?: string) {
  if (!dataAccess(value, key)) memo.invalidate();
}

// Проверка дескриптора не вызывает геттер. При нестандартном свойстве
// продолжаем исходное чтение с того же сегмента и сбрасываем кеш.
export function readDuringEvaluation(memo: EvaluationMemo, obj: unknown, path: string, root = true): unknown {
  const keys = path.split('.');
  for (let i = 0; i < keys.length; i++) {
    if (obj === null || typeof obj !== 'object') return read(obj, keys.slice(i).join('.'), root);
    const key = keys[i];
    if (ordinaryPrototype(obj) !== undefined) {
      const property = Object.getOwnPropertyDescriptor(obj, key);
      if (!property) return root ? unknown : missing;
      if ('value' in property) {
        obj = property.value;
        root = false;
        continue;
      }
    }
    memo.invalidate();
    return read(obj, keys.slice(i).join('.'), root);
  }
  return obj === undefined || typeof obj === 'number' && !Number.isFinite(obj) ? unknown : obj;
}

export function plainArray(value: unknown) {
  return !types.isProxy(value) && Array.isArray(value);
}
