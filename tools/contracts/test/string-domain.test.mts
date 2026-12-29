import assert from 'node:assert/strict';
import test from 'node:test';
import { stringDomain } from '../src/string-domain.mjs';
import { typeIndex } from '../src/trace-types.mjs';

test('Длина и пересечение форматов подтверждаются одной и той же строкой', () => {
  for (const [pattern, sizes] of [
    ['^[A-Z0-9]{4}$', [4]],
    ['^(AB|AB12)$', [2, 4]],
    ['^(?:AB)?[0-9]{1,2}$', [1, 2, 3, 4]],
    ['^Ж(?:\\d{2})*$', [1, 3, 5]],
    ['^[😀-🙏]{2}$', [2]],
    ['^\\x41\\u{1F600}\\s+$', [3, 4, 5]],
    ['AB', [2, 3, 4, 5]],
    ['^A|B$', [1, 2, 3, 4, 5]],
    ['^$', [0]],
    ['[^\\s\\S]', []],
  ]) {
    const d = stringDomain([{ pattern }]);
    for (let n = 0; n <= 5; n++) {
      const r = d.probe(n);
      assert.equal(r.status, sizes.includes(n) ? 'witness' : 'impossible', pattern + ' ' + n);
      if (r.status === 'witness') {
        assert.equal([...r.value].length, n);
        assert.match(r.value, new RegExp(pattern, 'u'));
      }
    }
  }
  const both = stringDomain([{ pattern: '^[A-C]{2}$' }, { pattern: '^[C-Z]{2}$' }]);
  assert.deepEqual(both.probe(), { status: 'witness', value: 'CC' });
  assert.equal(stringDomain([{ pattern: '^[A-B]$' }, { pattern: '^[C-D]$' }]).probe().status, 'impossible');
  assert.equal(stringDomain([{ minLength: 4 }, { maxLength: 3 }]).probe().status, 'impossible');
  assert.equal(stringDomain([{ pattern: '^A{5}$' }, { minLength: 8 }]).probe().status, 'impossible');
});

test('Лимит, отсутствие поддержки и доказанное противоречие различаются', () => {
  const d = stringDomain([{ minLength: 2, pattern: '^(?=AB)A.$' }]);
  assert.equal(d.probe(1).status, 'impossible');
  assert.deepEqual(d.probe(2), { status: 'unknown', reason: 'unsupported-pattern' });
  assert.equal(stringDomain([{ pattern: '^(.)\\1$' }]).probe().status, 'unknown');
  assert.equal(stringDomain([{ pattern: '^[A-Z]{1000000}$' }]).probe().reason, 'pattern-limit');
  assert.equal(stringDomain([{ minLength: 10000 }]).probe().reason, 'string-size');
  assert.equal(stringDomain([{ minLength: 129, pattern: '^[A-Z]+$' }]).probe().value.length, 129);
  assert.match(typeIndex({types:[]}).mismatch('abc', 'string', { pattern: '[' }), /@pattern/);
});

test('Проверка пересечений на полном переборе коротких строк', () => {
  const patterns = ['^A?B*$', '(A|B){2}', '^A|B$', '^(BA)*$', 'A+$', '^B', '^$', '^(A*|BAB)$'];
  let samples = [''];
  const words = [samples];
  for (let i = 1; i <= 5; i++) {
    samples = samples.flatMap(x => [x + 'A', x + 'B']);
    words.push(samples);
  }
  for (const a of patterns) for (const b of patterns) {
    const d = stringDomain([a, b, '^[AB]*$'].map(pattern => ({ pattern })));
    const valid = (value: string) => new RegExp(a, 'u').test(value) && new RegExp(b, 'u').test(value);
    for (const [n, candidates] of words.entries()) {
      const r = d.probe(n);
      if (!candidates.some(valid)) assert.equal(r.status, 'impossible');
      else assert.ok(candidates.includes(r.value) && valid(r.value));
    }
  }
});
