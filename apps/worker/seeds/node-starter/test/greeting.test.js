import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { greeting } from '../src/greeting.js';

describe('greeting', () => {
  it('greets someone by name', () => {
    assert.equal(greeting('Robin'), 'Hello, Robin!');
  });

  it('ignores spaces around the name', () => {
    assert.equal(greeting('  Robin '), 'Hello, Robin!');
  });

  it('refuses an empty name', () => {
    assert.throws(() => greeting('   '), RangeError);
  });
});
