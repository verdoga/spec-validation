import assert from "node:assert/strict";
import test from "node:test";
import { readComparisonJson } from "../src/report-comparison-json.mjs";

function* chunks(bytes: Uint8Array, width: number) {
  for (let start = 0; start < bytes.length; start += width) yield bytes.subarray(start, start + width);
}

function read(input: string | Buffer, width = 11) {
  const bytes = typeof input === "string" ? Buffer.from(input) : input;
  return readComparisonJson(chunks(bytes, width), bytes.length);
}

test("потоковая проекция сохраняет поля отчёта и узнаёт массивы между границами блоков", async () => {
  const direct = String.raw`{"bound\u0061ries":{"status":"evaluated", "po\u0069nts":[{"value":" ] }, Результат 🌟 \\\" "},[{},null]],
    "missing":["скобки []{} и запятая ,", "\\", -1.2e+05], "info":{"points":[1]}},
    "diagnostics":[{"message":"\"boundaries\":{\"points\":[1]}"}],"other":{"boundaries":{"points":[2]}}}`;
  const expected = JSON.parse(direct);
  expected.boundaries.points = [];
  expected.boundaries.missing = [];
  const wrapped = `{"results":[{"id":"typespec","unrelated":{"points":[3]}},{"id":"contracts","report":${direct}}]}`;
  const expectedWrapper = JSON.parse(wrapped);
  expectedWrapper.results[1].report = expected;
  for (let width = 1; width <= 17; width++) {
    assert.deepEqual(await read(direct, width), expected, `обычный отчёт, блок ${width} байт`);
    assert.deepEqual(await read(wrapped, width), expectedWrapper, `обёртка, блок ${width} байт`);
  }
});

test("пакеты исключённого массива проверяются с учётом запятых и вложенных значений", async () => {
  const item = JSON.stringify("Р".repeat(263_000));
  const wrap = (list: string) => `{"boundaries":{"points":[${list}],"missing":[ ]}}`;
  assert.deepEqual(await read(wrap(`${item},{"details":[true, null]}`), 65_536), {boundaries:{points:[], missing:[]}});
  for (const list of [`,${item}`, `${item},`, `${item},,1`, `${item},   ,`, `${item},{"x":01}`,
    `${item},{"x":"\\q"}`, `${item},{"x":[1,2}}`, `${item},tru`]) {
    await assert.rejects(read(wrap(list), 65_536), SyntaxError);
  }
  await assert.rejects(read(`{"boundaries":{"points":[${item}]},`), SyntaxError);
});

test("битый UTF-8 и слишком глубокий JSON отклоняются внутри исключённых полей", async () => {
  const start = Buffer.from('{"boundaries":{"missing":["');
  const invalid = Buffer.concat([start, Buffer.from([0xc3, 0x28]), Buffer.from('"]}}')]);
  await assert.rejects(read(invalid, 1), /UTF-8/);
  await assert.rejects(read(Buffer.concat([start, Buffer.from([0xc3])]), 1), /UTF-8/);
  const deeplyNested = "[".repeat(260) + "]".repeat(260);
  for (const field of ["missing", "detail"]) {
    await assert.rejects(read(`{"boundaries":{"${field}":${deeplyNested}}}`), /вложенность/);
  }
});
