import { record, validPath } from './expression-values.mjs';
import { sitePath } from './iterations.mjs';
import { outcomeTypeTests } from './outcome-conditions.mjs';
import type { Operation, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export interface StateFlow {
  mode: 'store' | 'close';
  state: string;
  value: string;
  key: string[];
}

export function stateFlow(rule: Rule): StateFlow | undefined {
  const [options] = rule.args;
  if (rule.kind !== 'stateFlow' || !record(options)) return;
  const { mode, state, value, key } = options;
  if ((mode !== 'store' && mode !== 'close') || !validPath(state) || !validPath(value) ||
      !Array.isArray(key) || !key.length) return;
  if (!(mode === 'store' ? state.startsWith('new.data.') : state.startsWith('old.data.'))) return;
  const distinct = new Set<string>();
  for (const path of key) {
    if (!validPath(path) || path.split('.').length > 64 || distinct.has(path)) return;
    distinct.add(path);
  }
  if (state.split('.').length > 64 || value.split('.').length > 64) return;
  return { mode, state, value, key };
}

export function stateFlowSlot(model: string, path: string, signature?: string[][]) {
  return 'state-flow:' + JSON.stringify([model, path.slice('old.data.'.length), signature]);
}

export function stateFlowTypes(index: TypeIndex) {
  const scalar = outcomeTypeTests(index);
  function project(type: string | undefined, fields: string[]) {
    if (!type) return;
    const values = index.flowTypes(type, fields.length ? fields.join('.') : undefined, { parent: true });
    if (values?.length && values.every(type => index.known(type) &&
        !['unknown', 'void', 'never'].includes(type.replace(/^TypeSpec\./, '')))) return values;
  }
  function keyTypes({ key }: StateFlow, operation: Operation, snapshot: Rule, receiverType?: string) {
    const [model, scope] = snapshot.args;
    if (scope && receiverType === scope && !key.includes('receiver')) {
      return { error: 'Ключ должен включать receiver типа ' + scope };
    }
    const signature: string[][] = [];
    for (const path of key) {
      if (path === 'receiver') {
        if (!index.scalar(receiverType)) return { error: 'Для ключа receiver нужен @receiver со скалярным типом' };
        signature.push([receiverType]);
        continue;
      }
      const [root, name, ...fields] = path.split('.');
      const type = root === 'arg' ? operation.parameters.find(p => p.name === name)?.type :
        (root === 'old' || root === 'new') && name === 'data' && fields.length ? model : undefined;
      const types = project(type, fields);
      if (!types || !types.every(type => ['Enum', 'Scalar'].includes(index.types.get(type)?.kind ?? '') ||
          (['string', 'number', 'boolean'] as const).some(kind => scalar(type, kind, 'is') === true))) {
        return { error: 'Нужен путь к типизированному скалярному компоненту ключа ' + path };
      }
      signature.push([...new Set(types)].sort());
    }
    if (scope && receiverType !== scope &&
        !operation.parameters.some(p => !p.optional && p.type === scope && key.includes('arg.' + p.name))) {
      return { error: 'Ключ должен включать аргумент области снимка типа ' + scope };
    }
    return { signature };
  }
  return { project, keyTypes };
}

export type ValuePath = { site?: string; fields: string[] } & (
  | { root: 'result'; parameter?: never }
  | { root: 'arg'; parameter: string }
);

export function stateFlowValue({ mode, value }: StateFlow, lookup: (site: string) => unknown): ValuePath | undefined {
  const child = sitePath(value, lookup);
  if (child && child.root !== 'steps') return;
  const [root, ...parts] = child?.parts ?? value.split('.');
  const site = child?.site;
  if (mode === 'store' && root === 'result') return { root, site, fields: parts };
  if (mode === 'close' && root === 'arg' && parts.length) {
    const [parameter, ...fields] = parts;
    return { root, site, parameter, fields };
  }
}
