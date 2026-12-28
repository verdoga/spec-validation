import { patternTest } from './pattern-test.mjs';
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
  mark(0xd800);
  mark(0xdc00);
  mark(0xe000);
  function component(build, anchored, exclude) {
    const first = node(), last = node();
    start.push(first);
    ends.push({ last, exclude });
    // RegExp.test ищет подстроку. Переходы по ^ и $ ограничивают оба цикла.
    if (!anchored) edge(first, first, 'any');
    build(first, last);
    edge(last, last, 'any');
  }
  for (const pattern of patterns) {
    const { build, exclusions } = parsePattern(pattern, graph);
    component(build, exclusions.length > 0, false);
    for (const excluded of exclusions) component(excluded, true, true);
  }
  if (tests.size * alphabet.size > 100000) limit();
  const classes = new Map(), predicates = [...tests.values()];
  for (const n of alphabet) {
    const char = String.fromCodePoint(n);
    const signature = predicates.map(re => Number(re.test(char))).join('');
    if (!classes.has(signature)) classes.set(signature, {});
    const kind = n < 0xd800 || n >= 0xe000 ? 'ordinary' : n < 0xdc00 ? 'high' : 'low';
    classes.get(signature)[kind] ??= char;
  }
  // Обычная кодовая точка с той же сигнатурой допустима в любом соседстве.
  // Раздельные переходы нужны только для классов из одних суррогатов.
  const symbols = [];
  for (const { ordinary, high, low } of classes.values()) {
    if (ordinary) symbols.push({ char: ordinary });
    else {
      if (high) symbols.push({ char: high, high: true });
      if (low) symbols.push({ char: low, low: true });
    }
  }
  function closure(ids, first, last, char) {
    const result = new Set(ids);
    for (const id of result) {
      for (const { b, test } of edges[id]) {
        if (--work < 0) limit();
        if (!test || test === 'start' && first || test === 'end' && last ||
            test.exclude && (last || char !== undefined && !test.exclude.test(char))) result.add(b);
      }
    }
    return result;
  }
  const states = new Map();
  function state(ids, first, high = false) {
    const open = closure(ids, first, false);
    const key = Number(first) + 2 * Number(high) + ':' + [...open].sort((a,b) => a - b).join(',');
    if (!states.has(key)) {
      const closed = closure(open, first, true);
      states.set(key, { open, first, high, accepted: ends.every(({ last, exclude }) => closed.has(last) !== exclude) });
    }
    return states.get(key);
  }
  function neighbors(current) {
    if (current.next) return current.next;
    const next = new Map();
    for (const { char, high, low } of symbols) {
      // Два соседних непарных суррогата этих классов при конкатенации
      // неизбежно слились бы в одну кодовую точку и изменили длину.
      if (current.high && low) continue;
      const ids = [];
      const open = graph.guards ? closure(current.open, current.first, false, char) : current.open;
      for (const id of open) for (const { b, test } of edges[id]) {
        if (--work < 0) limit();
        if (test === 'any' || test?.test?.(char)) ids.push(b);
      }
      const target = state(ids, false, high);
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
      if (n === high) return { status: 'impossible', exhausted: false };
      layer = next;
    }
    return { status: 'impossible', exhausted: true };
  };
}

export function patternSearch(patterns) {
  try {
    if (patterns.length > 16 || patterns.some(p => p.length > 1024)) limit();
    const actual = patterns.map(patternTest);
    const search = graphFor(patterns);
    return (low, high) => {
      try {
        const result = search(low, high);
        if (result.status === 'witness') {
          const n = [...result.value].length;
          if (n < low || n > high) return unknown('unsupported-pattern');
          for (const test of actual) {
            const match = test(result.value);
            if (match === undefined) return unknown('pattern-limit');
            if (!match) return unknown('unsupported-pattern');
          }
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
