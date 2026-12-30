import type { ChangesBasis, ChangesBranch, ChangesReport, ChangesResult } from './changes.mjs';
import type { SourceLocation } from './model.mjs';

export interface ChangesCompactOperation {
  operation: string;
  /** Поля в порядке отчёта, индексы в tables.fields. */
  fields: number[];
  /** Исход, охрана и профиль результатов по полям. */
  branches: [outcome: number, guards: number, profile: number][];
  profiles: { default: number; alternatives?: [verdict: number, fieldIndexes: number[]][]; extraFields?: number[] }[];
}

/** Индексы начинаются с нуля. Отсутствующая позиция или ссылка обозначается -1. */
export interface ChangesTables {
  files: string[];
  sources: [file: number, line: number, column: number][];
  fields: [path: string, optional: boolean][];
  outcomes: string[];
  guards: ChangesBranch['guards'][];
  origins: [definition: number, use: number, references: number[], expressionPath: string][];
  evidence: [rule: string, source: number, expressionPath: string, origin: number][];
  bases: number[][];
  verdicts: [reason: ChangesResult['reason'], source: number, basis: number, omittedBasis?: number][];
}

type Row = Omit<ChangesResult, 'operation' | 'branch'>;
function interner<T>(key: (item: T) => string = JSON.stringify) {
  const values: T[] = [], ids = new Map<string, number>();
  return { values, add(value: T) {
    const signature = key(value), previous = ids.get(signature);
    if (previous !== undefined) return previous;
    const next = values.length;
    ids.set(signature, next);
    values.push(value);
    return next;
  } };
}

export function collectChanges(compact: boolean) {
  const files = interner<string>(name => name);
  const sources = interner<ChangesTables['sources'][number]>();
  const fields = interner<ChangesTables['fields'][number]>();
  const outcomes = interner<string>(outcome => outcome);
  const guards = interner<ChangesBranch['guards']>();
  const origins = interner<ChangesTables['origins'][number]>();
  const evidence = interner<ChangesTables['evidence'][number]>();
  const bases = interner<number[]>();
  const verdicts = interner<ChangesTables['verdicts'][number]>();
  const evidenceIds = new WeakMap<ChangesBasis, number>();
  const entries: ChangesCompactOperation[] = [];
  let detailed: ChangesResult[] | undefined = compact ? undefined : [];

  function source(position: SourceLocation | undefined) {
    return position ? sources.add([files.add(position.file), position.line, position.column]) : -1;
  }

  function evidenceId(basis: ChangesBasis) {
    const existing = evidenceIds.get(basis);
    if (existing !== undefined) return existing;
    const { origin } = basis;
    const definition = origin === undefined ? -1 : origins.add([
      source(origin.definition), source(origin.use), origin.references.map(source), origin.expressionPath,
    ]);
    const id = evidence.add([basis.rule, source(basis.source), basis.expressionPath, definition]);
    evidenceIds.set(basis, id);
    return id;
  }

  function operation(operation: string) {
    const profiles = interner<ChangesCompactOperation['profiles'][number]>();
    const profilesByRows = new WeakMap<readonly Row[], number>();
    let packed: ChangesCompactOperation | undefined;
    const fieldId = (row: Row) => fields.add([row.newPath.slice(4), row.optional]);
    return (branch: ChangesBranch, rows: readonly Row[], baseFields: number) => {
      if (!rows.length) return;
      if (detailed && detailed.length + rows.length <= 2048) {
        for (const row of rows) detailed.push({ operation, branch, ...row });
      } else detailed = undefined;
      if (!packed) {
        packed = { operation, fields: rows.slice(0, baseFields).map(fieldId),
          branches: [], profiles: profiles.values };
        entries.push(packed);
      }
      let profile = profilesByRows.get(rows);
      if (profile === undefined) {
        profile = profiles.add(pack(rows, baseFields));
        profilesByRows.set(rows, profile);
      }
      packed.branches.push([outcomes.add(branch.outcome), guards.add(branch.guards), profile]);
    };

    function pack(rows: readonly Row[], baseFields: number): ChangesCompactOperation['profiles'][number] {
      const groups = new Map<number, number[]>();
      const variants = rows.map(row => {
        const verdict: ChangesTables['verdicts'][number] = [row.reason, source(row.source), bases.add(row.basis.map(evidenceId))];
        if (row.omittedBasis) verdict.push(row.omittedBasis);
        return verdicts.add(verdict);
      });
      let common = variants[0], count = 0;
      for (const [i, variant] of variants.entries()) {
        let group = groups.get(variant);
        if (!group) groups.set(variant, group = []);
        group.push(i);
        if (group.length > count) { common = variant; count = group.length; }
      }
      groups.delete(common);
      return { default: common, ...(groups.size && { alternatives: [...groups] }),
        ...(rows.length > baseFields && { extraFields: rows.slice(baseFields).map(fieldId) }) };
    }
  }

  function finish() {
    if (detailed) return { mode: 'detailed' as const, results: detailed };
    const tables: ChangesTables = { files: files.values, sources: sources.values, fields: fields.values,
      outcomes: outcomes.values, guards: guards.values, origins: origins.values, evidence: evidence.values,
      bases: bases.values, verdicts: verdicts.values };
    return { mode: 'compact' as const, results: entries, tables };
  }

  return { operation, finish };
}

/** Возвращает подробные строки без разворачивания остальных операций. */
export function* expandChanges(report: ChangesReport, operation?: string): IterableIterator<ChangesResult> {
  if (report.mode === 'detailed') {
    for (const row of report.results) if (operation === undefined || operation === row.operation) yield row;
    return;
  }
  const { tables } = report;
  const basisCache = new Map<number, ChangesBasis[]>();
  function position(id: number): SourceLocation | undefined {
    if (id === -1) return;
    const [file, line, column] = tables.sources[id];
    return { file: tables.files[file], line, column };
  }
  function basis(id: number) {
    const stored = basisCache.get(id);
    if (stored) return stored;
    const result = tables.bases[id].map((evidence): ChangesBasis => {
      const [rule, source, expressionPath, origin] = tables.evidence[evidence];
      if (origin === -1) return { rule, source: position(source)!, expressionPath };
      const [definition, use, references, path] = tables.origins[origin];
      return { rule, source: position(source)!, expressionPath, origin: {
        definition: position(definition)!, use: position(use)!, references: references.map(id => position(id)!), expressionPath: path,
      } };
    });
    basisCache.set(id, result);
    return result;
  }
  for (const entry of report.results) {
    if (operation !== undefined && entry.operation !== operation) continue;
    const profiles = new Map<number, { fields: number[]; choices: number[] }>();
    for (const [outcome, guards, id] of entry.branches) {
      let decoded = profiles.get(id);
      if (!decoded) {
        const profile = entry.profiles[id];
        const fields = profile.extraFields ? [...entry.fields, ...profile.extraFields] : entry.fields;
        const choices = new Array<number>(fields.length).fill(profile.default);
        for (const [verdict, fields] of profile.alternatives ?? []) {
          for (const field of fields) choices[field] = verdict;
        }
        profiles.set(id, decoded = { fields, choices });
      }
      const branch = { outcome: tables.outcomes[outcome], guards: tables.guards[guards] };
      for (const [i, field] of decoded.fields.entries()) {
        const [path, optional] = tables.fields[field];
        const [reason, source, proof, omittedBasis] = tables.verdicts[decoded.choices[i]];
        const status = reason === 'equality' || reason === 'atomic-error' ? 'preserved' :
          reason === 'explicit-write-or-exclusion' ? 'allowed' : 'unknown';
        yield { operation: entry.operation, branch, oldPath: 'old.' + path, newPath: 'new.' + path,
          optional, status, reason, source: position(source), basis: basis(proof), ...(omittedBasis && { omittedBasis }) };
      }
    }
  }
}
