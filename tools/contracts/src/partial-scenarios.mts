import { measure } from './coverage.mjs';
import { explicitType, fixtureType } from './fixture-values.mjs';
import { runScenarios } from './gherkin.mjs';
import { receiverRules } from './receiver.mjs';
import { scenarioTypeResolver } from './scenario-type-aliases.mjs';
import { protocolOf } from './termination.mjs';
import { typeIndex } from './trace-types.mjs';
import type { Spec } from './model.mjs';
import type { FixtureOptions } from './named-fixtures.mjs';
import type { PartialValidationPlan } from './partial-validation.mjs';
import type { ParsedScenario } from './scenario-model.mjs';
import type { PartialAnalysisSection } from './validation-report.mjs';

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
  return (scenario: ParsedScenario, causes: Set<number>) => {
    function inspect(value: unknown, type: string | undefined) {
      if (!type || !isObject(value) || !blockedSubtype && !hasBlockedTag(value)) return;
      // Штатный декодер различает метку типа и одноимённое поле данных,
      // выводит тип по дискриминатору. Ни одно правило модели не исполняется.
      const normalized = (index ??= typeIndex(source)).normalize(value, type);
      if (normalized.error !== undefined) return;
      const pending = new Set<unknown>([normalized.value]);
      for (const item of pending) {
        if (!isObject(item)) continue;
        const type = explicitType(item) ?? fixtureType(item);
        const cause = type === undefined ? undefined : causeOf(type, 'type');
        if (cause !== undefined) causes.add(cause);
        for (const child of Object.values(item)) if (isObject(child)) pending.add(child);
      }
    }
    const calls = new Map<string, string>();
    for (const step of scenario.steps) if (step.action === 'call') {
      calls.set(step.alias, source.operationAliases[step.op] ?? step.op);
    }
    for (const step of scenario.steps) {
      if (step.action === 'given' || step.action === 'result') inspect(step.value, resolveType(step.type));
      else if (step.action === 'snapshot') inspect(step.value, snapshots.get(calls.get(step.alias) ?? ''));
      else if (step.action === 'state') inspect(step.value, scopes.get(protocolOf(step.state)));
      else if (step.action === 'call') {
        const owner = calls.get(step.alias)!;
        const signature = parameters.get(owner);
        inspect(step.receiver?.value, receivers.get(owner)?.args[0]);
        for (const argument of step.parameters) inspect(argument.value, signature?.get(argument.name));
      }
    }
  };
}

export async function runPartialScenarios(source: Spec, plan: PartialValidationPlan, options: FixtureOptions & {
  root: string;
  features: readonly string[];
  measureCoverage: boolean;
}) {
  const {spec, causeOf} = plan;
  const blockedScenarios: NonNullable<PartialAnalysisSection['blockedScenarios']> = [];
  const model = plan.report.status === 'blocked' ? null : plan.replaySpec;
  const resolveType = scenarioTypeResolver(source);
  const checkFixtures = fixtureCauses(source, causeOf, resolveType);
  const run = await runScenarios(model, {...options, measureCoverage:false}, item => {
    const causes = new Set<number>();
    for (const step of item.steps) {
      const cause = step.action === 'call' ? causeOf(step.op) :
        step.action === 'given' || step.action === 'result' ? causeOf(resolveType(step.type), 'type') :
        step.action === 'state' ? causeOf(step.state, 'protocol') : undefined;
      if (cause !== undefined) causes.add(cause);
    }
    checkFixtures(item, causes);
    if (!causes.size) return true;
    blockedScenarios.push({id:item.id, causes:[...causes]});
    return false;
  }, {
    causeOf: id => causeOf(id, 'type'),
    skip: (item, cause) => blockedScenarios.push({ id: item.id, causes: [cause] }),
  });
  // Независимое измерение имеет знаменатель только из доступной части модели.
  const linked = run.scenarios.filter(scenario => scenario.hits);
  const coverage = options.measureCoverage && linked.length ?
    measure(spec, linked, {}, run.diagnostics) : undefined;
  return {...run, linked, blockedScenarios, localCoverage:coverage?.status === 'evaluated' ? coverage : undefined};
}
