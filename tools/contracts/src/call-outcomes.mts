export type CallOutcome = string | boolean;

export function acceptsOutcome(selector: CallOutcome, type?: string) {
  return typeof selector === 'boolean' ? type === 'boolean' || type === String(selector) : type === selector;
}

export function booleanOutcomeValue(type?: string, value?: unknown) {
  if (type === 'false') return false;
  if (type === 'true') return true;
  if (type === 'boolean' && typeof value === 'boolean') return value;
}

export function matchesOutcome(selector: CallOutcome, type?: string, value?: unknown) {
  return typeof selector === 'string' ? selector === type : booleanOutcomeValue(type, value) === selector;
}
