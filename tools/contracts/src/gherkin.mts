import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { AstBuilder, compile, Errors, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin';
import { IdGenerator, type FeatureChild, type Location, type Pickle, type PickleStep } from '@cucumber/messages';
import { contractGraph } from './contract-graph.mjs';
import { measure, type Thresholds } from './coverage.mjs';
import { givenValueStart, readStepType } from './gherkin-type.mjs';
import { createSimulator } from './trace.mjs';
import { violationTarget } from './trace-snapshots.mjs';
import { validTiming } from './timing.mjs';
import { validFieldPath, type FieldBinding } from './field-bindings.mjs';
import { argumentReferences, resultReferences } from './trace-references.mjs';
import type { Diagnostic, SourceLocation, Spec } from './model.mjs';
import type {
  Argument, CallStep, GivenStep, ParsedScenario, Scenario, ScenarioGraph, SnapshotStep, Step,
} from './scenario-model.mjs';

interface Feature {
  diagnostics: Diagnostic[];
  scenarios: ParsedScenario[];
}

interface ScenarioOptions {
  root: string;
  features?: readonly string[];
  thresholds?: Thresholds;
  measureCoverage?: boolean;
}

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const sourceAt = (file: string, { line, column = 1 }: Location = { line: 1 }): SourceLocation =>
  ({ file, line, column });

// Только этот словарь связывает текст шага с исполнимым действием.
// Cucumber раскрывает Background, Rule и Examples до проверки словаря.
const id = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
const path = id + '(?:\\.' + id + ')*';
const reference = id + '(?:\\.(?:' + id + '|[0-9]+))*';
const argument = '(?:' + id + '::arg\\.)?' + reference;
const givenPrefix = /^(?:a|an|значение) /u;
const givenAlias = new RegExp(' (?:as|как) (' + id + ')$', 'u');
const resultPrefix = new RegExp('^(' + id + ') (?:is|имеет тип) ', 'u');
// Только фиксированные шаблоны словаря. Текст шагов в ключи не попадает.
const patterns = new Map<string, RegExp>();
function match(str: string, regex: string) {
  let pattern = patterns.get(regex);
  if (!pattern) {
    pattern = new RegExp('^' + regex + '$', 'u');
    patterns.set(regex, pattern);
  }
  return pattern.exec(str);
}
const forbidden = new Set(['constructor', 'prototype', '__proto__']);

function json(text: string, nested?: { pattern: string; bindings: FieldBinding[] }): unknown {
  // До создания объектов ограничиваем вложенность и число значений.
  // Храним только ключи открытых объектов. Для массива достаточно одного
  // маркера даже на 500 тысяч элементов. Синтаксис проверяет JSON.parse.
  const scopes: { names?: Set<string>; key?: string; index: number }[] = [];
  const reference = nested && new RegExp('\\$(' + nested.pattern + ')(?=\\s*[,}\\]])', 'uy');
  const pieces: string[] = [];
  let size = 0, first = false, previous = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch <= ' ' || ch === ':') continue;
    if (ch === '}' || ch === ']') { scopes.pop(); continue; }
    const scope = scopes.at(-1);
    if (ch === ',') {
      if (scope) { scope.key = undefined; scope.index++; }
      first = true;
      continue;
    }
    if (scopes.length > 64) throw Error('Глубина JSON превышает 64');
    if (first && ++size > 500_000) throw Error('Слишком много полей и элементов JSON');
    const names = first && scope?.names;
    first = false;
    if (ch === '{' || ch === '[') {
      scopes.push({ ...(ch === '{' && { names: new Set<string>() }), index: 0 });
      first = true;
    } else if (ch === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
      if (!names) continue;
      const key: string = JSON.parse(text.slice(start, i + 1));
      if (forbidden.has(key)) throw Error('Запрещённое имя свойства ' + key);
      if (names.has(key)) throw Error('Повтор ключа JSON ' + key);
      names.add(key);
      scope!.key = key;
    } else if (ch === '$' && reference && scopes.length) {
      reference.lastIndex = i;
      const ref = reference.exec(text);
      if (!ref) throw Error('Некорректная вложенная ссылка');
      const parts = scopes.map(scope => scope.names ? scope.key : String(scope.index));
      const targetField = parts.join('.');
      if (parts.some(part => !part || part.includes('.')) || !validFieldPath(targetField)) {
        throw Error('Недопустимый путь назначения ' + targetField);
      }
      nested!.bindings.push({ targetField, ref: ref[1] });
      pieces.push(text.slice(previous, i), 'null');
      previous = reference.lastIndex;
      i = previous - 1;
    } else if (ch === '-' || ch >= '0' && ch <= '9') {
      const start = i;
      while (i + 1 < text.length && /[0-9eE+.-]/.test(text[i + 1])) i++;
      const value = Number(text.slice(start, i + 1));
      if (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw Error('Число вне точного диапазона JSON в Node.js');
      }
    }
  }
  return JSON.parse(pieces.length ? pieces.join('') + text.slice(previous) : text);
}

// Запятые в JSON и экранированные кавычки не разделяют аргументы.
function parameters(text: string) {
  const values: Argument[] = [], names = new Set<string>();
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
      values.push({ name: pair[1], ...structuredObservation(pair[2], argument) });
      start = i + 1;
    }
  }
  return values;
}

function observation(text: string) {
  const ref = match(text, '\\$(' + reference + ')');
  return ref ? { ref: ref[1] } : { value: json(text) };
}

function structuredObservation(text: string, pattern: string) {
  const ref = match(text, '\\$(' + pattern + ')');
  if (ref) return { ref: ref[1] };
  const bindings: FieldBinding[] = [];
  const value = json(text, { pattern, bindings });
  return bindings.length ? { value, bindings } : { value };
}

function readStep({ type: kind, text, argument }: PickleStep): Step {
  if (argument) throw Error('Таблицы и многострочные аргументы не входят в словарь');
  let m;
  if (kind === 'Context' || kind === 'Outcome') {
    const initial = kind === 'Context';
    m = match(text, '(?:state|состояние) (' + path + ')(?: (?:for|для) (.+))?');
    if (m) return { action: 'state', initial, state: m[1], ...(m[2] ? observation(m[2]) : {}) };
    const prefix = initial ? '(?:snapshot before|снимок до)' : '(?:snapshot after|снимок после)';
    m = match(text, prefix + ' (' + id + ')\\s*=\\s*(.+)');
    if (m) return { action: 'snapshot', initial, alias: m[1], ...observation(m[2]) };
  }
  if (kind === 'Context') {
    m = match(text, '(?:time|время) ([0-9]+)');
    if (m && Number.isSafeInteger(Number(m[1]))) return { action: 'time', time: Number(m[1]) };
    const prefix = givenPrefix.exec(text), suffix = prefix && givenAlias.exec(text);
    if (prefix && suffix) {
      const body = text.slice(prefix[0].length, suffix.index).trimEnd();
      const start = givenValueStart(body);
      const before = body.slice(0, start), name = before.trimEnd();
      if (name.length === before.length) throw Error('Между типом и значением нужен пробел');
      const { type, end } = readStepType(name);
      if (end !== name.length) throw Error('Некорректная запись типа в шаге');
      return { action: 'given', type, value: json(body.slice(start)), alias: suffix[1] };
    }
  }
  if (kind === 'Action') {
    m = match(text, '(?:I call|вызываю) (' + path + ')' + String.raw`\(((?:"(?:[^"\\]|\\.)*"|[^")])*)\)`
      + '(?: (?:on|для) (.+))? (?:as|как) (' + id + ')(?: (?:at|на) (' + id + ')\\.(' + path + '))?');
    if (m) return { action: 'call', op: m[1], parameters: parameters(m[2]), alias: m[4],
      ...(m[3] ? { receiver: observation(m[3]) } : {}),
      ...(m[5] ? { parent: m[5], site: m[6] } : {}) };
  }
  if (kind === 'Outcome') {
    m = match(text, '(?:timing|время вызова) (' + id + ')\\s*=\\s*(.+)');
    if (m) {
      const value = json(m[2]);
      if (!validTiming(value)) throw Error('Ожидаются неотрицательные целые duration, retries или scheduledFrom');
      return { action: 'timing', alias: m[1], value };
    }
    m = resultPrefix.exec(text);
    if (m) {
      const body = text.slice(m[0].length);
      const { type, end } = readStepType(body);
      const observed = end < body.length ? structuredObservation(body.slice(end + 1).trim(), reference) : {};
      return { action: 'result', alias: m[1], type, ...observed };
    }
    m = match(text, '(?:violation|нарушение) ([A-Za-z][A-Za-z0-9_.-]*)');
    if (m) return { action: 'violation', code: m[1] };
  }
  throw Error('Неизвестный шаг или неверное ключевое слово — ' + text);
}

export function parseFeature(content: string, file = 'scenario.feature'): Feature {
  const uid = IdGenerator.incrementing();
  const parser = new Parser(new AstBuilder(uid), new GherkinClassicTokenMatcher());
  const diagnostics: Diagnostic[] = [], scenarios: ParsedScenario[] = [];
  const locations = new Map<string, Location>();
  const fail = (code: string, message: string, location: Location = {line: 1, column: 1}) =>
    diagnostics.push({ severity: 'error', code, message, source: {file, ...location} });
  let doc, pickles;
  try {
    doc = parser.parse(content.replace(/^\uFEFF/, ''));
    pickles = compile(doc, file, uid);
  } catch (e) {
    const errors = e instanceof Errors.CompositeParserException ? e.errors : [e];
    for (const error of errors) {
      const loc = error instanceof Errors.GherkinException ? error.location : undefined;
      fail('GHERKIN_PARSE', messageOf(error), loc);
    }
    return { diagnostics, scenarios };
  }
  function visit(children: readonly FeatureChild[]) {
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
  for (const pickle of pickles) scenarios.push(parseScenario(pickle, file, locations, diagnostics));
  return { diagnostics, scenarios };
}

// Привязка имён выполняется после раскрытия Examples с отдельной областью видимости для каждой строки.
function parseScenario(pickle: Pickle, file: string, locations: Map<string, Location>,
    diagnostics: Diagnostic[]): ParsedScenario {
  const source = sourceAt(file, pickle.location), id = file + ':' + source.line;
  const steps: ParsedScenario['steps'] = [];
  const bindings = new Map<string, CallStep | GivenStep>();
  const beforeData = new Map<string, SnapshotStep>(), afterData = new Map<string, SnapshotStep>();
  const timings = new Set<string>();
  const before = diagnostics.length;
  const fail = (code: string, message: string, where = source) =>
    diagnostics.push({ severity: 'error', code, message, source: { ...where }, scenario: id });
  let calls = 0, checks = 0;
  for (const [i, step] of pickle.steps.entries()) {
    const source = sourceAt(file, locations.get(step.astNodeIds[0]) ?? pickle.location);
    const error = (code: string, message: string) => fail(code, message, source);
    let action;
    try { action = Object.assign(readStep(step), { source }); }
    catch (e) { error('GHERKIN_STEP', messageOf(e)); continue; }
    steps.push(action);
    if ((action.action === 'snapshot' || action.action === 'state') && action.ref && !bindings.has(action.ref.split('.')[0])) {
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
        const receiver = action.receiver?.ref;
        if (receiver && !bindings.has(receiver.split('.', 1)[0])) {
          error('UNKNOWN_ALIAS', 'Нет значения ' + receiver);
        }
        for (const parameter of action.parameters) {
          for (const { ref } of argumentReferences(parameter)) {
            const name = ref.split(/[.:]/, 1)[0];
            if (!bindings.has(name)) error('UNKNOWN_ALIAS', 'Нет значения ' + ref);
            else if (ref.includes('::arg.') && name !== action.parent) {
              error('FLOW_ORIGIN', 'Нужен аргумент непосредственного родителя ' + ref);
            }
          }
        }
      }
      bindings.set(action.alias, action);
    } else if (action.action === 'result') {
      const owner = bindings.get(action.alias);
      if (owner?.action !== 'call') error('UNKNOWN_CALL', 'Не найден вызов ' + action.alias);
      else if (owner.expected) error('DUPLICATE_RESULT', 'Повтор проверки ' + action.alias);
      else {
        for (const { ref } of resultReferences(action)) {
          const child = bindings.get(ref.split('.', 1)[0]);
          if (!child) error('UNKNOWN_ALIAS', 'Нет результата ' + ref);
          else if (child.action !== 'call' || child.parent !== owner.alias) error('FLOW_ORIGIN', 'Нужен результат дочернего шага ' + ref);
        }
        owner.expected = action;
      }
      checks++;
    } else if (action.action === 'violation') {
      if (i !== pickle.steps.length - 1 || !violationTarget(steps)) {
        error('VIOLATION_POSITION', 'Нарушение ожидается после последнего вызова или его наблюдений');
      }
      checks++;
    } else if (action.action === 'state' && !action.initial) {
      if (!calls) error('ORPHAN_STATE', 'Проверка состояния без вызова');
      checks++;
    }
  }
  for (const [alias, step] of beforeData) {
    if (bindings.get(alias)?.action !== 'call') fail('UNKNOWN_CALL', 'Не найден вызов ' + alias, step.source);
  }
  if (!calls) fail('NO_ACTION', 'Сценарий без вызова');
  if (!checks) fail('NO_ASSERTION', 'Сценарий без проверки результата');
  return { id, name: pickle.name, source, steps, status: before === diagnostics.length ? 'parsed' : 'invalid' };
}

async function readFeature(root: string, file: string) {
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

export async function runScenarios(ir: Spec | null | undefined, { root, features = [], thresholds = {},
    measureCoverage = true }: ScenarioOptions, accepts?: (scenario: ParsedScenario) => boolean) {
  const diagnostics: Diagnostic[] = [], scenarios: Scenario[] = [];
  const graph: ScenarioGraph = contractGraph();
  let simulator: ReturnType<typeof createSimulator> | undefined;
  const seen = new Set<string>();
  for (const file of features) {
    let parsed;
    try { parsed = await readFeature(root, file); }
    catch (e) {
      diagnostics.push({ code: 'FEATURE_FILE', severity: 'error', message: String(file) + ' — ' + messageOf(e) });
      continue;
    }
    for (const diagnostic of parsed.diagnostics) diagnostics.push(diagnostic);
    for (const item of parsed.scenarios) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      if (item.status === 'parsed' && (!accepts || accepts(item)) && ir) {
        simulator ??= createSimulator(ir);
        const result = simulator.run(item, graph);
        for (const diagnostic of result.diagnostics) diagnostics.push(diagnostic);
        scenarios.push(result.scenario);
      } else {
        scenarios.push(item);
      }
    }
  }
  const coverage = measureCoverage ? measure(ir, scenarios, thresholds, diagnostics, features.length > 0)
    : {status: 'not-evaluated'} as const;
  return { diagnostics, scenarios, coverage, graph };
}
