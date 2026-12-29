import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringDomain } from '../src/string-domain.mjs';
import { runValidation } from '../src/index.mjs';

const xml = '^[^\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\uD800-\\uDFFF\\uFFFE\\uFFFF]*$';
const visible = '(?!\\p{Default_Ignorable_Code_Point})[\\p{Letter}\\p{Number}]';
const domain = (...patterns: string[]) => stringDomain(patterns.map(pattern => ({ pattern })));

test('Суррогаты в /u учитываются отдельно от кодовых точек вне BMP', () => {
  const pair = domain(xml, '^\\uD83D\\uDE00+$');
  assert.deepEqual(pair.probe(2), {status:'witness', value:'😀😀'});
  const range = domain('^[\\uD83D\\uDE00-\\uD83D\\uDE04]$', '^😃$');
  assert.equal(range.probe().value, '😃');
  assert.equal(domain('^[\\u{D83D}\\uDE00]$', '^😀$').probe().status, 'impossible');
  const adjacent = domain('^[\\uD800-\\uDBFF][\\uDC00-\\uDFFF]$');
  assert.equal(adjacent.probe().status, 'impossible');
  // Иначе склейка выбранных суррогатов меняет длину и скрывает второй путь.
  const other = domain('^[\\uD800x]\\uDC00$');
  assert.deepEqual(other.probe(2), {status:'witness', value:'x\udc00'});
  for (const bad of ['\\u0001', '\\uFFFF', '\\uD800', '\\uDFFF']) {
    assert.equal(domain(xml, '^' + bad + '$').probe().status, 'impossible');
  }
  assert.equal(domain('^(?:(A|B|C|D)){1,2048}$').probe(2048).status, 'witness');
});

test('Свойства Unicode разделяют алфавит и проверяются на нужной позиции', () => {
  const greek = '^\\p{Script=Greek}+$';
  assert.match(domain(greek).probe(2).value, new RegExp(greek, 'u'));
  assert.equal(domain(greek, '^\\P{Script=Greek}+$').probe().status, 'impossible');
  // U+115F является буквой, которую исключает отрицательная проверка.
  assert.equal(domain(visible, '^\\u115F+$').probe().status, 'impossible');
  assert.equal(domain(visible, '^\\u115FΔ$').probe().value, '\u115FΔ');
  const bounded = '^(?:(?!\\p{Default_Ignorable_Code_Point})[\\p{L}\\p{N}_.-]){0,126}$';
  const value = domain(xml, bounded);
  for (const n of [0, 1, 63, 64, 125, 126]) {
    const r = value.probe(n);
    assert.equal(r.status, 'witness');
    assert.equal([...r.value].length, n);
    assert.match(r.value, new RegExp(bounded, 'u'));
  }
  assert.equal(value.probe(127).status, 'impossible');
});

test('Отрицательные проверки префикса и одного символа совпадают с RegExp на конечном алфавите', () => {
  const patterns = [
    '^(?!.*[B])(?!\\s*$)[\\s\\S]+$', '^(?!A$)(?!B$)[AB]*$', '(?![AB])B',
    'A(?!B)$', 'A(?!B)B*$', '(?:(?!A)[AB]| )+$', '^(?!.*(?:AB|BA))[AB]{2}$',
  ];
  for (const pattern of patterns) {
    const re = new RegExp(pattern, 'u'), d = domain(pattern, '^[AB ]*$');
    let candidates = [''];
    for (let n = 0; n <= 4; n++) {
      const expected = candidates.filter(s => re.test(s)), r = d.probe(n);
      if (expected.length) assert.ok(expected.includes(r.value), pattern + ' ' + n);
      else assert.equal(r.status, 'impossible', pattern + ' ' + n);
      candidates = candidates.flatMap(prefix => ['A', 'B', ' '].map(c => prefix + c));
    }
  }
  for (const pattern of ['^(?!A)A|A$', 'a(?!ab)b']) {
    assert.deepEqual(domain(pattern).probe(), {status:'unknown', reason:'unsupported-pattern'});
  }
});

test('В strong XML и видимая буква проверяются при синтезе и на фактическом вызове Gherkin', async t => {
  const root = await mkdtemp(join(tmpdir(), 'spec-xml-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await writeFile(join(root, 'main.tsp'), [
    'import "@spec-validation/contracts"; using Spec; namespace App;',
    '@pattern(' + JSON.stringify(xml) + ') scalar Text extends string;',
    '@minLength(2) @maxLength(2) @pattern(' + JSON.stringify(visible) + ') scalar Symbol extends Text;',
    '@protocol(P.Start, Symbol, {terminal:[P.Done]}) enum P { Start, Done }',
    '@transition(P.Start, P.Done, void) op accept(text:Symbol):void;',
  ].join('\n'));
  for (const [text, rejected] of [
    [undefined], ['\t𐐀'], ['A\u0001', xml], ['A\ud800', xml], [' \u115F', visible],
  ]) {
    if (text !== undefined) await writeFile(join(root, 'probe.feature'),
      'Feature: Accept\n Scenario: Check\n  When I call App.accept(text=' +
      JSON.stringify(text) + ') as doc\n  Then doc is void\n  And state App.P.Done\n');
    const report = await runValidation({root, stage:'strong'});
    assert.equal(report.ok, !rejected, JSON.stringify(report.diagnostics));
    assert.equal(report.reachability.confirmed, 2);
    assert.deepEqual(report.boundaries.unsupported, []);
    assert.equal(report.boundaries.total, 2);
    assert.equal(report.boundaries.covered, text && !rejected ? 2 : 0);
    if (rejected) assert.ok(report.diagnostics.some(d => d.code === 'TYPE_MISMATCH' && d.message.includes(rejected)));
  }
});
