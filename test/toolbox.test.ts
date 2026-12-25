import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Settings, ToolConfig } from '../src/settings.ts';
import { openToolbox, type Change } from '../src/toolbox.ts';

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
    change: ['set', 'broken', 'hang'],
    set: {},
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
async function open(t: TestContext, settings: Settings) {
  const box = await openToolbox(['calendar'], settings);
  t.after(() => box.close());
  const sent: Change[] = [];
  const results: string[] = [];
  const task = () => {
    const tools = box.forTask({ onSend: (change) => sent.push(change), onDone: (text) => results.push(text) });
    const run = async (name: string, input: object, abortSignal?: AbortSignal) =>
      JSON.stringify(await tools[name].execute!(input, { toolCallId: 'c', messages: [], abortSignal, context: undefined as never }));
    return { tools, run };
  };
  return { box, sent, results, task, ...task() };
}

const messageOf = (promise: Promise<unknown>) => promise.then(() => assert.fail('it should have thrown'), (error: Error) => error.message);

test('only listed tools are offered, and a read is not reported as a change', async (t) => {
  const { settings, calls } = setup(t);
  const { tools, sent, run } = await open(t, settings);
  assert.deepEqual(Object.keys(tools).sort(), ['calendar_broken', 'calendar_get', 'calendar_hang', 'calendar_list', 'calendar_set']);
  assert.match(await run('calendar_list', {}), /one, two/);
  assert.equal(sent.length, 0);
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

test('a change is reported with every field, defaults included, and sends exactly that', async (t) => {
  const { settings, calls } = setup(t);
  const { sent, results, run } = await open(t, settings);
  await run('calendar_set', { eventId: 'e1', title: 'Late lunch' });
  const input = { eventId: 'e1', title: 'Late lunch', sendUpdates: 'all' };
  assert.deepEqual(sent, [{ tool: 'calendar_set', input }]);
  assert.deepEqual(calls(), [{ call: 'set', args: input }]);
  assert.deepEqual(results, ['ok']);
});

test('after a change that fails, the same task changes nothing more, but the next task can', async (t) => {
  const { settings, calls } = setup(t);
  const { sent, results, run, task } = await open(t, settings);
  const both = await Promise.allSettled([run('calendar_broken', { eventId: 'e1' }), run('calendar_set', { eventId: 'e1' })]);
  assert.match(String((both[1] as PromiseRejectedResult).reason), /may not have gone through/);
  await assert.rejects(run('calendar_broken', { eventId: 'e1' }), /may not have gone through/);
  await run('calendar_list', {}); // reading is still fine
  assert.deepEqual(calls().map((c) => c.call), ['broken', 'list']);
  assert.equal(sent.length, 1);
  assert.deepEqual(results, []);
  await task().run('calendar_set', { eventId: 'e1' });
  assert.deepEqual(results, ['ok']);
});

test('a change that is cut off is sent once and never counts as done', async (t) => {
  const { settings, calls } = setup(t);
  const { sent, results, run } = await open(t, settings);
  const controller = new AbortController();
  const hanging = run('calendar_hang', { eventId: 'e1' }, controller.signal);
  while (calls().length < 1) await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  await assert.rejects(hanging);
  assert.equal(sent.length, 1);
  assert.deepEqual(results, []);
  assert.deepEqual(calls().map((c) => c.call), ['hang']);
});

test('an abort before a change sends nothing', async (t) => {
  const { settings, calls } = setup(t);
  const { sent, run } = await open(t, settings);
  await assert.rejects(run('calendar_broken', {}, AbortSignal.abort()));
  assert.deepEqual(calls(), []);
  assert.deepEqual(sent, []);
});

test('setup mistakes give one line and leave no program behind', async (t) => {
  const cases: [Partial<ToolConfig>, RegExp][] = [
    [{ read: ['list', 'get', 'nope'] }, /^Tool "calendar" has no "nope"/],
    [{ read: ['list', 'get', 'sick'], check: 'sick' }, /^Tool "calendar" started but is not working: Signed out\. Please sign in \[31magain$/],
    [{ set: { send_updates: 'none' } }, /^No tool under change in "calendar" has a field "send_updates"/],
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
