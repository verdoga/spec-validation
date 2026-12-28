import { inputElements, parameterName, projection } from './parent-flow.mjs';
import { positions } from './trace-iterations.mjs';
import { suppliedReference } from './trace-references.mjs';

export function checkInput(rule, call, hit, stop, index, replace) {
  const [source, target, param, options] = rule.args;
  const site = call.sites.get(target), name = parameterName(param), key = parameterName(source);
  const items = inputElements(rule, site.rule);
  const indices = items && positions(call.sites, site);
  const base = call.step.alias + '::arg.' + key;
  for (const [i, child] of site.all.entries()) {
    const path = projection(options) + (items ? '.' + (indices?.[i] ?? i) : '');
    if (replace) {
      const field = call.context.metadata['arg.' + key];
      if (!field || index.project({ ...field, value: call.context.arg[key], origin: base },
        path ? path.slice(1).split('.') : []).error) continue;
    }
    const actual = suppliedReference(child, name);
    if (actual !== base + path) stop('FLOW_ORIGIN', 'Нужна ссылка $' + base + path, child.step, rule);
    if (!child.flowRules.has(name)) child.flowRules.set(name, []);
    child.flowRules.get(name).push(rule.id);
    hit('flows', rule.id);
  }
}

export function checkReturn(rule, call, hit, stop, index, replace) {
  const [source, type, , options] = rule.args;
  const position = options?.index ?? 0;
  const child = call.sites.get(source).all[position];
  const valid = child && child.type === type && child.context.index < call.returnAt;
  if (replace && (!valid || options?.field &&
    index.project({ type, value: child.result, origin: child.step.alias }, options.field.split('.')).error)) return;
  if (!valid || call.step.expected?.ref !== child.step.alias + projection(options)) {
    stop('FLOW_ORIGIN', 'Нужен результат шага ' + source + '[' + position + ']', call.step.expected ?? call.step, rule);
  }
  (call.returnRules ??= []).push(rule.id);
  hit('flows', rule.id);
}
