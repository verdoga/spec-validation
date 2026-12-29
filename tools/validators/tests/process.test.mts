import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { Writable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { writeResults } from "../spec_validation/cli.mjs";
import { runNode, temporaryDirectory, TimedOut } from "../spec_validation/process.mjs";

const cli = join(import.meta.dirname, "../validate.mjs");
const posix = { skip: process.platform === "win32" };

function directory(t: TestContext): string {
  const temp = temporaryDirectory();
  t.after(temp.close);
  return temp.path;
}

test("Большие потоки UTF-8 и вывод непосредственно в файл", async t => {
  const file = join(directory(t), "report.json");
  const input = "Пример 🎯".repeat(180_000);
  const fd = openSync(file, "wx");
  try {
    const result = await runNode(["-e", "process.stdin.pipe(process.stdout); process.stdin.pipe(process.stderr)"],
      { phase: "schema", input, stdout: fd });
    assert.equal(result.code, 0);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, input);
    assert.equal(readFileSync(file, "utf8"), input);
  } finally {
    closeSync(fd);
  }
});

test("Стандартное время после обхода, явный ноль и изоляция stdout от IPC", async () => {
  const args = ["-e", `
    process.once("message", data => {
      process.send(0.1);
      console.log("вывод расширения");
      setTimeout(() => process.send(data), 250);
    });
  `];
  const options = { phase: "typespec", request: { value: "\ud800" } };
  await assert.rejects(runNode(args, options), (error: unknown) =>
    error instanceof TimedOut && error.phase === "typespec" && error.seconds === 0.1);
  const result = await runNode(args, { ...options, timeout: 0 });
  assert.deepEqual(result.reply, options.request);
  assert.equal(result.stdout, "");
});

test("Жёсткий лимит прерывает синхронный код и сохраняет текущую фазу в stderr", async () => {
  const args = ["-e", `
    process.on("SIGTERM", () => {});
    process.stderr.write("SPEC_VALIDATION_PHASE=cache\\n");
    for (;;) {}
  `];
  await assert.rejects(runNode(args, { phase: "contracts", timeout: 1 }), (error: unknown) => {
    assert.ok(error instanceof TimedOut);
    assert.equal(error.stderr, "SPEC_VALIDATION_PHASE=cache\n");
    assert.deepEqual(error.result(), {
      id: "contracts", ok: false, code: "TIMEOUT", phase: "contracts", timeoutSeconds: 1,
      message: "Превышен лимит времени этапа contracts — 1 с",
    });
    return true;
  });
});

test("Отчёт передаётся частями с байтового смещения, включая глубокие графы", async t => {
  const path = join(directory(t), "report.json");
  const head = '{"summary":{"message":"Готово"}}\n';
  const report = '{"text":"' + "я".repeat(1_100_000) + '","graph":' + "[".repeat(10_000) + "0" + "]".repeat(10_000) + "}";
  writeFileSync(path, head + report);
  const chunks: Buffer[] = [];
  const stream = new Writable({
    highWaterMark: 256,
    write(chunk: Buffer, _encoding, cb) { chunks.push(chunk); setImmediate(cb); },
  });
  const results = [
    { id: "contracts", ok: true, message: "Готово", reportOffset: Buffer.byteLength(head) },
    { id: "links", ok: true, message: "1 ссылок" },
  ];
  await writeResults(true, results, path, stream);
  assert.ok(chunks.length > 10);
  const text = Buffer.concat(chunks).toString();
  assert.ok(text.includes(report));
  assert.deepEqual(JSON.parse(text.replace(report, "{}")), {
    ok: true, results: [{ id: "contracts", ok: true, message: "Готово", report: {} }, results[1]],
  });
});

function javaFixture(t: TestContext) {
  const root = directory(t);
  const base = directory(t);
  const marker = join(root, "started");
  const war = join(root, "fixture.war");
  writeFileSync(war, "");
  writeFileSync(join(root, "example.dsl"), "workspace {}");
  writeFileSync(join(root, "page.md"), "[page](page.md)");
  writeFileSync(join(root, "java"), `#!/usr/bin/env node
    const fs = require("node:fs");
    fs.writeFileSync(process.env.MARKER, process.env.TMPDIR);
    setInterval(() => fs.appendFileSync(process.env.MARKER + ".heartbeat", "."), 30);
    setTimeout(() => process.exit(1), 10_000);
  `, { mode: 0o755 });
  const env = {
    ...process.env, STRUCTURIZR_WAR: war, TMPDIR: base, MARKER: marker,
    PATH: root + delimiter + process.env.PATH,
  };
  const args = [cli, "--root", root, "--check", "structurizr", "--check", "links", "--format", "json"];
  return { args, env, marker, base };
}

async function assertStopped(marker: string, base: string): Promise<void> {
  assert.ok(readFileSync(marker, "utf8").startsWith(base));
  assert.deepEqual(readdirSync(base), []);
  const pulse = marker + ".heartbeat";
  const count = () => existsSync(pulse) ? readFileSync(pulse).length : 0;
  const stopped = count();
  await sleep(150);
  assert.equal(count(), stopped);
}

test("Таймаут останавливает Java, очищает экспорт и не мешает проверке ссылок", posix, async t => {
  const { args, env, marker, base } = javaFixture(t);
  const output = await runNode([...args, "--timeout", "structurizr=1"], { phase: "cli", env });
  assert.equal(output.code, 1, output.stderr);
  const { ok, results } = JSON.parse(output.stdout);
  assert.equal(ok, false);
  assert.deepEqual(results[0], new TimedOut("structurizr", 1).result());
  assert.deepEqual(results[1], { id: "links", ok: true, message: "1 ссылок" });
  await assertStopped(marker, base);
});

test("SIGTERM родителю завершает группу Java и удаляет временный каталог", posix, async t => {
  const { args, env, marker, base } = javaFixture(t);
  const child = spawn(process.execPath, args, { env });
  const closed = once(child, "close");
  try {
    for (let i = 0; i < 200 && !existsSync(marker); i++) await sleep(25);
    assert.ok(existsSync(marker), "Не запущена Java");
  } finally {
    child.kill("SIGTERM");
  }
  assert.deepEqual(await closed, [143, null]);
  await assertStopped(marker, base);
});
