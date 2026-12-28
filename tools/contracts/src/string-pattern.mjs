import { parsePattern } from './string-parser.mjs';

const unknown = reason => ({ status: 'unknown', reason });
const limit = () => { throw new RangeError('pattern-limit'); };
function graphFor(patterns) {
  const edges = [], alphabet = new Set([...'Ax0 _-éЖ字😀'].map(c => c.codePointAt(0)));
  const tests = new Map(), start = [], ends = [];
  let work = 1_000_000;
  function node() {
    if (edges.length >= 32768) limit();
    edges.push([]);
    return edges.length - 1;
  }
  function edge(a, b, test) {
    if (--work < 0) limit();
    edges[a].push({ b, test });
  }
  function mark(n) {
    alphabet.add(n);
    if (n < 0x10ffff) alphabet.add(n + 1);
  }
  function test(text) {
    if (!tests.has(text)) tests.set(text, new RegExp(text, 'u'));
    return tests.get(text);
  }
  const graph = { node, edge, mark, test };
  mark(0);
  for (const pattern of patterns) {
    const build = parsePattern(pattern, graph);
    const first = node(), last = node();
    start.push(first);
    ends.push(last);
    // RegExp.test ищет подстроку. Переходы по ^ и $ ограничивают оба цикла.
    edge(first, first, 'any');
    build(first, last);
    edge(last, last, 'any');
  }
  if (tests.size * alphabet.size > 100000) limit();
  const classes = new Map();
  for (const n of alphabet) {
    const char = String.fromCodePoint(n);
    const signature = [...tests.values()].map(re => Number(re.test(char))).join('');
    if (!classes.has(signature)) classes.set(signature, char);
  }
  function closure(ids, first, last) {
    const result = new Set(ids);
    for (const id of result) {
      for (const { b, test } of edges[id]) {
        if (--work < 0) limit();
        if (!test || test === 'start' && first || test === 'end' && last) result.add(b);
      }
    }
    return result;
  }
  const states = new Map();
  function state(ids, first) {
    const open = closure(ids, first, false);
    const key = Number(first) + ':' + [...open].sort((a,b) => a - b).join(',');
    if (!states.has(key)) {
      const closed = closure(open, first, true);
      states.set(key, { open, accepted: ends.every(id => closed.has(id)) });
    }
    return states.get(key);
  }
  function neighbors(current) {
    if (current.next) return current.next;
    const next = new Map();
    for (const char of classes.values()) {
      const ids = [];
      for (const id of current.open) for (const { b, test } of edges[id]) {
        if (--work < 0) limit();
        if (test === 'any' || test?.test?.(char)) ids.push(b);
      }
      const target = state(ids, false);
      if (!next.has(target)) next.set(target, char);
    }
    current.next = next;
    return next;
  }
  const initial = state(start, true);
  return function search(low, high) {
    const seen = new Set();
    let layer = new Map([[initial, '']]);
    // На каждом уровне остаётся один кратчайший префикс на состояние
    // произведения. Повторный обход исключаем только после нижней границы.
    for (let n = 0; n <= high && layer.size; n++) {
      const next = new Map();
      for (const [current, value] of layer) {
        if (n >= low) {
          if (current.accepted) return { status: 'witness', value };
          seen.add(current);
        }
        if (n === high) continue;
        for (const [target, char] of neighbors(current)) {
          if (--work < 0) limit();
          if (!seen.has(target) && !next.has(target)) next.set(target, value + char);
        }
      }
      if (n === high) return graph.approximate
        ? unknown('unsupported-pattern') : { status: 'impossible', exhausted: false };
      layer = next;
    }
    return graph.approximate ? unknown('unsupported-pattern') : { status: 'impossible', exhausted: true };
  };
}

export function patternSearch(patterns) {
  try {
    if (patterns.length > 16 || patterns.some(p => p.length > 1024)) limit();
    const actual = patterns.map(pattern => new RegExp(pattern, 'u'));
    const search = graphFor(patterns);
    return (low, high) => {
      try {
        const result = search(low, high);
        if (result.status === 'witness') {
          const n = [...result.value].length;
          if (n < low || n > high || !actual.every(re => re.test(result.value))) return unknown('unsupported-pattern');
        }
        return result;
      } catch (error) {
        if (error instanceof RangeError) return unknown('pattern-limit');
        throw error;
      }
    };
  } catch (error) {
    if (error instanceof RangeError) return () => unknown('pattern-limit');
    if (error instanceof SyntaxError) return () => unknown('unsupported-pattern');
    throw error;
  }
}
