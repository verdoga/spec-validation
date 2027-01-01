import { missing, read, record, unavailable, unknown } from './expression-values.mjs';
import { sequencePath, type CallOptions } from './iterations.mjs';
import { firstStop, sameElement } from './trace-iterations.mjs';
import { confirmArgumentFlow } from './trace-references.mjs';
import type { Rule } from './model.mjs';
import type { Call, ExpectedResult, Step, Stop } from './scenario-model.mjs';

interface Group { rules: Rule[]; children: Call[] }
type Confirm = (rule: Rule, count: number) => void;
type Location = Step | ExpectedResult;

function source(parent: Call, rule: Rule, first: Call | undefined, stop: Stop) {
  const sequence: string = rule.args[2].sequence;
  const path = sequencePath(sequence, name => parent.sites!.has(name));
  if (!path) stop('CALL_ELEMENT', 'Недопустимый источник плана ' + sequence, parent.step, rule);
  let prefix = parent.step.alias + '::' + sequence, location: Location = parent.step;
  if (path.name !== undefined) {
    const site = parent.sites!.get(path.name)!, [prep] = site.all;
    if (!prep) stop('CONDITION_UNKNOWN', 'Нет шага подготовки ' + path.name, parent.step, rule);
    if (site.all.length !== 1) stop('CALL_COUNT', 'Нужен один шаг подготовки ' + path.name, parent.step, rule);
    if (first && (prep.context.index >= first.context.index || (prep.confirmedAt ?? 0) > first.context.index ||
        (site.availableAt ?? 0) > first.context.index)) {
      stop('CALL_ORDER', 'План не получен до начала обхода ' + sequence, first.step, rule);
    }
    prefix = [prep.step.alias, ...path.fields].join('.');
    location = prep.step.expected ?? prep.step;
  }
  const plan = read(parent.context, sequence);
  if (!Array.isArray(plan)) stop('CONDITION_UNKNOWN', 'Нет массива действий ' + sequence, location, rule);
  return { plan, prefix, location };
}

function compare(value: unknown, expected: unknown, code: string, message: string, at: Location, rule: Rule, stop: Stop) {
  const same = sameElement(value, expected);
  if (same === unknown) stop('CONDITION_UNKNOWN', 'Нет данных или превышен лимит сравнения ' + rule.args[0], at, rule);
  if (!same) stop(code, message, at, rule);
}

function checkArguments(child: Call, args: Record<string, unknown>, path: string, rule: Rule, stop: Stop) {
  const { step, context } = child;
  const names = Object.keys(args);
  if (names.length !== step.parameters.length || names.some(name => !Object.hasOwn(context.arg, name))) {
    stop('CALL_ELEMENT', 'Неверный набор аргументов для ' + path, step, rule);
  }
  for (const { name, ref, value } of step.parameters) {
    const expected = path + '.' + name;
    if (ref !== expected || value !== undefined) stop('FLOW_ORIGIN', 'Нужна ссылка $' + expected, step, rule);
    confirmArgumentFlow(child, rule, name, undefined, stop);
  }
  compare(context.arg, args, 'CALL_ELEMENT', 'Аргументы отличаются от ' + path, step, rule, stop);
}

function checkReply(child: Call, entry: Record<string, unknown>, rule: Rule, stop: Stop, observation?: Location) {
  const at = observation ?? child.step.expected ?? child.step;
  const code = observation ? 'CALL_OBSERVED' : 'CALL_REPLY';
  if (Object.hasOwn(entry, 'type') && entry.type !== child.type) {
    stop(code, 'Не совпадает тип ответа ' + child.step.alias, at, rule);
  }
  if (Object.hasOwn(entry, 'reply')) {
    if (child.type === 'void') stop(code, 'У void нет значения ответа', at, rule);
    compare(child.result, entry.reply, code, 'Не совпадает ответ ' + child.step.alias, at, rule, stop);
  } else if (observation && child.type !== 'void') {
    stop(code, 'В журнале нет ответа ' + child.step.alias, at, rule);
  }
}

function checkObserved(parent: Call, group: Group, observed: string, stop: Stop) {
  const log = read(parent.context, observed), at = parent.snapshot?.pair.new ?? parent.step;
  if (log === missing) stop('CALL_OBSERVED', 'Для активной группы нужен журнал ' + observed, at, group.rules[0]);
  if (unavailable(log)) stop('CONDITION_UNKNOWN', 'Нет журнала ' + observed, at, group.rules[0]);
  if (!Array.isArray(log) || log.length !== group.children.length) {
    stop('CALL_OBSERVED', 'Журнал не соответствует числу вызовов ' + observed, at, group.rules[0]);
  }
  for (const [i, child] of group.children.entries()) {
    const rule = parent.sites!.get(child.step.site!)!.rule, visit: unknown = log[i];
    if (!record(visit) || visit.key !== rule.args[2].key || !record(visit.args)) {
      stop('CALL_OBSERVED', 'Неверная запись ' + observed + '.' + i, at, rule);
    }
    compare(child.context.arg, visit.args, 'CALL_OBSERVED', 'Не совпадают аргументы ' + child.step.alias, at, rule, stop);
    checkReply(child, visit, rule, stop, at);
  }
}

function checkGroup(parent: Call, group: Group, stop: Stop, confirm: Confirm) {
  const { rules, children } = group, first = rules[0];
  const { pauseOn, observed }: CallOptions = first.args[2];
  const { plan, prefix, location } = source(parent, first, children[0], stop);
  const keys = new Map<string, { rule: Rule; terminal?: Call; count: number }>();
  for (const rule of rules) {
    const site = parent.sites!.get(rule.args[0])!;
    keys.set(rule.args[2].key, { rule, terminal: firstStop(site), count: 0 });
  }
  let length = plan.length;
  const paused = pauseOn !== undefined && parent.type === pauseOn;
  if (paused) {
    const at = parent.step.expected ?? parent.step;
    if (parent.result === undefined) stop('CONDITION_UNKNOWN', 'Нет результата с индексом ожидания', at, first);
    const index = record(parent.result) && parent.result.index;
    if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= length) {
      stop('CALL_PAUSE', 'Индекс ожидания должен указывать на действие плана', at, first);
    }
    length = index;
  }
  for (let i = 0; i < length; i++) {
    const entry: unknown = plan[i], path = prefix + '.' + i;
    if (!record(entry) || typeof entry.key !== 'string' || !record(entry.args)) {
      stop('CALL_ELEMENT', 'Для действия ' + path + ' нужны key и args', location, first);
    }
    const match = keys.get(entry.key);
    if (!match) stop('CALL_ELEMENT', 'Нет активного шага для ' + path + '.key', location, first);
    const { rule } = match, child = children[i];
    if (!child) stop('CALL_COUNT', 'Пропущено действие ' + path, parent.step, rule);
    if (child.step.site !== rule.args[0]) stop('CALL_ORDER', 'Ожидается ' + rule.args[0] + ' для ' + path, child.step, rule);
    checkArguments(child, entry.args, path + '.args', rule, stop);
    checkReply(child, entry, rule, stop);
    child.planIndex = i;
    match.count++;
    if (match.terminal === child) {
      if (paused) stop('CALL_PAUSE', 'Остановка до ожидающего действия ' + length, child.step, rule);
      length = i + 1;
    }
  }
  if (children.length > length) {
    const extra = children[length];
    stop('CALL_COUNT', 'Лишний вызов после ' + length + ' действий', extra.step, parent.sites!.get(extra.step.site!)!.rule);
  }
  for (const { rule, count } of keys.values()) confirm(rule, count);
  // Журнал не является источником ожидаемой длины или порядка.
  if (observed !== undefined) checkObserved(parent, group, observed, stop);
}

export function checkSequences(parent: Call, active: Rule[], stop: Stop, confirm: Confirm) {
  const groups = new Map<string, Group>();
  for (const rule of active) {
    const { sequence } = rule.args[2];
    if (!groups.has(sequence)) groups.set(sequence, { rules: [], children: [] });
    groups.get(sequence)!.rules.push(rule);
  }
  // Индекс псевдонимов содержит только прямых детей в порядке вызова.
  for (const child of parent.aliases?.values() ?? []) {
    const site = parent.sites!.get(child.step.site!)!;
    groups.get(site.rule.args[2]?.sequence)?.children.push(child);
  }
  for (const group of groups.values()) checkGroup(parent, group, stop, confirm);
}
