import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Approver } from '../src/approve.ts';
import type { Change } from '../src/toolbox.ts';

const change: Change = { tool: 'calendar_update-event', input: { eventId: 'e1', sendUpdates: 'all' }, current: '{"summary":"Lunch"}' };
const never = new AbortController().signal;

function setup(t: TestContext, interactive = true) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const printed: string[] = [];
  const approver = new Approver({ print: (text) => printed.push(text), interactive });
  return { approver, output: () => printed.join('\n') };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('only the word yes allows a change', async (t) => {
  const { approver } = setup(t);
  for (const [typed, allowed] of [['yes', true], [' YES ', true], ['y', false], ['yes please', false], ['', false], ['no', false]] as const) {
    const answer = approver.ask(change, 'Ana', never);
    await settle();
    assert.equal(approver.pending, true);
    assert.equal(approver.line(typed), true);
    assert.equal(await answer, allowed, typed);
    assert.equal(approver.pending, false);
  }
});

test('a yes typed before the question does not count', async (t) => {
  const { approver } = setup(t);
  assert.equal(approver.line('yes'), false);
  const answer = approver.ask(change, 'Ana', never);
  await settle();
  assert.equal(approver.pending, true);
  approver.line('no');
  assert.equal(await answer, false);
});

test('no answer within 2 minutes means no, and a late yes is not used', async (t) => {
  const { approver, output } = setup(t);
  const answer = approver.ask(change, 'Ana', never);
  await settle();
  t.mock.timers.tick(119_999);
  assert.equal(approver.pending, true);
  t.mock.timers.tick(1);
  assert.equal(await answer, false);
  assert.match(output(), /No answer.*Nothing was changed/);
  assert.equal(approver.line('yes'), false);
});

test('stopping the task means no, before or during the question', async (t) => {
  const { approver, output } = setup(t);
  const controller = new AbortController();
  const answer = approver.ask(change, 'Ana', controller.signal);
  await settle();
  controller.abort();
  assert.equal(await answer, false);
  assert.match(output(), /Nothing was changed/);
  assert.equal(await approver.ask(change, 'Ana', AbortSignal.abort()), false);
  assert.equal(approver.pending, false);
});

test('two questions are asked one after the other', async (t) => {
  const { approver, output } = setup(t);
  const first = approver.ask(change, 'Ana', never);
  const second = approver.ask({ ...change, tool: 'calendar_delete-event' }, 'Ana', never);
  await settle();
  assert.doesNotMatch(output(), /delete-event/);
  approver.line('yes');
  assert.equal(await first, true);
  await settle();
  assert.match(output(), /delete-event/);
  approver.line('no');
  assert.equal(await second, false);
});

test('without a terminal the answer is no at once', async (t) => {
  const { approver, output } = setup(t, false);
  assert.equal(await approver.ask(change, 'Ana', never), false);
  assert.match(output(), /needs a terminal/);
});

test('the question shows who asked, the item now and every field, with hidden characters made visible', async (t) => {
  const { approver, output } = setup(t);
  const answer = approver.ask({ tool: 'calendar_update-event', input: { title: 'a\u202eb\u001b[31m', guests: ['x@example.com'] }, current: 'Lunch\u0007\nat one' }, 'An\u200ba', never);
  await settle();
  const text = output();
  assert.match(text, /An\\u\{200b\}a asked for a change/);
  assert.match(text, /Tool: calendar_update-event/);
  assert.match(text, /Lunch\\u\{7\}\n\s+at one/);
  assert.match(text, /"title": "a\\u\{202e\}b/);
  assert.match(text, /x@example\.com/);
  assert.match(text, /Type yes and press Enter/);
  assert.doesNotMatch(text, /[\u202e\u200b\u001b\u0007]/);
  approver.line('no');
  await answer;
});

test('a change too long to show is declined, but a long item is only cut', async (t) => {
  const { approver, output } = setup(t);
  assert.equal(await approver.ask({ ...change, input: { text: 'x'.repeat(4001) } }, 'Ana', never), false);
  assert.match(output(), /too long to show/);
  const answer = approver.ask({ ...change, current: 'y'.repeat(9000) }, 'Ana', never);
  await settle();
  assert.match(output(), /y \(cut\)/);
  approver.line('yes');
  assert.equal(await answer, true);
});

test('the item now is shown in local time, and the change exactly as it will be sent', async (t) => {
  const { approver, output } = setup(t);
  const time = '2026-12-26T11:30:00Z';
  const answer = approver.ask({ tool: 'x', input: { start: time }, current: JSON.stringify({ start: { dateTime: time }, day: '2026-12-26' }) }, 'Ana', never);
  await settle();
  const here = new Date(time).toLocaleString('sv-SE').slice(0, 16);
  assert.ok(output().includes(`"dateTime": "${here} (your time)"`), output());
  assert.match(output(), /"day": "2026-12-26"/);
  assert.match(output(), /"start": "2026-12-26T11:30:00Z"/);
  approver.line('no');
  await answer;
});
