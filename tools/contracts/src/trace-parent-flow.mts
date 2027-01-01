import { dynamicReturnIndex, inputElements, parameterName, projection, returnPosition, type ReturnIndex } from './parent-flow.mjs';
import { firstStop, positions } from './trace-iterations.mjs';
import { resultReferences, suppliedReference } from './trace-references.mjs';

import type { Rule } from './model.mjs';
import type { Call, Hit, Site, Stop } from './scenario-model.mjs';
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

function returnCount(site: Site, before: number | undefined) {
  if (before === undefined) return 0;
  if (site.returnCount !== undefined) return site.returnCount;
  const stop = firstStop(site)?.context.iteration?.index;
  let low = 0, high = stop === undefined ? site.all.length : stop + 1;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (site.all[middle].context.index < before) low = middle + 1;
    else high = middle;
  }
  return site.returnCount = low;
}

export function checkReturn(rule: Rule, call: Call, hit: Hit, stop: Stop, index: TypeIndex, replace: boolean) {
  const [source, type]: string[] = rule.args;
  const options: { field?: string; index?: ReturnIndex; targetField?: string } | undefined = rule.args[3];
  const targetField = options?.targetField ?? '';
  const site = call.sites!.get(source)!;
  const count = returnCount(site, call.returnAt);
  const first = options?.index === 'firstOutcome' ? site.outcomes.get(type)?.[0]?.context.iteration?.index : undefined;
  const position = returnPosition(options?.index, count, first);
  const child = position === undefined ? undefined : site.all[position];
  const valid = child && child.type === type;
  if (replace && (!valid || (child.outcomeOrder ?? -1) >= call.outcomeOrder! || options?.field &&
    index.project({ type, value: child.result, origin: child.step.alias }, options.field.split('.')).error)) return;
  const actual = resultReferences(call.step.expected).find(binding => binding.targetField === targetField);
  if (!valid || actual?.ref !== child.step.alias + projection(options)) {
    const selection = position ?? options?.index ?? 0;
    stop('FLOW_ORIGIN', 'Нужен результат шага ' + source + '[' + selection + ']' +
      (targetField ? ' для result.' + targetField : ''), call.step.expected ?? call.step, rule);
  }
  const examples = call.returns ??= new Map();
  const proof = examples.get(targetField);
  if (targetField && proof) stop('FLOW_ORIGIN', 'Несколько источников для result.' + targetField, call.step.expected ?? call.step, rule);
  const evidence = proof ?? { rules: [] };
  evidence.rules.push(rule.id);
  if (dynamicReturnIndex(options?.index)) evidence.count = count;
  examples.set(targetField, evidence);
  hit('flows', rule.id);
}
