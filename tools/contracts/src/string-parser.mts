// Регулярное подмножество RegExp в режиме u. Переход по символу использует
// сам RegExp. Концы интервалов дают конечный алфавит для проверки пересечения.
export type BuildPattern = (first: number, last: number) => void;
export type EdgeTest = 'start' | 'end' | 'any' | RegExp | { exclude: RegExp };
export interface PatternGraph {
  node(): number;
  edge(from: number, to: number, test?: EdgeTest): void;
  mark(code: number): void;
  test(text: string): RegExp;
  guards?: boolean;
}

function limit(): never { throw new RangeError('pattern-limit'); }
function unsupported(): never { throw new SyntaxError('unsupported-pattern'); }
const digits = [48, 57], word = [...digits, 65, 90, 95, 97, 122];
const lines = [10, 13, 0x2028, 0x2029];
const spaces = [9, 13, 32, 160, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
const escapes: Record<string, number> = { '0': 0, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };
const properties = new Map<string, number[]>();

// Версия Unicode та же, что в движке RegExp. Множество и его дополнение
// меняются на одних границах. Запоминаем только эти границы.
function propertyChanges(text: string) {
  const key = text.slice(2);
  if (!properties.has(key)) {
    const re = new RegExp('\\p' + key, 'u'), changes = [];
    let active = false;
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (re.test(String.fromCodePoint(cp)) === active) continue;
      active = !active;
      changes.push(cp);
    }
    if (properties.size >= 64) properties.delete(properties.keys().next().value!);
    properties.set(key, changes);
  }
  return properties.get(key)!;
}

export function parsePattern(pattern: string, graph: PatternGraph) {
  if (pattern.length > 1024) limit();
  let i = 0;
  const { node, edge, mark } = graph;
  function token(inClass: boolean) {
    const code = pattern.codePointAt(i);
    if (code === undefined) unsupported();
    i += code > 0xffff ? 2 : 1;
    if (code !== 92) return mark(code);
    const c = pattern[i++];
    if ('dDwWsS'.includes(c)) return (c.toLowerCase() === 's' ? spaces :
      c.toLowerCase() === 'd' ? digits : word).forEach(mark);
    if (!inClass && 'bB123456789k'.includes(c)) unsupported();
    if (Object.hasOwn(escapes, c)) return mark(escapes[c]);
    if (c === 'x' || c === 'u') {
      const braces = c === 'u' && pattern[i] === '{';
      if (braces) i++;
      const end = braces ? pattern.indexOf('}', i) : i + (c === 'x' ? 2 : 4);
      let n = parseInt(pattern.slice(i, end), 16);
      i = end + Number(braces);
      // В /u два соседних \uXXXX могут обозначать один атом, в том числе
      // внутри класса. Запись \u{XXXX} в такую пару не входит.
      if (!braces && n >= 0xd800 && n <= 0xdbff && /^\\u[dD][c-fC-F][0-9a-fA-F]{2}/.test(pattern.slice(i))) {
        n = 0x10000 + (n - 0xd800) * 1024 + parseInt(pattern.slice(i + 2, i + 6), 16) - 0xdc00;
        i += 6;
      }
      return mark(n);
    }
    if (c === 'c') return mark(pattern.charCodeAt(i++) % 32);
    if (c === 'p' || c === 'P') {
      const start = i - 2;
      i = pattern.indexOf('}', i) + 1;
      if (!i) unsupported();
      propertyChanges(pattern.slice(start, i)).forEach(mark);
      return;
    }
    mark(c.codePointAt(0)!);
  }
  function character(): 'start' | 'end' | RegExp {
    const start = i;
    if (pattern[i] === '[') {
      i++;
      while (pattern[i] !== ']') token(true);
      i++;
    } else {
      if (pattern[i] === '.') lines.forEach(mark);
      token(false);
    }
    const text = pattern.slice(start, i);
    return text === '^' ? 'start' : text === '$' ? 'end' : graph.test(text);
  }
  function atom(depth: number): BuildPattern {
    if (pattern.startsWith('(?!', i)) {
      // Проверка следующей кодовой точки не потребляет символ и не
      // меняет область действия квантификатора следующего атома.
      i += 3;
      if ('()|^$'.includes(pattern[i])) unsupported();
      const exclude = character();
      if (typeof exclude === 'string' || pattern[i++] !== ')') unsupported();
      graph.guards = true;
      return (a, b) => edge(a, b, { exclude });
    }
    if (pattern[i] === '(') {
      i++;
      if (pattern.startsWith('?:', i)) i += 2;
      if (pattern[i] === '?') unsupported();
      const inner = alternatives(depth + 1);
      if (pattern[i++] !== ')') unsupported();
      return inner;
    }
    const kind = character();
    return (a, b) => edge(a, b, kind);
  }
  function repeated(build: BuildPattern): BuildPattern {
    const quant = /^(?:([?*+])|\{(\d+)(?:,(\d*))?\})\??/.exec(pattern.slice(i));
    if (!quant) return build;
    i += quant[0].length;
    const [, op, a, b] = quant;
    const min = op ? Number(op === '+') : Number(a);
    const max = op ? op === '?' ? 1 : Infinity : b === '' ? Infinity : Number(b ?? a);
    if (min > 8192 || max !== Infinity && max > 8192) limit();
    return (first, last) => {
      let from = first;
      for (let n = 0; n < min; n++) {
        const to = node();
        build(from, to);
        from = to;
      }
      edge(from, last);
      if (max === Infinity) {
        const loop = node();
        edge(from, loop);
        build(loop, loop);
        edge(loop, last);
      } else {
        for (let n = min; n < max; n++) {
          const to = node();
          build(from, to);
          from = to;
          edge(from, last);
        }
      }
    };
  }
  function alternatives(depth: number): BuildPattern {
    if (depth > 32) limit();
    const branches: BuildPattern[][] = [[]];
    while (i < pattern.length && pattern[i] !== ')') {
      if (pattern[i] === '|') {
        if (!depth && exclusions.length) unsupported();
        branches.push([]);
        i++;
      }
      else branches.at(-1)!.push(repeated(atom(depth)));
    }
    return (first, last) => {
      for (const sequence of branches) {
        let from = first;
        for (const build of sequence) {
          const to = node();
          build(from, to);
          from = to;
        }
        edge(from, last);
      }
    };
  }
  // В начале строки (?!...) исключает совпадение префикса. Для общего
  // чередования A|B такое исключение нельзя применять к обеим ветвям.
  const exclusions: BuildPattern[] = [];
  if (pattern.startsWith('^(?!')) {
    i++;
    while (pattern.startsWith('(?!', i)) {
      i += 3;
      exclusions.push(alternatives(1));
      if (pattern[i++] !== ')') unsupported();
    }
  }
  const build = alternatives(0);
  if (i !== pattern.length) unsupported();
  return { build, exclusions };
}
