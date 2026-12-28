import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AstBuilder, compile, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';
import { IdGenerator } from '@cucumber/messages';
import { MultiDirectedGraph } from 'graphology';
import { measure } from './coverage.mjs';
import { simulate } from './trace.mjs';

// Только этот словарь связывает текст шага с исполнимым действием.
// Cucumber раскрывает Background, Rule и Examples до проверки словаря.
const id = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const path = id + '(?:\\.' + id + ')*';
const type = '(?:"(?:[^"\\\\]|\\\\.)*"|\\S+)';
const match = (str, regex) => new RegExp('^' + regex + '$', 'u').exec(str);
const forbidden = new Set(['constructor', 'prototype', '__proto__']);

function json(text) {
  const parsed = JSON.parse(text, (key, value) => {
    if (forbidden.has(key)) throw Error('Запрещённое имя свойства ' + key);
    if (typeof value === 'number' && (!Number.isFinite(value)
        || (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
      throw Error('Число вне точного диапазона JSON в Node.js');
    }
    return value;
  });
  // JSON.parse сохраняет последнюю запись ключа. Проверяем исходное
  // написание после успешного синтаксического разбора с учётом экранирования.
  const scopes = [];
  for (const token of text.matchAll(/([{}])|("(?:[^"\\]|\\.)*")(\s*:)?/gu)) {
    if (token[1] === '{') scopes.push(new Set());
    if (token[1] === '}') scopes.pop();
    if (!token[3]) continue;
    const key = JSON.parse(token[2]), seen = scopes.at(-1);
    if (seen.has(key)) throw Error('Повтор ключа JSON ' + key);
    seen.add(key);
  }
  return parsed;
}

// Запятые в JSON и экранированные кавычки не разделяют аргументы.
function parameters(text) {
  const values = [];
  if (text.trim() === '') return values;
  let start = 0, depth = 0, quote = false;
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i];
    if (ch === '"') quote = !quote;
    else if (quote && ch === '\\') i++;
    else if (!quote && (ch === '{' || ch === '[')) depth++;
    else if (!quote && (ch === '}' || ch === ']')) depth--;
    if ((ch === ',' && !quote && depth === 0) || i === text.length) {
      const pair = match(text.slice(start, i).trim(), '(' + id + ')\\s*=\\s*(.+)');
      if (!pair || forbidden.has(pair[1])) throw Error('Ожидается имя=значение');
      if (values.some(p => p.name === pair[1])) throw Error('Повтор аргумента ' + pair[1]);
      const ref = match(pair[2], '\\$(' + path + ')');
      values.push({ name: pair[1], ...(ref ? { ref: ref[1] } : { value: json(pair[2]) }) });
      start = i + 1;
    }
  }
  return values;
}

function readStep({ type: kind, text, argument }) {
  if (argument) throw Error('Таблицы и многострочные аргументы не входят в словарь');
  let m;
  if (kind === 'Context' || kind === 'Outcome') {
    m = match(text, '(?:state|состояние) (' + path + ')');
    if (m) return { action: 'state', initial: kind === 'Context', state: m[1] };
  }
  if (kind === 'Context') {
    m = match(text, '(?:time|время) ([0-9]+)');
    if (m && Number.isSafeInteger(Number(m[1]))) return { action: 'time', time: Number(m[1]) };
    m = match(text, '(?:a|an|значение) (' + type + ') (.+) (?:as|как) (' + id + ')');
    if (m) return { action: 'given', type: m[1], value: json(m[2]), alias: m[3] };
  }
  if (kind === 'Action') {
    m = match(text, '(?:I call|вызываю) (' + path + ')\\((.*)\\) (?:as|как) (' + id
      + ')(?: (?:at|на) (' + id + ')\\.(' + path + '))?');
    if (m) return { action: 'call', op: m[1], parameters: parameters(m[2]), alias: m[3],
      ...(m[4] && { parent: m[4], site: m[5] }) };
  }
  if (kind === 'Outcome') {
    m = match(text, '(' + id + ') (?:is|имеет тип) (' + type + ')(?:\\s+=\\s+(.+))?');
    if (m) return { action: 'result', alias: m[1], type: m[2], ...(m[3] && { value: json(m[3]) }) };
    m = match(text, '(?:violation|нарушение) ([A-Za-z][A-Za-z0-9_.-]*)');
    if (m) return { action: 'violation', code: m[1] };
  }
  throw Error('Неизвестный шаг или неверное ключевое слово — ' + text);
}

export function parseFeature(content, file = 'scenario.feature') {
  const uid = IdGenerator.incrementing();
  const parser = new Parser(new AstBuilder(uid), new GherkinClassicTokenMatcher());
  const diagnostics = [], scenarios = [], locations = new Map();
  const fail = (code, message, location = { line: 1, column: 1 }, scenario) =>
    diagnostics.push({ severity: 'error', code, message, source: { file, ...location },
      ...(scenario && { scenario: scenario.id }) });
  let doc, pickles;
  try {
    doc = parser.parse(content.replace(/^\uFEFF/, ''));
    pickles = compile(doc, file, uid);
  } catch (e) {
    for (const err of e.errors ?? [e]) fail('GHERKIN_PARSE', err.message, err.location);
    return { diagnostics, scenarios };
  }
  function visit(children) {
    for (const { rule, background, scenario } of children) {
      if (rule) visit(rule.children);
      for (const step of (scenario ?? background)?.steps ?? []) locations.set(step.id, step.location);
      if (scenario?.examples.some(table => !table.tableBody.length)) {
        fail('EMPTY_EXAMPLES', 'В Examples нет строк данных', scenario.location);
      }
    }
  }
  visit(doc.feature?.children ?? []);
  if (!pickles.length) fail('EMPTY_FEATURE', 'В файле нет ни одного исполнимого сценария');
  for (const pickle of pickles) {
    const scenario = { id: file + ':' + pickle.location.line, name: pickle.name,
      source: { file, ...pickle.location }, steps: [] };
    const bindings = new Map();
    const before = diagnostics.length;
    let calls = 0, checks = 0;
    for (const [i, step] of pickle.steps.entries()) {
      const loc = locations.get(step.astNodeIds[0]) ?? pickle.location;
      const error = (code, message) => fail(code, message, loc, scenario);
      let action;
      try { action = readStep(step); }
      catch (e) { error('GHERKIN_STEP', e.message); continue; }
      action.source = { file, ...loc };
      scenario.steps.push(action);
      if (action.action === 'call' || action.action === 'given') {
        if (bindings.has(action.alias) || forbidden.has(action.alias)) {
          error('DUPLICATE_ALIAS', 'Недопустимый или повторный псевдоним ' + action.alias);
        }
        if (action.action === 'call') {
          calls++;
          if (action.parent && bindings.get(action.parent)?.action !== 'call') {
            error('UNKNOWN_PARENT', 'Не найден вызывающий шаг ' + action.parent);
          }
          for (const { ref } of action.parameters) {
            if (ref && !bindings.has(ref.split('.')[0])) error('UNKNOWN_ALIAS', 'Нет значения ' + ref);
          }
        }
        bindings.set(action.alias, action);
      } else if (action.action === 'result') {
        const owner = bindings.get(action.alias);
        if (owner?.action !== 'call') error('UNKNOWN_CALL', 'Не найден вызов ' + action.alias);
        else if (owner.expected) error('DUPLICATE_RESULT', 'Повтор проверки ' + action.alias);
        else owner.expected = action;
        checks++;
      } else if (action.action === 'violation') {
        if (i !== pickle.steps.length - 1 || scenario.steps.at(-2)?.action !== 'call') {
          error('VIOLATION_POSITION', 'Ожидаемое нарушение указывают сразу за последним вызовом');
        }
        checks++;
      } else if (action.action === 'state' && !action.initial) {
        if (!calls) error('ORPHAN_STATE', 'Проверка состояния без вызова');
        checks++;
      }
    }
    if (!calls) fail('NO_ACTION', 'Сценарий без вызова', pickle.location, scenario);
    if (!checks) fail('NO_ASSERTION', 'Сценарий без проверки результата', pickle.location, scenario);
    scenario.status = before === diagnostics.length ? 'parsed' : 'invalid';
    scenarios.push(scenario);
  }
  return { diagnostics, scenarios };
}

async function readFeature(root, file) {
  if (typeof file !== 'string' || isAbsolute(file) || !file.endsWith('.feature')
      || file.split(/[\\/]/).includes('..')) throw Error('Ожидается относительный путь к .feature');
  const project = await realpath(root);
  const target = await realpath(resolve(project, file));
  const rel = relative(project, target);
  if (isAbsolute(rel) || rel.split(sep)[0] === '..' || !(await stat(target)).isFile()) {
    throw Error('Ожидается файл внутри проверяемого проекта');
  }
  return parseFeature(await readFile(target, 'utf8'), rel.split(sep).join('/'));
}

export async function runScenarios(ir, { root, features = [], thresholds = {} }) {
  const diagnostics = [], scenarios = [], graph = new MultiDirectedGraph();
  const seen = new Set();
  for (const file of features) {
    let parsed;
    try { parsed = await readFeature(root, file); }
    catch (e) {
      diagnostics.push({ code: 'FEATURE_FILE', severity: 'error', message: String(file) + ' — ' + e.message });
      continue;
    }
    diagnostics.push(...parsed.diagnostics);
    for (const item of parsed.scenarios) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (ir && item.status === 'parsed') {
        const result = simulate(ir, item, graph);
        diagnostics.push(...result.diagnostics);
        scenarios.push(result.scenario);
      } else {
        scenarios.push(item);
      }
    }
  }
  const coverage = measure(ir, scenarios, thresholds, diagnostics, features.length > 0);
  return { diagnostics, scenarios, coverage, graph };
}
