import { validPath } from './expression-values.mjs';
import type { Diagnostic } from './model.mjs';
import type { Step } from './scenario-model.mjs';

export const stepIdentifier = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
export const stepField = stepIdentifier + '(?:\\.(?:' + stepIdentifier + '|[0-9]+))*';
const identifier = new RegExp('^(?:' + stepIdentifier + ')$', 'u');
const fieldPath = new RegExp('^(?:' + stepField + ')$', 'u');

export const stateFlowSelector = (alias: string, field: string) => alias + '.' + field;

// Одинаковая проверка границы сценария для Gherkin и шагов из API.
export function stateFlowOpenIssues(steps: readonly Step[], scenario: string): Diagnostic[] {
  if (!steps.some(step => step.action === 'stateFlowOpen')) return [];
  const last = steps.findLastIndex(step => step.action !== 'stateFlowOpen');
  const aliases = new Map<string, 'call' | 'given' | 'duplicate'>();
  const asserted = new Set<string>();
  const issues: Diagnostic[] = [];
  for (const [i, step] of steps.entries()) {
    if (step.action === 'call' || step.action === 'given') {
      aliases.set(step.alias, aliases.has(step.alias) ? 'duplicate' : step.action);
    }
    if (step.action !== 'stateFlowOpen') continue;
    const { alias, field, source } = step;
    const issue = (code: string, message: string) => issues.push({ severity: 'error', code, message, source, scenario });
    if (!validPath(alias) || !identifier.test(alias) || !validPath(field) || !fieldPath.test(field)) {
      issue('STATE_FLOW_OPEN_TARGET', 'Укажите псевдоним вызова и конкретный путь к полю снимка');
      continue;
    }
    const selector = stateFlowSelector(alias, field);
    if (i < last) issue('STATE_FLOW_OPEN_POSITION', 'Проверки открытых передач должны завершать сценарий');
    if (asserted.has(selector)) issue('STATE_FLOW_OPEN_DUPLICATE', 'Повтор проверки открытой передачи ' + selector);
    asserted.add(selector);
    const owner = aliases.get(alias);
    if (owner === 'duplicate') issue('DUPLICATE_ALIAS', 'Повтор псевдонима ' + alias);
    else if (owner !== 'call') issue('UNKNOWN_CALL', 'Не найден вызов ' + alias);
  }
  return issues;
}
