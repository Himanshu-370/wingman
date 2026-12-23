import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldAnswer } from '../src/gate.ts';

test('answers when the name is said as a whole word, in any case', () => {
  for (const text of ['Hey TARS, hi', "tars what's up", "TARS's turn"]) {
    assert.equal(shouldAnswer(text, 'TARS', 3), true, text);
  }
});

test('ignores the name inside a longer word', () => {
  for (const text of ['the tarsal bone', 'haters']) {
    assert.equal(shouldAnswer(text, 'TARS', 3), false, text);
  }
});

test('answers any text in a one-to-one call', () => {
  assert.equal(shouldAnswer('anything at all', 'TARS', 1), true);
});

test('needs the name when no other people are known', () => {
  assert.equal(shouldAnswer('hello there', 'TARS', 0), false);
  assert.equal(shouldAnswer('TARS hello', 'TARS', 0), true);
});

test('handles multi-word names, digits, accents and regex characters', () => {
  assert.equal(shouldAnswer('hey Ana María 2 there', 'Ana María 2', 3), true);
  assert.equal(shouldAnswer('xAna María 2', 'Ana María 2', 3), false);
  assert.equal(shouldAnswer('hola SOFÍA!', 'Sofía', 3), true);
  assert.equal(shouldAnswer('hola Sofíax', 'Sofía', 3), false);
  assert.equal(shouldAnswer('hi R2.D2', 'R2.D2', 3), true);
  assert.equal(shouldAnswer('hi R2xD2', 'R2.D2', 3), false);
});

test('does not match a name whose last letter has a combining mark', () => {
  assert.equal(shouldAnswer('रवी आया', 'रव', 3), false);
  assert.equal(shouldAnswer('Ana\u0303', 'Ana', 3), false);
});

test('matches a name with a combining mark when it is said as a word', () => {
  assert.equal(shouldAnswer('रवी, आओ', 'रवी', 3), true);
});
