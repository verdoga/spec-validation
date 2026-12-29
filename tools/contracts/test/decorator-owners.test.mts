import type { Spec } from '../src/index.mjs';
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeSpec, compileSpec, parseFeature, runValidation, simulate } from "../src/index.mjs";

async function project(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), "spec-owners-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "main.tsp"), 'import "@spec-validation/contracts"; using Spec; namespace App;\n' + source);
  return root;
}

async function fixture(t: TestContext, source: string, errors: string[] = []) {
  const root = await project(t, source);
  const ir = await compileSpec({ root, entries: ["main.tsp"] });
  assert.deepEqual(ir.diagnostics, []);
  const { diagnostics } = analyzeSpec(ir);
  assert.deepEqual(diagnostics.map(d => d.code), errors, JSON.stringify(diagnostics));
  return ir;
}

function run(ir: Spec, steps: string, code?: string, owner?: string) {
  const input = parseFeature("Feature: Owners\nScenario: Check\n" + steps);
  assert.deepEqual(input.diagnostics, []);
  const { diagnostics, scenario } = simulate(ir, input.scenarios[0]);
  assert.deepEqual(diagnostics.map(d => d.code), code ? [code] : [], JSON.stringify(diagnostics));
  if (owner) assert.equal(ir.rules.find(r => r.id === diagnostics[0].rule)?.owner, owner);
  if (!code) assert.equal(scenario.status, "passed");
}

const owners = (ir: Spec, kind: string) => ir.rules.filter(r => r.kind === kind).map(r => r.owner).sort();

test("выбор полей сохраняет проверки только на доступных полях каждой итоговой модели", async t => {
  const ir = await fixture(t, `
    model Card {
      @invariant(#{ne: #[#{path:"self"}, ""]}) title: string;
      @invariant(#{gt: #[#{path:"self"}, 0]}) rank: int32;
    }
    model Header { ...PickProperties<Card, "title">; }
    model Label { ...OmitProperties<Card, "rank">; }
    model Score is PickProperties<Card, "rank">;
    model Short extends Header {}
    op check(a:Header, b:Label, c:Score, d:Short):void;`);
  assert.deepEqual(owners(ir, "invariant"), [
    "App.Card.rank", "App.Card.title", "App.Header.title", "App.Label.title", "App.Score.rank",
  ]);
  const good = 'When I call App.check(a={"title":"a"},b={"title":"b"},c={"rank":1},d={"title":"d"}) as x\nThen x is void';
  run(ir, good);
  for (const [part, value, owner] of [
    ['"a"', '""', "Header.title"], ['"b"', '""', "Label.title"],
    ["1", "0", "Score.rank"], ['"d"', '""', "Header.title"],
  ]) run(ir, good.replace(part, value), "INVARIANT_FAILED", "App." + owner);
});

test("выборка в сигнатуре сохраняет собственное правило, удалённое поле можно объявить заново", async t => {
  const ir = await fixture(t, `
    model Row { @invariant(#{gt: #[#{path:"self"}, 0]}) size:int32; note:string; }
    model Other { ...OmitProperties<Row, "size">; size:string; }
    alias Small = PickProperties<Row, "size">;
    op check(a:Other, b:Small):void;`);
  const id = ir.operations[0].parameters[1].type + ".size";
  assert.deepEqual(owners(ir, "invariant"), ["App.Row.size", id]);
  const good = 'When I call App.check(a={"note":"n","size":"s"},b={"size":1}) as x\nThen x is void';
  run(ir, good);
  run(ir, good.replace("1", "0"), "INVARIANT_FAILED", id);
});

test("выбор нескольких полей через вложенный псевдоним сохраняет инвариант внешней модели", async t => {
  const source = `
    model Source<T> { id:string[]; entry:T; }
    alias Info<R extends Source<string>> = PickProperties<R, "id" | "entry">;
    alias Structured<T extends Source<string>> = { tag:Info<T> };
    @invariant(#{gt: #[#{count: #{path:"self.data.tag.id"}}, 0]})
    model Outer<T> { data:T; }
    op submit(x:Outer<Structured<Source<string>>>):void;`;
  const ir = await fixture(t, source);
  const owner = ir.operations[0].parameters[0].type;
  const good = 'When I call App.submit(x={"data":{"tag":{"entry":"x","id":["ok"]}}}) as x\nThen x is void';
  run(ir, good);
  run(ir, good.replace('["ok"]', "[]"), "INVARIANT_FAILED", owner);
  assert.deepEqual(owners(ir, "invariant"), [owner]);
  await fixture(t, source.replace("self.data.tag.id", "self.data.tag.missing"), ["condition.path"]);
});

test("анонимные аргументы псевдонима сохраняют правило без промежуточной копии владельца", async t => {
  const source = `
    model Known {}
    @invariant(#{gt: #[#{path:"self.data.rev"}, 0]})
    model Wrapper<T> { data:T; }
    model Other<F,O> { key:F; item:O; }
    model A { rev:int32; }
    model B { reason?:string; conflict?:string; }
    alias Simple<F extends Known = Known> = Other<F,Wrapper<{rev:int32;}>>;
    alias Pick<F extends Known = Known> = Other<F,Wrapper<A & PickProperties<B, "reason" | "conflict">>>;
    alias Pair<F extends Known = Known> = Other<F,Wrapper<A & B>>;
    alias Empty<F extends Known = Known> = Other<F,Wrapper<A & {}>>;
    op simple(x:Simple):void;
    op picked(x:Pick):void;
    op pair(x:Pair):void;
    op empty(x:Empty):void;`;
  const ir = await fixture(t, source);
  const ids = [];
  for (const op of ir.operations) {
    const outer = ir.types.find(t => t.id === op.parameters[0].type);
    const owner = outer.properties.find(p => p.name === "item").type;
    ids.push(owner);
    assert.match(owner, /^App\.Wrapper<anonymous:main\.tsp:\d+:\d+<App\.Known>>$/);
    const good = "When I call " + op.id + '(x={"key":{},"item":{"data":{"rev":1}}}) as x\nThen x is void';
    run(ir, good);
    run(ir, good.replace("1", "0"), "INVARIANT_FAILED", owner);
  }
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(owners(ir, "invariant"), ids.sort());
  assert.deepEqual(ir.types.filter(t => t.id.startsWith("App.Wrapper<") && !t.template).map(t => t.id).sort(), ids);
  await fixture(t, source.replace("self.data.rev", "self.data.missing"), ids.map(() => "condition.path"));
});

test("отдельные владельцы для подстановок одного выражения и двух прямых анонимных типов", async t => {
  const ir = await fixture(t, `
    @invariant(#{gt: #[#{path:"self.data.rev"}, 0]})
    model Wrapper<T> { data:T; }
    model Pair<F,O> { field:F; item:O; }
    alias Row<F> = Pair<F,Wrapper<{rev:int32; field:F}>>;
    op save(a:Row<string>, b:Row<int32>, c:Wrapper<{rev:int32}>, d:Wrapper<{rev:int32}>):void;`);
  const ids = ir.operations[0].parameters.map(p => {
    const arg = ir.types.find(t => t.id === p.type);
    return arg.properties.find(p => p.name === "item")?.type ?? arg.id;
  });
  assert.equal(new Set(ids).size, 4);
  assert.deepEqual(owners(ir, "invariant"), [...ids].sort());
  const good = 'When I call App.save(a={"field":"a","item":{"data":{"rev":1,"field":"a"}}},' +
    'b={"field":0,"item":{"data":{"rev":2,"field":0}}},c={"data":{"rev":3}},d={"data":{"rev":4}}) as x\nThen x is void';
  run(ir, good);
  for (const [i, owner] of ids.entries()) {
    run(ir, good.replace('"rev":' + (i + 1), '"rev":0'), "INVARIANT_FAILED", owner);
  }
});

test("в кортеже сохраняются правила обёртки и конкретного операнда пересечения", async t => {
  const ir = await fixture(t, `
    model Known {}
    @invariant(#{gt: #[#{path:"self.rev"}, 0]}) model Revision<T> { rev:T; }
    @invariant(#{lt: #[#{path:"self.data.0.rev"}, 10]}) model Wrapper<T> { data:T; }
    model Other<F,O> { key:F; item:O; }
    alias Foo<F extends Known = Known> = Other<F,Wrapper<[Revision<int32> & {}]>>;
    model Pending<T> { item:Wrapper<[Revision<T> & {}]>; }
    op save(x:Foo):void;`);
  const outer = ir.types.find(t => t.id === ir.operations[0].parameters[0].type);
  const wrapper = outer.properties.find(p => p.name === "item").type;
  assert.deepEqual(owners(ir, "invariant"), ["App.Revision<int32>", wrapper]);
  const good = 'When I call App.save(x={"key":{},"item":{"data":[{"rev":1}]}}) as x\nThen x is void';
  run(ir, good);
  run(ir, good.replace("1", "0"), "INVARIANT_FAILED", "App.Revision<int32>");
  run(ir, good.replace("1", "10"), "INVARIANT_FAILED", wrapper);
});

test("вложенные псевдонимы, открытые модели и снимок дают только конкретные правила и исключения", async t => {
  const source = `
    @formalizationException("Внешний формат")
    @invariant(#{exists: #{path:"self.data.item"}})
    model Batch<T> { @invariant(#{ne: #[#{path:"self.item"}, ""]}) data:T; }
    model Part<T> { item:T; }
    alias Wrap<T> = Batch<Part<T>>;
    alias More<T> = Wrap<T>;
    alias Text = More<string>;
    model Open<T> { inner:Batch<Part<T>>; }
    op send<T>(x:Batch<Part<T>>):void;
    @snapshot(More<"fixed">) op save(a:Text):void;`;
  const ir = await fixture(t, source);
  const types = ['App.Batch<App.Part<"fixed">>', "App.Batch<App.Part<string>>"];
  assert.deepEqual(owners(ir, "invariant"), types.flatMap(id => [id, id + ".data"]));
  assert.deepEqual(ir.formalizationExceptions.map(x => x.owner).sort(), types);
  const good = `Given snapshot before x = {"data":{"item":"fixed"}}
    When I call App.save(a={"data":{"item":"ok"}}) as x
    Then snapshot after x = {"data":{"item":"fixed"}}`;
  run(ir, good);
  run(ir, good.replace("ok", ""), "INVARIANT_FAILED", types[1] + ".data");
  await fixture(t, source.replace("self.data.item", "self.data.absent"), ["condition.path", "condition.path"]);
});

test("конкретные типы внутри открытых объявлений не теряют проверку", async t => {
  const source = `
    @invariant(#{exists: #{path:"self.value"}}) model Box<T> { value:T; }
    model Cell<T> { item:T; }
    model Pending<T> extends Box<string> {
      a:Box<Cell<T>[]>;
      b:Box<Cell<T> | null>;
      c:Box<[Cell<T>]>;
      d:Box<Box<Cell<T>>>;
    }
    op send<T>(fixed:Box<int32>, pending:Box<Cell<T>>):void;`;
  const ir = await fixture(t, source);
  assert.deepEqual(owners(ir, "invariant"), ["App.Box<int32>", "App.Box<string>"]);
  await fixture(t, source.replace("self.value", "self.unknown"), ["condition.path", "condition.path"]);
});

test("пересечение в аргументе шаблона проверяется после подстановки во все операнды", async t => {
  const source = `
    @invariant(#{exists: #{path:"self.data.item.id"}})
    model Outer<T> { data:T; }
    model Row<T> { item:T; }
    model Tag { tag:string; }
    model Mark<T> { mark:string; }
    model Fixed { id:string; }
    model Pending<T> {
      direct:Outer<Row<T> & Tag>;
      nested:Outer<Row<Fixed> & (Tag & Mark<T>)>;
    }`;
  assert.deepEqual(owners(await fixture(t, source), "invariant"), []);
  const closed = source + "op save(x:Pending<Fixed>):void;";
  const ir = await fixture(t, closed);
  const fields = ir.types.find(t => t.id === "App.Pending<App.Fixed>").properties;
  assert.deepEqual(owners(ir, "invariant"), fields.map(p => p.type).sort());
  await fixture(t, closed.replace("self.data.item.id", "self.data.item.unknown"),
    ["condition.path", "condition.path"]);
});

test("у запретов и инвариантов параметров есть владельцы в каждой копии шаблонной операции", async t => {
  const source = `
    enum Step { notify }
    op notify():void;
    @formalizationException("Отдельная проверка")
    @forbids(notify)
    op put<T>(@invariant(#{not: #{isNull: #{path:"self"}}}) value:T):void;
    op text is put<string | null>;
    op count is put<int32 | null>;
    op duplicate is text;`;
  const ir = await fixture(t, source);
  const ids = ["App.count", "App.duplicate", "App.text"];
  assert.deepEqual(owners(ir, "forbids"), ids);
  assert.deepEqual(owners(ir, "invariant"), ids.map(id => id + "::parameters.value"));
  assert.deepEqual(ir.formalizationExceptions.map(x => x.owner).sort(), ids);
  for (const id of ids) {
    const good = "When I call " + id + "(value=" + (id === "App.count" ? "1" : '"ok"') + ") as x\nThen x is void";
    run(ir, good);
    run(ir, good.replace(/value=[^)]+/, "value=null"), "INVARIANT_FAILED", id + "::parameters.value");
  }
  await fixture(t, source + "@@call(count, Step.notify, notify);", ["call.forbidden"]);
});

test("частичная подстановка интерфейса оставляет шаблон метода вне расчёта полноты", async t => {
  const rule = '@requires(#{ne: #[#{path:"arg.f"}, ""]})';
  const source = `
    interface Base<F> { ${rule} save<T>(f:F, x:T):void; }
    interface First extends Base<string> {}
    op put is First.save<int32>;`;
  const check = async (text: string) => runValidation({ root: await project(t, text), stage: "formalization",
    requireFormalization: true, graphs: true });
  const result = await check(source);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.ok, true);
  assert.equal(result.formalization.operations.declared, 1);
  assert.equal(result.formalization.operations.percent, 100);
  assert.deepEqual(result.formalization.operations.evidence.map(r => r.id), ["App.put"]);
  const { nodes, edges } = result.graphs.structural;
  const template = "App.Base<F>.save<T>";
  assert.equal(nodes.find(n => n.key === template)?.attributes.kind, "OperationTemplate");
  assert.deepEqual(edges.filter(e => e.source === "App.put" && e.attributes.kind === "specializes")
    .map(e => e.target), [template]);
  assert.ok(edges.some(e => e.source === "App.First" && e.attributes.kind === "inherits" && e.target === template));
  assert.ok(!nodes.some(n => n.key === "App.save<T>" || n.key === "App.First.save<T>"));
  const missing = await check(source.replace(rule, ""));
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.diagnostics.map(d => [d.code, d.operation]), [["formalization.missing", "App.put"]]);
});

test("собственные параметры метода не меняют привязку конкретных методов того же интерфейса", async t => {
  const ir = await fixture(t, `
    interface First extends Base<string> {}
    interface Base<F> {
      @requires(#{ne: #[#{path:"arg.f"}, ""]}) save<T>(f:F, x:T):void;
      @requires(#{ne: #[#{path:"arg.f"}, ""]}) read(f:F):void;
    }
    interface Child extends First {}
    op put is Child.save<int32>;
    op get is Child.read;`);
  assert.deepEqual(ir.operations.map(op => op.id).sort(), ["App.First.read", "App.get", "App.put"]);
  assert.equal(ir.operationAliases["App.Child.read"], "App.First.read");
  assert.ok(ir.structural.hasDirectedEdge("App.get", "App.First.read"));
  assert.ok(ir.structural.hasDirectedEdge("App.put", "App.Base<F>.save<T>"));
  const good = 'When I call App.put(f="x",x=1) as p\nThen p is void';
  run(ir, good);
  run(ir, good.replace('"x"', '""'), "PRECONDITION_FAILED", "App.put");
});

test("унаследованный inputFlow связывает родителя каждой копии и сохраняет адрес шага", async t => {
  const ir = await fixture(t, `
    enum Site { send }
    op receiver(id:string):void;
    op child is receiver;
    @call(Site.send, child)
    @inputFlow(base::parameters.id, Site.send, child::parameters.id)
    op base(id:string):void;
    op copy is base;
    op nextCopy is copy;`);
  assert.deepEqual(owners(ir, "inputFlow"), ["App.base", "App.copy", "App.nextCopy"]);
  for (const { owner, args } of ir.rules.filter(r => r.kind === "inputFlow")) {
    assert.deepEqual(args, [owner + "::parameters.id", "App.Site.send", "App.child::parameters.id"]);
    const good = `When I call ${owner}(id="x") as p
      And I call App.child(id=$p::arg.id) as c at p.App.Site.send
      Then c is void
      And p is void`;
    run(ir, good);
    run(ir, good.replace("$p::arg.id", '"x"'), "FLOW_ORIGIN", owner);
  }
});

test("для @@inputFlow важен источник правила, а не одинаковое имя параметра у копий", async t => {
  const source = `
    enum Site { send }
    op action<T>(id:T):void;
    op child is action<string>;
    op parent is action<string>;
    alias Params = parent::parameters;
    alias Source = Params.id;
    alias Again = Source;
    @@call(parent, Site.send, child);
    @@inputFlow(parent, Again, Site.send, child::parameters.id);
    op copy is parent;`;
  const ir = await fixture(t, source);
  assert.deepEqual(ir.rules.find(r => r.owner === "App.copy" && r.kind === "inputFlow").args,
    ["App.copy::parameters.id", "App.Site.send", "App.child::parameters.id"]);
  for (const invalid of [
    source.replace("Params = parent", "Params = child"),
    source.replace("Site.send, child::", "Site.send, parent::"),
  ]) await fixture(t, invalid, ["flow.parameter", "flow.parameter"]);
});
