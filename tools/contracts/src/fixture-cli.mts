import { validFixtureName, validFixturePath, type FixtureOptions } from "./named-fixtures.mjs";
import { InputError } from "./skip-plan.mjs";

export function parseFixtureFlags(values?: readonly string[]): FixtureOptions["fixtures"] {
  if (values === undefined) return;
  const entries = new Map<string, string>();
  for (const value of values) {
    const separator = value.indexOf("=");
    if (separator < 0) throw new InputError("--fixture ожидает NAME=FILE");
    const name = value.slice(0, separator), file = value.slice(separator + 1);
    if (!validFixtureName(name)) throw new InputError("Недопустимое имя --fixture " + JSON.stringify(name));
    if (entries.has(name)) throw new InputError("Повтор имени --fixture " + JSON.stringify(name));
    if (!validFixturePath(file)) {
      throw new InputError("--fixture " + JSON.stringify(name) + " ожидает относительный путь к .json без переходов .. — " +
        JSON.stringify(file));
    }
    entries.set(name, file);
  }
  return Object.fromEntries(entries);
}
