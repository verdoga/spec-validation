import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeSpec } from "../src/analysis.mjs";
import { compileSpec } from "../src/compiler.mjs";
import { readConditionArgument } from "../src/condition-cache.mjs";
import { conditionDag, restoreConditionDag } from "../src/condition-dag.mjs";
import type { Rule, Spec } from "../src/model.mjs";
import { InputError } from "../src/pipeline-options.mjs";
import { clearPrepared, fingerprint, readPrepared, readPreparedModel, writePrepared } from "../src/prepared-cache.mjs";
import { comparisonHash, createComparisonIndex } from "../src/report-comparison-index.mjs";
import type { ValidationReport } from "../src/validation-report.mjs";

const entries = ["main.tsp"];
const comparisonReport: ValidationReport = {ok:true, stage:"compile", strong:false, diagnostics:[], metrics:{},
  entries, features:[], scenarios:[], coverage:{status:"not-evaluated"}, mutations:{status:"not-evaluated"},
  sensitivity:{status:"not-evaluated"}};
const largeSource = [
  'import "@spec-validation/contracts";',
  "// hook",
  "const P0 = true;",
  ...Array.from({length:16}, (_, i) => `const P${i + 1} = #{or: #[P${i}, P${i}]};`),
  "@Spec.ensures(P16) op run():void;",
].join("\n");

async function project(t: TestContext, source: string) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "spec-contracts-dag-cache-")));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const root = join(dir, "project"), file = join(dir, "model.cache");
  await mkdir(root);
  await writeFile(join(root, entries[0]), source);
  return {dir, root, file, entries};
}

function repeated<T>(leaf: T, depth = 15) {
  let value: T | object = leaf;
  for (let i = 0; i < depth; i++) value = {z:value, a:value};
  return value as {z: T; a: T};
}

test("Большое условие сохраняет общие ссылки и координаты через кеш и поток компиляции", async t => {
  const {dir, file, root} = await project(t, largeSource);
  const direct = await compileSpec({root, entries, prepare:file});
  assert.deepEqual(direct.diagnostics, []);
  const directPredicate = direct.rules[0].args[0];
  const metrics = conditionDag(directPredicate);
  assert.ok(metrics && metrics.expandedNodes > 100_000);
  const analysis = analyzeSpec(direct);
  assert.deepEqual(analysis.diagnostics, []);
  const fullFile = join(dir, "analysis.cache");
  await writePrepared(fullFile, {root, entries, fingerprint:await fingerprint(root, entries), ir:direct, analysis});
  assert.ok((await readFile(fullFile)).length < 64 * 1024);
  const cached = await readPrepared(fullFile, {root, entries});
  assert.ok("analysis" in cached);
  for (const graph of ["data", "behavior"] as const) {
    const restored = cached.analysis[graph]!;
    assert.equal(restored.getNodeAttribute(cached.ir.rules[0].id, "expr"), cached.ir.rules[0].args[0]);
    assert.equal(JSON.stringify(restored.export()), JSON.stringify(analysis[graph].export()));
  }

  await writePrepared(file, {root, entries, fingerprint:await fingerprint(root, entries), ir:direct});
  const bytes = await readFile(file);
  assert.ok(bytes.includes('["condition-dag",'));
  assert.ok(bytes.length < 64 * 1024);
  const {ir} = await readPrepared(file, {root, entries});
  assert.deepEqual(ir.conditionSources, direct.conditionSources);
  assert.deepEqual(ir.rules[0].conditionSource, direct.rules[0].conditionSource);

  // Добавление стороннего JS-импорта отправляет compileSpec в рабочий поток.
  await writeFile(join(root, entries[0]), largeSource.replace("// hook", 'import "./hook.mjs";'));
  await writeFile(join(root, "hook.mjs"), 'export const $decorators = {};');
  const workerFile = join(dir, "worker.cache");
  const worker = await compileSpec({root, entries, prepare:workerFile});
  assert.deepEqual(worker.diagnostics, []);
  assert.deepEqual(worker.rules[0].conditionSource, direct.rules[0].conditionSource);
  assert.deepEqual(worker.conditionSources, direct.conditionSources);
  await writePrepared(workerFile, {root, entries, fingerprint:await fingerprint(root, entries), ir:worker});
  const savedWorker = await readPreparedModel(workerFile, {root, entries});

  for (const model of [ir, worker, savedWorker]) {
    const predicate = model.rules[0].args[0];
    assert.deepEqual(conditionDag(predicate), metrics);
    assert.equal(predicate.or[0], predicate.or[1]);
    assert.ok(Object.isFrozen(predicate) && Object.isFrozen(predicate.or));
  }
  for (const model of [ir, worker]) {
    const result = analyzeSpec(model);
    assert.deepEqual(result.diagnostics, analysis.diagnostics);
    assert.deepEqual(result.usage, analysis.usage);
    assert.deepEqual(result.metrics, analysis.metrics);
  }

  // Сохраняем длину секции и пересчитываем контрольную сумму, чтобы проверить саму таблицу.
  const saved = (await readFile(workerFile)).subarray(0, -65).toString("utf8");
  const bad = saved.replace('\n[1,[["or",[0]]]]\n', '\n[1,[["or",[1]]]]\n');
  assert.notEqual(bad, saved);
  await writeFile(workerFile, bad + createHash("sha256").update(bad).digest("hex") + "\n");
  await assert.rejects(readPrepared(workerFile, {root, entries}), (error: unknown) =>
    error instanceof InputError && /таблица|таблицу/.test(error.message));
});

test("Кеш сохраняет порядок полей, литералы, -0, пустые позиции и произвольные строки", async t => {
  const options = await project(t, 'import "@spec-validation/contracts"; @Spec.ensures(true) op run():void;');
  const {root, file} = options;
  const ir = await compileSpec({...options, prepare:file});
  const ownProto = Object.fromEntries([["__proto__", {literal:"condition-dag"}]]);
  const array = [, -0, ["condition-end"], null, ownProto];
  const literal = Object.assign(Object.create(null), Object.fromEntries([
    ["z", array], ["__proto__", "__proto__"], ["a", "\u0000\ud800"],
  ]));
  const dag = repeated({literal});
  restoreConditionDag(dag);
  ir.rules[0].args = [dag, {"condition-dag": ["condition-end"]}];
  await writePrepared(file, {...options, fingerprint:await fingerprint(root, entries), ir});
  const restored = await readPreparedModel(file, options);
  assert.deepEqual(restored.rules[0].args[1], ir.rules[0].args[1]);
  const arg = restored.rules[0].args[0];
  assert.deepEqual(conditionDag(arg), conditionDag(dag));
  assert.equal(arg.a, arg.z);
  assert.deepEqual(Object.keys(arg), ["z", "a"]);
  let leaf = arg;
  while (Object.hasOwn(leaf, "z")) leaf = leaf.z;
  const value = leaf.literal;
  assert.equal(Object.getPrototypeOf(value), null);
  assert.deepEqual(Object.keys(value), ["z", "__proto__", "a"]);
  assert.equal(value.__proto__, "__proto__");
  assert.equal(value.a, "\u0000\ud800");
  assert.equal(Object.hasOwn(value.z, 0), false);
  assert.ok(Object.is(value.z[1], -0));
  assert.equal(Object.getPrototypeOf(value.z[4]), Object.prototype);
  assert.ok(Object.hasOwn(value.z[4], "__proto__"));
  assert.deepEqual(value.z, array);
});

test("Графы полного кеша используют аргументы временного правила и ребра вызова", async t => {
  const options = await project(t, `import "@spec-validation/contracts";
enum Site { step }
op callee(): void;
@Spec.call(Site.step, callee, { when: true })
@Spec.timeout(1)
op run(): void;
`);
  const {root, file} = options;
  const ir = await compileSpec({...options, prepare:file});
  assert.deepEqual(ir.diagnostics, []);
  const call = ir.rules.find(rule => rule.kind === "call")!;
  const policy = ir.rules.find(rule => rule.kind === "timeout")!;
  let guard: unknown = true, duration: unknown = 1;
  for (let i = 0; i < 16; i++) {
    guard = {or:[guard, guard]};
    duration = {if:[true, duration, duration]};
  }
  call.args[2] = {when:guard};
  policy.args[0] = duration;
  restoreConditionDag(call.args[2]);
  restoreConditionDag(duration);
  const analysis = analyzeSpec(ir);
  const edge = [...analysis.behavior.edgeEntries()].find(({attributes}) => attributes.kind === "call")!;
  assert.equal(edge.attributes.options, call.args[2]);
  await writePrepared(file, {...options, fingerprint:await fingerprint(root, entries), ir, analysis});
  assert.ok((await readFile(file)).length < 64 * 1024);
  const restored = await readPrepared(file, options);
  assert.ok("analysis" in restored);
  const restoredCall = restored.ir.rules.find(rule => rule.id === call.id)!;
  const restoredPolicy = restored.ir.rules.find(rule => rule.id === policy.id)!;
  assert.equal(restored.analysis.behavior?.getEdgeAttribute(edge.edge, "options"), restoredCall.args[2]);
  for (const name of ["data", "behavior"] as const) {
    const graph = restored.analysis[name]!;
    assert.equal(graph.getNodeAttribute(policy.id, "args"), restoredPolicy.args);
    assert.equal(graph.getNodeAttribute(call.id, "expr"), restoredCall.args[2].when);
    assert.equal(JSON.stringify(graph.export()), JSON.stringify(analysis[name].export()));
  }
});

test("Кеш и воркер сохраняют компактный when внутри обычных параметров вызова", async t => {
  const source = ['import "@spec-validation/contracts";', "// hook", "alias P0 = true;",
    ...Array.from({length:11}, (_, i) => `alias P${i + 1} = {or: [P${i}, P${i}]};`),
    "enum Site { step }", "op callee(): void;",
    "@Spec.call(Site.step, callee, { always: true; when: P11; })", "op run(): void;"].join("\n");
  const {root, file} = await project(t, source);
  const direct = await compileSpec({root, entries, prepare:file});
  assert.deepEqual(direct.diagnostics, []);
  const rule = direct.rules.find(item => item.kind === "call")!;
  const args = rule.args[2], when = args.when;
  const metrics = conditionDag(when);
  assert.ok(metrics && metrics.expandedNodes > 2_048 && metrics.expandedNodes < 100_000);
  assert.equal(conditionDag(args), undefined);
  assert.equal(Object.isFrozen(args), false);
  const analysis = analyzeSpec(direct);
  assert.deepEqual(analysis.diagnostics, []);
  await writePrepared(file, {root, entries, fingerprint:await fingerprint(root, entries), ir:direct, analysis});
  const body = await readFile(file, "utf8");
  assert.match(body, /"condition-dag",\[\[2,"when"\]\]/);
  assert.equal(body.match(/"condition-end"/g)?.length, 1);
  assert.ok(Buffer.byteLength(body) < 64 * 1024);

  const cached = await readPrepared(file, {root, entries});
  assert.ok("analysis" in cached);
  const restored = cached.ir.rules.find(item => item.id === rule.id)!;
  const edge = [...cached.analysis.behavior!.edgeEntries()].find(({attributes}) => attributes.kind === "call")!;
  assert.equal(edge.attributes.options, restored.args[2]);
  for (const name of ["data", "behavior"] as const) {
    const graph = cached.analysis[name]!;
    assert.equal(graph.getNodeAttribute(rule.id, "expr"), restored.args[2].when);
    assert.equal(JSON.stringify(graph.export()), JSON.stringify(analysis[name].export()));
  }
  const payload = body.slice(0, -65).replace('"condition-dag",[[2,"when"]]', '"condition-dag",[[1,"when"]]');
  await writeFile(file, payload + createHash("sha256").update(payload).digest("hex") + "\n");
  await assert.rejects(readPrepared(file, {root, entries}), /Неверный формат или повреждённый кеш/);

  // Импорт заменяет комментарий и сохраняет координаты правила.
  await writeFile(join(root, entries[0]), source.replace("// hook", 'import "./hook.mjs";'));
  await writeFile(join(root, "hook.mjs"), "export const $decorators = {};");
  const worker = await compileSpec({root, entries});
  assert.deepEqual(worker.diagnostics, []);
  const unshared = {...direct, rules:direct.rules.map(item => ({...item, args:JSON.parse(JSON.stringify(item.args))}))};
  const fingerprints = createComparisonIndex(unshared, comparisonReport).rules;
  for (const model of [cached.ir, worker]) {
    const transferred = model.rules.find(item => item.id === rule.id)!;
    const options = transferred.args[2];
    assert.deepEqual(Object.keys(options), ["always", "when"]);
    assert.equal(options.always, true);
    assert.equal(Object.isFrozen(options), false);
    assert.equal(conditionDag(options), undefined);
    assert.deepEqual(conditionDag(options.when), metrics);
    assert.equal(options.when.or[0], options.when.or[1]);
    assert.deepEqual(transferred.conditionSource, rule.conditionSource);
    assert.deepEqual(createComparisonIndex(model, comparisonReport).rules, fingerprints);
  }
});

test("Кеши версий 4 и 5 с пятью секциями считаются устаревшими и удаляются", async t => {
  const {root, file} = await project(t, "op run():void;");
  const ir = await compileSpec({root, entries, prepare:file});
  await writePrepared(file, {root, entries, fingerprint:await fingerprint(root, entries), ir});
  await readPrepared(file, {root, entries});
  const payload = (await readFile(file)).subarray(0, -65).toString("utf8");
  for (const version of [4, 5]) {
    await t.test(`Версия ${version}`, async () => {
      const legacy = payload.replace(/^(@spec-validation\/contracts\/prepared [\da-f]{64}) \d{4} /,
        (_header, prefix) => `${prefix} ${String(version).padStart(4, "0")} `);
      assert.notEqual(legacy, payload, "Версия в заголовке кеша должна измениться");
      const checksum = createHash("sha256").update(legacy).digest("hex");
      await writeFile(file, legacy + checksum + "\n");
      await assert.rejects(readPrepared(file, {root, entries}), (error: unknown) =>
        error instanceof InputError && /Кеш устарел/.test(error.message));
      await clearPrepared(file, {root});
      await assert.rejects(readFile(file), {code:"ENOENT"});
    });
  }
});

test("Таблица DAG отклоняет ссылки вперёд, дубли, недостижимые узлы и превышение лимитов", async () => {
  const read = (records: unknown[][]) => {
    const stream = [...records, ["condition-end"]];
    return readConditionArgument(async () => stream.shift() ?? []);
  };
  const doubling = (value: unknown, depth: number) => [[0, [value]],
    ...Array.from({length:depth}, (_, i) => [0, [[i], [i]]])];
  for (const records of [
    [[0, [[0]]]],
    [[0, ["unused"]], [0, ["root"]]],
    [[1, [["__proto__", true], ["__proto__", false]]]],
    [[1, [["empty", [null]]]]],
    [[0, [Number.MAX_SAFE_INTEGER + 1]]],
    [[0, new Array(100_001).fill(null)]],
    doubling(null, 20),
    doubling("x".repeat(65), 18),
    [[0, [null]], ...Array.from({length:256}, (_, i) => [0, [[i]]])],
  ]) {
    await assert.rejects(read(records), /Повреждена таблица|Превышен размер/);
  }
});

const callSource = `import "@spec-validation/contracts";
enum Site { step }
op callee(): void;
@Spec.call(Site.step, callee, {when: true}) op run(): void;
`;

test("Общий бюджет компактных таблиц учитывает каждый корень", async t => {
  const {root, file} = await project(t, callSource);
  const ir = await compileSpec({root, entries, prepare:file});
  assert.deepEqual(ir.diagnostics, []);
  const [rule] = ir.rules;
  // Два аргумента по 49 999 рёбер и одному корню ровно исчерпывают бюджет.
  const items = new Array<boolean | number>(49_998).fill(true);
  items[0] = 100;
  rule.args[2] = {when:items};
  rule.args[3] = new Array<boolean>(49_999).fill(true);
  restoreConditionDag(rule.args[2]);
  restoreConditionDag(rule.args[3]);
  await writePrepared(file, {root, entries, fingerprint:await fingerprint(root, entries), ir});
  const restored = (await readPreparedModel(file, {root, entries})).rules[0];
  assert.equal(restored.args[2].when.length, 49_998);
  assert.equal(restored.args[3].length, 49_999);

  // Добавляем ребро, сохраняя длину строки и пересчитывая контрольную сумму файла.
  const payload = (await readFile(file, "utf8")).slice(0, -65);
  const forged = payload.replace("\n[0,[100,", "\n[0,[0,0,");
  assert.notEqual(forged, payload);
  await writeFile(file, forged + createHash("sha256").update(forged).digest("hex") + "\n");
  await assert.rejects(readPreparedModel(file, {root, entries}), (error: unknown) =>
    error instanceof InputError && /Повреждена таблица/.test(error.message));
});

test("При восстановлении вложенного when в глубину входит его обёртка", async t => {
  const {dir, root, file} = await project(t, callSource);
  const ir = await compileSpec({root, entries, prepare:file});
  assert.deepEqual(ir.diagnostics, []);
  const [rule] = ir.rules;
  let when: unknown = true;
  for (let i = 0; i < 255; i++) when = [when];
  restoreConditionDag(when);
  rule.args[2] = {when};
  const key = await fingerprint(root, entries);
  await writePrepared(file, {root, entries, fingerprint:key, ir});
  const restored = (await readPreparedModel(file, {root, entries})).rules[0];
  assert.equal(conditionDag(restored.args[2].when)?.depth, 255);

  const tooDeep = join(dir, "too-deep.cache");
  when = [when];
  restoreConditionDag(when);
  rule.args[2] = {when};
  await writePrepared(tooDeep, {root, entries, fingerprint:key, ir});
  await assert.rejects(readPreparedModel(tooDeep, {root, entries}), /Неверный формат или повреждённый кеш/);
});

test("Оба CLI компилируют, проверяют и используют сохранённое большое условие", async t => {
  const {dir, root} = await project(t, largeSource);
  const contracts = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));
  const combined = fileURLToPath(new URL("../../validators/validate.mjs", import.meta.url));
  function run(cli: string, extra: string[], stage: string, cacheArgs: string[]): ValidationReport {
    // Графы данных и поведения содержат по раскрытому P16, вместе около 1,75 МиБ JSON.
    const args = [cli, ...extra, "--root", root, "--entry", entries[0], "--stage", stage, "--format", "json", "--graphs", ...cacheArgs];
    const output = execFileSync(process.execPath, args, {encoding:"utf8", timeout:60_000, maxBuffer:4 * 1024 * 1024});
    const result = JSON.parse(output);
    return cli === combined ? result.results[0].report : result;
  }
  for (const [cli, extra] of [[contracts, []], [combined, ["--check", "contracts"]]] as const) {
    const plain = run(cli, [...extra], "check", []);
    assert.deepEqual(plain.diagnostics, []);
    assert.ok(plain.comparisonIndex?.rules[0][2]);
    // Кеш compile заставляет выполнять статическую проверку при чтении. Кеш check возвращает её результаты.
    for (const stage of ["compile", "check"]) {
      const file = join(dir, `${cli === combined ? "combined" : "contracts"}-${stage}.cache`);
      const cold = run(cli, [...extra], stage, ["--prepare", file]);
      assert.equal(cold.cache?.status, "created");
      assert.ok((await readFile(file)).length < 64 * 1024);
      assert.deepEqual(cold.comparisonIndex?.rules, plain.comparisonIndex.rules);
      const warm = run(cli, [...extra], "check", ["--prepared", file]);
      assert.equal(warm.cache?.status, "reused");
      assert.deepEqual(warm.diagnostics, plain.diagnostics);
      assert.deepEqual(warm.usage, plain.usage);
      assert.equal(JSON.stringify(warm.graphs), JSON.stringify(plain.graphs));
      assert.deepEqual(warm.comparisonIndex?.rules, plain.comparisonIndex.rules);
    }
  }
});

test("Отпечаток большого правила сохраняет содержимое и порядок полей литерала", () => {
  function hashes(expression: unknown) {
    const rule: Rule = {id:"run@ensures", owner:"run", kind:"ensures", source:{file:entries[0], line:1, column:1},
      args:[expression]};
    const spec: Spec = {rules:[rule], operations:[], operationAliases:{}, types:[], diagnostics:[], formalizationExceptions:[]};
    return createComparisonIndex(spec, comparisonReport).rules[0].slice(1, 3);
  }
  const common = {literal:{z:1, a:2}};
  const first = {z:repeated(common), a:false};
  const reordered = {a:false, z:repeated({literal:{z:1, a:2}})};
  const different = {a:false, z:repeated({literal:{a:2, z:1}})};
  for (const value of [first, reordered, different]) restoreConditionDag(value);
  assert.ok(hashes(first)[1]);
  assert.deepEqual(hashes(first), hashes(reordered));
  assert.notDeepEqual(hashes(first), hashes(different));
  const ordinary = {or:[{literal:{z:1, a:2}}, {literal:{a:2, z:1}}]};
  const original = hashes(ordinary);
  assert.equal(original[1], comparisonHash([ordinary]));
  restoreConditionDag(ordinary);
  assert.deepEqual(hashes(ordinary), original);
});
