import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Settings, ToolConfig } from '../src/settings.ts';
import { openToolbox, type Change, type Outcome } from '../src/toolbox.ts';

const SERVER = fileURLToPath(new URL('./fixtures/tool-server.ts', import.meta.url));

type Entry = { pid?: number; extra?: string; key?: string; call?: string; args?: Record<string, unknown> };

function setup(t: TestContext, tool: Partial<ToolConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wingman-tools-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'log');
  const config: ToolConfig = {
    command: process.execPath,
    args: [SERVER],
    read: ['list', 'get'],
    change: { set: 'get', broken: null, hang: null },
    set: {},
    show: [],
    ...tool,
    env: { LOG: file, ...tool.env },
  };
  const settings: Settings = { allowed_speakers: ['Ana'], model: { front: 'ollama/x' }, tools: { calendar: config } };
  const entries = (): Entry[] => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { settings, entries, calls: () => entries().filter((e) => e.call) };
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

// Opens the toolbox and gives a way to run its tools as the back model would.
async function open(t: TestContext, settings: Settings, answers: boolean[] = []) {
  const box = await openToolbox(['calendar'], settings);
  t.after(() => box.close());
  const asked: Change[] = [];
  const outcomes: Outcome[] = [];
  const results: string[] = [];
  const tools = box.forTask({
    approve: async (change) => {
      asked.push(change);
      return answers.shift() ?? false;
    },
    onOutcome: (o, text) => {
      outcomes.push(o);
      if (text) results.push(text);
    },
  });
  const run = async (name: string, input: object, abortSignal?: AbortSignal) =>
    JSON.stringify(await tools[name].execute!(input, { toolCallId: 'c', messages: [], abortSignal, context: undefined as never }));
  return { box, tools, asked, outcomes, results, run };
}

const messageOf = (promise: Promise<unknown>) => promise.then(() => assert.fail('it should have thrown'), (error: Error) => error.message);

test('only listed tools are offered, and a read needs no yes', async (t) => {
  const { settings, calls } = setup(t);
  const { tools, asked, run } = await open(t, settings);
  assert.deepEqual(Object.keys(tools).sort(), ['calendar_broken', 'calendar_get', 'calendar_hang', 'calendar_list', 'calendar_set']);
  assert.match(await run('calendar_list', {}), /one, two/);
  assert.equal(asked.length, 0);
  assert.deepEqual(calls().map((c) => c.call), ['list']);
});

test('the program gets its own settings but no model key', async (t) => {
  const saved = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  t.after(() => {
    if (saved === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = saved;
  });
  const { settings, entries } = setup(t, { env: { EXTRA: 'yes' } });
  await open(t, settings);
  assert.equal(entries()[0].extra, 'yes');
  assert.equal(entries()[0].key, undefined);
});

test('a change shows the current item and every field, defaults included, and then sends exactly that', async (t) => {
  const { settings, calls } = setup(t);
  const { asked, outcomes, results, run } = await open(t, settings, [true]);
  await run('calendar_set', { eventId: 'e1', title: 'Late lunch' });
  assert.deepEqual(results, ['ok']);
  const input = { eventId: 'e1', title: 'Late lunch', sendUpdates: 'all' };
  assert.equal(asked[0].tool, 'calendar_set');
  assert.deepEqual(asked[0].input, input);
  assert.match(asked[0].current!, /Event e1: Lunch/);
  assert.deepEqual(calls(), [{ call: 'get', args: { eventId: 'e1' } }, { call: 'set', args: input }]);
  assert.deepEqual(outcomes, ['done']);
});

test('a change without a yes is never sent, and later changes are declined without asking', async (t) => {
  const { settings, calls } = setup(t);
  const { asked, outcomes, run } = await open(t, settings, [false, true]);
  await assert.rejects(run('calendar_set', { eventId: 'e1' }), /said no/);
  await assert.rejects(run('calendar_broken', {}), /said no/);
  assert.equal(asked.length, 1);
  assert.deepEqual(outcomes, ['declined', 'declined']);
  assert.deepEqual(calls().map((c) => c.call), ['get']);
});

test('two changes at once are asked one at a time, and a no to the first covers both', async (t) => {
  const { settings } = setup(t);
  const { asked, run } = await open(t, settings, [false, true]);
  await Promise.allSettled([run('calendar_set', { eventId: 'e1' }), run('calendar_set', { eventId: 'e2' })]);
  assert.equal(asked.length, 1);
});

test('if the current item cannot be read, nothing is asked or changed', async (t) => {
  const { settings, calls } = setup(t);
  const { asked, outcomes, run } = await open(t, settings, [true]);
  await assert.rejects(run('calendar_set', { eventId: 'gone' }), /nothing was changed/);
  assert.equal(asked.length, 0);
  assert.deepEqual(outcomes, []);
  assert.deepEqual(calls().map((c) => c.call), ['get']);
});

test('a change that fails or is cut off is unclear, and is sent once', async (t) => {
  const { settings, calls } = setup(t);
  const { outcomes, run } = await open(t, settings, [true, true]);
  await run('calendar_broken', { eventId: 'e1' });
  const controller = new AbortController();
  const hanging = run('calendar_hang', { eventId: 'e1' }, controller.signal);
  while (calls().length < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(hanging);
  assert.deepEqual(outcomes, ['unclear', 'unclear']);
  assert.deepEqual(calls().map((c) => c.call), ['broken', 'hang']);
});

test('an abort before the yes sends nothing', async (t) => {
  const { settings, calls } = setup(t);
  const { outcomes, run } = await open(t, settings, [true]);
  await assert.rejects(run('calendar_broken', {}, AbortSignal.abort()));
  assert.deepEqual(calls(), []);
  assert.deepEqual(outcomes, []);
});

test('setup mistakes give one line and leave no program behind', async (t) => {
  const cases: [Partial<ToolConfig>, RegExp][] = [
    [{ read: ['list', 'get', 'nope'] }, /^Tool "calendar" has no "nope"/],
    [{ read: ['list', 'get', 'sick'], check: 'sick' }, /^Tool "calendar" started but is not working: Signed out\. Please sign in \[31magain$/],
    [{ env: { MODE: 'exit' } }, /^Tool "calendar" did not start/],
    [{ env: { MODE: 'silent' } }, /^Tool "calendar" did not start/],
    [{ command: '/nowhere/nothing' }, /^Tool "calendar" did not start/],
  ];
  await Promise.all(
    cases.map(async ([config, pattern]) => {
      const { settings, entries } = setup(t, config);
      const message = await messageOf(openToolbox(['calendar'], settings, 1500));
      assert.match(message, pattern);
      assert.doesNotMatch(message, /\p{Cc}/u);
      const pid = entries()[0]?.pid;
      if (pid) assert.ok(await gone(pid), `still running after: ${message}`);
    }),
  );
});

test('an agent tool that settings lack is named', async (t) => {
  const { settings } = setup(t);
  assert.equal(await messageOf(openToolbox(['github'], settings)), 'Agent tool "github" is not set up in settings.yaml');
});

test('close ends the program, twice is fine, and one bad tool closes the good ones', async (t) => {
  const { settings, entries } = setup(t);
  const { box } = await open(t, settings);
  await box.close();
  await box.close();
  assert.ok(await gone(entries()[0].pid!));

  const second = setup(t);
  second.settings.tools.bad = { ...second.settings.tools.calendar, command: '/nowhere/nothing' };
  await assert.rejects(openToolbox(['calendar', 'bad'], second.settings, 1500));
  assert.ok(await gone(second.entries()[0].pid!));
});
