import { measure } from './coverage.mjs';
import { explicitType, fixtureType } from './fixture-values.mjs';
import { BlockedFixture, fixtureSubtypeGuard, runScenarios } from './gherkin.mjs';
import { receiverRules } from './receiver.mjs';
import { scenarioTypeResolver } from './scenario-type-aliases.mjs';
import { protocolOf } from './termination.mjs';
import { typeIndex } from './trace-types.mjs';
import { createSimulator } from './trace.mjs';
import type { Spec } from './model.mjs';
import type { FixtureOptions } from './named-fixtures.mjs';
import type { BlockedScenarioPath, BlockerExplanation, ScenarioPathTarget } from './partial-paths.mjs';
import type { PartialValidationPlan } from './partial-validation.mjs';
import type { ParsedScenario } from './scenario-model.mjs';
import type { ScenarioReplay } from './scenario-replay-report.mjs';
import type { PartialAnalysisSection } from './validation-report.mjs';

type VisitTarget = (index: number, id: string, kind: ScenarioPathTarget['kind']) => void;

function fixtureCauses(source: Spec, causeOf: PartialValidationPlan['causeOf'],
    resolveType: ReturnType<typeof scenarioTypeResolver>) {
  const parameters = new Map(source.operations.map(op => [op.id, new Map(op.parameters.map(p => [p.name, p.type]))]));
  const snapshots = new Map<string, string>(), scopes = new Map<string, string>(), receivers = receiverRules(source.rules);
  for (const rule of source.rules) {
    if (rule.kind === 'snapshot' && !snapshots.has(rule.owner)) snapshots.set(rule.owner, rule.args[0]);
    if (rule.kind === 'protocol' && rule.args[2]?.instances === true) scopes.set(rule.owner, rule.args[1]);
  }
  let index: ReturnType<typeof typeIndex> | undefined;
  const blockedSubtype = source.types.some(type => type.kind === 'Model' && type.base && !type.anonymous &&
    !type.template && causeOf(type.id, 'type') !== undefined);
  const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object';
  function hasBlockedTag(value: unknown) {
    const pending = new Set([value]);
    for (const item of pending) {
      if (!isObject(item)) continue;
      if (Object.hasOwn(item, '$type') && typeof item.$type === 'string' && causeOf(item.$type, 'type') !== undefined) return true;
      for (const child of Object.values(item)) if (isObject(child)) pending.add(child);
    }
    return false;
  }
  return (scenario: ParsedScenario, visit: VisitTarget) => {
    function inspect(stepIndex: number, value: unknown, type: string | undefined) {
      if (!type || !isObject(value) || !blockedSubtype && !hasBlockedTag(value)) return;
      // Штатный декодер различает метку типа и одноимённое поле данных,
      // выводит тип по дискриминатору. Ни одно правило модели не исполняется.
      const normalized = (index ??= typeIndex(source)).normalize(value, type);
      if (normalized.error !== undefined) return;
      const pending = new Set<unknown>([normalized.value]);
      for (const item of pending) {
        if (!isObject(item)) continue;
        const type = explicitType(item) ?? fixtureType(item);
        if (type !== undefined) visit(stepIndex, type, 'type');
        for (const child of Object.values(item)) if (isObject(child)) pending.add(child);
      }
    }
    const calls = new Map<string, string>();
    for (const step of scenario.steps) if (step.action === 'call') {
      calls.set(step.alias, source.operationAliases[step.op] ?? step.op);
    }
    for (const [index, step] of scenario.steps.entries()) {
      if (step.action === 'given' || step.action === 'result') inspect(index, step.value, resolveType(step.type));
      else if (step.action === 'snapshot') inspect(index, step.value, snapshots.get(calls.get(step.alias) ?? ''));
      else if (step.action === 'state') inspect(index, step.value, scopes.get(protocolOf(step.state)));
      else if (step.action === 'call') {
        const owner = calls.get(step.alias)!;
        const signature = parameters.get(owner);
        inspect(index, step.receiver?.value, receivers.get(owner)?.args[0]);
        for (const argument of step.parameters) inspect(index, argument.value, signature?.get(argument.name));
      }
    }
  };
}

export function scenarioBlockers(source: Spec, causeOf: PartialValidationPlan['causeOf']) {
  const resolveType = scenarioTypeResolver(source);
  const checkFixtures = fixtureCauses(source, causeOf, resolveType);
  return (scenario: ParsedScenario, visitBlocked?: VisitTarget) => {
    const causes = new Set<number>();
    const visit: VisitTarget = (index, id, kind) => {
      const cause = causeOf(id, kind === 'operation' ? undefined : kind);
      if (cause === undefined) return;
      causes.add(cause);
      visitBlocked?.(index, id, kind);
    };
    for (const [index, step] of scenario.steps.entries()) {
      if (step.action === 'call') visit(index, step.op, 'operation');
      else if (step.action === 'given' || step.action === 'result') visit(index, resolveType(step.type), 'type');
      else if (step.action === 'state') visit(index, step.state, 'protocol');
    }
    checkFixtures(scenario, visit);
    return causes;
  };
}

function explainScenario(item: ParsedScenario, paths: NonNullable<PartialValidationPlan['paths']>) {
  type PathTarget = NonNullable<ReturnType<typeof paths.nearest>>;
  let best: { index: number; target: ScenarioPathTarget; nearest: PathTarget } | undefined;
  const distance = (target: PathTarget) => target.kind === 'dependency' ? target.distance : Infinity;
  const visit: VisitTarget = (index, id, kind) => {
    const nearest = paths.nearest(id, kind === 'operation' ? undefined : kind);
    if (!nearest) return;
    if (best) {
      const length = distance(nearest), previous = distance(best.nearest);
      const isCall = kind === 'operation', previousCall = best.target.kind === 'operation';
      if (length > previous || length === previous &&
        (previousCall && !isCall || isCall === previousCall && best.index <= index)) return;
    }
    best = { index, target: { id, kind }, nearest };
  };
  function finish(): BlockedScenarioPath | undefined {
    if (!best) return;
    return scenarioPath(item, best.index, best.target, paths.explain(best.nearest));
  }
  return { visit, finish };
}

function scenarioPath(item: ParsedScenario, index: number, target: ScenarioPathTarget,
    explanation: BlockerExplanation): BlockedScenarioPath {
  const step = item.steps[index];
  if (!step) return { id: item.id, name: item.name, source: item.source, target, ...explanation };
  const call = step.action === 'call' ? { operation: step.op, alias: step.alias,
    ...(step.parent && {parent:step.parent}), ...(step.site && {site:step.site}) } : undefined;
  return { id: item.id, name: item.name, step: { index, action: step.action, source: step.source, target, ...(call && {call}) },
    ...explanation };
}

function replayBlockedScenarios(source: Spec, local: PartialValidationPlan | undefined,
    blocked: readonly { item: ParsedScenario; causes: number[] }[]): ScenarioReplay[] {
  if (!blocked.length) return [];
  const findBlockers = local && local.report.globalBarrier === undefined ? scenarioBlockers(source, local.causeOf) : undefined;
  let simulator: ReturnType<typeof createSimulator> | undefined;
  return blocked.map(({ item, causes }) => {
    const { id, name, source } = item;
    const row = { id, name, source, causes };
    function unavailable(message: string, localCauses?: number[], target?: ScenarioPathTarget, at = source): ScenarioReplay {
      return { ...row, status: 'blocked', ...(localCauses && { localCauses }), ...(target && { target }),
        diagnostics: [{ code: 'SCENARIO_REPLAY_BLOCKED', severity: 'error', scenario: id, source: at, message }] };
    }
    if (!local) return unavailable('Локальная модель недоступна');
    const { globalBarrier } = local.report;
    if (globalBarrier !== undefined) return unavailable('Действует глобальная блокировка', [globalBarrier]);
    try {
      let first: { index: number; target: ScenarioPathTarget } | undefined;
      const localCauses = findBlockers?.(item, (index, id, kind) => { first ??= { index, target: { id, kind } }; });
      if (first && localCauses) {
        return unavailable('Локально недоступна цель ' + first.target.id, [...localCauses], first.target,
          item.steps[first.index].source);
      }
      simulator ??= createSimulator(local.replaySpec, fixtureSubtypeGuard(id => local.causeOf(id, 'type')));
      const { scenario: { status, rejection }, diagnostics } = simulator.run(item);
      return { ...row, status: status === 'negative' ? 'passed' : status, diagnostics, ...(rejection && { rejection }) };
    } catch (error) {
      if (error instanceof BlockedFixture) {
        return unavailable('Локально недоступен тип ' + error.type, [error.cause], { kind: 'type', id: error.type },
          error.source ?? source);
      }
      return { ...row, status: 'unknown', diagnostics: [{ code: 'SCENARIO_REPLAY_UNAVAILABLE', severity: 'error',
        scenario: id, source, message: error instanceof Error ? error.message : String(error) }] };
    }
  });
}

export async function runPartialScenarios(source: Spec, plan: PartialValidationPlan, options: FixtureOptions & {
  root: string;
  features: readonly string[];
  measureCoverage: boolean;
}) {
  const {spec, causeOf, paths} = plan;
  const blockedScenarios: NonNullable<PartialAnalysisSection['blockedScenarios']> = [];
  const blockedScenarioPaths: BlockedScenarioPath[] = [];
  const blocked: { item: ParsedScenario; causes: number[] }[] = [];
  function remember(item: ParsedScenario, causes: number[]) {
    blockedScenarios.push({ id: item.id, causes });
    blocked.push({ item, causes });
  }
  const model = plan.report.status === 'blocked' ? null : plan.replaySpec;
  const findBlockers = scenarioBlockers(source, causeOf);
  const run = await runScenarios(model, {...options, measureCoverage:false}, item => {
    const explanation = paths && explainScenario(item, paths);
    const causes = findBlockers(item, explanation?.visit);
    if (!causes.size) return true;
    remember(item, [...causes]);
    const path = explanation?.finish();
    if (path) blockedScenarioPaths.push(path);
    return false;
  }, {
    causeOf: id => causeOf(id, 'type'),
    skip: (item, cause, id, position) => {
      remember(item, [cause]);
      const nearest = paths?.nearest(id, 'type');
      if (nearest && paths) {
        const index = position ? item.steps.findIndex(step => step.source === position) : -1;
        blockedScenarioPaths.push(scenarioPath(item, index, { kind: 'type', id }, paths.explain(nearest)));
      }
    },
  });
  // Независимое измерение имеет знаменатель только из доступной части модели.
  const linked = run.scenarios.filter(scenario => scenario.hits);
  const coverage = options.measureCoverage && linked.length ?
    measure(spec, linked, {}, run.diagnostics) : undefined;
  const scenarioReplays = replayBlockedScenarios(source, plan.local, blocked);
  return {...run, linked, blockedScenarios, blockedScenarioPaths, scenarioReplays,
    localCoverage:coverage?.status === 'evaluated' ? coverage : undefined};
}
