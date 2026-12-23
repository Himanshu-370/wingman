import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sentences } from '../src/sentences.ts';

async function* source(chunks: string[]) {
  yield* chunks;
}

async function collect(chunks: string[]) {
  const out: string[] = [];
  for await (const s of sentences(source(chunks))) out.push(s);
  return out;
}

test('joins chunks and splits sentences across them', async () => {
  assert.deepEqual(await collect(['Hel', 'lo there. How', ' are you?']), ['Hello there.', 'How are you?']);
});

test('does not split at abbreviations or decimal points', async () => {
  assert.deepEqual(await collect(['Version 3.5 is out. Ask Dr. Lee.']), ['Version 3.5 is out.', 'Ask Dr. Lee.']);
  assert.deepEqual(await collect(['Version 3', '.5 is out. ']), ['Version 3.5 is out.']);
});

test('strips markdown marks, including ones split across chunks', async () => {
  assert.deepEqual(await collect(['**Done.** See `code` now']), ['Done.', 'See code now']);
  assert.deepEqual(await collect(['**Do', 'ne.** ', 'Next']), ['Done.', 'Next']);
});

test('gives nothing for empty input', async () => {
  assert.deepEqual(await collect([]), []);
  assert.deepEqual(await collect(['  ']), []);
});

test('never yields text without letters or digits', async () => {
  assert.deepEqual(await collect(['... ', '!  ', 'Hi.']), ['Hi.']);
});

test('yields a sentence before the stream ends', async () => {
  async function* live() {
    yield 'First one. Second';
    await new Promise(() => {}); // never ends
  }
  const out = sentences(live());
  assert.equal((await out.next()).value, 'First one.');
  await out.return(undefined);
});

test('closes the source when the consumer stops early', async () => {
  let closed = false;
  async function* live() {
    try {
      yield 'One. Two. Three.';
      yield 'more';
    } finally {
      closed = true;
    }
  }
  for await (const _ of sentences(live())) break;
  assert.equal(closed, true);
});

test('ends a sentence after a closing quote or bracket', async () => {
  assert.deepEqual(await collect(['He said "hi." Then left.']), ['He said "hi."', 'Then left.']);
  assert.deepEqual(await collect(['He said "hi.', '" Then left.']), ['He said "hi."', 'Then left.']);
  assert.deepEqual(await collect(['See (Dr. Lee.) Next.']), ['See (Dr. Lee.)', 'Next.']);
});

test('keeps an abbreviation together when the period arrives in its own chunk', async () => {
  assert.deepEqual(await collect(['Ask Dr', '. Lee is here.']), ['Ask Dr. Lee is here.']);
});
