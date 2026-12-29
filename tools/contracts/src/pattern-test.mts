import { createContext, Script } from 'node:vm';

// Путь без сторожевого таймера только для буквального текста или одного
// класса с якорями. Внутри класса экранированная скобка его не закрывает.
const simple = /^(?:\^?[\w -]*\$?|\^\[(?:[^\]\\]|\\.)*\](?:[+*?]|\{\d+(?:,\d*)?\})?\$)$/u;
const test = new Script('expression.test(value)');
const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });

// undefined означает, что результат неизвестен. Исходный текст программы
// фиксирован, шаблон и строка передаются как данные, без вставок в код.
export type PatternTest = (value: string) => boolean | undefined;
export function patternTest(source: unknown, { flags = 'u' }: { flags?: string } = {}): PatternTest {
  if (typeof source !== 'string') throw new SyntaxError('Некорректный @pattern');
  if (flags !== 'u' && flags !== 'iu') throw new SyntaxError('Некорректные флаги @pattern');
  if (source.length > 16_384) return () => undefined;
  const expression = new RegExp(source, flags);
  if (simple.test(source)) return value => expression.test(value);
  let timedOut: string | undefined;
  return value => {
    if (timedOut === value) return;
    context.expression = expression;
    context.value = value;
    try {
      return test.runInContext(context, { timeout: 100 }) as boolean;
    } catch (error) {
      const timeout = error && typeof error === 'object' && 'code' in error &&
        error.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
      if (!timeout && !(error instanceof RangeError)) throw error;
      if (value.length <= 65_536) timedOut = value;
    } finally {
      context.expression = context.value = undefined;
    }
  };
}
