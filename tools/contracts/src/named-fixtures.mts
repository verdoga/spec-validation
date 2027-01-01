import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { InputError } from './skip-plan.mjs';
import { forbiddenJsonNames, json, StepJsonError } from './step-json.mjs';
import type { Diagnostic } from './model.mjs';
import type { GivenStep } from './scenario-model.mjs';

export interface FixtureOptions {
  fixtures?: Record<string, string>;
  fixtureRoot?: string;
}

export interface FixtureSource { name: string; file?: string }

export const fixtureNamePattern = String.raw`[\p{L}_][\p{L}\p{N}_-]*`;
const namePattern = new RegExp('^' + fixtureNamePattern + '$', 'u');
export const validFixtureName = (name: unknown): name is string =>
  typeof name === 'string' && name.trim() === name && namePattern.test(name) && !forbiddenJsonNames.has(name);

const maxFixtureBytes = 4 * 1024 * 1024;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Копируем только значения собственных полей данных, в том числе перед передачей в рабочий поток. */
export function copyFixtureOptions({ fixtures, fixtureRoot }: FixtureOptions): FixtureOptions {
  if (fixtureRoot !== undefined && (typeof fixtureRoot !== 'string' || !fixtureRoot.trim() || fixtureRoot.includes('\0'))) {
    throw new InputError('Параметр fixtureRoot должен быть путём к каталогу');
  }
  if (fixtures === undefined) return { fixtureRoot };
  if (!fixtures || typeof fixtures !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(fixtures))) {
    throw new InputError('Параметр fixtures должен быть объектом имён и путей');
  }
  const descriptors = Object.getOwnPropertyDescriptors(fixtures);
  return { fixtureRoot, fixtures: Object.fromEntries(Reflect.ownKeys(descriptors).map(name => {
    if (!validFixtureName(name)) throw new InputError('Недопустимое имя фикстуры ' + String(name));
    const field = descriptors[name];
    if (!Object.hasOwn(field, 'value') || typeof field.value !== 'string') {
      throw new InputError('Для фикстуры ' + name + ' ожидается строка пути');
    }
    return [name, field.value];
  })) };
}

export function validFixturePath(file: unknown): file is string {
  return typeof file === 'string' && file.endsWith('.json') && !isAbsolute(file) && !/[\\:\x00-\x1f\x7f]/u.test(file)
    && !file.split('/').includes('..');
}

export function fixtureLabel({ name, file }: FixtureSource) {
  return 'Фикстура ' + JSON.stringify(name) + (file === undefined ? '' : ' (' + JSON.stringify(file) + ')');
}

function* objectValues(value: Record<string, unknown>) {
  for (const key in value) if (Object.hasOwn(value, key)) yield value[key];
}

export function freezeFixtureValue(value: unknown): unknown {
  // Для исходного JSON без общих ссылок достаточно стека открытых контейнеров.
  // Итератор массива не собирает все его элементы в очередь.
  const stack: Iterator<unknown>[] = [[value].values()];
  while (stack.length) {
    const next = stack.at(-1)!.next();
    if (next.done) {
      stack.pop();
      continue;
    }
    const item = next.value;
    if (!item || typeof item !== 'object') continue;
    Object.freeze(item);
    stack.push(Array.isArray(item) ? item.values() : objectValues(item as Record<string, unknown>));
  }
  return value;
}

async function readFixture(file: string): Promise<unknown> {
  const before = await lstat(file, { bigint: true });
  if (!before.isFile()) throw Error('Ожидается обычный файл .json');
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let buffer: Buffer;
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || await realpath(file) !== file) {
      throw Error('Файл фикстуры изменился при открытии');
    }
    if (opened.size > BigInt(maxFixtureBytes)) throw Error('Размер фикстуры превышает 4 МиБ');
    // Дополнительный байт обнаруживает рост файла, не позволяя выйти за предел размера.
    buffer = Buffer.alloc(Number(opened.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== Number(opened.size)) throw Error('Размер фикстуры изменился во время чтения');
    buffer = buffer.subarray(0, offset);
  } finally {
    await handle.close();
  }
  try {
    return freezeFixtureValue(json(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)));
  } catch (error) {
    if (error instanceof StepJsonError) throw error;
    throw new StepJsonError(messageOf(error), '$');
  }
}

export function fixtureResolver(root: string, { fixtures, fixtureRoot }: FixtureOptions) {
  const paths = new Map<string, Promise<unknown>>(), files = new Map<string, Promise<unknown>>();
  let directory: Promise<string> | undefined;
  async function read(file: string) {
    if (!validFixturePath(file)) throw Error('Ожидается относительный путь к .json без переходов в родительский каталог');
    const base = await (directory ??= realpath(resolve(root, fixtureRoot ?? '.')));
    const target = await realpath(resolve(base, file));
    const inside = relative(base, target);
    if (!inside || isAbsolute(inside) || inside.split(sep)[0] === '..') {
      throw Error('Ожидается файл внутри каталога фикстур');
    }
    let reading = files.get(target);
    if (!reading) files.set(target, reading = readFixture(target));
    return reading;
  }
  return async (step: GivenStep, scenario: string): Promise<Diagnostic | undefined> => {
    const { name } = step.fixture!;
    const file = fixtures && Object.hasOwn(fixtures, name) ? fixtures[name] : undefined;
    const fixture = file === undefined ? { name } : { name, file };
    function fail(code: string, path: string, message: string): Diagnostic {
      return { severity: 'error', code, message: `${fixtureLabel(fixture)} — ${path} — ${message}`,
        source: step.source, scenario, path, fixture };
    }
    if (file === undefined) return fail('UNKNOWN_FIXTURE', '$', 'Имя не задано в fixtures');
    try {
      let reading = paths.get(file);
      if (!reading) paths.set(file, reading = read(file));
      step.value = await reading;
      step.fixture = fixture;
    } catch (error) {
      if (error instanceof StepJsonError) return fail('FIXTURE_JSON', error.path, error.message);
      return fail('FIXTURE_FILE', '$', messageOf(error));
    }
  };
}
