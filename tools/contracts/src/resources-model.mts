import { flowOutcomeIndex } from './flow-outcomes.mjs';
import type { Diagnostic, Operation, Rule, SourceLocation, Spec } from './model.mjs';

export interface ResourceEvent {
  scenario: string;
  alias: string;
  operation: string;
  resource: string;
  rule: string;
  kind: 'acquire' | 'release';
  scope: 'instance' | 'system';
  instance?: string;
  source?: SourceLocation;
  applied: boolean;
}

export interface ResourceFinding extends Diagnostic {
  code: 'resource.leak' | 'resource.double-release' | 'resource.unmatched-release' |
    'resource.unknown' | 'resource.limit';
  resource: string;
  alias?: string;
  instance?: string;
  outcome?: string;
  count?: number;
  outcomes?: string[];
  steps?: { site: string; outcome: string; outcomeValue?: boolean }[];
}

export interface ResourceReport {
  status: 'evaluated' | 'partial' | 'not-evaluated';
  reason?: string;
  diagnostics: Diagnostic[];
  acquired: number;
  released: number;
  leaks: number;
  unknown: number;
  contracts: { paths: number; acquired: number; released: number; delegated: number; leaks: number };
  findings: ResourceFinding[];
  events: ResourceEvent[];
  eventsPartial?: boolean;
}

export function record(report: ResourceReport, finding: ResourceFinding) {
  if (finding.code === 'resource.leak') {
    if (finding.scenario === undefined) report.contracts.leaks++;
    else report.leaks++;
  }
  if (finding.severity === 'warning') report.unknown++;
  if (report.findings.length > 1000) {
    if (finding.severity === 'error') report.findings[1000].severity = report.diagnostics[1000].severity = 'error';
    return;
  }
  if (report.findings.length === 1000) {
    report.unknown++;
    finding = { code: 'resource.limit', severity: finding.severity, resource: finding.resource,
      message: 'Показана первая тысяча замечаний о ресурсах', limit: 1000 };
  }
  report.findings.push(finding);
  const { resource, alias, instance, outcome, count, outcomes, steps, ...diagnostic } = finding;
  report.diagnostics.push(diagnostic);
}

type Binding = { kind: 'system' | 'inactive' | 'unknown' }
  | { kind: 'result'; suffix: string } | { kind: 'input'; name: string };

// У операции с несколькими исходами различаем отсутствие ресурса в этом
// результате и недостаток сведений о способе его идентификации.
export function resourceIndex(ir: Spec) {
  const operations = new Map(ir.operations.map(op => [op.id, op]));
  const types = new Map(ir.types.map(type => [type.id, type]));
  const members = new Set<string>();
  for (const type of ir.types) if (type.kind === 'Enum') {
    for (const member of type.members) members.add(member);
  }
  const rules = new Map<string, Rule[]>(), effects = new Map<string, Rule[]>();
  for (const rule of ir.rules) {
    const table = rule.kind === 'acquires' || rule.kind === 'releases' ? effects : rules;
    if (!table.has(rule.owner)) table.set(rule.owner, []);
    table.get(rule.owner)!.push(rule);
  }
  const bindings = new Map<Operation, ReturnType<typeof prepare>>();
  function prepare(op: Operation) {
    const inputs = new Map<string, Binding>(), results = new Map<string, Map<string, Binding>>();
    for (const p of op.parameters) {
      const input: Binding = { kind: 'input', name: p.name };
      inputs.set(op.id + '::parameters.' + p.name, input);
      inputs.set(p.type, inputs.has(p.type) ? { kind: 'unknown' } : input);
    }
    for (const type of op.returns) {
      const model = types.get(type);
      if (model?.error) continue;
      for (const field of model?.properties ?? []) {
        if (!results.has(field.type)) results.set(field.type, new Map());
        const variants = results.get(field.type)!;
        variants.set(type, variants.has(type) || field.optional
          ? { kind: 'unknown' } : { kind: 'result', suffix: '.' + field.name });
      }
    }
    // Для Ticket | Box прямой исход и Box.key имеют разные пути к Ticket.
    for (const type of op.returns) {
      if (!results.has(type)) results.set(type, new Map());
      results.get(type)!.set(type, { kind: 'result', suffix: '' });
    }
    return { inputs, results };
  }
  function binding(op: Operation, rule: Rule, outcome?: string): Binding {
    if (typeof rule.args[0] !== 'string' || !outcome) return { kind: 'unknown' };
    if (rule.args[0].startsWith('"') || members.has(rule.args[0])) return { kind: 'system' };
    if (!bindings.has(op)) bindings.set(op, prepare(op));
    const { inputs, results } = bindings.get(op)!;
    const result = rule.kind === 'acquires' && results.get(rule.args[0]);
    if (result) return result.get(outcome) ?? { kind: 'inactive' };
    return inputs.get(rule.args[0]) ?? { kind: 'unknown' };
  }
  return { operations, rules, effects, binding, flowOutcomes: flowOutcomeIndex(ir) };
}

export type ResourceIndex = ReturnType<typeof resourceIndex>;
