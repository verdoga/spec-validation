import { protocolOf } from './termination.mjs';
import { stringDomain } from './string-domain.mjs';
import type { Constraints, Parameter, Spec } from './model.mjs';
import type { Observations } from './exploration-model.mjs';

interface ProtocolKeys {
  type: string;
  keys: Map<string, Parameter>;
  samples?: { pool: Set<unknown>; truncated: boolean };
}

// Один ключ должен пройти ограничения каждой операции на пути. Передаём
// генератору предложения, а не готовые аргументы. Каждый получатель заново
// проверяет свой тип и свои ограничения. Проверка экземпляра остаётся в trace.
export function scopeSamples(ir: Spec, hints: (operation: string, path: string) => Iterable<unknown> | undefined,
    observations: Observations, cap: number) {
  const operations = new Map(ir.operations.map(op => [op.id, op]));
  const protocols = new Map<string, ProtocolKeys>(), membership = new Map<string, ProtocolKeys[]>();
  for (const r of ir.rules) {
    if (r.kind === 'protocol' && r.args[1]) protocols.set(r.owner, { type: r.args[1], keys: new Map() });
  }
  for (const r of ir.rules) {
    if (r.kind !== 'transition') continue;
    const protocol = protocols.get(protocolOf(r.args[0]));
    if (!protocol || protocol.keys.has(r.owner)) continue;
    const inputs = operations.get(r.owner)!.parameters.filter(p => p.type === protocol.type);
    if (inputs.length !== 1) continue;
    const field = inputs[0], key = r.owner + ':arg.' + field.name;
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
      paths.get(owner)!.add('arg.' + field.name);
    }
  }

  function collect(protocol: ProtocolKeys, name: string, base: Constraints[]) {
    const pool = new Set<unknown>(), constraints = new Map<string, Parameter>();
    let truncated = false;
    function add(value: unknown) {
      if (value === undefined || (value !== null && typeof value === 'object')) return;
      if (pool.size === cap && !pool.has(value)) { truncated = true; return; }
      pool.add(value);
    }
    for (const [owner, field] of protocol.keys) {
      const signature = JSON.stringify([field.minLength, field.maxLength, field.pattern]);
      if (!constraints.has(signature)) {
        if (constraints.size === cap) truncated = true;
        else constraints.set(signature, field);
      }
      for (const value of hints(owner, 'arg.' + field.name) ?? []) add(value);
      // Не добавляем все разные идентификаторы из большого набора сценариев.
      const observed = observations.get(owner)?.find(c => c.arg[field.name] !== undefined);
      if (observed) add(observed.arg[field.name]);
    }
    if (name === 'string' && constraints.size > 1) {
      const fields = [...constraints.values()];
      const common = stringDomain([...base, ...fields]).probe();
      if (common.status === 'witness') add(common.value);
      else if (fields.length > 2) {
        // Разные ветви протокола могут иметь несовместимые ключи. Ищем
        // пересечения пар в пределах той же конечной выборки.
        let left = cap;
        pairs: for (let i = 0; i < fields.length; i++) {
          for (let j = i + 1; j < fields.length; j++) {
            if (!left--) { truncated = true; break pairs; }
            add(stringDomain([...base, fields[i], fields[j]]).probe().value);
          }
        }
      }
    }
    return { pool, truncated };
  }

  function offerSamples(key: string, name: string, bounds: [Constraints & { type: string }, ...Constraints[]],
      offer: (value: unknown) => boolean, fail: (code: 'values', info: { reason: 'scope' }) => void) {
    for (const protocol of membership.get(key) ?? []) {
      if (protocol.keys.size < 2 || bounds[0].type !== protocol.type) continue;
      protocol.samples ??= collect(protocol, name, bounds.slice(1));
      for (const value of protocol.samples.pool) offer(value);
      if (protocol.samples.truncated) fail('values', { reason: 'scope' });
    }
  }
  return { paths, offer: offerSamples };
}
