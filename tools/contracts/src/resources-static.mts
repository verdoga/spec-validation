import { conditionPaths, evaluateCondition } from './conditions.mjs';
import { predicate } from './coverage.mjs';
import { collectionSources, repeating } from './iterations.mjs';
import { parameterName, projection } from './parent-flow.mjs';
import { matchesOutcome, type CallOutcome } from './call-outcomes.mjs';
import { record, type ResourceFinding, type ResourceIndex, type ResourceReport } from './resources-model.mjs';
import type { EvaluationContext } from './expression-time.mjs';
import type { Operation, Rule } from './model.mjs';

interface Site {
  name: string;
  call: Rule;
  op: Operation;
  after?: string;
  on?: CallOutcome;
  choices: CallOutcome[];
  readsSteps?: boolean;
}
interface Frame { site: Site; index: number; choice: number }
interface Effect {
  rule: Rule;
  input?: string;
  suffix?: string;
  origin?: string;
}
interface Action extends Effect {
  site: Site;
}
type Summary = Map<string, Effect[]>;
type Branch = Map<string, CallOutcome>;
const maxPaths = 512, witnessPart = 12;

function result(type: string) {
  return /^(?:true|false|null|-?\d+(?:\.\d+)?|".*")$/.test(type) ? JSON.parse(type) : undefined;
}

const outcomeType = (outcome?: CallOutcome) => typeof outcome === 'boolean' ? 'boolean' : outcome;
const outcomeValue = (outcome?: CallOutcome) => typeof outcome === 'string' ? result(outcome) : outcome;

function context(op: Operation, type: string, active?: Branch, value = result(type)): EvaluationContext {
  const metadata: Record<string, unknown> = { result: { type } };
  const ctx: EvaluationContext = { event: op.id, metadata, result: value };
  if (!active) return ctx;
  const steps = Object.create(null);
  for (const [site, outcome] of active) {
    const type = outcomeType(outcome)!;
    const parts = site.split('.'), name = parts.pop()!;
    let obj = steps;
    for (const part of parts) obj = obj[part] ??= Object.create(null);
    obj[name] = { type, result: outcomeValue(outcome) };
    metadata['steps.' + site + '.result'] = { type };
  }
  return { ...ctx, steps };
}

function enabled(rule: Rule, ctx: EvaluationContext) {
  const guard = predicate(rule);
  if (guard === undefined) return true;
  try { return evaluateCondition(guard, ctx); }
  catch { return null; }
}

// Порядок нужен для вычисления условий шагов. Сам по себе выбранный
// топологический порядок не доказывает, что один шаг предшествует другому.
function ordered(sites: Map<string, Site>) {
  const result = new Set<Site>(), next = new Map<string, Site[]>(), degree = new Map<Site, number>();
  for (const site of sites.values()) {
    const guard = predicate(site.call);
    const deps = guard === undefined ? new Set<string>() : collectionSources(guard, key => sites.has(key));
    if (site.after) deps.add(site.after);
    if (!deps.size) result.add(site);
    degree.set(site, deps.size);
    for (const dep of deps) {
      if (!next.has(dep)) next.set(dep, []);
      next.get(dep)!.push(site);
    }
  }
  for (const site of result) for (const child of next.get(site.name) ?? []) {
    degree.set(child, degree.get(child)! - 1);
    if (!degree.get(child)) result.add(child);
  }
  return [...result];
}

interface Environment {
  index: ResourceIndex;
  report: ResourceReport;
  summaries: Map<string, Summary>;
  incomplete: Set<string>;
  relevant: Map<string, Rule>;
  booleanChoices: Map<Operation, CallOutcome[]>;
  remaining: number;
}

function checkParent(env: Environment, parent: Operation, calls: Rule[], example: Rule) {
  const { index, report, summaries } = env, owner = parent.id;
  const related = (index.rules.get(owner) ?? []).filter(r =>
    ['flow', 'inputFlow', 'returnFlow', 'finally', 'forbids'].includes(r.kind));
  const observedBoolean = new Set(calls.filter(r => typeof r.args[2]?.on === 'boolean').map(r => r.args[2].after));
  const sites = new Map<string, Site>(), active: Branch = new Map();
  const stack: Frame[] = [];
  const summary: Summary = new Map();
  const warnings = new Map<string, { finding: ResourceFinding; outcomes: Set<string> }>();
  let paths = 0, stopped = false, partial = false;
  function finding(code: ResourceFinding['code'], message: string, rule = example, outcome?: string,
      action?: Action, rules: string[] = [], blocker?: Rule, covered?: string[]) {
    const warning = code === 'resource.unknown' || code === 'resource.limit';
    const resource: string = rule.args[0], alias = action?.site.name, primary = blocker ?? rule;
    const key = JSON.stringify([code, primary.id, resource, alias, message]);
    const previous = warning && warnings.get(key);
    if (previous) {
      previous.finding.count!++;
      if (outcome !== undefined && !previous.outcomes.has(outcome)) {
        previous.outcomes.add(outcome);
        previous.finding.outcomes!.push(outcome);
      }
      return;
    }
    if (warning) env.incomplete.add(owner);
    // Сохраняем начало и конец длинной ветви и обязательно сам проблемный
    // шаг. Стоимость каждого замечания не зависит от глубины цепочки.
    const long = stack.length > 2 * witnessPart;
    const names = long ? stack.slice(0, witnessPart).map(f => f.site.name) : [...active.keys()];
    if (long) {
      const last = stack.slice(-witnessPart).map(f => f.site.name);
      if (alias && active.has(alias) && !names.includes(alias) && !last.includes(alias)) names.push(alias);
      names.push(...last);
    }
    const steps = names.map(site => {
      const outcome = active.get(site)!;
      return { site, outcome: outcomeType(outcome)!, ...(typeof outcome === 'boolean' && { outcomeValue: outcome }) };
    });
    const path = steps.map(s => s.site + '=' + (s.outcomeValue ?? s.outcome));
    if (stack.length > steps.length) path.splice(witnessPart, 0, '… всего шагов ' + stack.length + ' …');
    const item: ResourceFinding = { code, severity: warning ? 'warning' : 'error', resource, alias,
      operation: owner, rule: primary.id, rules: [...new Set([primary.id, rule.id, ...rules])], outcome, steps,
      source: blocker?.source ?? action?.site.call.source ?? parent.source ?? rule.source,
      message: owner + (outcome ? ' → ' + outcome : '') + '. ' + message + (path.length ? ' (' + path.join(', ') + ')' : '') };
    if (warning) {
      item.count = covered?.length ?? 1;
      item.outcomes = covered ?? (outcome === undefined ? [] : [outcome]);
      if (!covered) warnings.set(key, { finding: item, outcomes: new Set(item.outcomes) });
    }
    record(report, item);
    partial ||= warning;
  }
  function limit() {
    stopped = true;
    finding('resource.limit', 'Превышен предел разбора ветвей ресурса ' + example.args[0]);
  }
  for (const call of calls) {
    const [name, callee, options] = call.args;
    const op = index.operations.get(callee);
    if (!op || !op.returns.length || sites.has(name)) {
      return finding('resource.unknown', 'Не определена операция шага ' + name);
    }
    let choices: CallOutcome[] = op.returns;
    if (observedBoolean.has(name)) {
      if (!env.booleanChoices.has(op)) {
        env.booleanChoices.set(op, op.returns.includes('boolean')
          ? op.returns.flatMap<CallOutcome>(type => type === 'boolean' ? [false, true] : [type]) : op.returns);
      }
      choices = env.booleanChoices.get(op)!;
    }
    sites.set(name, { name, op, call, after: options?.after, on: options?.on, choices });
  }
  function blocked(site: Site, outcome: string, covered?: string[], reason = 'Не определено условие шага ' + site.name) {
    const effects = index.effects.get(site.op.id) ?? [env.relevant.get(site.op.id) ?? example];
    if ((env.remaining -= effects.length) < 0) return limit();
    const groups = new Map<string, Rule[]>();
    for (const rule of effects) {
      if (!groups.has(rule.args[0])) groups.set(rule.args[0], []);
      groups.get(rule.args[0])!.push(rule);
    }
    for (const [rule, ...others] of groups.values()) {
      finding('resource.unknown', reason, rule, outcome,
        { site, rule }, others.map(r => r.id), site.call, covered);
    }
  }

  // Не разворачиваем один и тот же недоступный вход на каждый исход
  // родителя. Охрану, зависящую от исхода или предыдущего шага, проверяем
  // отдельно на каждой ветви, где действительно требуется этот вызов.
  for (const site of sites.values()) {
    const guard = predicate(site.call);
    if (guard === undefined) continue;
    const paths = conditionPaths(guard);
    site.readsSteps = paths.some(path => /^(steps|history)(\.|$)/.test(path));
    if (site.after || !parent.returns.length || site.readsSteps || paths.some(path => /^result(\.|$)/.test(path))) continue;
    if (enabled(site.call, { event: owner }) === null) {
      return blocked(site, parent.returns[0], [...parent.returns]);
    }
  }
  const order = ordered(sites);
  if (order.length !== sites.size) return finding('resource.unknown', 'Не определён порядок зависимых шагов');
  const flows = new Map<Rule, NonNullable<ReturnType<ResourceIndex['flowOutcomes']>>>();
  for (const rule of related) if (rule.kind === 'flow') {
    const source = sites.get(rule.args[0]);
    const selection = source && index.flowOutcomes(rule, source.op);
    if (selection) flows.set(rule, selection);
  }

  // Если подробный перебор заведомо не помещается, соседние варианты
  // обычного шага в цепочке after равнозначны только тогда, когда сам
  // шаг не управляет ресурсом, а его исход нигде не читается.
  const compact = new Set<Site>();
  let width = parent.returns.length;
  for (const site of order) width = Math.min(maxPaths + 1, width * site.choices.length);
  if ((width > maxPaths || width * order.length > env.remaining) && !order.some(s => s.readsSteps) &&
      !related.some(r => predicate(r) !== undefined && conditionPaths(predicate(r)).some(p => /^(steps|history)(\.|$)/.test(p)))) {
    const observed = new Set<string>();
    for (const site of order) if (site.after && site.on !== undefined) observed.add(site.after);
    for (const rule of related) if (rule.kind === 'flow' || rule.kind === 'returnFlow') observed.add(rule.args[0]);
    for (const site of order) {
      if (site.after && !observed.has(site.name) && !env.relevant.has(site.op.id)) compact.add(site);
    }
  }

  // Условие @flow не создаёт вызова. Установить источник можно, только
  // если активны оба места и результат производителя совпал с объявленным.
  function check(outcome: string) {
    let ctx: EvaluationContext | undefined;
    const inputs = new Map<string, { origin?: string; rule: Rule }>(), effects: Action[] = [];
    const returns = new Map<string, { field: string; target: string }[]>();
    const invoked = new Set(Array.from(active.keys(), name => sites.get(name)!.op.id));
    const missing: Rule[] = [];
    for (const rule of related) {
      const [a, b, c, d, opts] = rule.args;
      if (rule.kind === 'returnFlow' && c !== outcome ||
          rule.kind === 'inputFlow' && !active.has(b) || rule.kind === 'flow' && !active.has(c)) continue;
      const selection = flows.get(rule), source = outcomeType(active.get(a));
      // При исходе за пределами группы это правило не связывает вход
      // и не мешает потоку, который действует в текущей ветви.
      if (selection?.grouped && source !== undefined && !selection.outcomes.has(source)) continue;
      const applies = predicate(rule) === undefined || enabled(rule, ctx ??= context(parent, outcome, active));
      if (applies === null) return finding('resource.unknown', 'Не определено условие ' + rule.id,
        example, outcome, undefined, [], rule);
      if (!applies) continue;
      if (rule.kind === 'returnFlow') {
        if (outcomeType(active.get(a)) !== b) return;
        if (!returns.has(a)) returns.set(a, []);
        returns.get(a)!.push({ field: projection(d), target: d?.targetField ? '.' + d.targetField : '' });
      } else if (rule.kind === 'finally') {
        if (!invoked.has(a)) missing.push(rule);
      } else if (rule.kind === 'forbids') {
        if (invoked.has(a)) return;
      } else {
        const input = rule.kind === 'inputFlow';
        const targetField = (input ? d : opts)?.targetField;
        const target = (input ? b : c) + '::' + parameterName(input ? c : d) +
          projection({ field: targetField });
        const origin = input ? '::' + parameterName(a) + projection(d)
          : source !== undefined && selection?.outcomes.has(source) ? a + projection(opts) : undefined;
        const previous = inputs.get(target);
        inputs.set(target, { origin: previous && (targetField !== undefined || previous.origin !== origin) ? undefined : origin, rule });
      }
    }
    for (const [name, observed] of active) {
      const type = outcomeType(observed)!;
      const site = sites.get(name)!, op = site.op;
      const direct = index.effects.get(op.id) ?? [], nested = summaries.get(op.id)?.get(type) ?? [];
      if ((env.remaining -= direct.length + nested.length) < 0) return limit();
      for (const rule of direct) {
        const binding = index.binding(op, rule, type);
        if (binding.kind === 'inactive') continue;
        const applies = enabled(rule, context(op, type, undefined, outcomeValue(observed)));
        if (applies === null) return finding('resource.unknown', 'Не определено условие ' + rule.id,
          rule, outcome, { rule, site }, [site.call.id], rule);
        if (!applies) continue;
        effects.push({ rule, site, ...(binding.kind === 'result' && { suffix: binding.suffix }),
          ...(binding.kind === 'input' && { input: binding.name }),
          ...(binding.kind === 'system' && { origin: '' }) });
      }
      for (const effect of nested) effects.push({ ...effect, site });
    }
    report.contracts.paths++;
    const exported: Effect[] = [];
    const groups = new Map<string, Action[]>();
    const links = new Map<Action, Rule>();
    for (const action of effects) {
      const { site, rule, input, suffix } = action;
      if (suffix !== undefined) action.origin = site.name + suffix;
      if (input !== undefined) {
        let path = input, binding = inputs.get(site.name + '::' + path);
        while (!binding && path.includes('.')) {
          path = path.slice(0, path.lastIndexOf('.'));
          binding = inputs.get(site.name + '::' + path);
        }
        if (binding) {
          links.set(action, binding.rule);
          if (binding.origin !== undefined) action.origin = binding.origin + input.slice(path.length);
        }
      }
      const resource: string = rule.args[0];
      if (!groups.has(resource)) groups.set(resource, []);
      groups.get(resource)!.push(action);
    }
    for (const [resource, group] of groups) {
      const held = new Map<string, Action>(), closed = new Set<string>();
      let ambiguous = false;
      for (const action of group) {
        const { rule, origin } = action;
        if (origin === undefined || rule.kind === 'acquires' && held.has(origin)) {
          ambiguous = true;
          finding('resource.unknown', 'Нельзя однозначно связать ' + resource + ' на шаге ' +
            action.site.name + ' с источником', rule, outcome, action, [action.site.call.id]);
        } else if (rule.kind === 'acquires') held.set(origin, action);
      }
      if (ambiguous) continue;
      report.contracts.acquired += held.size;
      for (const action of group) {
        if (action.rule.kind !== 'releases') continue;
        const origin = action.origin!, from = held.get(origin);
        const rule = links.get(action);
        const evidence = [action.site.call.id, ...(rule ? [rule.id] : [])];
        if (closed.has(origin)) {
          finding('resource.double-release', 'Повторное освобождение ' + resource + ' из ' + origin,
            action.rule, outcome, action, evidence);
        } else if (from) {
          // @flow задаёт порядок передачи результата. Для общего ресурса
          // или ключа от родителя нужен явный порядок самих действий.
          let step: Site | undefined = action.site;
          while (step && step !== from.site) {
            if (--env.remaining < 0) return limit();
            step = step.after ? sites.get(step.after) : undefined;
          }
          if (!step && !(from.suffix !== undefined && rule?.kind === 'flow')) {
            finding('resource.unknown', 'Не установлен порядок захвата и освобождения ' + resource,
              action.rule, outcome, action, evidence);
          } else {
            closed.add(origin);
            report.contracts.released++;
          }
          held.delete(origin);
        } else if (origin === '') exported.push({ rule: action.rule, origin });
        else if (origin.startsWith('::')) exported.push({ rule: action.rule, input: origin.slice(2) });
      }
      for (const action of held.values()) {
        const { suffix } = action;
        const returned = suffix === undefined ? [] : (returns.get(action.site.name) ?? [])
          .filter(({ field }) => suffix === field || suffix.startsWith(field + '.'));
        if (returned.length) {
          report.contracts.delegated++;
          for (const { field, target } of returned) exported.push({ rule: action.rule, suffix: target + suffix!.slice(field.length) });
          continue;
        }
        if ((env.remaining -= missing.length) < 0) return limit();
        const extra = missing.length ? '. Не выполнено @finally для ' + missing.map(r => r.args[0]).join(', ') : '';
        finding('resource.leak', 'Не освобождён ресурс ' + resource + ' из шага ' + action.site.name + extra,
          action.rule, outcome, action, [action.site.call.id, ...missing.map(r => r.id)]);
      }
    }
    // Не дублируем эффект оболочки, если она сама объявила то же действие.
    const own = index.effects.get(owner) ?? [];
    if ((env.remaining -= own.length + exported.length) < 0) return limit();
    const declared = new Set(own.map(r => r.kind + ':' + r.args[0]));
    const delegated = exported.filter(e => !declared.has(e.rule.kind + ':' + e.rule.args[0]));
    const previous = summary.get(outcome);
    if (!previous) summary.set(outcome, delegated);
    else if (previous.length !== delegated.length || previous.some((e, i) =>
      e.rule.id !== delegated[i].rule.id || e.input !== delegated[i].input || e.suffix !== delegated[i].suffix)) {
      finding('resource.unknown', 'Передача ресурса зависит от внутреннего пути', example, outcome);
    }
  }

  // В стеке хранится ровно текущая ветвь. При возврате пропускаем места,
  // где уже перебраны все исходы, и меняем один выбор у предшественника.
  function visit(outcome: string) {
    let i = 0;
    for (;;) {
      if (--env.remaining < 0) return limit();
      if (i === order.length) {
        if (++paths > maxPaths || (env.remaining -= related.length + i) < 0) return limit();
        check(outcome);
      } else {
        const site = order[i], { name, op, after, on, call } = site;
        const previous = after === undefined ? undefined : active.get(after);
        if (after && (previous === undefined || on !== undefined &&
            !matchesOutcome(on, outcomeType(previous), outcomeValue(previous)))) {
          i++;
          continue;
        }
        if (site.readsSteps && (env.remaining -= active.size) < 0) return limit();
        const applies = predicate(call) === undefined ||
          enabled(call, context(parent, outcome, site.readsSteps ? active : undefined));
        if (applies === false) {
          i++;
          continue;
        }
        if (applies === null) blocked(site, outcome);
        else if (repeating(call.args[2])) {
          blocked(site, outcome, undefined, 'Для повторного шага ' + name + ' нужна трасса');
        } else if (env.incomplete.has(op.id)) {
          // Неизвестность вложенной операции учитывается только в ветви,
          // где её вызов действительно требуется.
          blocked(site, outcome, undefined, 'Не проверена передача ресурса через ' + op.id);
        } else {
          stack.push({ site, index: i, choice: 0 });
          active.set(name, site.choices[0]);
          i++;
          continue;
        }
      }
      if (stopped) return;
      while (stack.length) {
        const frame = stack[stack.length - 1], { site } = frame;
        if (!compact.has(site) && ++frame.choice < site.choices.length) {
          active.set(site.name, site.choices[frame.choice]);
          i = frame.index + 1;
          break;
        }
        stack.pop();
        active.delete(site.name);
      }
      if (!stack.length) return;
    }
  }
  for (const outcome of parent.returns) {
    visit(outcome);
    if (stopped) break;
    if (!summary.has(outcome) && !partial) {
      finding('resource.unknown', 'Нет совместного набора исходов шагов', example, outcome);
    }
  }
  if (!partial && [...summary.values()].some(group => group.length)) summaries.set(owner, summary);
}

export function checkResourceContracts(index: ResourceIndex, report: ResourceReport) {
  const relevant = new Map<string, Rule>();
  const env: Environment = { index, report, summaries: new Map(), incomplete: new Set(), relevant,
    booleanChoices: new Map(), remaining: 200_000 };
  // Сначала проверяем вложенные операции. Цикл не разворачиваем. Само
  // объявление open без использующей его операции не образует утечки.
  const parents = new Map<string, Set<string>>(), calls = new Map<string, Rule[]>();
  for (const [owner, rules] of index.rules) for (const rule of rules) if (rule.kind === 'call') {
    const callee: string = rule.args[1];
    if (!calls.has(owner)) calls.set(owner, []);
    calls.get(owner)!.push(rule);
    if (!parents.has(callee)) parents.set(callee, new Set());
    parents.get(callee)!.add(owner);
  }
  for (const [op, rules] of index.effects) relevant.set(op, rules[0]);
  for (const [child, rule] of relevant) for (const owner of parents.get(child) ?? []) {
    if (!relevant.has(owner)) relevant.set(owner, rule);
  }
  const ready = new Set<string>(), waiting = new Map<string, Set<string>>();
  for (const owner of relevant.keys()) {
    const deps = new Set((calls.get(owner) ?? []).map(r => r.args[1]).filter(id => relevant.has(id)));
    if (deps.size) waiting.set(owner, deps);
    else ready.add(owner);
  }
  for (const owner of ready) {
    const op = index.operations.get(owner), group = calls.get(owner);
    if (op && group?.some(r => index.effects.has(r.args[1]) || env.summaries.has(r.args[1]) ||
        env.incomplete.has(r.args[1]))) {
      checkParent(env, op, group, relevant.get(owner)!);
      if (env.remaining < 0) return;
    }
    for (const id of parents.get(owner) ?? []) {
      const pending = waiting.get(id);
      if (pending?.delete(owner) && !pending.size) {
        ready.add(id);
        waiting.delete(id);
      }
    }
  }
  for (const [owner] of waiting) {
    const rule = relevant.get(owner)!;
    record(report, { severity: 'warning', code: 'resource.unknown', resource: rule.args[0], rule: rule.id,
      operation: owner, source: index.operations.get(owner)?.source,
      message: 'Цикл вызовов не позволяет проверить передачу ресурса в ' + owner });
  }
}
