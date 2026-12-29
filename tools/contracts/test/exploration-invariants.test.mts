import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runValidation } from '../src/index.mjs';

async function check(t: TestContext, declarations: string) {
  const root = await mkdtemp(join(tmpdir(), 'exploration-invariants-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), `import "@spec-validation/contracts"; using Spec; namespace App;
@protocol(P.Start,string,{terminal:[P.Done]}) enum P {Start,Done}
${declarations}`);
  const result = await runValidation({ root, strong: true });
  assert.ok('results' in result.counterexamples, JSON.stringify(result.diagnostics));
  return result;
}

const field = '@invariant(#{path:"self"})';
const go = '@transition(P.Start,P.Done,void)';
const invariant = '@invariant(#{implies: #[#{inState:"App.P.Done"},#{path:"arg.a"}]})';

test('нарушение инварианта входного значения отбрасывает пробу, но не обвиняет операцию', async t => {
  const result = await check(t, `model Box { ${field} ok:boolean; }
${go} op nested(box:Box):void;
${go} op direct(${field} flag:boolean):void;`);
  assert.equal(result.ok, true, JSON.stringify(result.diagnostics));
  assert.deepEqual(result.reachability.rejected, { INVARIANT_FAILED: 2 });
  assert.equal(result.counterexamples.total, 0);
  const control = await check(t, `${go}
@invariant(#{path:"arg.a"}) op run(a:boolean):void;`);
  assert.equal(control.ok, false);
  assert.equal(control.counterexamples.results[0].rule, 'App.run@invariant:main.tsp:4:1');
  assert.deepEqual(control.counterexamples.results[0].steps[0].arguments, { a: false });
});

test('описание эффектов не отменяет проверку инварианта, составной вызов требует сценария', async t => {
  const declarations = ['', '@reads("ledger")', '@idempotent', '@writes("log", #{path:"arg.a"})'];
  const result = await check(t, declarations.map((extra, i) =>
    `${extra} ${go}\n${invariant} op run${i}(a:boolean):void;`).join('\n') + `
enum Site { child }
op child():void;
@call(Site.child, child) ${go}
${invariant} op composite(a:boolean):void;`);
  assert.equal(result.ok, false);
  assert.deepEqual(result.counterexamples.results.map(({ code, rule, source, steps }) =>
    [code, rule, source.line, steps[0].arguments]), declarations.map((_, i) =>
    ['exploration.invariant', `App.run${i}@invariant:main.tsp:${4 + i * 2}:1`, 4 + i * 2, { a: false }]));
  assert.equal(result.reachability.rejected.CALL_COUNT, 1);
});

test('условие чтения по событию или результату не ограничивает допустимые вызовы', async t => {
  for (const [guard, type, outcomes] of [
    ['#{eq:#[#{path:"event"},"App.go"]}', 'void', 1],
    ['#{path:"result"}', 'boolean', 2],
  ] as const) {
    const body = `@reads("ledger", ${guard})
@transition(P.Start,P.Done,${type})
${invariant} op go(a:boolean):${type};`;
    const result = await check(t, body);
    assert.equal(result.ok, false);
    assert.equal(result.reachability.attempts, 2 * outcomes);
    assert.deepEqual(result.reachability.rejected, { INVARIANT_FAILED: outcomes });
    assert.equal(result.counterexamples.total, 1);
    const [proof] = result.counterexamples.results;
    assert.equal(proof.code, 'exploration.invariant');
    assert.equal(proof.rule, 'App.go@invariant:main.tsp:5:1');
    assert.deepEqual(proof.steps[0].arguments, { a: false });
    assert.ok(result.diagnostics.some(d => d.code === 'STRONG_COUNTEREXAMPLES'));
    const allowed = await check(t, '@requires(#{path:"arg.a"})\n' + body);
    assert.equal(allowed.ok, true, JSON.stringify(allowed.diagnostics));
    assert.deepEqual(allowed.reachability.rejected, { PRECONDITION_FAILED: outcomes });
    assert.equal(allowed.counterexamples.total, 0);
  }
});

test('при сравнении отказов учитываются только допустимые результаты и нужен хотя бы один', async t => {
  const result = await check(t, `model Box { ${field} ok:boolean; }
model Empty { ${field} ok:false; }
@transition(P.Start,P.Done,Box)
${invariant} op fail(a:boolean):Box;
@transition(P.Start,P.Done,Box) op valid():Box;
@transition(P.Start,P.Done,Empty)
${invariant} op empty(a:boolean):Empty;`);
  assert.equal(result.ok, false);
  assert.equal(result.counterexamples.total, 1);
  const [proof] = result.counterexamples.results;
  assert.equal(proof.code, 'exploration.invariant');
  assert.equal(proof.rule, 'App.fail@invariant:main.tsp:6:1');
  assert.deepEqual(proof.steps[0].arguments, { a: false });
  assert.deepEqual(proof.steps[0].result, { ok: true });
  assert.ok(result.diagnostics.some(d => d.code === 'STRONG_COUNTEREXAMPLES'));
});

test('неизвестный результат с инвариантом оставляет поиск частичным при достигнутой цели', async t => {
  const alt = `${go} op other():void;`;
  const result = await check(t, `${alt}
model Delay { @invariant(#{exists:#{path:"self"}}) d:duration; }
model Data { @invariant(#{exists:#{path:"self"}}) d:bytes; }
@transition(P.Start,P.Done,Delay) op wait():Delay;
@transition(P.Start,P.Done,Data) op load():Data;`);
  assert.equal(result.ok, false);
  assert.equal(result.reachability.unknown, 0);
  assert.equal(result.reachability.rejected.CONDITION_UNKNOWN, 2);
  for (const report of [result.reachability, result.counterexamples]) {
    assert.equal(report.status, 'partial');
    assert.deepEqual(report.limits, ['condition-unknown']);
    assert.deepEqual(report.sampleLimits.map(x => [x.operation, x.path, x.source.line]),
      [['App.wait', 'result', 6], ['App.load', 'result', 7]]);
  }
  assert.ok(result.diagnostics.some(d => d.code === 'STRONG_INCOMPLETE'));
  const control = await check(t, `${alt}
model Delay { d:duration; }
@transition(P.Start,P.Done,Delay) op wait():Delay;`);
  assert.equal(control.ok, true, JSON.stringify(control.diagnostics));
  assert.deepEqual(control.reachability.limits, []);
});
