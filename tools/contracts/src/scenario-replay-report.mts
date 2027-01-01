import type { Diagnostic, SourceLocation } from './model.mjs';
import type { ScenarioPathTarget } from './partial-paths.mjs';
import type { Rejection } from './scenario-model.mjs';

export interface ScenarioReplay {
  id: string;
  name: string;
  source: SourceLocation;
  status: 'passed' | 'invalid' | 'unknown' | 'blocked';
  /** Индексы причин связанной области, исключивших сценарий из проверки. */
  causes: number[];
  /** Индексы причин локальной области, если они остановили повтор. */
  localCauses?: number[];
  target?: ScenarioPathTarget;
  diagnostics: Diagnostic[];
  /** Ожидаемое нарушение, подтверждённое симулятором. */
  rejection?: Rejection;
}

const statusLabels: Record<ScenarioReplay['status'], string> = {
  passed: 'пройден', invalid: 'нарушение', unknown: 'недостаточно данных', blocked: 'заблокирован',
};

const location = ({ file, line, column }: NonNullable<Diagnostic['source']>) =>
  [file, line, column].filter(part => part !== undefined).join(':');

export function* scenarioReplayLines(replays: readonly ScenarioReplay[] = []) {
  if (!replays.length) return;
  const limit = 5;
  yield 'Диагностический повтор сценариев вне зачёта';
  for (const { name, source, status, causes, localCauses, diagnostics, rejection } of replays.slice(0, limit)) {
    const detail = diagnostics[0] ?? rejection;
    const reason = detail ? ` — ${detail.code} (${location(detail.source ?? source)})` : '';
    const description = diagnostics.length ? ' — ' + diagnostics[0].message : '';
    const local = localCauses?.length ? ' (локальные причины ' + localCauses.join(', ') + ')' : '';
    yield `  ${name} (${location(source)}) — ${statusLabels[status]}${reason}${description}` +
      ` (связанные причины ${causes.join(', ')})${local}`;
  }
  if (replays.length > limit) yield `  Остальные сценарии (${replays.length - limit}) — --format json`;
}
