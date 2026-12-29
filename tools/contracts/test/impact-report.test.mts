import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";

const cli = fileURLToPath(new URL("../src/cli.mjs", import.meta.url));

async function project(t: TestContext, body: string) {
  const root = await mkdtemp(join(tmpdir(), "contracts-report-"));
  t.after(() => rm(root,{recursive:true,force:true}));
  await writeFile(join(root,"main.tsp"), body);
  return root;
}

function report(root: string, status: number, ...options: string[]) {
  const run = spawnSync(process.execPath, [cli, "--root", root, ...options],
    {encoding:"utf8", timeout:30000});
  assert.equal(run.status, status, run.stderr || run.stdout.slice(0,1000));
  return run.stdout;
}

test("текстовый impact отличает число проверенных целей и способ представления", async t => {
  const fields = Array.from({length:600}, (_,i) => "tag"+i+":string;");
  const ops = Array.from({length:100}, (_,i) => "op run"+i+"(item:Box):void;");
  const root = await project(t, "model Box {"+fields.join("\n")+"}\n"+ops.join("\n"));
  const text = report(root, 0, "--stage", "impact");
  assert.match(text, /обработано целей 801\/801, формат compact/);
  assert.match(text, /Box.tag0 → прямых операций 100/);
  assert.match(text, /Ещё строк 781/);
  assert.match(text, /--target/);
  assert.ok(text.length < 4000);
  const target = report(root, 1, "--stage", "impact", "--target", "Box.tag4", "--target", "Missing");
  assert.match(target, /обработано целей 1\/2, формат detailed/);
  assert.match(target, /Box.tag4 → run0, run1.*ещё 90/);
  const absent = report(root, 1, "--stage", "impact", "--target", "Missing");
  assert.match(absent, /обработано целей 0\/1/);
});

test("ограничения генератора и анализа границ показаны отдельно и без повторов", async t => {
  const root = await project(t, `
    import "@spec-validation/contracts";
    using Spec;
    namespace App;
    @protocol(P.Idle, int32, {terminal:[P.First,P.Second]}) enum P {Idle,First,Second}
    @transition(P.Idle,P.First,void) op code(@pattern("^(?=AB)AB$") id:string):void;
    @transition(P.Idle,P.Second,void) op big(@minLength(1000000000) large:string):void;
  `);
  for (const stage of ["boundaries", "reachability", "counterexamples", "strong"]) {
    const text = report(root, stage === "strong" ? 1 : 0, "--stage", stage);
    assert.match(text, /Ограничения анализа границ \(1\)/);
    assert.match(text, /App.code arg.id — unsupported-pattern/);
    if (stage === "boundaries") {
      assert.doesNotMatch(text, /Ограничения подбора значений/);
      continue;
    }
    assert.match(text, /Ограничения подбора значений \(2\)/);
    assert.equal(text.match(/App.code arg.id — no-values, unsupported-pattern/g)?.length, 1);
    assert.equal(text.match(/App.big arg.large — value-size, string-size, размер 1000000000/g)?.length, 1);
    if (stage !== "counterexamples") assert.match(text, /unknown.*App.P.First.*App.P.Second/);
  }
  const approval = fileURLToPath(new URL("../examples/approval/", import.meta.url));
  assert.doesNotMatch(report(approval, 0, "--strong", "--skip=require-formalization"), /Ограничения анализа|Ограничения подбора|unknown/);
});

test("неопределённое условие показывает путь до причины", async t => {
  const root = await project(t, `
    import "@spec-validation/contracts";
    using Spec;
    namespace App;
    @protocol(P.Idle, int32, {terminal:[P.Done]}) enum P {Idle,Done}
    @requires(#{exists:#{path:"time"}})
    @transition(P.Idle,P.Done,void) op tick():void;
    @transition(P.Idle,P.Done,void) op skip():void;
  `);
  const text = report(root, 1, "--strong");
  assert.match(text, /App.tick time — condition-unknown, CONDITION_UNKNOWN/);
  assert.match(text, /подтверждено 2\/2/);
  assert.doesNotMatch(text, /undefined/);
});
