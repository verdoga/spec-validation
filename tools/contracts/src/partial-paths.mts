import type { Diagnostic, SourceLocation } from './model.mjs';
import type { Step } from './scenario-model.mjs';

export interface PartialDependencyNode {
  id: string;
  kind: 'operation' | 'signature' | 'type' | 'type-declaration' | 'protocol' | 'protocol-topology' |
    'rule' | 'group' | 'declaration';
  source?: SourceLocation;
  owner?: string;
  ruleKind?: string;
  call?: { site: string; operation: string };
}

export interface PartialDependencyRelation {
  kind: string;
  direction: 'forward' | 'reverse';
  site?: string;
}

export interface PartialDependencyEdge extends PartialDependencyRelation {
  from: PartialDependencyNode;
  to: PartialDependencyNode;
}

export interface BlockingDiagnostic {
  index: number;
  code: string;
  rule?: string;
  source?: Diagnostic['source'];
}

export type BlockerExplanation = {
  kind: 'dependency';
  distance: number;
  start: PartialDependencyNode;
  anchor: PartialDependencyNode;
  edges: PartialDependencyEdge[];
  diagnostic: BlockingDiagnostic;
  truncated?: true;
} | {
  kind: 'global-barrier';
  diagnostic?: BlockingDiagnostic;
};

export interface ScenarioPathTarget {
  kind: 'operation' | 'type' | 'protocol';
  id: string;
}

export type BlockedScenarioPath = BlockerExplanation & { id: string; name: string } & (
  | { step: { index: number; action: Step['action']; source: SourceLocation; target: ScenarioPathTarget;
      call?: { operation: string; alias: string; parent?: string; site?: string } };
      source?: never; target?: never }
  | { step?: never; source: SourceLocation; target: ScenarioPathTarget }
);

export const blockedPathEdgeLimit = 12;

const relationLabels: Record<string, string> = {
  rule: 'правило', call: 'вызов', signature: 'сигнатура', declaration: 'декларация',
  type: 'тип', protocol: 'протокол', topology: 'топология', 'protocol-prefix': 'группа протоколов',
  'protocol-read': 'чтение протокола', transition: 'переход', snapshot: 'снимок',
  resource: 'ресурс', event: 'событие', operand: 'операнд', derive: 'вычисление',
};

const location = (source: NonNullable<Diagnostic['source']>) =>
  [source.file, source.line, source.column].filter(part => part !== undefined).join(':');

function nodeLabel(node: PartialDependencyNode) {
  if (node.kind === 'rule') return `@${node.ruleKind} ${node.owner}` +
    (node.call ? ` (${node.call.site})` : ` (${node.id})`);
  if (node.kind === 'signature') return `${node.id} (сигнатура)`;
  if (node.kind === 'protocol-topology') return `${node.id} (топология)`;
  return node.id;
}

export function* blockedScenarioPathLines(paths: readonly BlockedScenarioPath[] = []) {
  const limit = 5;
  if (!paths.length) return;
  yield 'Блокировка сценариев — статические зависимости';
  for (const path of paths.slice(0, limit)) {
    const { name, diagnostic } = path;
    const target = path.step ? stepLabel(path.step) : path.target.id;
    const source = path.step ? path.step.source : path.source;
    const code = diagnostic ? `[${diagnostic.index}] ${diagnostic.code}` +
      (diagnostic.source ? ' (' + location(diagnostic.source) + ')' : '') : 'индекс диагностики недоступен';
    let line = `  ${name} (${location(source)}), ${target} — `;
    if (path.kind === 'global-barrier') {
      yield line + 'глобальный барьер — ' + code;
      continue;
    }
    line += nodeLabel(path.start);
    for (const edge of path.edges) {
      const label = Object.hasOwn(relationLabels, edge.kind) ? relationLabels[edge.kind] : edge.kind;
      const relation = label + (edge.site ? ' ' + edge.site : '');
      line += (edge.direction === 'forward' ? ` —[${relation}]→ ` : ` ←[${relation}]— `) + nodeLabel(edge.to);
    }
    if (path.truncated) line += ` … (ещё рёбер ${path.distance - path.edges.length}) … ` + nodeLabel(path.anchor);
    yield line + ' — ' + code;
  }
  if (paths.length > limit) yield `  Остальные сценарии (${paths.length - limit}) — --format json`;
}

function stepLabel({ call, target }: NonNullable<BlockedScenarioPath['step']>) {
  return call ? `${call.operation} as ${call.alias}` : target.id;
}
