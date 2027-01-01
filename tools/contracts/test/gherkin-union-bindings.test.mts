import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { analyzeDataFlow, analyzeSpec, compileSpec, parseFeature, simulate, type Spec } from '../src/index.mjs';
import { typeIndex } from '../src/trace-types.mjs';

async function compile(t: TestContext, source: string) {
  const root = await mkdtemp(join(tmpdir(), 'spec-template-union-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'main.tsp'), 'import "@spec-validation/contracts"; using Spec; namespace Workshop;\n' + source);
  const ir = await compileSpec({ root, entries: ['main.tsp'] });
  assert.deepEqual(ir.diagnostics, []);
  assert.deepEqual(analyzeSpec(ir).diagnostics, []);
  return ir;
}

function replay(ir: Spec, steps: string, code?: string) {
  const parsed = parseFeature('Feature: Work orders\nScenario: Routing\n' + steps, 'routing.feature');
  assert.deepEqual(parsed.diagnostics, []);
  const result = simulate(ir, parsed.scenarios[0]);
  assert.deepEqual(result.diagnostics.map(d => d.code), code ? [code] : [], steps + '\n' + JSON.stringify(result.diagnostics));
  assert.equal(result.scenario.status, code ? 'invalid' : 'passed');
  return result;
}

test('дискриминатор вложенного аргумента сохраняет происхождение и доказательство stateFlow', async t => {
  const ir = await compile(t, `
    scalar Register extends string;
    model Reading { value: string; }
    model Shelf { pending?: Reading; }
    @invariant(#{ne: #[#{path: "self.name"}, "locked"]})
    model DrawDetails { name: string; }
    model Draw { mode: "draw"; details: DrawDetails; }
    model Pause { mode: "pause"; details: { duration: int32 }; }
    union Choice { Draw, Pause }
    model Request { saved: Reading; queue: Choice[]; }
    @snapshot(Shelf, Register)
    @stateFlow(#{mode: "store", state: "new.data.pending", value: "result", key: #["arg.register"]})
    op scan(register: Register): Reading;
    @snapshot(Shelf, Register)
    @stateFlow(#{mode: "close", state: "old.data.pending", value: "arg.input.saved", key: #["arg.register"]})
    op schedule(register: Register, input: Request): void;
  `);
  const index = typeIndex(ir);
  assert.equal(index.targetTypes('Workshop.Request', 'queue.0.details.name'), undefined);
  assert.deepEqual(index.targetTypes('Workshop.Request', 'saved'), ['Workshop.Reading']);
  const reading = '{"value":"bay"}';
  const pending = '{"pending":' + reading + '}';
  const steps = (request: string) => `Given a Workshop.Reading ${reading} as copy
Given a "draw" "draw" as selectedMode
Given a string "draw" as broadMode
Given an int32 9 as number
Given snapshot before scan = {}
When I call Workshop.scan(register="north") as scan
Then scan is Workshop.Reading = ${reading}
And snapshot after scan = ${pending}
Given snapshot before task = ${pending}
When I call Workshop.schedule(register="north", input=${request}) as task
Then task is void
And snapshot after task = {}`;
  const request = '{"saved":$scan,"queue":[{"mode":"draw","details":{"name":$scan.value}}]}';
  const { graph, scenario } = replay(ir, steps(request));
  const edges = graph.export().edges;
  assert.ok(edges.some(e => e.attributes.kind === 'dataFlow' && e.source.endsWith('/scan') && e.target.endsWith('/task') &&
    e.attributes.field === 'value' && e.attributes.targetField === 'queue.0.details.name'));
  assert.ok(edges.some(e => e.attributes.kind === 'stateFlowStore' && e.source.endsWith('/scan') && e.target.endsWith('/scan:new')));
  assert.ok(edges.some(e => e.attributes.kind === 'stateFlowCarry' && e.source.endsWith('/scan:new') && e.target.endsWith('/task:old')));
  const close = edges.find(e => e.attributes.kind === 'stateFlowClose');
  assert.ok(close?.source.endsWith('/task:old') && close.target.endsWith('/task'));
  assert.deepEqual([close.attributes.parameter, close.attributes.reference, close.attributes.targetField], ['input', 'scan', 'saved']);
  const audit = analyzeDataFlow(ir, { graph, scenarios: [scenario] });
  assert.deepEqual(audit.diagnostics, []);
  assert.deepEqual([audit.transfers.linked, audit.transfers.total], [1, 1]);
  const tampered = graph.copy();
  tampered.setEdgeAttribute(close.key!, 'targetField', 'queue.0.details.name');
  const rejected = analyzeDataFlow(ir, { graph: tampered, scenarios: [scenario] });
  assert.deepEqual([rejected.transfers.linked, rejected.transfers.total], [0, 1]);
  assert.ok(rejected.findings.some(d => d.code === 'DATAFLOW_UNDECLARED' && d.targetField === 'saved'));

  const modeLast = '{"saved":$scan,"queue":[{"details":{"name":$scan.value},"mode":$selectedMode}]}';
  replay(ir, steps(modeLast));
  replay(ir, steps(request.replace('"mode":"draw"', '"mode":$selectedMode')));
  replay(ir, steps(modeLast.replace('$selectedMode', '$broadMode')), 'TYPE_MISMATCH');
  for (const value of ['$copy', reading]) replay(ir, steps(request.replace('$scan,', value + ',')), 'STATE_FLOW_ORIGIN');
  replay(ir, steps(request.replace('$scan.value', '$scan.missing')), 'INVALID_REFERENCE');
  replay(ir, steps(request.replace('$scan.value', '$number')), 'TYPE_MISMATCH');
  const wrong = replay(ir, steps(request.replace('"mode":"draw"', '"mode":"pause"')), 'TYPE_MISMATCH');
  assert.match(wrong.diagnostics[0].message, /queue\.0\.details\.name/);
  assert.equal(wrong.diagnostics[0].source?.line, 12);
  replay(ir, steps(request.replace('"name":', '"extra":true,"name":')), 'TYPE_MISMATCH');
  replay(ir, steps(request).replaceAll('"bay"', '"locked"'), 'INVARIANT_FAILED');
});

test('неоднозначное поле не даёт выбрать ветвь по наличию назначения', async t => {
  const ir = await compile(t, `
    enum Channel { local: "local", remote: "remote" }
    model Local { channel: Channel.local; name: string; }
    model Remote { channel: Channel.remote; code: int32; }
    model Alternate { channel: Channel.local; code: int32; }
    model Unconstrained { channel: string; code: int32; }
    model Draft { work: [Local | Remote]; }
    op place(work: [Local | Remote]): void;
    op same(work: [Local | Alternate]): void;
    op broad(work: [Local | Unconstrained]): void;
    enum Sites { supply }
    op supply(): string;
    @call(Sites.supply, supply)
    op draft(): Draft;
  `);
  const steps = (op: string, value: string) => `Given a string "paper" as name
When I call Workshop.${op}(work=[${value}]) as task
Then task is void`;
  const value = '{"channel":"local","name":$name}';
  replay(ir, steps('place', value));
  for (const op of ['same', 'broad']) {
    replay(ir, steps(op, value.replace('$name', '"paper"')));
    replay(ir, steps(op, value), 'TYPE_MISMATCH');
  }
  const tag = '{"$type":"Workshop.Local","channel":"local","name":$name}';
  replay(ir, steps('same', tag));
  replay(ir, steps('same', tag.replace('Workshop.Local', 'Workshop.Alternate')), 'TYPE_MISMATCH');
  replay(ir, steps('place', tag.replace('"channel":"local"', '"channel":"remote"')), 'TYPE_MISMATCH');

  const result = `When I call Workshop.draft() as draft
And I call Workshop.supply() as paper at draft.Workshop.Sites.supply
Then paper is string = "paper"
And draft is Workshop.Draft = {"work":[{"channel":"local","name":$paper}]}`;
  const { graph } = replay(ir, result);
  assert.ok(graph.someEdge((_, attrs, from, to) => attrs.kind === 'dataFlow' &&
    from.endsWith('/paper') && to.endsWith('/draft') && attrs.targetField === 'work.0.name'));
  replay(ir, result.replace('"channel":"local"', '"channel":"remote"'), 'TYPE_MISMATCH');
});

test('числовой член перечисления и числовой литерал сравниваются как в фикстурах', async t => {
  const ir = await compile(t, `
    enum Channel { local: 0, remote: 1 }
    model Local { channel: Channel.local; name: string; }
    model Remote { channel: Channel.remote; code: int32; }
    model LiteralLocal { channel: 0; name: string; }
    op enumerate(work: [Local | Remote]): void;
    op literal(work: [LiteralLocal | Remote]): void;
  `);
  const steps = (op: string, channel: string) => `Given a string "paper" as name
When I call Workshop.${op}(work=[{"channel":${channel},"name":$name}]) as task
Then task is void`;
  replay(ir, steps('enumerate', '-0'));
  replay(ir, steps('enumerate', '0'));
  replay(ir, steps('literal', '0'));
  const rejected = replay(ir, steps('literal', '-0'), 'TYPE_MISMATCH');
  assert.match(rejected.diagnostics[0].message, /Ссылка \$name несовместима с .*\.0\.name$/);
});

test('объединение с null и обычное поле $type сохраняют сужение по дискриминатору', async t => {
  const ir = await compile(t, `
    model Local { mode: "local"; name: string; }
    model TaggedLocal { \`$type\`: string; mode: "local"; name: string; }
    model TaggedRemote { \`$type\`: string; mode: "remote"; code: int32; }
    model Remote { mode: "remote"; code: int32; }
    op nullable(work: [Local | Remote | null]): void;
    op modelOrNull(work: [Local | null]): void;
    op taggedData(work: [TaggedLocal | TaggedRemote | null]): void;
    op mixed(work: [TaggedLocal | Remote]): void;
    op broad(work: [Local | Remote | Record<unknown>]): void;
  `);
  const steps = (op: string, value: string) => `Given a string "paper" as name
When I call Workshop.${op}(work=[${value}]) as task
Then task is void`;
  const local = '{"mode":"local","name":$name}';
  const taggedLocal = '{"$type":"Workshop.Remote","mode":"local","name":$name}';
  replay(ir, steps('nullable', local));
  replay(ir, steps('nullable', local.replace('"local"', '"remote"')), 'TYPE_MISMATCH');
  replay(ir, steps('nullable', 'null'));
  replay(ir, steps('modelOrNull', local));
  replay(ir, steps('taggedData', taggedLocal));
  replay(ir, steps('mixed', taggedLocal.replace('$name', '"paper"')));
  replay(ir, steps('mixed', taggedLocal), 'TYPE_MISMATCH');
  replay(ir, steps('broad', local), 'TYPE_MISMATCH');
});
