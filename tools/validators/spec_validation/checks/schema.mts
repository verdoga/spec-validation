// Отдельный процесс ограничивает время работы Ajv на всей группе входных файлов.
import { readFileSync } from "node:fs";
import { Ajv, type ValidateFunction } from "ajv";
import suite from "../schemas/suite.schema.json" with { type: "json" };
import patterns from "../schemas/patterns.schema.json" with { type: "json" };
import examples from "../schemas/examples.schema.json" with { type: "json" };

const schemas = { suite, patterns, examples };
type Kind = keyof typeof schemas;

function record(value: unknown): value is { kind: Kind; path: string; data: unknown } {
  return !!value && typeof value === "object" && "kind" in value && typeof value.kind === "string" &&
    Object.hasOwn(schemas, value.kind) && "path" in value && typeof value.path === "string" && "data" in value;
}

const records: unknown = JSON.parse(readFileSync(0, "utf8"));
if (!Array.isArray(records) || !records.every(record)) throw new Error("Некорректный запрос проверки схемы");
const ajv = new Ajv({ allErrors: true });
const validators = new Map<Kind, ValidateFunction<unknown>>();
for (const { kind, path, data } of records) {
  let validate = validators.get(kind);
  if (!validate) {
    validate = ajv.compile<unknown>(schemas[kind]);
    validators.set(kind, validate);
  }
  if (!validate(data)) {
    console.error(path + "\n" + ajv.errorsText(validate.errors, { separator: "\n" }));
    process.exitCode = 1;
  }
}
