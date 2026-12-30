import type { ChangesBranch, ChangesReport } from "./changes.mjs";
import type { ValidationReport } from "./validation-report.mjs";

type Hash = (value: unknown) => string | undefined;
type ChangesEvidence = [operation: string, branches: string, checkedPaths: string[]];

export interface ComparisonSubgoals {
  /** Успешное свидетельство для конкретного исхода, включая отчёты с неполным выводом. */
  feasibility?: string[];
  /** Охват ветвей и поля с определённым результатом во всех этих ветвях. */
  changes?: ChangesEvidence[];
}

export function branchIdentity({outcome, guards}: ChangesBranch, hash: Hash) {
  return hash([outcome, guards.map(({path, value}) => [path, value] as const)
    .sort((a, b) => a[0].localeCompare(b[0]) || Number(a[1]) - Number(b[1]))]);
}

function recordPath(paths: Map<string, boolean>, path: string, known: boolean) {
  paths.set(path, known && paths.get(path) !== false);
}

function intersectPaths(previous: Set<string> | undefined, paths: Map<string, boolean>) {
  const next = new Set<string>();
  for (const [path, known] of paths) if (known && (!previous || previous.has(path))) next.add(path);
  return next;
}

function changesEvidence(report: ChangesReport, hash: Hash, snapshots: ReadonlyMap<string, string | null>): ChangesEvidence[] {
  const output: ChangesEvidence[] = [];
  let remainingPaths = 20_000, remainingWork = 500_000;
  const limited = new Set(report.diagnostics.filter(item => item.code === "changes.limit").map(item => item.operation));
  function collect(operation: string, branches: Set<string | undefined>, paths: Iterable<string>) {
    if (limited.has(operation) || branches.has(undefined) || output.length >= 20_000) return;
    const snapshot = snapshots.get(operation);
    if (!snapshot) return;
    const branchSet = hash([snapshot, [...branches].sort()]), target = hash(operation);
    if (!target || !branchSet) return;
    const checked: string[] = [];
    for (const path of [...paths].sort()) {
      if (remainingPaths <= 0) break;
      const key = hash(path);
      if (key) { remainingPaths--; checked.push(key); }
    }
    output.push([target, branchSet, checked]);
  }
  if (report.mode === "detailed") {
    for (const [operation, rows] of Map.groupBy(report.results, row => row.operation)) {
      const branches = new Map<string | undefined, Map<string, boolean>>();
      for (const {branch, newPath, status} of rows) {
        const key = branchIdentity(branch, hash);
        let paths = branches.get(key);
        if (!paths) branches.set(key, paths = new Map());
        recordPath(paths, newPath, status !== "unknown");
      }
      let checked: Set<string> | undefined;
      for (const paths of branches.values()) checked = intersectPaths(checked, paths);
      collect(operation, new Set(branches.keys()), checked ?? []);
    }
  } else {
    const {tables} = report;
    const known = (verdict: number) => ["equality", "atomic-error", "explicit-write-or-exclusion"].includes(tables.verdicts[verdict][0]);
    operations: for (const {operation, fields, branches, profiles} of report.results) {
      if (remainingPaths <= 0 || remainingWork <= 0) break;
      if (limited.has(operation)) continue;
      const signatures = new Set<string | undefined>(), usedProfiles = new Set<number>();
      for (const [outcome, guards, profile] of branches) {
        if (--remainingWork < 0) break;
        signatures.add(branchIdentity({outcome:tables.outcomes[outcome], guards:tables.guards[guards]}, hash));
        usedProfiles.add(profile);
      }
      if (!signatures.size || remainingWork < 0) break;
      let checked: Set<string> | undefined;
      for (const id of usedProfiles) {
        const profile = profiles[id], extra = profile.extraFields ?? [], count = fields.length + extra.length;
        if ((remainingWork -= count) < 0) break operations;
        const local = new Uint8Array(count).fill(Number(known(profile.default)));
        for (const [verdict, fieldIndices] of profile.alternatives ?? []) {
          if ((remainingWork -= fieldIndices.length) < 0) break operations;
          const fixed = Number(known(verdict));
          for (const i of fieldIndices) local[i] = fixed;
        }
        const paths = new Map<string, boolean>();
        for (let i = 0; i < count; i++) {
          const field = i < fields.length ? fields[i] : extra[i - fields.length];
          recordPath(paths, "new." + tables.fields[field][0], !!local[i]);
        }
        checked = intersectPaths(checked, paths);
        if (!checked.size) break;
      }
      collect(operation, signatures, checked ?? []);
    }
  }
  return output;
}

export function comparisonSubgoals(report: ValidationReport, hash: Hash,
    snapshots: ReadonlyMap<string, string | null>): ComparisonSubgoals | undefined {
  const {changes, feasibility} = report;
  const changesIndex = changes && "mode" in changes ? changesEvidence(changes, hash, snapshots) : undefined;
  const possible = new Set<string>();
  if (feasibility && "results" in feasibility) for (const {status, operation, outcome} of feasibility.results) {
    const key = status === "possible" && hash([operation, outcome]);
    if (key) possible.add(key);
  }
  if (changesIndex?.length || possible.size) return {changes:changesIndex?.length ? changesIndex : undefined,
    feasibility:possible.size ? [...possible] : undefined};
}
