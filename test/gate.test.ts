import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixName, shouldAnswer } from '../src/gate.ts';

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

const HEARD_AS = ['taurus', 'stars', 'haters', 'armtars', 'compatars'];
const fix = (text: string) => fixName(text, 'TARS', HEARD_AS);

test('a misheard name is put right when it is used to call the agent', () => {
  const cases = {
    // from the live calls
    "But before that? Compatars. What's on my calendar tomorrow?": "But before that? TARS. What's on my calendar tomorrow?",
    'Cool, also Taurus. Can you move the test?': 'Cool, also TARS. Can you move the test?',
    'Armtars. Can you check my new emails?': 'TARS. Can you check my new emails?',
    'Uh, haters.': 'Uh, TARS.',
    // the same without punctuation, and at the end
    "hey stars what's next": "hey TARS what's next",
    'Taurus can you hear me': 'TARS can you hear me',
    "What's next, stars?": "What's next, TARS?",
    'Thank you, Taurus!': 'Thank you, TARS!',
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(fix(text), want);
});

test('the same words stay as they are inside a sentence', () => {
  for (const text of [
    'The stars are out tonight.',
    'My sign is Taurus and hers is Leo.',
    'He plays guitars.',
    'Guitars are loud.',
    'We need icons, avatars, and badges.',
    'Guitars, what do they cost?',
    'We got five stars, all of us.',
    'Stars can explode.',
    'TARS, count the stars for me.',
    'hello everyone',
  ]) {
    assert.equal(fix(text), text);
  }
});

test('odd characters in names are taken literally', () => {
  assert.equal(fixName('Artoo, hi', 'R2.$&', ['artoo']), 'R2.$&, hi');
  assert.equal(fixName('axb, hi', 'Bob', ['a.b']), 'axb, hi');
});
