import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import type { Call, Participant } from '@vibeconferencing/calls';
import type { Page } from 'playwright-core';
import { fasterCaptions, leaveCall, setCaptionLanguage, watchSpeaking } from '../src/joiner.ts';

const person = (name: string, isSelf = false): Participant => ({ name, isSelf, speaking: false });

function setup(people: Participant[] | Error) {
  const call = Object.assign(new EventEmitter(), {
    participants: async () => {
      if (people instanceof Error) throw people;
      return people;
    },
  });
  const heard: string[] = [];
  watchSpeaking(call as unknown as Call, 'TARS (AI)', (name, on) => heard.push(`${name} ${on}`));
  return { call, heard };
}

test('ignores the bot under the name Meet shows for it, but not other people', async () => {
  const { call, heard } = setup([person('tars', true), person('Ben')]);
  await new Promise(setImmediate);
  heard.length = 0;
  for (const name of ['tars', 'TARS (AI)', 'You', 'Ben']) call.emit('speaking', { name, speaking: true });
  assert.deepEqual(heard, ['Ben true']);
});

test('learns the name later, and clears speech already reported under it', async () => {
  const { call, heard } = setup(new Error('no people panel yet'));
  await new Promise(setImmediate);
  call.emit('speaking', { name: 'tars', speaking: true });
  call.emit('participants', [person('tars', true), person('Ben')]);
  call.emit('speaking', { name: 'tars', speaking: true });
  assert.deepEqual(heard, ['tars true', 'tars false']);
});

// Runs the real page functions against a fake document. The button goes when it is clicked, unless it is stuck.
async function leave(t: TestContext, o: { button: boolean; ended?: boolean; stuck?: boolean; noPage?: boolean; hang?: boolean }) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let shown = o.button;
  let clicks = 0;
  let libraryLeaves = 0;
  const click = () => {
    clicks++;
    if (!o.stuck) shown = false;
  };
  const scope = globalThis as { document?: unknown };
  scope.document = { querySelector: () => (shown ? { click } : null) };
  t.after(() => delete scope.document);
  const page = {
    evaluate: async (fn: (sel: string) => unknown, sel: string) => fn(sel),
    waitForFunction: async (fn: (sel: string) => unknown, sel: string) => {
      if (!fn(sel)) throw new Error('timeout');
    },
  };
  const call = {
    leave: async () => {
      libraryLeaves++;
      if (o.hang) await new Promise(() => {});
      if (!o.ended) click(); // like the library: it clicks Leave, unless it thinks the call is over
    },
  };
  let confirmed: boolean | undefined;
  void leaveCall(call as unknown as Call, o.noPage ? undefined : (page as unknown as Page), () => !!o.ended).then((v) => (confirmed = v));
  for (let i = 0; i < 13 && confirmed === undefined; i++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
  }
  return { confirmed, clicks, libraryLeaves };
}

test('leaving is confirmed once the Leave button is gone', async (t) => {
  assert.deepEqual(await leave(t, { button: true }), { confirmed: true, clicks: 1, libraryLeaves: 1 });
});

test('leaving is not confirmed while the Leave button stays', async (t) => {
  assert.equal((await leave(t, { button: true, stuck: true })).confirmed, false);
});

test('clicks Leave itself when the library wrongly thinks the call is over', async (t) => {
  assert.deepEqual(await leave(t, { button: true, ended: true }), { confirmed: true, clicks: 1, libraryLeaves: 1 });
});

test('a call that ended with no Leave button counts as left', async (t) => {
  assert.equal((await leave(t, { button: false, ended: true })).confirmed, true);
});

test('still tries to leave without a button or a page, but does not claim success', async (t) => {
  const r = await leave(t, { button: false, noPage: true });
  assert.deepEqual([r.confirmed, r.libraryLeaves], [false, 1]);
});

test('a leave that hangs is given up after 12 s', async (t) => {
  assert.equal((await leave(t, { button: true, hang: true })).confirmed, false);
});

test('only the timer that reads the captions is sped up, even after Meet wraps every timer', (t) => {
  const started: number[] = [];
  const scope = globalThis as { window?: unknown };
  type Start = (fn: () => void, ms: number) => void;
  const page: { setInterval: Start } = { setInterval: (_fn, ms) => started.push(ms) };
  scope.window = page;
  t.after(() => delete scope.window);
  fasterCaptions();
  const inner = page.setInterval;
  page.setInterval = (fn, ms) => inner(() => fn(), ms); // the real Meet page does this, which hides the function
  const library = {
    _checkCaptions() {},
    _observe() {
      page.setInterval(() => this._checkCaptions(), 1000);
      page.setInterval(() => {}, 5000);
    },
    other() {
      page.setInterval(() => {}, 1000);
    },
  };
  library._observe();
  library.other();
  assert.deepEqual(started, [200, 5000, 1000]);
});

test('the installed library still starts the caption timer the way the speed-up expects', () => {
  const file = import.meta.resolve('@vibeconferencing/calls').replace(/[^/]*$/, 'providers/google-meet-provider.js');
  assert.match(readFileSync(new URL(file), 'utf8'), / _observe\([^)]*\) \{[^}]*setInterval\(\(\) => this\._checkCaptions\(\), 1000\)/);
});

test('the caption language is set in the page, and a failure is told instead of thrown', async (t) => {
  const scope = globalThis as { window?: unknown };
  t.after(() => delete scope.window);
  const page = { evaluate: async (fn: (tag: string) => unknown, tag: string) => fn(tag) } as unknown as Page;
  const answers = (answer: () => unknown) => (scope.window = { __vibeconfCall: { setCaptionLanguage: async () => answer() } });
  answers(() => ({ ok: true, language: 'en-IN' }));
  assert.equal(await setCaptionLanguage(page, 'en-IN'), 'Caption language: en-IN');
  answers(() => ({ ok: false, error: 'language dropdown not found' }));
  assert.equal(await setCaptionLanguage(page, 'en-IN'), 'The caption language was not changed: language dropdown not found');
  answers(() => {
    throw new Error('page closed');
  });
  assert.equal(await setCaptionLanguage(page, 'en-IN'), 'The caption language was not changed: page closed');
  assert.match(await setCaptionLanguage(undefined, 'en-IN'), /not changed/);
});
