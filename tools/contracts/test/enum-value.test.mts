import assert from 'node:assert/strict';
import { test } from 'node:test';
import { typeIndex } from '../src/trace-types.mjs';

test('При совпадении члена перечисления сохраняется знак переданного нуля', () => {
  for (const zero of [0, -0]) {
    const { normalize } = typeIndex({ types: [
      { id: 'Numbers', kind: 'Enum', members: ['Numbers.Zero'], values: [zero] },
    ] });
    for (const input of ['-0', '0']) {
      const value = JSON.parse(input);
      const result = normalize(value, 'Numbers.Zero');
      assert.equal(result.error, undefined);
      assert.ok(Object.is(result.value, value));
    }
    assert.equal(normalize(1, 'Numbers.Zero').error, '$ ожидает Numbers.Zero');
  }
});
