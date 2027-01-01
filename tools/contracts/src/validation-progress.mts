import { AsyncLocalStorage } from "node:async_hooks";

export interface ValidationProgress {
  phase: string;
  group?: string;
  operation?: string;
  rule?: string;
  path?: string;
  unit?: string;
  completed?: number;
  total?: number;
  limit?: number;
  items?: number;
}

export type ProgressListener = (snapshot: ValidationProgress) => void;

interface Journal {
  phase: string;
  group?: string;
  hasPath?: boolean;
  hasRule?: boolean;
  at: number;
  publish: ProgressListener;
}

const context = new AsyncLocalStorage<Journal>();
const interval = 250;
export const progressPrefix = "SPEC_VALIDATION_CHECKPOINT=";

export function withProgress<T>(publish: ProgressListener, action: () => T): T {
  return context.run({phase:"input", at:-Infinity, publish}, action);
}

export function progressPhase(phase: string): void {
  const journal = context.getStore();
  if (!journal) return;
  journal.phase = phase;
  journal.group = undefined;
  journal.at = -Infinity;
  journal.publish({phase});
}

// После паузы фиксируем следующий элемент перед его обработкой. Счётчик
// включает только элементы, обработка которых уже закончилась.
export function progressGroup(group: string, unit?: string, total?: number, limit?: number) {
  const journal = context.getStore();
  if (!journal) return;
  const phase = journal.phase;
  const shorten = (value?: string) => value && (value.length > 160 ? value.slice(0, 159) + "…" : value);
  return (completed: number, operation?: string, path?: string, rule?: string, items?: number) => {
    if (journal.phase !== phase) return;
    const at = performance.now();
    const sameGroup = journal.group === group;
    if (sameGroup && at - journal.at < interval && (!path || journal.hasPath) && (!rule || journal.hasRule)) return;
    journal.group = group;
    journal.hasPath = !!path || sameGroup && journal.hasPath;
    journal.hasRule = !!rule || sameGroup && journal.hasRule;
    journal.at = at;
    journal.publish({phase, group, operation:shorten(operation), path:shorten(path), rule:shorten(rule),
      unit, ...(unit && {completed}), total, limit, items});
  };
}

export function progressText({phase, group, operation, path, rule, unit, completed, total, limit, items}: ValidationProgress) {
  const location = [operation && `операция ${operation}`, path && `путь ${path}`, rule && `правило ${rule}`].filter(Boolean);
  const count = completed === undefined ? undefined : `${unit} ${completed}${total === undefined ? "" : "/" + total}`;
  const details = [group, ...location, count, limit === undefined ? undefined : `лимит ${limit}`,
    items === undefined ? undefined : `полей и сравнений в операции ${items}`].filter(Boolean);
  return `Последняя отметка, фаза ${phase}${details.length ? " — " + details.join(", ") : ""}. Полный отчёт недоступен.`;
}

export class ValidationInterrupted extends Error {
  constructor(error: unknown, readonly progress: ValidationProgress) {
    super(error instanceof Error ? error.message : String(error), {cause:error});
  }
}
