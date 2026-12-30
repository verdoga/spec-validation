import type { ChangesEvidence, ChangesFacts, Frame, Relation } from './changes-facts.mjs';
import type { ChangesMeter } from './changes-expression.mjs';

interface Edge {
  target: string;
  excluded?: ReadonlySet<string>;
  basis: ReadonlySet<ChangesEvidence>;
  withTypes?: true;
}
type Proof = ReadonlySet<ChangesEvidence>;
interface Link { basis: Proof; previous?: Link }
type Verdict = { status: 'preserved' | 'allowed'; basis: Proof } | { status: 'unknown' };

function connect(graph: Map<string, Edge[]>, relation: Relation, excluded?: ReadonlySet<string>) {
  const { left, right, basis, withTypes } = relation;
  for (const [source, target] of [[left, right], [right, left]]) {
    const edge = { target, excluded, basis, withTypes };
    const edges = graph.get(source);
    if (edges) edges.push(edge);
    else graph.set(source, [edge]);
  }
}

function proof(...links: (Link | undefined)[]): Proof {
  const result = new Set<ChangesEvidence>();
  for (let link of links) {
    while (link) {
      for (const evidence of link.basis) result.add(evidence);
      link = link.previous;
    }
  }
  return result;
}

export function changesPaths(facts: ChangesFacts, meter: ChangesMeter) {
  const equal = new Map<string, Edge[]>();
  const frame = new Map<string, Edge[]>();
  const assigned = new Map(facts.assigned.map(({ path, basis }) => [path, basis]));
  const changed = new Map(facts.changed.map(({ path, basis }) => [path, basis]));
  const exclusions: Frame[] = [];
  const sameData = ({ left, right }: Relation) => left === 'old.data' && right === 'new.data' ||
    right === 'old.data' && left === 'new.data';
  const whole = facts.equal.find(sameData);
  const wholeWithTypes = facts.equal.find(item => item.withTypes && sameData(item));
  for (const item of facts.equal) connect(equal, item);
  for (const item of facts.frames) {
    connect(frame, item, new Set(item.excluded));
    if (item.excluded.length) exclusions.push(item);
  }

  function walk(start: string, goal?: string, withTypes = false) {
    const reached = new Map<string, Link>([[start, { basis: new Set() }]]);
    for (const [path, previous] of reached) {
      if (!meter.spend(1 + Math.floor(path.length / 64)) || path === goal) break;
      for (let end = path.length; end >= 0; end = path.lastIndexOf('.', end - 1)) {
        if (!meter.spend()) break;
        const parent = path.slice(0, end), tail = path.slice(end);
        for (const graph of goal ? [equal, frame] : [equal]) {
          const edges = graph.get(parent);
          if (!edges || !meter.spend(edges.length)) continue;
          for (const edge of edges) {
            if (withTypes && !edge.withTypes) continue;
            if (edge.excluded && (!tail || edge.excluded.has(tail.split('.', 3)[1]))) continue;
            const mapped = edge.target + tail;
            if (mapped.length > 2048) { meter.limit(); break; }
            if (!reached.has(mapped)) reached.set(mapped, { basis: edge.basis, previous });
          }
        }
        if (end === 0 || meter.limited) break;
      }
    }
    return reached;
  }

  function classify(oldPath: string, newPath: string, sensitive: boolean): Verdict {
    if (meter.limited) return { status: 'unknown' };
    const changedBasis = changed.get(newPath);
    const full = sensitive ? wholeWithTypes : whole;
    if (full) return changedBasis ? { status: 'unknown' } : { status: 'preserved', basis: full.basis };
    if (equal.size || frame.size) {
      const preserved = walk(newPath, oldPath, sensitive).get(oldPath);
      if (meter.limited) return { status: 'unknown' };
      if (preserved) return changedBasis ? { status: 'unknown' } : { status: 'preserved', basis: proof(preserved) };
    }
    if (changedBasis) return { status: 'allowed', basis: changedBasis };
    if ((!exclusions.length && !assigned.size) || !meter.spend()) return { status: 'unknown' };
    const targets = walk(newPath);
    for (const [target, prior] of targets) {
      if (!meter.spend()) return { status: 'unknown' };
      const basis = assigned.get(target);
      if (basis) return { status: 'allowed', basis: proof(prior, { basis }) };
    }
    if (!exclusions.length || !meter.spend()) return { status: 'unknown' };
    const sources = walk(oldPath);
    for (const { left, right, excluded, basis } of exclusions) {
      if (!meter.spend(excluded.length + 1)) return { status: 'unknown' };
      for (const key of excluded) {
        const a = left + '.' + key, b = right + '.' + key;
        const old = sources.get(a) ?? sources.get(b);
        const next = sources.has(a) ? targets.get(b) : targets.get(a);
        // Обход не распространяет разрешение исключённого поля на его
        // дочерние поля: для них нужна собственная граница или присвоение.
        if (old && next) return { status: 'allowed', basis: proof(old, next, { basis }) };
      }
    }
    return { status: 'unknown' };
  }

  return { classify };
}
