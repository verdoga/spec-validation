// Регулярное подмножество RegExp в режиме u. Переход по символу использует
// сам RegExp. Концы интервалов дают конечный алфавит для проверки пересечения.
const limit = () => { throw new RangeError('pattern-limit'); };
const unsupported = () => { throw new SyntaxError('unsupported-pattern'); };
const digits = [48, 57], word = [...digits, 65, 90, 95, 97, 122];
const lines = [10, 13, 0x2028, 0x2029];
const spaces = [9, 13, 32, 160, 0x1680, 0x2000, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff];
const escapes = { '0': 0, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11 };

export function parsePattern(pattern, graph) {
  if (pattern.length > 1024) limit();
  let i = 0;
  const { node, edge, mark } = graph;
  function token(inClass) {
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
      const n = parseInt(pattern.slice(i, end), 16);
      if (n >= 0xd800 && n <= 0xdfff) unsupported();
      i = end + Number(braces);
      return mark(n);
    }
    if (c === 'c') return mark(pattern.charCodeAt(i++) % 32);
    if (c === 'p' || c === 'P') {
      i = pattern.indexOf('}', i) + 1;
      if (!i) unsupported();
      graph.approximate = true;
      return;
    }
    mark(c.codePointAt(0));
  }
  function atom(depth) {
    if (pattern[i] === '(') {
      i++;
      if (pattern.startsWith('?:', i)) i += 2;
      if (pattern[i] === '?') unsupported();
      const inner = alternatives(depth + 1);
      if (pattern[i++] !== ')') unsupported();
      return inner;
    }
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
    const kind = text === '^' ? 'start' : text === '$' ? 'end' : graph.test(text);
    return (a, b) => edge(a, b, kind);
  }
  function repeated(build) {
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
  function alternatives(depth) {
    if (depth > 32) limit();
    const branches = [[]];
    while (i < pattern.length && pattern[i] !== ')') {
      if (pattern[i] === '|') { branches.push([]); i++; }
      else branches.at(-1).push(repeated(atom(depth)));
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
  const build = alternatives(0);
  if (i !== pattern.length) unsupported();
  return build;
}
