const space = /\s/u;
const word = /[^\s<>()\[\]{},|="`]+/uy;
const key = /[^\s<>()\[\]{},|:="`]+/uy;
const numericLiteral = /^(?:TypeSpec\.)?-?\d+(?:\.\d+)?$/u;
const maxDepth = 256, maxLength = 65_536;

function validateLiteral(text: string) {
  try {
    JSON.parse(text);
  } catch {
    throw Error('Некорректный литерал типа в шаге');
  }
}

export function readStepType(text: string) {
  // Те же пределы глубины и длины, что у идентификаторов из TypeSpec.
  const parts: string[] = [];
  let at = 0, length = 0;
  const invalid = () => { throw Error('Некорректная запись типа в шаге'); };
  const append = (part: string) => {
    length += part.length;
    if (length > maxLength) throw Error('Слишком длинная запись типа в шаге');
    parts.push(part);
  };
  const checkDepth = (depth: number) => {
    if (depth >= maxDepth) throw Error('Слишком глубокая запись типа в шаге');
  };
  const peek = () => {
    while (at < text.length && space.test(text[at])) at++;
    return text[at];
  };
  const take = (token: string) => {
    if (peek() !== token) invalid();
    append(token);
    at++;
  };
  const atom = (pattern = word) => {
    const quote = peek();
    const start = at;
    if (quote === '"' || quote === '`') {
      while (++at < text.length && text[at] !== quote) if (text[at] === '\\') at++;
      if (at >= text.length) invalid();
      at++;
    } else {
      pattern.lastIndex = at;
      if (!pattern.test(text)) invalid();
      at = pattern.lastIndex;
    }
    const token = text.slice(start, at);
    append(token);
    if (quote === '"' || numericLiteral.test(token)) validateLiteral(token.replace(/^TypeSpec\./u, ''));
  };

  function items(end: string, depth: number, read: (depth: number) => void = expression) {
    read(depth);
    while (peek() === ',') {
      at++;
      append(', ');
      read(depth);
    }
    take(end);
  }

  function field(depth: number) {
    atom(key);
    if (peek() !== ':') invalid();
    at++;
    append(': ');
    expression(depth);
  }

  function term(depth: number) {
    checkDepth(depth);
    const first = peek();
    if (text.startsWith('valueof', at) && space.test(text.charAt(at + 7))) {
      at += 7;
      append('valueof ');
      term(depth + 1);
      return;
    }
    if (first === '(') {
      take('(');
      expression(depth + 1);
      take(')');
    } else if (first === '[' || text.startsWith('#[', at)) {
      if (first === '#') take('#');
      take('[');
      if (peek() === ']') take(']');
      else items(']', depth + 1);
    } else if (text.startsWith('#{', at)) {
      take('#');
      take('{');
      if (peek() === '}') take('}');
      else items('}', depth + 1, field);
    } else {
      atom();
      if (peek() === '<') {
        take('<');
        items('>', depth + 1);
        // Ссылки на методы специализаций и их параметры.
        if (text[at] === '.' || text.startsWith('::', at)) atom();
      }
    }
    for (let arrays = 0; peek() === '['; arrays++) {
      checkDepth(depth + arrays + 1);
      take('[');
      take(']');
    }
  }

  function expression(depth: number) {
    term(depth);
    while (peek() === '|') {
      at++;
      append(' | ');
      term(depth);
    }
  }

  expression(0);
  if (at < text.length && text[at] !== '=') invalid();
  return { type: parts.join(''), end: at };
}

// Ищем цельное значение перед конечным `as/как`. Иначе `[]` после типа
// можно принять за ещё один суффикс массива. Синтаксис и пределы проверяет json.
export function givenValueStart(text: string) {
  let at = text.length - 1;
  if (text[at] !== '"' && text[at] !== '}' && text[at] !== ']') {
    while (at >= 0 && !space.test(text[at])) at--;
    return at + 1;
  }
  let depth = 0, quoted = false;
  for (; at >= 0; at--) {
    const ch = text[at];
    if (ch === '"') {
      let before = at - 1;
      while (text[before] === '\\') before--;
      if ((at - before) % 2 === 1) quoted = !quoted;
    } else if (!quoted) {
      if (ch === ']' || ch === '}') depth++;
      if (ch === '[' || ch === '{') depth--;
    }
    if (depth === 0 && !quoted) return at;
  }
  throw Error('Некорректная запись значения в шаге');
}
