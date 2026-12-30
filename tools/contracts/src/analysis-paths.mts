import { createHash } from 'node:crypto';
import { restrictVariants } from './expression-types.mjs';
import { sitePath } from './iterations.mjs';
import type { PathGuard, PathMode } from './expression-model.mjs';
import type { Operation, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

interface Context {
  ops: ReadonlyMap<string, Operation>;
  protocols: ReadonlyMap<string, unknown>;
  snapshots: ReadonlyMap<string, Rule>;
  call(owner: string, site: string): Rule | undefined;
  report: ReportRule;
}

interface ProjectionFailure {
  depth: number;
  types: Set<string>;
}

export function pathAnalysis({ types, properties, accepts }: TypeIndex, { ops, protocols, snapshots, call, report }: Context) {
  // Узкое статическое знание. Объединение с разными допустимыми типами оставляем динамическим.
  const base = (type: string | undefined): string => {
    const seen = new Set<string>();
    while (type && !seen.has(type)) {
      seen.add(type);
      const t = types.get(type);
      if (['string', 'boolean', 'null'].includes(type)) return type;
      if (/^(?:numeric|integer|safeint|u?int\d+|float\d*|decimal\d*|-?\d+(?:\.\d+)?)$/.test(type)) return 'number';
      // Идентификатор массива строковых литералов тоже начинается с кавычки.
      if (t?.kind === 'Array' || t?.kind === 'Tuple') return 'array';
      if (type.startsWith('"')) return 'string';
      if (type === 'true' || type === 'false') return 'boolean';
      if (t?.kind === 'Model' || t?.kind === 'Record') return 'object';
      type = t?.base;
    }
    return 'dynamic';
  };
  const projection = { base, properties, accepts, types };
  function project(type: string, parts: string[], mode: PathMode, guards?: PathGuard[],
      failure?: ProjectionFailure): string[] {
    let current = new Set([type]);
    // Каждую пару (тип, позиция в пути) посещаем один раз. Варианты
    // объединения могут иметь общие подтипы или циклические ссылки.
    for (let i = 0; i <= parts.length && current.size; i++) {
      const part = parts[i], next = new Set<string>();
      const index = /^(0|[1-9]\d*)$/.test(part) && Number(part) < 0xffffffff;
      const restricted = guards?.filter(g => g.tail === parts.length - i);
      for (const id of current) {
        if (id === 'unknown') return ['dynamic'];
        const t = types.get(id);
        if (t?.variants) {
          for (const variant of t.variants) current.add(variant);
          continue;
        }
        if (restricted?.length && !restrictVariants(current, id, t, mode, restricted, projection)) continue;
        if (part === undefined) {
          next.add(mode === 'probe' ? id : mode === 'record' && t?.kind === 'Record' ? 'record' : base(id));
        } else {
          if (t?.kind === 'Tuple' && part === '*') {
            if (!t.elements.length) return ['dynamic'];
            for (const element of t.elements) next.add(element);
            continue;
          }
          const target = t?.kind === 'Tuple' ? index ? t.elements[Number(part)] : undefined :
            properties(id).get(part)?.type ?? (t?.kind === 'Record' || index || part === '*' ? t?.element : undefined);
          if (target !== undefined) next.add(target);
          else if (failure && i >= failure.depth) {
            if (i > failure.depth) {
              failure.depth = i;
              failure.types.clear();
            }
            failure.types.add(id);
          }
        }
      }
      current = next;
    }
    return [...current];
  }
  function checkPath(rule: Rule, path: string, mode: PathMode, selector = path, outcome?: string, guards?: PathGuard[],
      owner = rule.owner, expressionPath?: string, reportIssue = report) {
    const failure: ProjectionFailure | undefined = expressionPath !== undefined && mode === undefined
      ? { depth: -1, types: new Set() } : undefined;
    const invalid = () => {
      if (mode === 'probe') return;
      // Другие результаты операции могут отсеяться раньше. Для сравнения
      // причин нужны типы, дошедшие до самого глубокого ошибочного сегмента.
      const names = failure?.types.size ? [...failure.types].sort() : undefined;
      // Сохраняем прежнее разбиение причин внутри прогона. Тип с координатами
      // в имени не служит свидетельством тождества между двумя прогонами.
      const context = names && (names.some(name => /anonymous:[^\s<>]+:\d+:\d+/.test(name)) ? 'anonymous:' : '') +
        createHash('sha256').update(JSON.stringify([failure!.depth, names])).digest('hex');
      reportIssue(rule, 'condition.path', 'Неизвестный путь ' + path, 'error', {
        expressionPath, conditionPath: { path, selector, ...(context !== undefined && { context }) },
      });
      return 'dynamic';
    };
    let op = ops.get(owner);
    let [root, ...parts] = selector.split('.');
    if (root === 'parent' || (root === 'self') !== !!rule.subject) return invalid();
    if (root === 'time' || root === 'index' || root === 'event') {
      if (parts.length) return invalid();
      return root === 'event' ? 'string' : 'number';
    }
    if (root === 'iteration') return path === 'iteration.index' ? 'number' : invalid();
    if (root === 'steps' || root === 'history') {
      const lookup = (name: string) => call(owner, name);
      const match = sitePath(selector, lookup);
      if (!match) return invalid();
      op = ops.get(lookup(match.site)!.args[1]);
      if (root === 'history') {
        if (!match.parts.length) return 'array';
        const index = match.parts.shift()!;
        if (index !== '*' && (!/^(0|[1-9]\d*)$/.test(index) || Number(index) >= 0xffffffff)) return invalid();
      }
      [root, ...parts] = match.parts;
      if (!root) return 'object';
      if (root === 'type' && !parts.length) return 'string';
      if (root !== 'arg' && root !== 'result') return invalid();
    }
    const dataPath = (root === 'old' || root === 'new') && parts[0] === 'data' && snapshots.get(owner);
    if (!dataPath && ['state', 'old', 'new'].includes(root) && parts.length) {
      const name = parts.join('.');
      if (protocols.has(name)) return 'string';
      if ([...protocols.keys()].some(n => n.startsWith(name + '.'))) return 'object';
      return invalid();
    }
    let candidates;
    if (dataPath) {
      candidates = project(dataPath.args[0], parts.slice(1), mode, guards, failure);
    } else if (root === 'self' && rule.subject) {
      candidates = project(rule.subject.type, parts, mode, guards, failure);
    } else if (root === 'arg') {
      if (!parts.length) return 'object';
      const p = op?.parameters.find(p => p.name === parts[0]);
      candidates = p ? project(p.type, parts.slice(1), mode, guards, failure) : [];
    } else if (root === 'result') {
      candidates = op?.returns.flatMap(t => outcome === undefined || outcome === t
        ? project(t, parts, mode, guards, failure) : []) ?? [];
    } else return 'dynamic';
    if (mode === 'probe') return candidates;
    if (mode === 'kinds') return [...new Set(candidates)];
    if (mode === 'record') return candidates.length > 0 && candidates.every(t => t === 'record');
    if (!candidates.length) return invalid();
    const kinds = new Set(candidates);
    return kinds.size === 1 ? candidates[0] : [...kinds];
  }

  return { base, checkPath };
}
