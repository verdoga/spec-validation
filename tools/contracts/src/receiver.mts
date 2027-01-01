import { budget, unknown } from './expression-values.mjs';
import type { Rule } from './model.mjs';

export function receiverRules(rules: readonly Rule[]) {
  const receivers = new Map<string, Rule>();
  for (const rule of rules) if (rule.kind === 'receiver' && !receivers.has(rule.owner)) {
    receivers.set(rule.owner, rule);
  }
  return receivers;
}

export function receiverKey(value: unknown, meter = budget()) {
  return value === '' ? unknown : meter.key(value);
}
