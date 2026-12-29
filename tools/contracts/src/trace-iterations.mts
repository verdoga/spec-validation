import { isDeepStrictEqual as equal } from 'node:util';
import { evaluateExpression } from './conditions.mjs';
import { budget, read, unknown } from './expression-values.mjs';
import { collectionExpr, collectionSources, repeating, stopOutcomes, type CallOptions } from './iterations.mjs';
import { sameFixtureTypes } from './fixture-values.mjs';

import type { Rule } from './model.mjs';
import type { Call, Hit, Site, Stop } from './scenario-model.mjs';

const optionsOf = (site?: Site): CallOptions => site?.rule.args[2] ?? {};
const selected = (site?: Site, on?: string) => (on === undefined ? site?.all : site?.outcomes.get(on)) ?? [];

export function firstStop(site: Site) {
  let first: Call | undefined;
  for (const outcome of stopOutcomes(optionsOf(site))) {
    const candidate = site.outcomes.get(outcome)?.[0];
    if (candidate && (!first || candidate.context.index < first.context.index)) first = candidate;
  }
  return first;
}

export function sameElement(value: unknown, item: unknown) {
  const meter = budget(), data = meter.equal(value, item);
  return data === true ? sameFixtureTypes(value, item, meter.spend) ?? unknown : data;
}

// Если последующий шаг проходит тот же массив, отбор по исходу оставляет
// исходные позиции элементов. Правила могут быть объявлены в любом порядке.
export function positions(sites: ReadonlyMap<string, Site>, site: Site) {
  const stack: Site[] = [], seen = new Set<Site>();
  while (site && !Object.hasOwn(site, 'positions') && !seen.has(site)) {
    seen.add(site);
    const { forEach, after } = optionsOf(site);
    const before = after !== undefined ? sites.get(after) : undefined;
    if (!before || !equal(collectionExpr(forEach), collectionExpr(optionsOf(before).forEach))) break;
    stack.push(site);
    site = before;
  }
  while (stack.length) {
    const before = site;
    site = stack.pop()!;
    const { on } = optionsOf(site);
    // Даже без on после stopOn остаются только достигнутые позиции.
    const inherit = on === undefined && optionsOf(before).stopOn === undefined;
    site.positions = inherit ? before.positions : selected(before, on).map(c => {
      const index = c.context.iteration!.index;
      return before.positions ? before.positions[index] : index;
    });
  }
  return site?.positions;
}

function collection(call: Call, site: Site, stop: Stop): unknown[] {
  const { forEach } = optionsOf(site);
  const { context } = call, sites = call.sites!;
  const first = site.all[0];
  if (first) for (const name of collectionSources(forEach, key => sites.has(key))) {
    const source = sites.get(name)!;
    const last = source.all.at(-1);
    if (last && last.context.index >= first.context.index ||
        source.availableAt !== undefined && source.availableAt > first.context.index) {
      stop('CALL_ORDER', 'Массив получен после начала обхода ' + name, first.step, site.rule);
    }
  }
  let items: unknown;
  try {
    const { arg, old, steps, history, metadata, assignable } = context;
    const inputs = { arg, old, steps, history, metadata, assignable };
    items = typeof forEach === 'string' ? read(inputs, forEach) : evaluateExpression(forEach, inputs);
  } catch (e) {
    stop('INVALID_CONDITION', e instanceof Error ? e.message : String(e), call.step, site.rule);
  }
  if (!Array.isArray(items)) {
    stop('CONDITION_UNKNOWN', 'Нет наблюдаемого массива для ' + site.rule.args[0], call.step, site.rule);
  }
  const indices = positions(sites, site);
  return indices ? indices.map(i => items[i]) : items;
}

export function activeCall(rule: Rule, call: Call, enabled: boolean, stop: Stop) {
  const name: string = rule.args[0], { after, on }: CallOptions = rule.args[2] ?? {};
  if (after) enabled &&= selected(call.sites!.get(after), on).length !== 0;
  const first = call.sites!.get(name)!.all[0];
  if (!enabled && first) stop('CALL_FORBIDDEN', 'Условие вызова не выполнено ' + name, first.step, rule);
  return enabled;
}

export function checkCall(rule: Rule, call: Call, hit: Hit, stop: Stop,
    emptyIterations: Set<string>, change?: string, sequenceCount?: number) {
  const name: string = rule.args[0], options: CallOptions = rule.args[2] ?? {};
  const sites = call.sites!, site = sites.get(name)!, instances = site.all;
  const before = options.after !== undefined ? sites.get(options.after) : undefined;
  const predecessors = selected(before, options.on);
  const items = options.forEach === undefined ? undefined : collection(call, site, stop);
  const parameter = options.parameter?.split('::parameters.').at(-1);
  if (change === 'removeCall' && instances.length) {
    stop('CALL_FORBIDDEN', 'Шаг исключён из выполнения ' + name, instances[0].step, rule);
  }
  const last = items && options.stopOn !== undefined ? firstStop(site)?.context.iteration : undefined;
  const required = sequenceCount ?? (items ? Math.min(items.length, last ? last.index + 1 : Infinity) : options.count ?? 1);
  const count = change === 'removeCall' ? 0 : required + (change === 'changeCount' ? 1 : 0);
  if (instances.length !== count) stop('CALL_COUNT',
    'Шаг ' + name + ' ожидался ' + count + ' раз, встретился ' + instances.length, call.step, rule);
  if (required === 0) emptyIterations.add(rule.id);
  const paired = repeating(options) && repeating(optionsOf(before));
  const reverse = change === 'reverseOrder';
  for (const [i, step] of instances.entries()) {
    if (items) {
      if (parameter === undefined || !Object.hasOwn(step.context.arg, parameter)) {
        stop('CALL_ELEMENT', 'Не передан параметр ' + parameter, step.step, rule);
      }
      const same = sameElement(step.context.arg[parameter], items[i]);
      if (same === unknown) {
        stop('CONDITION_UNKNOWN', 'Недостаточно данных или превышен лимит сравнения ' + parameter, step.step, rule);
      }
      if (!same) stop('CALL_ELEMENT', 'Шаг ' + name + ' ожидает элемент ' + i, step.step, rule);
    }
    if (before) {
      const previous = paired ? predecessors[i] : predecessors.at(reverse ? -1 : 0);
      if (!previous || (reverse ? previous.context.index <= step.context.index
        : previous.context.index >= step.context.index)) {
        const direction = reverse ? [name, options.after] : [options.after, name];
        stop('CALL_ORDER', 'Нарушена зависимость ' + direction.join(' → '), step.step, rule);
      }
    }
    hit('calls', rule.id);
  }
}

// Одиночный источник может снабжать несколько получателей. Одиночный
// получатель вправе сослаться на любой более ранний подходящий результат.
export function pairedProducer(site: Site, consumer: Call, sites: ReadonlyMap<string, Site>): Call | null | undefined {
  const options = optionsOf(sites.get(consumer.step.site!));
  if (!repeating(optionsOf(site)) || !repeating(options)) return;
  const filter = options.after === site.rule.args[0] ? options.on : undefined;
  return selected(site, filter)[consumer.context.iteration!.index] ?? null;
}
