import { validPath } from './expression-values.mjs';
import { acceptsOutcome, type CallOutcome } from './call-outcomes.mjs';
import { predicate } from './coverage.mjs';
import { inspect } from './expression-check.mjs';
import { collectionExpr, repeating, sequencePath, stopOutcomes, type CallOptions } from './iterations.mjs';
import type { Operation, Parameter, ReportRule, Rule } from './model.mjs';
import type { TypeIndex } from './trace-types.mjs';

type PlanPath = NonNullable<ReturnType<typeof sequencePath>>;
interface Context {
  index: TypeIndex;
  ops: ReadonlyMap<string, Operation>;
  lookup(site: string): Rule | undefined;
  snapshot?: Rule;
  report: ReportRule;
  link(rule: Rule, operation: Operation, path: PlanPath, results: string[]): void;
}
type Sites = Map<string, Rule>;
interface Group { first: Rule; sites: Sites; invalid?: boolean }
interface Branch {
  source: string;
  outcome: string;
  common: Rule[];
  selected: Rule[];
  sources: Map<Rule, string[]>;
}

// Обходим путь один раз для всей группы. Ни один вариант объединения
// не должен допускать пропуск обязательного поля или иной вид коллекции.
function rows(index: TypeIndex, roots: string[], fields: string[], observed = false) {
  function leaves(ids: Iterable<string>) {
    const pending = new Set(ids), result = [];
    for (const id of pending) {
      const type = index.types.get(id);
      if (type?.kind !== 'Union') result.push(id);
      else {
        if (!type.variants.length) return [];
        for (const child of type.variants) pending.add(child);
      }
    }
    return result;
  }
  let ids = leaves(roots);
  let optional: number | undefined;
  for (const [position, name] of fields.entries()) {
    const next = new Set<string>();
    for (const id of ids) {
      const property = index.properties(id).get(name);
      if (!property) return { missing: position };
      if (property.optional) {
        if (!observed || position === fields.length - 1) return { required: position };
        optional ??= position;
      }
      next.add(property.type);
    }
    ids = leaves(next);
  }
  const elements = new Set<string>();
  for (const id of ids) {
    const type = index.types.get(id);
    if (type?.kind !== 'Array') return {};
    elements.add(type.element);
  }
  return { variants: leaves(elements), optional };
}

function activationGuard({ lookup, ops }: Context) {
  // Строка хранит имя плана, пустота которого может отключить место.
  // Два разных плана дают защиту для любой проверяемой группы.
  const known = new Map<Rule, boolean | string>(), emptyIterations = new Map<Rule, boolean>();
  function emptyIteration(rule: Rule, { count, forEach }: CallOptions) {
    if (count !== undefined || forEach === undefined) return false;
    if (!emptyIterations.has(rule)) {
      const { diagnostics, info } = inspect(collectionExpr(forEach));
      emptyIterations.set(rule, !diagnostics.length && !info.items?.length);
    }
    return emptyIterations.get(rule);
  }
  return (start: Rule) => {
    // У места один предшественник. Кешируем проверенную цепочку целиком,
    // чтобы несколько ключей и групп не обходили общий хвост повторно.
    const pending = new Map<Rule, string | undefined>();
    let evidence: boolean | string = false;
    for (let rule: Rule | undefined = start; rule && !pending.has(rule);) {
      const cached = known.get(rule);
      if (cached !== undefined) {
        evidence = cached;
        break;
      }
      let guarded = false;
      const condition = predicate(rule);
      if (condition !== undefined) {
        const { diagnostics, info } = inspect(condition, undefined, true);
        if (!diagnostics.length && (!info.fixed?.certain || info.fixed.value !== true)) guarded = true;
      }
      const options: CallOptions = rule.args[2] ?? {};
      const { on, always } = options;
      const previous: Rule | undefined = typeof options.after === 'string' ? lookup(options.after) : undefined;
      const preceding: CallOptions = previous?.args[2] ?? {};
      if (!guarded && previous && !always && (typeof on === 'string' || typeof on === 'boolean')) {
        const outcomes = ops.get(previous.args[1])?.returns;
        if (outcomes?.some(type => acceptsOutcome(on, type)) &&
            outcomes.some(type => !acceptsOutcome(on, type) || type === 'boolean' && typeof on === 'boolean')) {
          guarded = true;
        }
      }
      if (guarded || previous && emptyIteration(previous, preceding)) {
        known.set(rule, evidence = true);
        break;
      }
      const sequence = preceding.count === undefined && typeof preceding.sequence === 'string' ? preceding.sequence : undefined;
      pending.set(rule, sequence);
      rule = previous;
    }
    for (const [rule, sequence] of [...pending].reverse()) {
      if (sequence !== undefined && evidence !== true) {
        if (evidence === false) evidence = sequence;
        else if (evidence !== sequence) evidence = true;
      }
      known.set(rule, evidence);
    }
    return evidence === true || evidence !== false && evidence !== start.args[2].sequence;
  };
}

// Открытое строковое поле проверяется также на исполнении. У литералов
// и перечислений известны все значения ещё до чтения сценария.
function strings(index: TypeIndex, type: string) {
  const values = new Set<string>();
  let open = false;
  for (const id of index.variants(type)) {
    const schema = index.types.get(id);
    if (schema?.kind === 'Enum') {
      for (const value of schema.values) {
        if (typeof value !== 'string') return;
        values.add(value);
      }
    } else if (id.startsWith('"') && index.accepts('string', id)) values.add(JSON.parse(id));
    else if (index.accepts('string', id)) open = true;
    else return;
  }
  if (open || values.size) return { open, values };
}

function checkRows(context: Context, group: Group, variants: string[] | undefined, observed: boolean, branch?: Branch) {
  const { index, report, ops } = context, { first, sites } = group;
  const code = observed ? 'call.observed' : 'call.sequence';
  const path = observed ? first.args[2].observed : first.args[2].sequence;
  function fail(rule: Rule, message: string) {
    report(rule, code, 'В ' + path + ' ' + message);
    return false;
  }
  if (!variants?.length) return fail(first, 'нужен обязательный путь к массиву действий');
  const seen = new Set<Rule>();
  const parameters = new Map<Operation, Map<string, Parameter>>();
  const outcomes = new Map<Operation, Set<string>>();
  function compatible(op: Operation, args: string) {
    if (!parameters.has(op)) parameters.set(op, new Map(op.parameters.map(p => [p.name, p])));
    const targets = parameters.get(op)!, shapes = index.variants(args);
    return shapes.length && shapes.every(id => {
      if (index.types.get(id)?.kind !== 'Model') return false;
      const fields = index.properties(id);
      for (const field of fields.values()) {
        const parameter = targets.get(field.name);
        if (!parameter || !index.accepts(parameter.type, field.type)) return false;
      }
      return op.parameters.every(p => p.optional || fields.has(p.name) && !fields.get(p.name)!.optional);
    });
  }
  function response(op: Operation, type: Parameter | undefined, reply: Parameter | undefined) {
    if (!outcomes.has(op)) outcomes.set(op, new Set(op.returns));
    let allowed = outcomes.get(op)!;
    if (type) {
      const names = strings(index, type.type);
      if (!names) return false;
      for (const name of names.values) if (!allowed.has(name)) return false;
      if (!names.open) allowed = names.values;
    }
    if (observed && (!reply || reply.optional) && !allowed.has('void')) return false;
    if (!reply) return true;
    const actual = index.variants(reply.type);
    return actual.length && actual.every(id => {
      if (id !== 'void' && allowed.has(id)) return true;
      for (const expected of allowed) if (expected !== 'void' && index.accepts(expected, id)) return true;
      return false;
    });
  }
  // Для строкового ключа достаточно по одной проверке каждой сигнатуры.
  // Литеральные ключи адресуют ровно своё место, без перебора соседей.
  let openSites: Rule[] | undefined;
  const openShapes = new Set<string>();
  for (const id of variants) {
    const fields = index.properties(id);
    const key = fields.get('key'), args = fields.get('args');
    const keys = key && !key.optional && strings(index, key.type);
    if (!keys || !args || args.optional) return fail(first, 'ожидаются обязательные key и args в ' + id);
    const type = fields.get('type'), reply = fields.get('reply');
    const check = (rule: Rule) => {
      const op = ops.get(rule.args[1]);
      if (!op) return false; // call.callee выдаёт общая проверка @call.
      if (!compatible(op, args.type)) return fail(rule, id + '.args несовместимы с параметрами ' + op.id);
      if (!response(op, type, reply)) return fail(rule, 'проверьте type и reply в ' + id + ' для ' + op.id);
      return true;
    };
    for (const name of keys.values) {
      const rule = sites.get(name);
      if (!rule) return fail(first, 'нет шага с ключом ' + JSON.stringify(name));
      const { after, on }: CallOptions = rule.args[2];
      if (branch && after === branch.source && on !== undefined && !acceptsOutcome(on, branch.outcome)) {
        return fail(rule, 'ключ ' + JSON.stringify(name) + ' недоступен при исходе ' + branch.outcome);
      }
      if (!keys.open && !check(rule)) return false;
      seen.add(rule);
    }
    if (keys.open) {
      if (!openSites) {
        const available = branch ? [...branch.common, ...branch.selected] : [...sites.values()];
        for (const rule of available) seen.add(rule);
        openSites = [...new Map(available.map(rule => [rule.args[1], rule])).values()];
      }
      const shape = JSON.stringify([args.type, type?.type, reply?.type, reply?.optional]);
      if (openShapes.has(shape)) continue;
      openShapes.add(shape);
      for (const rule of openSites) if (!check(rule)) return false;
    }
  }
  if (branch) for (const rule of seen) {
    if (!branch.sources.has(rule)) branch.sources.set(rule, []);
    branch.sources.get(rule)!.push(branch.outcome);
  } else for (const [name, rule] of sites) {
    if (!seen.has(rule)) return fail(rule, 'нет варианта с ключом ' + JSON.stringify(name));
  }
  return true;
}

function checkGroup(group: Group, context: Context, guarded: (rule: Rule) => boolean) {
  const { first, sites } = group, { index, ops, lookup, report, snapshot, link } = context;
  const parent = ops.get(first.owner);
  if (!parent || group.invalid) return;
  const { sequence, pauseOn, observed }: CallOptions = first.args[2];
  if (pauseOn !== undefined) {
    const field = index.properties(pauseOn).get('index');
    if (!parent.returns.includes(pauseOn) || !field || field.optional || !index.accepts('integer', field.type)) {
      report(first, 'call.pauseOn', 'В pauseOn нужен исход родителя с обязательным полем index типа integer');
    }
  }
  const path = sequencePath(sequence, lookup);
  if (!path || path.fields.length + 3 > 64) {
    return report(first, 'call.sequence', 'Нужен путь arg.<параметр> или steps.<шаг>.result с доступными аргументами');
  }
  let results: string[];
  let sources: Map<Rule, string[]> | undefined;
  if (path.name !== undefined) {
    const prep = lookup(path.name)!, source = ops.get(prep.args[1]);
    if (!source || repeating(prep.args[2])) {
      return report(first, 'call.sequence', 'План должен поступать от отдельного одиночного шага ' + path.name);
    }
    results = source.returns;
    const byOutcome = Map.groupBy<CallOutcome | undefined, Rule>(sites.values(), rule => {
      const { after, on }: CallOptions = rule.args[2];
      return after === path.name ? on : undefined;
    });
    const common = byOutcome.get(undefined) ?? [];
    if (common.length !== sites.size) {
      // Литерал привязан к тому исходу, из которого получен план.
      // Общему шагу достаточно встретиться хотя бы в одном из них.
      sources = new Map();
      for (const outcome of results) {
        let selected = byOutcome.get(outcome) ?? [];
        if (outcome === 'boolean' || outcome === 'true' || outcome === 'false') {
          selected = [...selected,
            ...(acceptsOutcome(true, outcome) ? byOutcome.get(true) ?? [] : []),
            ...(acceptsOutcome(false, outcome) ? byOutcome.get(false) ?? [] : [])];
        }
        if (!common.length && !selected.length) continue;
        const branch = { source: path.name, outcome, common, selected, sources };
        if (!checkRows(context, group, rows(index, [outcome], path.fields).variants, false, branch)) return;
      }
      for (const [name, rule] of sites) if (!sources.has(rule)) {
        return report(rule, 'call.sequence', 'В ' + sequence + ' нет доступного варианта с ключом ' + JSON.stringify(name));
      }
    }
  } else {
    const input = parent.parameters.find(p => p.name === path.parameter);
    results = input && !input.optional ? [input.type] : [];
  }
  if (!sources && !checkRows(context, group, rows(index, results, path.fields).variants, false)) return;
  if (observed !== undefined) {
    if (!snapshot || !validPath(observed) || !observed.startsWith('new.data.')) {
      return report(first, 'call.observed', 'В observed нужен путь new.data.<поле> объявленного снимка');
    }
    const fields = observed.split('.').slice(2);
    const journalPath = (position: number) => 'new.data.' + fields.slice(0, position + 1).join('.');
    const { variants, optional, missing, required } = rows(index, [snapshot.args[0]], fields, true);
    if (missing !== undefined) {
      return report(first, 'call.observed', 'В снимке не объявлен путь ' + journalPath(missing));
    }
    if (required !== undefined) {
      return report(first, 'call.observed', 'Объявите обязательный массив журнала ' + journalPath(required));
    }
    if (!checkRows(context, group, variants, true)) return;
    if (optional !== undefined) {
      const unguarded = [...sites.values()].find(rule => !guarded(rule));
      if (unguarded) return report(unguarded, 'call.observed',
        'Путь ' + journalPath(optional) + ' необязателен. Сделайте его обязательным или ограничьте активацию ' +
        unguarded.args[0] + ' условием when либо after с выбором исхода on или с предшественником, который может не выполниться');
    }
  }
  for (const rule of sites.values()) {
    link(rule, ops.get(rule.args[1])!, path, sources?.get(rule) ?? results);
  }
}

export function checkSequences(rules: Rule[], context: Context) {
  const { report, ops } = context;
  const groups = new Map<string, Group>();
  for (const rule of rules) {
    if (rule.kind !== 'call' || !rule.args[2]) continue;
    const options: CallOptions = rule.args[2];
    const { sequence, key, stopOn, pauseOn, observed, forEach, count, parameter } = options;
    if (stopOn !== undefined) {
      const outcomes = stopOutcomes(options), allowed = new Set(ops.get(rule.args[1])?.returns);
      if (sequence === undefined && forEach === undefined || !outcomes.length ||
          new Set(outcomes).size !== outcomes.length || outcomes.some(id => !allowed.has(id))) {
        report(rule, 'call.stopOn', 'В stopOn нужны разные исходы вызываемой операции с forEach или sequence');
      }
    }
    if (sequence === undefined) {
      if (key !== undefined || pauseOn !== undefined || observed !== undefined) {
        report(rule, 'call.sequence', 'Параметры key, pauseOn и observed требуют sequence');
      }
      continue;
    }
    if (typeof sequence !== 'string' || forEach !== undefined || count !== undefined || parameter !== undefined) {
      report(rule, 'call.sequence', 'В sequence нужен путь без count, forEach и parameter');
      continue;
    }
    if (!groups.has(sequence)) groups.set(sequence, { first: rule, sites: new Map() });
    const group = groups.get(sequence)!;
    if (typeof key !== 'string' || !key.trim() || group.sites.has(key)) {
      report(rule, 'call.key', 'В sequence нужен непустой уникальный строковый ключ key');
      group.invalid = true;
    } else group.sites.set(key, rule);
    for (const name of ['pauseOn', 'observed'] as const) {
      if (options[name] !== group.first.args[2][name] ||
          options[name] !== undefined && typeof options[name] !== 'string') {
        report(rule, 'call.' + name, 'В группе sequence нужен одинаковый ' + name);
        group.invalid = true;
      }
    }
  }
  const guarded = activationGuard(context);
  for (const group of groups.values()) checkGroup(group, context, guarded);
}
