import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AstBuilder, compile, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';
import { IdGenerator } from '@cucumber/messages';
import { MultiDirectedGraph } from 'graphology';
import { measure } from './coverage.mjs';
import { createSimulator } from './trace.mjs';
import { violationTarget } from './trace-snapshots.mjs';
import { validTiming } from './timing.mjs';

// Только этот словарь связывает текст шага с исполнимым действием.
// Cucumber раскрывает Background, Rule и Examples до проверки словаря.
const id = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const path = id + '(?:\\.' + id + ')*';
const reference = id + '(?:\\.(?:' + id + '|[0-9]+))*';
const argument = '(?:' + id + '::arg\\.)?' + reference;
const type = '(?:"(?:[^"\\\\]|\\\\.)*"|\\S+)';
// Только фиксированные шаблоны словаря. Текст шагов в ключи не попадает.
const patterns = new Map();
function match(str, regex) {
  if (!patterns.has(regex)) patterns.set(regex, new RegExp('^' + regex + '$', 'u'));
  return patterns.get(regex).exec(str);
}
const forbidden = new Set(['constructor', 'prototype', '__proto__']);

function json(text) {
  // До создания объектов ограничиваем вложенность и число значений.
  // Храним только ключи открытых объектов. Для массива достаточно одного
  // маркера даже на 500 тысяч элементов. Синтаксис проверяет JSON.parse.
  const scopes = [];
  let size = 0, first = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch <= ' ' || ch === ':') continue;
    if (ch === '}' || ch === ']') { scopes.pop(); continue; }
    if (ch === ',') { first = true; continue; }
    if (scopes.length > 64) throw Error('Глубина JSON превышает 64');
    if (first && ++size > 500_000) throw Error('Слишком много полей и элементов JSON');
    const names = first && scopes.at(-1);
    first = false;
    if (ch === '{' || ch === '[') {
      scopes.push(ch === '{' ? new Set() : null);
      first = true;
    } else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      if (!names) continue;
      const key = JSON.parse(text.slice(start, i + 1));
      if (forbidden.has(key)) throw Error('Запрещённое имя свойства ' + key);
      if (names.has(key)) throw Error('Повтор ключа JSON ' + key);
      names.add(key);
    } else if (ch === '-' || ch >= '0' && ch <= '9') {
      const start = i;
      while (i + 1 < text.length && /[0-9eE+.-]/.test(text[i + 1])) i++;
      const value = Number(text.slice(start, i + 1));
      if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw Error('Число вне точного диапазона JSON в Node.js');
      }
    }
  }
  return JSON.parse(text);
}

// Запятые в JSON и экранированные кавычки не разделяют аргументы.
function parameters(text) {
  const values = [], names = new Set();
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
      if (names.has(pair[1])) throw Error('Повтор аргумента ' + pair[1]);
      names.add(pair[1]);
      const ref = match(pair[2], '\\$(' + argument + ')');
      values.push({ name: pair[1], ...(ref ? { ref: ref[1] } : { value: json(pair[2]) }) });
      start = i + 1;
    }
  }
  return values;
}

function observation(text) {
  const ref = match(text, '\\$(' + reference + ')');
  return ref ? { ref: ref[1] } : { value: json(text) };
}

function readStep({ type: kind, text, argument }) {
  if (argument) throw Error('Таблицы и многострочные аргументы не входят в словарь');
  let m;
  if (kind === 'Context' || kind === 'Outcome') {
    const initial = kind === 'Context';
    m = match(text, '(?:state|состояние) (' + path + ')(?: (?:for|для) (.+))?');
    if (m) return { action: 'state', initial, state: m[1], ...(m[2] && observation(m[2])) };
    const prefix = initial ? '(?:snapshot before|снимок до)' : '(?:snapshot after|снимок после)';
    m = match(text, prefix + ' (' + id + ')\\s*=\\s*(.+)');
    if (m) return { action: 'snapshot', initial, alias: m[1], ...observation(m[2]) };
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
    m = match(text, '(?:timing|время вызова) (' + id + ')\\s*=\\s*(.+)');
    if (m) {
      const value = json(m[2]);
      if (!validTiming(value)) throw Error('Ожидаются неотрицательные целые duration, retries или scheduledFrom');
      return { action: 'timing', alias: m[1], value };
    }
    m = match(text, '(' + id + ') (?:is|имеет тип) (' + type + ')(?:\\s+=\\s+(.+))?');
    if (m) {
      const ref = m[3] && match(m[3], '\\$(' + reference + ')');
      return { action: 'result', alias: m[1], type: m[2],
        ...(ref ? { ref: ref[1] } : m[3] && { value: json(m[3]) }) };
    }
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
    const bindings = new Map(), beforeData = new Map(), afterData = new Map();
    const before = diagnostics.length;
    const timings = new Set();
    let calls = 0, checks = 0;
    for (const [i, step] of pickle.steps.entries()) {
      const loc = locations.get(step.astNodeIds[0]) ?? pickle.location;
      const error = (code, message) => fail(code, message, loc, scenario);
      let action;
      try { action = readStep(step); }
      catch (e) { error('GHERKIN_STEP', e.message); continue; }
      action.source = { file, ...loc };
      scenario.steps.push(action);
      if (['snapshot', 'state'].includes(action.action) && action.ref && !bindings.has(action.ref.split('.')[0])) {
        error('UNKNOWN_ALIAS', 'Нет значения ' + action.ref);
      }
      if (action.action === 'snapshot') {
        const { alias, initial } = action, records = initial ? beforeData : afterData;
        if (records.has(alias)) error('DUPLICATE_SNAPSHOT', 'Повтор снимка ' + alias);
        if (initial && bindings.has(alias)) error('SNAPSHOT_POSITION', 'Снимок до действия задан после ' + alias);
        if (!initial && bindings.get(alias)?.action !== 'call') error('UNKNOWN_CALL', 'Не найден вызов ' + alias);
        records.set(alias, action);
        if (!initial) checks++;
      }
      if (action.action === 'timing') {
        if (bindings.get(action.alias)?.action !== 'call') error('UNKNOWN_CALL', 'Не найден вызов ' + action.alias);
        if (timings.has(action.alias)) error('DUPLICATE_TIMING', 'Повтор наблюдения ' + action.alias);
        timings.add(action.alias);
        checks++;
      }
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
            if (!ref) continue;
            const name = ref.split(/[.:]/, 1)[0];
            if (!bindings.has(name)) error('UNKNOWN_ALIAS', 'Нет значения ' + ref);
            else if (ref.includes('::arg.') && name !== action.parent) {
              error('FLOW_ORIGIN', 'Нужен аргумент непосредственного родителя ' + ref);
            }
          }
        }
        bindings.set(action.alias, action);
      } else if (action.action === 'result') {
        const owner = bindings.get(action.alias);
        if (owner?.action !== 'call') error('UNKNOWN_CALL', 'Не найден вызов ' + action.alias);
        else if (owner.expected) error('DUPLICATE_RESULT', 'Повтор проверки ' + action.alias);
        else {
          if (action.ref) {
            const child = bindings.get(action.ref.split('.', 1)[0]);
            if (!child) error('UNKNOWN_ALIAS', 'Нет результата ' + action.ref);
            else if (child.parent !== owner.alias) error('FLOW_ORIGIN', 'Нужен результат дочернего шага ' + action.ref);
          }
          owner.expected = action;
        }
        checks++;
      } else if (action.action === 'violation') {
        if (i !== pickle.steps.length - 1 || !violationTarget(scenario.steps)) {
          error('VIOLATION_POSITION', 'Нарушение ожидается после последнего вызова или его наблюдений');
        }
        checks++;
      } else if (action.action === 'state' && !action.initial) {
        if (!calls) error('ORPHAN_STATE', 'Проверка состояния без вызова');
        checks++;
      }
    }
    for (const [alias, step] of beforeData) {
      if (bindings.get(alias)?.action !== 'call') fail('UNKNOWN_CALL', 'Не найден вызов ' + alias, step.source, scenario);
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
  let simulator;
  const seen = new Set();
  for (const file of features) {
    let parsed;
    try { parsed = await readFeature(root, file); }
    catch (e) {
      diagnostics.push({ code: 'FEATURE_FILE', severity: 'error', message: String(file) + ' — ' + e.message });
      continue;
    }
    for (const diagnostic of parsed.diagnostics) diagnostics.push(diagnostic);
    for (const item of parsed.scenarios) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (ir && item.status === 'parsed') {
        simulator ??= createSimulator(ir);
        const result = simulator.run(item, graph);
        for (const diagnostic of result.diagnostics) diagnostics.push(diagnostic);
        scenarios.push(result.scenario);
      } else {
        scenarios.push(item);
      }
    }
  }
  const coverage = measure(ir, scenarios, thresholds, diagnostics, features.length > 0);
  return { diagnostics, scenarios, coverage, graph };
}
