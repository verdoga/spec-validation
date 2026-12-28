// Проверяем структуру до запуска внешних компиляторов.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const Ajv = createRequire(import.meta.url)("ajv");
const ajv = new Ajv({ allErrors: true });
const validators = new Map();
for (const { kind, path, data } of JSON.parse(readFileSync(0, "utf8"))) {
  if (!validators.has(kind)) {
    const url = new URL("../schemas/" + kind + ".schema.json", import.meta.url);
    validators.set(kind, ajv.compile(JSON.parse(readFileSync(url, "utf8"))));
  }
  const validate = validators.get(kind);
  if (!validate(data)) {
    console.error(path + "\n" + ajv.errorsText(validate.errors, { separator: "\n" }));
    process.exitCode = 1;
  }
}
