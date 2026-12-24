import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Turns } from '../src/turns.ts';

test('reports each utterance once, even inside one growing caption', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const done: string[] = [];
  const turns = new Turns((u) => done.push(`${u.speaker}: ${u.text}`), 1000);
  const say = (text: string, id: string | number = 1) => turns.update({ id, speaker: 'Me', text });

  say('Hey');
  t.mock.timers.tick(900);
  say('Hey TARS'); // still talking: the wait restarts
  t.mock.timers.tick(900);
  assert.deepEqual(done, []);
  t.mock.timers.tick(100);
  assert.deepEqual(done, ['Me: Hey TARS']);

  say('Hey, TARS.'); // punctuation revised later: no second answer
  t.mock.timers.tick(1000);
  say('Hey, TARS.'); // the library's "final" repeat
  t.mock.timers.tick(1000);
  assert.equal(done.length, 1);

  say('Hey, TARS. Are you there?');
  t.mock.timers.tick(1000);
  say('Next one', 2);
  t.mock.timers.tick(1000);
  assert.deepEqual(done.slice(1), ['Me: Are you there?', 'Me: Next one']);
});

test('a gap of just over a second does not split a question', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const done: string[] = [];
  const turns = new Turns((u) => done.push(u.text));
  turns.update({ id: 1, speaker: 'Me', text: 'What is your' });
  t.mock.timers.tick(1130); // the longest gap inside a question in the first live call
  turns.update({ id: 1, speaker: 'Me', text: 'What is your purpose?' });
  t.mock.timers.tick(1200);
  assert.deepEqual(done, ['What is your purpose?']);
});
