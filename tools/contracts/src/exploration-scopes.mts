import { isNumeric } from './exact.mjs';
import { budget, primitive, unknown } from './expression-values.mjs';
import { isOpaque } from './fixture-values.mjs';
import { receiverRules } from './receiver.mjs';
import { protocolOf } from './termination.mjs';
import { stringDomain } from './string-domain.mjs';
import type { Constraints, Parameter, Spec } from './model.mjs';
import type { Observations } from './exploration-model.mjs';

type ScopeField = Parameter & { receiver?: boolean };
const pathOf = (field: ScopeField) => field.receiver ? 'receiver' : 'arg.' + field.name;
interface ProtocolKeys {
  type: string;
  multiple: boolean;
  keys: Map<string, ScopeField>;
  samples?: KeySamples;
}
interface KeySamples {
  pool: Map<string, unknown>;
  truncated: boolean;
}
type Offer = (value: unknown) => boolean;
type HitLimit = (code: 'values', info: { reason: 'scope' }) => void;

// Один ключ должен пройти ограничения каждой операции на пути. Передаём
// генератору предложения, а не готовые аргументы. Каждый получатель заново
// проверяет свой тип и свои ограничения. Проверка экземпляра остаётся в trace.
export function scopeSamples(ir: Spec, hints: (operation: string, path: string) => Iterable<unknown> | undefined,
    observations: Observations, cap: number) {
  const operations = new Map(ir.operations.map(op => [op.id, op])), receivers = receiverRules(ir.rules);
  const protocols = new Map<string, ProtocolKeys>(), membership = new Map<string, ProtocolKeys[]>();
  for (const r of ir.rules) {
    if (r.kind === 'protocol' && r.args[1]) {
      protocols.set(r.owner, { type: r.args[1], multiple: r.args[2]?.instances === true, keys: new Map() });
    }
  }
  for (const r of ir.rules) {
    if (r.kind !== 'transition') continue;
    const protocol = protocols.get(protocolOf(r.args[0]));
    if (!protocol || protocol.keys.has(r.owner)) continue;
    const receiver = protocol.multiple && receivers.get(r.owner)?.args[0] === protocol.type;
    const inputs: ScopeField[] = receiver ? [{ type: protocol.type, name: 'receiver', optional: false, receiver }]
      : operations.get(r.owner)!.parameters.filter(p => p.type === protocol.type);
    if (inputs.length !== 1) continue;
    const field = inputs[0], key = r.owner + ':' + pathOf(field);
    protocol.keys.set(r.owner, field);
    const members = membership.get(key);
    if (members) members.push(protocol);
    else membership.set(key, [protocol]);
  }

  const paths = new Map<string, Set<string>>();
  for (const protocol of protocols.values()) {
    if (protocol.keys.size < 2) continue;
    for (const [owner, field] of protocol.keys) {
      if (!paths.has(owner)) paths.set(owner, new Set());
      paths.get(owner)!.add(pathOf(field));
    }
  }

  const observedKeys = new Map<string, KeySamples>();
  function add(samples: KeySamples, value: unknown, token?: string) {
    if (!primitive(value) && !isNumeric(value) && !isOpaque(value)) return;
    const key = token ?? budget().key(value);
    if (key === unknown || samples.pool.size === cap && !samples.pool.has(key)) {
      samples.truncated = true;
      return;
    }
    samples.pool.set(key, value);
  }
  function observationsFor(owner: string, path: string, field?: string) {
    const id = owner + ':' + path, found = observedKeys.get(id);
    if (found) return found;
    const samples: KeySamples = { pool: new Map(), truncated: false };
    // Один проход на вход. Даже повторы одного ключа расходуют лимит просмотра.
    let left = cap * 8;
    for (const call of observations.get(owner) ?? []) {
      if (!left--) { samples.truncated = true; break; }
      add(samples, field === undefined ? call.receiver : call.arg[field]);
      if (samples.truncated) break;
    }
    observedKeys.set(id, samples);
    return samples;
  }

  function collect(protocol: ProtocolKeys, name: string, base: Constraints[]) {
    const samples: KeySamples = { pool: new Map(), truncated: false };
    const constraints = new Map<string, Parameter>();
    for (const [owner, field] of protocol.keys) {
      const observed = observationsFor(owner, pathOf(field), field.receiver ? undefined : field.name);
      for (const [key, value] of observed.pool) add(samples, value, key);
      samples.truncated ||= observed.truncated;
      const signature = JSON.stringify([field.minLength, field.maxLength, field.pattern]);
      if (!constraints.has(signature)) {
        if (constraints.size === cap) samples.truncated = true;
        else constraints.set(signature, field);
      }
    }
    for (const [owner, field] of protocol.keys) {
      for (const value of hints(owner, pathOf(field)) ?? []) add(samples, value);
    }
    if (name === 'string' && constraints.size > 1) {
      const fields = [...constraints.values()];
      const common = stringDomain([...base, ...fields]).probe();
      if (common.status === 'witness') add(samples, common.value);
      else if (fields.length > 2) {
        // Разные ветви протокола могут иметь несовместимые ключи. Ищем
        // пересечения пар в пределах той же конечной выборки.
        let left = cap;
        pairs: for (let i = 0; i < fields.length; i++) {
          for (let j = i + 1; j < fields.length; j++) {
            if (!left--) { samples.truncated = true; break pairs; }
            add(samples, stringDomain([...base, fields[i], fields[j]]).probe().value);
          }
        }
      }
    }
    return samples;
  }

  function offerKeys(samples: KeySamples, offer: Offer, fail: HitLimit) {
    for (const value of samples.pool.values()) offer(value);
    if (samples.truncated) fail('values', { reason: 'scope' });
  }

  function offerSamples(key: string, name: string, bounds: [Constraints & { type: string }, ...Constraints[]],
      offer: Offer, fail: HitLimit) {
    for (const protocol of membership.get(key) ?? []) {
      if (protocol.keys.size < 2 || bounds[0].type !== protocol.type) continue;
      protocol.samples ??= collect(protocol, name, bounds.slice(1));
      offerKeys(protocol.samples, offer, fail);
    }
  }
  return { paths, offer: offerSamples,
    receivers: (owner: string, offer: Offer, fail: HitLimit) => offerKeys(observationsFor(owner, 'receiver'), offer, fail) };
}
