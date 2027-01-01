import { isNumeric } from './exact.mjs';
import { budget, unknown } from './expression-values.mjs';
import { isOpaque } from './fixture-values.mjs';
import { record, resourceIndex, type ResourceEvent, type ResourceIndex, type ResourceReport } from './resources-model.mjs';
import { checkResourceContracts } from './resources-static.mjs';
import { createSimulator } from './trace.mjs';
import { projectOrigin } from './trace-origin.mjs';
import type { Rule, Spec } from './model.mjs';
import type { Call, Scenario, ScenarioGraph } from './scenario-model.mjs';

export type { ResourceEvent, ResourceFinding, ResourceReport } from './resources-model.mjs';

interface Action { rule: Rule; call: Call }
interface Holding { event: ResourceEvent; position: number; result: boolean; scalar?: string }
interface Pool {
  open: Map<string, Holding>;
  closed: Map<string, ResourceEvent>;
  keys: Map<string, string>;
  results: Map<string | undefined, number>;
  uncertainKeys: Map<string | undefined, number>;
  uncertainRelease: number;
  uncertainAcquire: boolean;
}

// Ключом входного параметра может быть скаляр. Совпадение содержимого
// двух моделей не устанавливает происхождение результата.
function scalarKey(value: unknown, pool: Pool) {
  if (typeof value !== 'string' && typeof value !== 'boolean' && !isNumeric(value) && !isOpaque(value)) return;
  const key = budget().key(value);
  if (key === unknown) return;
  if (!pool.keys.has(key)) pool.keys.set(key, '#' + pool.keys.size);
  return pool.keys.get(key);
}

function inputKey(call: Call, name: string, pool: Pool) {
  const origin = call.context.metadata[`arg.${name}`]?.origin;
  if (origin && (pool.open.has(origin) || pool.closed.has(origin))) return origin;
  return scalarKey(call.context.arg[name], pool) ?? origin;
}

function trace(report: ResourceReport, index: ResourceIndex, scenario: string, actions: Action[]) {
  const pools = new Map<string, Pool>();
  // Декораторы описывают один вызов. Порядок записи в TypeSpec не меняет
  // действие, которое получает право и сразу же освобождает его.
  actions.sort((a, b) => a.call.context.index - b.call.context.index ||
    Number(a.rule.kind === 'releases') - Number(b.rule.kind === 'releases'));
  for (const [position, { rule, call }] of actions.entries()) {
    const binding = index.binding(call.op, rule, call.type);
    if (binding.kind === 'inactive') continue;
    const resource: string = rule.args[0], system = binding.kind === 'system';
    if (!pools.has(resource)) pools.set(resource, { open: new Map(), closed: new Map(), keys: new Map(),
      results: new Map(), uncertainKeys: new Map(), uncertainRelease: -1, uncertainAcquire: false });
    const pool = pools.get(resource)!;
    const key = system ? '' : binding.kind === 'result' ?
      projectOrigin(call.context.metadata.result, binding.suffix ? binding.suffix.slice(1).split('.') : []).origin
      : binding.kind === 'input' ? inputKey(call, binding.name, pool) : undefined;
    const event: ResourceEvent = { scenario, resource, operation: call.op.id, alias: call.step.alias,
      source: call.step.source ?? rule.source, rule: rule.id, scope: system ? 'system' : 'instance',
      kind: rule.kind === 'acquires' ? 'acquire' : 'release', applied: false,
      ...(!system && key !== undefined && { instance: key }) };
    report.events.push(event);
    const { alias, operation, source, instance } = event;
    const details = { scenario, resource, operation, source, alias, instance, rule: rule.id };
    const uncertain = (reason: string) => {
      if (event.kind === 'release') pool.uncertainRelease = position;
      else pool.uncertainAcquire = true;
      record(report, { ...details, code: 'resource.unknown', severity: 'warning', reason,
        message: 'Не определён экземпляр ' + resource + ' на шаге ' + alias + '. ' + reason });
    };
    if (key === undefined) {
      uncertain('Нужен один типизированный ключ или ссылка на результат');
      continue;
    }
    const holding = pool.open.get(key);
    if (event.kind === 'acquire') {
      if (holding) {
        // Два @acquires на прямом возврате одного результата описывают один захват.
        if (!(holding.result && binding.kind === 'result')) uncertain('Повторный захват при действующем праве');
        continue;
      }
      const result = binding.kind === 'result';
      const scalar = result ? scalarKey(binding.suffix
        ? (call.result as Record<string, unknown> | undefined)?.[binding.suffix.slice(1)] : call.result, pool) : undefined;
      pool.open.set(key, { event, position, result, scalar });
      // Значение результата может исключить совпадение с литералом, но само
      // по себе не устанавливает источник. Входные ключи от него независимы.
      if (result) pool.results.set(scalar, (pool.results.get(scalar) ?? 0) + 1);
      pool.closed.delete(key);
      report.acquired++;
    } else if (holding) {
      pool.open.delete(key);
      if (holding.result) {
        const count = pool.results.get(holding.scalar)!;
        if (count === 1) pool.results.delete(holding.scalar);
        else pool.results.set(holding.scalar, count - 1);
      }
      pool.closed.set(key, event);
      report.released++;
    } else {
      const previous = pool.closed.get(key);
      if (pool.uncertainAcquire) {
        uncertain('Источник полученного ресурса не подтверждён');
        continue;
      }
      if (!previous && key.startsWith('#') && (pool.results.has(key) || pool.results.has(undefined))) {
        pool.uncertainKeys.set(key, position);
        pool.uncertainKeys.set(undefined, position);
        record(report, { ...details, code: 'resource.unknown', severity: 'warning',
          message: 'Нет ссылки на полученный ресурс ' + resource + ' на шаге ' + alias });
        continue;
      }
      const name = resource + (instance ? ' [' + instance + ']' : '') + ' на шаге ' + alias;
      record(report, { ...details, severity: 'error',
        code: previous ? 'resource.double-release' : 'resource.unmatched-release',
        ...(previous && { otherRule: previous.rule }),
        message: previous ? 'Повторное освобождение ' + name + ' после ' + previous.alias
          : 'Освобождение без захвата ' + name });
      continue;
    }
    event.applied = true;
  }
  for (const pool of pools.values()) for (const { position, event, result, scalar } of pool.open.values()) {
    // Неоднозначный close мог освободить один из уже имевшихся ресурсов.
    if (position < pool.uncertainRelease || result && position < (pool.uncertainKeys.get(scalar) ?? -1)) continue;
    const { resource, alias, instance, operation, rule, source } = event;
    record(report, { code: 'resource.leak', severity: 'error', scenario, resource, alias,
      instance, operation, rule, source, message: 'Не освобождён ресурс ' + resource + ' из шага ' + alias });
  }
}

interface ResourceOptions { scenarios?: readonly Scenario[]; graph?: ScenarioGraph; replaySpec?: Spec }

export function analyzeResources(ir: Spec, options: ResourceOptions = {}): ResourceReport {
  return analyze(ir, options, true);
}

// Для отдельного этапа журнала не требуется разворачивать ветви @call.
export function resourceEvents(ir: Spec, options: ResourceOptions = {}): Pick<ResourceReport, 'events' | 'eventsPartial'> {
  const { events, eventsPartial } = analyze(ir, options, false);
  return { events, eventsPartial };
}

function analyze(ir: Spec, { scenarios = [], replaySpec }: ResourceOptions, contracts: boolean): ResourceReport {
  const report: ResourceReport = { status: 'evaluated', acquired: 0, released: 0, leaks: 0, unknown: 0,
    contracts: { paths: 0, acquired: 0, released: 0, delegated: 0, leaks: 0 }, events: [], diagnostics: [], findings: [] };
  const index = resourceIndex(ir);
  if (!index.effects.size) return { ...report, status: 'not-evaluated', reason: 'no-resource-rules' };
  if (contracts) checkResourceContracts(index, report);
  const priorUnknown = report.unknown;
  let simulator: ReturnType<typeof createSimulator> | undefined, observed = false, remaining = 100_000;
  for (const item of scenarios) {
    const first = item.steps.find(step => step.action === 'call' && index.effects.has(ir.operationAliases?.[step.op] ?? step.op));
    if (first?.action !== 'call') continue;
    observed = true;
    const operation = ir.operationAliases?.[first.op] ?? first.op, rule = index.effects.get(operation)![0];
    const details = { operation, resource: rule.args[0], rule: rule.id, scenario: item.id, source: first.source };
    // Одно исполнение на сценарий сохраняет контекст охран и точные источники.
    // Рёбра графа не содержат охран и подтверждённого префикса отказа.
    const actions: Action[] = [];
    const result = item.status === 'invalid' || item.status === 'unknown' ? item :
      (simulator ??= createSimulator(replaySpec ?? ir)).observeResources(item, (rule, call) => {
        if (--remaining >= 0) actions.push({ rule, call });
      }).scenario;
    if (remaining < 0) {
      record(report, { ...details, code: 'resource.limit', severity: 'warning', limit: 100_000,
        message: 'Превышен предел действий над ресурсами. Незавершённые сценарии не учтены' });
      break;
    }
    if (result.status !== 'passed' && result.status !== 'negative') {
      record(report, { ...details, code: 'resource.unknown', severity: 'warning', reason: result.status,
        message: 'Нельзя подтвердить действия над ресурсами в сценарии ' + item.id });
      continue;
    }
    trace(report, index, item.id, actions);
  }
  if (report.unknown > priorUnknown) report.eventsPartial = true;
  if (report.unknown) report.status = 'partial';
  else if (!observed && !report.contracts.paths) return { ...report, status: 'not-evaluated', reason: 'no-resource-context' };
  return report;
}
