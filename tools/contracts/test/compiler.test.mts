import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MultiDirectedGraph } from "graphology";
import { compileSpec } from "../src/compiler.mjs";

async function fixture(t: TestContext, source: string, extra: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "spec-contracts-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const files = {"main.tsp": source, ...extra};
  for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text);
  const ir = await compileSpec({root, entries: Object.keys(files)});
  assert.deepEqual((await readdir(root)).sort(), Object.keys(files).sort());
  return ir;
}

const source = `import "@spec-validation/contracts";
using Spec;
namespace Demo;

scalar User extends string;
@protocol(Phase.Idle, User, {terminal: [Phase.End]})
enum Phase { Idle, Ready, End }
enum Tick { begin, finish }
@error
model Fail { message: string; }
model Ticket { @minLength(1) id: User; }
model Child extends Ticket { x?: string; }
model Box<V> { value: V; }
union Response {ok: Ticket, fail: Fail}
interface Agent {
  @transition(Phase.Idle, Phase.Ready, Ticket)
  issue(): Response;
  @transition(Phase.Ready, Phase.End, void)
  use(ticket: Ticket): void | "failed";
}
interface Facade extends Agent {}
alias Runner = run;
@@call(Runner, Tick.begin, Agent.issue);
@@call(Runner, Tick.finish, Agent.use, {after: Tick.begin, on: Ticket, count: 1, when: {eq: [{path:"arg.n"}, 1]}});
@@flow(Runner, Tick.begin, Ticket, Tick.finish, Agent.use::parameters.ticket);
@requires(#{gt: #[#{path:"arg.n"}, 0]})
op run(n: int32, items?: Box<Child>[]): void;`;

test("обе формы декораторов, смешанные условия, автономный импорт и граф", async t => {
  const {diagnostics, rules, operations, structural: graph, types} = await fixture(t, source);
  assert.deepEqual(diagnostics, []);
  assert.ok(graph instanceof MultiDirectedGraph);
  assert.equal(operations.length, 3);
  assert.equal(rules.length, 7);
  assert.deepEqual(operations.find(op => op.id === "Demo.Agent.use").returns, ["void", '"failed"']);
  assert.deepEqual(rules.find(r => r.kind === "flow").args,
    ["Demo.Tick.begin", "Demo.Ticket", "Demo.Tick.finish", "Demo.Agent.use::parameters.ticket"]);
  assert.deepEqual(rules.find(r => r.kind === "requires").args, [{gt:[{path:"arg.n"},0]}]);
  assert.deepEqual(rules.filter(r => r.kind === "call")[1].args[2],
    {after: "Demo.Tick.begin", on: "Demo.Ticket", count: 1, when: {eq:[{path:"arg.n"},1]}});
  const ticket = types.find(t => t.id === "Demo.Child");
  assert.equal(ticket.base, "Demo.Ticket");
  assert.equal(ticket.properties.find(p => p.name === "id").minLength, 1);
  assert.equal(types.find(t => t.id === "Demo.Box<Demo.Child>[]").element, "Demo.Box<Demo.Child>");
  function linked(a: string, edge: string, b: string) {
    assert.ok(graph.directedEdges(a,b).some(e => graph.getEdgeAttribute(e, "kind") === edge));
  }
  linked("Demo.Facade", "inherits", "Demo.Agent.issue");
  linked("Demo.Agent.issue", "mayReturnError", "Demo.Fail");
  linked("Demo.Child", "extends", "Demo.Ticket");
  linked("Demo.run", "hasParameter", "Demo.run::parameters.n");
  linked("Demo.Box<Demo.Child>", "specializes", "Demo.Box<V>");
  assert.doesNotThrow(() => JSON.stringify(graph.export()));
});

test("конкретные специализации разделены, унаследованные методы и декораторы не повторяются", async t => {
  const ir = await fixture(t, `import "@spec-validation/contracts";
using Spec;
namespace Demo;
interface Box<T> { @requires(true) get(x:T): T; }
interface Words extends Box<string> {}
interface Counts extends Box<int32> {}
interface Combined extends Words {}
interface Single { add(n: int32): string; }
interface Copy extends Single {}
enum Tick {source,target}
@call(Tick.source, Copy.add)
@call(Tick.target, Combined.get)
@flow(Tick.source, string, Tick.target, Combined.get::parameters.x)
op main(): void;`);
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.operations.length, 4);
  assert.equal(ir.operationAliases["Demo.Combined.get"], "Demo.Words.get");
  assert.equal(ir.rules.find(r => r.kind === "flow").args[3], "Demo.Words.get::parameters.x");
  assert.equal(ir.rules.filter(r => r.kind === "requires").length, 2);
  assert.deepEqual(ir.operations.find(o => o.id === "Demo.Counts.get").returns, ["int32"]);
  assert.deepEqual(ir.operations.find(o => o.id === "Demo.Words.get").returns, ["string"]);
});

test("несколько точек входа, цикл между моделями и ссылка шаблона на метод", async t => {
  const ir = await fixture(t, `import "./api.tsp";
    namespace Menu;
    model Link<Method extends TypeSpec.Reflection.Operation> { args: Method::parameters; }
    alias Fetch = Link<all>;
  `, {"api.tsp": "namespace Menu; model Item { next?: Item; } op all(): Item[];"});
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.operations.length, 1);
  assert.ok(ir.structural.hasDirectedEdge("Menu.Link<Menu.all>", "Menu.all"));
  assert.equal(ir.types.find(t => t.id === "Menu.Item").properties[0].optional, true);
});

test("ошибки компилятора с координатами не возвращают неполный граф", async t => {
  const ir = await fixture(t, 'import "@spec-validation/contracts";\n@Spec.call("bad", bad) op bad(): void;');
  assert.equal(ir.diagnostics[0].code, "invalid-argument");
  assert.deepEqual(ir.diagnostics[0].source, {file:"main.tsp",line:2,column:12});
  assert.equal(ir.structural.order, 0);
});

test("необязательный ключ внутри параметров правила не теряется молча", async t => {
  const ir = await fixture(t, 'import "@spec-validation/contracts"; enum S { a } op go(): void; @Spec.call(S.a, go, {after?: S.a}) op bad(): void;');
  assert.equal(ir.diagnostics[0].code, "contract-argument");
});

test("словарь дополнительных декораторов компилируется и передаёт их аргументы отдельно", async t => {
  const resources = "reads writes creates consumes invalidates acquires releases exclusive atomic emits handles trigger authorizedBy".split(" ");
  const operations = ["forbids","finally","compensates","waitsFor"];
  const flags = ["async","idempotent","cancellable"];
  const ir = await fixture(t, `import "@spec-validation/contracts";
    using Spec;
    enum Step { a,b }
    model Item {}
    op out(): Item;
    op next(x: Item): void;
    op map(x: Item): Item;
    ${resources.map(n => "@" + n + "(Item, true)").join(" ")}
    ${operations.map(n => "@" + n + "(out, false)").join(" ")}
    ${flags.map(n => "@\`" + n + "\`").join(" ")}
    @requires(true) @ensures(true) @invariant(true)
    @timeout(300) @scheduled(400) @retry(2) @delivers(Item, 1)
    @parallel(Step.a, Step.b) @join(Step.a, Step.b)
    @derive(Step.a, Item, Step.b, next::parameters.x, map)
    op run(): void;
  `);
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.rules.length, resources.length + operations.length + flags.length + 10);
  assert.deepEqual(ir.rules.find(r => r.kind === "reads").args, ["Item", true]);
  assert.deepEqual(ir.rules.find(r => r.kind === "delivers").args, ["Item", 1]);
  assert.deepEqual(ir.rules.find(r => r.kind === "derive").args, ["Step.a", "Item", "Step.b", "next::parameters.x", "map"]);
});

test("модели параметров специализаций сохраняют конкретную сигнатуру", async t => {
  const ir = await fixture(t, `namespace Demo;
interface Box<T> { get(x:T): T; } interface Words extends Box<string> {} interface Counts extends Box<int32> {} model Call<Op extends TypeSpec.Reflection.Operation> { args:Op::parameters; } alias Reg = Call<Counts.get>; alias Reg2=Call<Words.get>;`);
  assert.deepEqual(ir.diagnostics, []);
  for (const [iface, value] of [["Demo.Counts","int32"],["Demo.Words","string"]]) {
    const registry = ir.types.find(t => t.id === "Demo.Call<" + iface + ".get>");
    const params = ir.types.find(t => t.id === registry.properties[0].type);
    assert.equal(params.id, iface + ".get::parameters");
    assert.equal(params.properties[0].type, value);
  }
});

test("структурный граф связывает поля и псевдонимы с параметрами импортированной специализации", async t => {
  const ir = await fixture(t, `import "./format.tsp";
    namespace Dispatch;
    alias SendArgs = Transport.Writer.send::parameters;
    alias SendParams = SendArgs;
    model Send { args:SendParams; }
    model Store { args:Transport.Writer.store::parameters; }
  `, {"format.tsp": `namespace Transport;
    model StoreInput { id:string; }
    model SendInput { body:string; }
    op Write<T>(payload:T, channel?:string):void;
    interface Writer { store is Write<StoreInput>; send is Write<SendInput>; }
  `});
  assert.deepEqual(ir.diagnostics, []);
  const graph = ir.structural;
  for (const [row, method, input] of [["Store", "store", "StoreInput"], ["Send", "send", "SendInput"]]) {
    const params = "Transport.Writer." + method + "::parameters";
    const payload = "Transport." + input;
    const property = "Dispatch." + row + ".args";
    assert.equal(graph.getNodeAttribute(property, "type"), params);
    assert.ok(graph.hasDirectedEdge(JSON.stringify([property, "hasType", params])));
    assert.ok(graph.hasDirectedEdge(JSON.stringify([params + ".payload", "hasType", payload])));
    assert.deepEqual(ir.types.find(t => t.id === params)?.properties?.map(p => [p.name, p.type, p.optional]),
      [["payload", payload, false], ["channel", "string", true]]);
  }
  for (const name of ["SendArgs", "SendParams"]) {
    const alias = graph.findNode((_, a) => a.kind === "Alias" && a.name === name);
    assert.ok(alias && graph.hasDirectedEdge(JSON.stringify([alias, "references", "Transport.Writer.send::parameters"])));
  }
});

test("отдельный псевдоним модели параметров сохраняет узел параметра операции", async t => {
  const ir = await fixture(t, `namespace Dispatch;
    op Write<T>(payload:T):void;
    interface Format { send is Write<string>; }
    alias Args = Format.send::parameters;
  `);
  assert.deepEqual(ir.diagnostics, []);
  const { structural: graph } = ir;
  const operation = "Dispatch.Format.send", params = operation + "::parameters", payload = params + ".payload";
  assert.equal(graph.getNodeAttribute(payload, "kind"), "Parameter");
  assert.ok(graph.hasDirectedEdge(JSON.stringify([operation, "hasParameter", payload])));
  assert.ok(graph.hasDirectedEdge(JSON.stringify([params, "hasProperty", payload])));
  assert.ok(graph.hasDirectedEdge(JSON.stringify([payload, "hasType", "string"])));
  const alias = graph.findNode((_, a) => a.kind === "Alias" && a.name === "Args");
  assert.ok(alias && graph.hasDirectedEdge(JSON.stringify([alias, "references", params])));
});

test("ссылка parameter в шаге forEach принадлежит конкретной специализации", async t => {
  const src = `import "@spec-validation/contracts";
    using Spec; namespace Picking;
    interface Processor<T> { print(item:T):void; }
    interface Printer extends Processor<string> {}
    interface Public extends Printer {}
    enum Step { print }
    @call(Step.print, Public.print, {forEach: "arg.items", parameter: Public.print::parameters.item})
    op run(items:string[]):void;`;
  const ir = await fixture(t, src);
  assert.deepEqual(ir.diagnostics, []);
  assert.equal(ir.rules[0].args[2].parameter, "Picking.Printer.print::parameters.item");
  const invalid = await fixture(t, src.replace("Public.print::parameters.item", '"Printer.print::parameters.item"'));
  assert.equal(invalid.diagnostics[0].code, "contract-argument");
});

test("длинная циклическая цепочка либо компилируется полностью, либо возвращает диагностику глубины", async t => {
  const cycle = Array.from({length:500}, (_, i) =>
    "model R" + i + " {next?: R" + ((i + 1) % 500) + ";}").join("\n");
  const ir = await fixture(t, cycle);
  if (!ir.diagnostics.length) assert.equal(ir.types.length, 500);
  else {
    assert.equal(ir.diagnostics[0].code, "TYPESPEC_DEPTH");
    assert.equal(ir.structural.order, 0);
  }
});

test("у анонимных форм с разными ограничениями отдельные узлы, именной псевдоним сохраняется", async t => {
  const ir = await fixture(t, `namespace Forms;
    alias Data = {id:string};
    op first(input:{id:string}): Data;
    op second(input:{id?:string}): Data;
    op third(input:{@minLength(5) id:string}[]): Data;
  `);
  assert.deepEqual(ir.diagnostics, []);
  const fields = ir.operations.map(o => {
    assert.deepEqual(o.returns, ["Forms.Data"]);
    const id = o.parameters[0].type.replace(/\[\]$/, "");
    return ir.types.find(t => t.id === id).properties[0];
  });
  assert.equal(fields[0].optional, false);
  assert.equal(fields[1].optional, true);
  assert.equal(fields[2].minLength, 5);
});

test("обёртки и специализации анонимных форм сохраняют разные сигнатуры", async t => {
  const ir = await fixture(t, `namespace Forms;
    interface Get<T> { get(x:{k:T}):T; }
    interface Text extends Get<string> {}
    interface Number extends Get<int32> {}
    alias Alias<T> = {field:T};
    model Wrap<T> {arg:T;}
    op x(a:{id:string}|null, b:Wrap<{id:string}>, c:Alias<string>):void;
    op y(a:{id?:string}|null, b:Wrap<{id?:string}>, c:Alias<int32>):void;
  `);
  assert.deepEqual(ir.diagnostics, []);
  const args = (n: string) => ir.operations.find(o => o.id === "Forms." + n).parameters.map(p => p.type);
  const fields = (id: string) => ir.types.find(t => t.id === id).properties;
  for (const [i,name] of args("x").entries()) assert.notEqual(name,args("y")[i]);
  assert.equal(fields(args("Text.get")[0])[0].type, "string");
  assert.equal(fields(args("Number.get")[0])[0].type, "int32");
});

test("массив объединений и объединение с массивом различаются в любом порядке", async t => {
  for (const signature of ["a:(string|int32)[], b:string|int32[]", "b:string|int32[], a:(string|int32)[]"]) {
    const ir = await fixture(t, "op save(" + signature + "):void;");
    assert.deepEqual(ir.diagnostics, []);
    const typeOf = (key: string) => ir.types.find(t => t.id ===
      ir.operations[0].parameters.find(p => p.name === key).type);
    assert.equal(typeOf("a").kind, "Array");
    assert.equal(typeOf("a").element, "string | int32");
    assert.equal(typeOf("b").kind, "Union");
    assert.deepEqual(typeOf("b").variants, ["string","int32[]"]);
  }
});

test("именованные шаблоны объединений различают анонимные типы аргументов", async t => {
  const ir = await fixture(t, `namespace Forms;
    union Maybe<T> { result:T, empty:null }
    op first(x:Maybe<{id?:string}>):void;
    op second(x:Maybe<{id:string}>):void;
  `);
  assert.deepEqual(ir.diagnostics, []);
  const type = (id: string) => ir.types.find(t => t.id === id);
  const fields = ir.operations.map(op => type(type(op.parameters[0].type).variants[0]).properties[0]);
  assert.equal(fields[0].optional, true);
  assert.equal(fields[1].optional, false);
});
