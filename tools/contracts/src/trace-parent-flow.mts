import { inputElements, parameterName, projection } from './parent-flow.mjs';
import { positions } from './trace-iterations.mjs';
import { suppliedReference } from './trace-references.mjs';

import type { Rule } from './model.mjs';
import type { Call, Hit, Stop } from './scenario-model.mjs';
import type { TypeIndex } from './trace-types.mjs';

export function checkInput(rule: Rule, call: Call, hit: Hit, stop: Stop, index: TypeIndex, replace: boolean) {
  const [source, target, param]: string[] = rule.args;
  const options: { field?: string } | undefined = rule.args[3];
  const site = call.sites!.get(target)!, name = parameterName(param), key = parameterName(source);
  const items = inputElements(rule, site.rule);
  const indices = items ? positions(call.sites!, site) : undefined;
  const base = call.step.alias + '::arg.' + key;
  for (const [i, child] of site.all.entries()) {
    const path = projection(options) + (items ? '.' + (indices?.[i] ?? i) : '');
    if (replace) {
      const field = call.context.metadata[`arg.${key}`];
      if (!field || index.project({ type: field.type, value: call.context.arg[key], origin: base },
        path ? path.slice(1).split('.') : []).error) continue;
    }
    const actual = suppliedReference(child, name);
    if (actual !== base + path) stop('FLOW_ORIGIN', 'Нужна ссылка $' + base + path, child.step, rule);
    if (!child.flowRules.has(name)) child.flowRules.set(name, []);
    child.flowRules.get(name)!.push(rule.id);
    hit('flows', rule.id);
  }
}

export function checkReturn(rule: Rule, call: Call, hit: Hit, stop: Stop, index: TypeIndex, replace: boolean) {
  const [source, type]: string[] = rule.args;
  const options: { field?: string; index?: number } | undefined = rule.args[3];
  const position = options?.index ?? 0;
  const child = call.sites!.get(source)!.all[position];
  const valid = child && child.type === type && call.returnAt !== undefined && child.context.index < call.returnAt;
  if (replace && (!valid || options?.field &&
    index.project({ type, value: child.result, origin: child.step.alias }, options.field.split('.')).error)) return;
  if (!valid || call.step.expected?.ref !== child.step.alias + projection(options)) {
    stop('FLOW_ORIGIN', 'Нужен результат шага ' + source + '[' + position + ']', call.step.expected ?? call.step, rule);
  }
  (call.returnRules ??= []).push(rule.id);
  hit('flows', rule.id);
}
