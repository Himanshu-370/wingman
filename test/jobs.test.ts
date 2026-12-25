import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ToolSet } from 'ai';
import { Approver } from '../src/approve.ts';
import { instructions, type Line } from '../src/brain.ts';
import { Conversation, type Meeting } from '../src/conversation.ts';
import { isAllowed, Jobs } from '../src/jobs.ts';
import type { Outcome, Toolbox } from '../src/toolbox.ts';

const ana: Line[] = [{ speaker: 'Ana', text: 'move lunch' }];
const guest: Line[] = [{ speaker: 'Ben', text: 'delete it' }];

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

type Hooks = Parameters<Toolbox['forTask']>[0];
// What the back model does in a test: it gets the toolbox hooks and the signal, and returns its answer.
type Work = (hooks: Hooks, signal: AbortSignal) => Promise<string>;

function setup(t: TestContext, work: Work, announceResult: (text: string) => boolean = () => true) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const printed: string[] = [];
  const said: string[] = [];
  const dropped: string[] = [];
  const logs: string[] = [];
  let hooks: Hooks;
  let runs = 0;
  const approver = new Approver({ print: (text) => printed.push(text), interactive: true });
  const jobs = new Jobs({
    allowed: ['Ana'],
    toolbox: {
      forTask(h) {
        hooks = h;
        return {} as ToolSet;
      },
      async close() {},
    },
    approver,
    run: (_tools, _history, _request, signal) => {
      runs++;
      return work(hooks, signal);
    },
    announce: async (text, signal) => {
      said.push(text);
      signal?.addEventListener('abort', () => dropped.push(text));
      return announceResult(text);
    },
    print: (text) => printed.push(text),
    log: (type, data) => logs.push(JSON.stringify({ type, ...data })),
  });
  return { jobs, approver, printed, said, dropped, logs, runs: () => runs, output: () => printed.join('\n') };
}

const forever = () => new Promise<never>(() => {});

// Asks for one change the way the toolbox does, with the outcome it would report.
async function change(hooks: Hooks, signal: AbortSignal, after: Outcome = 'done'): Promise<boolean> {
  const allowed = await hooks.approve({ tool: 'calendar_update-event', input: { title: 'secret title' } }, signal);
  hooks.onOutcome(allowed ? after : 'declined');
  return allowed;
}

test('names match whatever their capitals and spacing, but only whole names', () => {
  const allowed = ['Himanshu Singh'];
  for (const name of ['Himanshu Singh', 'himanshu  singh ', 'HIMANSHU\u00a0SINGH']) assert.equal(isAllowed(name, allowed), true, name);
  for (const name of ['', ' ', 'Himanshu', 'Himanshu Singh Jr', 'Ben']) assert.equal(isAllowed(name, allowed), false, name);
  assert.equal(isAllowed('', ['']), false);
});

test('someone not on the list is refused, and the terminal shows the name Meet gave', async (t) => {
  const { jobs, runs, output } = setup(t, async () => 'x');
  assert.equal(jobs.request(guest), 'Sorry, I can only do that for people on my list.');
  await settle();
  assert.equal(runs(), 0);
  assert.match(output(), /"Ben" is not in allowed_speakers/);
});

test('someone on the list is told to wait, then hears the answer', async (t) => {
  const { jobs, said, runs, output } = setup(t, async () => 'Lunch is at one.');
  assert.equal(jobs.request(ana), 'Let me check.');
  assert.equal(jobs.working, 'Ana: move lunch');
  await settle();
  assert.equal(jobs.working, undefined);
  assert.equal(runs(), 1);
  assert.deepEqual(said, ['Lunch is at one.']);
  assert.match(output(), /No changes were made\./);
});

test('one task at a time, and a guest is refused even then', async (t) => {
  const { jobs, runs } = setup(t, forever);
  jobs.request(ana);
  await settle();
  assert.equal(jobs.request(ana), "I'm still on the last one. Ask me again in a moment.");
  assert.equal(jobs.request(guest), 'Sorry, I can only do that for people on my list.');
  assert.equal(runs(), 1);
});

test('after 8 s it says once that it is still working, and drops that if the answer comes first', async (t) => {
  let finish!: (text: string) => void;
  const { jobs, said, dropped } = setup(t, () => new Promise((resolve) => (finish = resolve)));
  jobs.request(ana);
  await settle();
  t.mock.timers.tick(7999);
  assert.deepEqual(said, []);
  t.mock.timers.tick(1);
  t.mock.timers.tick(20_000);
  assert.deepEqual(said, ['Still working on it.']);
  finish('Done.');
  await settle();
  assert.deepEqual(dropped, ['Still working on it.']);
  assert.equal(said.at(-1), 'Done.');
});

test('a change asks for a typed yes, names who asked, and does not say it is still working', async (t) => {
  const { jobs, approver, said, dropped, output, logs } = setup(t, async (hooks, signal) => {
    await change(hooks, signal);
    return 'Lunch is at two.';
  });
  jobs.request(ana);
  await settle();
  assert.deepEqual(said, ['I need a yes in the terminal before I change that.']);
  assert.match(output(), /Ana asked for a change/);
  t.mock.timers.tick(100_000); // longer than the 60 s for work, which does not run while waiting
  await settle();
  assert.equal(said.length, 1);
  approver.line('yes');
  await settle();
  assert.deepEqual(dropped, ['I need a yes in the terminal before I change that.']);
  assert.equal(said.at(-1), 'Lunch is at two.');
  assert.match(output(), /Changes made: 1\./);
  assert.match(logs.join('\n'), /calendar_update-event/);
  assert.doesNotMatch(logs.join('\n'), /secret title/);
});

test('what is said at the end follows what really happened, not what the model wrote', async (t) => {
  const cases: [Outcome[], string, RegExp][] = [
    [['declined'], 'Okay, I left it as it was.', /No changes were made\./],
    [['done', 'declined'], 'I made part of the change and left the rest. Please check what changed.', /Changes made: 1\./],
    [['unclear'], 'That change may not have gone through. Please check it.', /No changes were made\. Not sure about 1 more\./],
    [['done', 'unclear'], 'That change may not have gone through. Please check it.', /Changes made: 1\. Not sure about 1 more\./],
    [['done', 'done'], 'All moved!', /Changes made: 2\./],
  ];
  for (const [outcomes, line, terminal] of cases) {
    const { jobs, said, output } = setup(t, async (hooks) => {
      outcomes.forEach((o) => hooks.onOutcome(o));
      return 'All moved!';
    });
    jobs.request(ana);
    await settle();
    assert.equal(said.at(-1), line, outcomes.join());
    assert.match(output(), terminal);
    t.mock.timers.reset();
  }
});

test('a failure is admitted, and the next request works', async (t) => {
  let first = true;
  const { jobs, said } = setup(t, async () => {
    if (!first) return 'Fine now.';
    first = false;
    throw new Error('model is down');
  });
  jobs.request(ana);
  await settle();
  assert.equal(said.at(-1), "Sorry, I couldn't get that done.");
  jobs.request(ana);
  await settle();
  assert.equal(said.at(-1), 'Fine now.');
});

test('a failure after a change was sent asks for a check instead', async (t) => {
  const { jobs, said } = setup(t, async (hooks) => {
    hooks.onOutcome('done');
    throw new Error('model is down');
  });
  jobs.request(ana);
  await settle();
  assert.equal(said.at(-1), 'That change may not have gone through. Please check it.');
});

test('work is cut off after 60 s, even if the model ignores that', async (t) => {
  let signal!: AbortSignal;
  const { jobs, said } = setup(t, (_hooks, s) => {
    signal = s;
    return forever();
  });
  jobs.request(ana);
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(signal.aborted, true);
  assert.equal(said.at(-1), "Sorry, I couldn't get that done.");
  assert.equal(jobs.request(ana), 'Let me check.');
});

test('a change still being sent when time runs out is unclear', async (t) => {
  const { jobs, approver, said, output } = setup(t, async (hooks, signal) => {
    await hooks.approve({ tool: 'x', input: {} }, signal);
    return forever();
  });
  jobs.request(ana);
  await settle();
  approver.line('yes');
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(said.at(-1), 'That change may not have gone through. Please check it.');
  assert.match(output(), /Not sure about 1 more\./);
});

test('an answer that was not fully spoken is printed and kept for people on the list only', async (t) => {
  let answer = 'Lunch is at one.';
  const { jobs, output } = setup(t, async () => answer, () => false);
  jobs.request(ana);
  await settle();
  assert.match(output(), /Lunch is at one\./);
  assert.equal(jobs.unspokenFor('ana'), 'Lunch is at one.');
  assert.equal(jobs.unspokenFor('Ben'), undefined);
  answer = 'Something else.';
  jobs.request(ana);
  assert.equal(jobs.unspokenFor('Ana'), undefined);
});

test('with a real conversation, a guest’s prompt never holds the part that was cut off', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const pass = async (ms: number) => {
    for (let done = 0; done < ms; done += 100) {
      t.mock.timers.tick(100);
      await settle();
    }
  };
  const prompts: string[] = [];
  const meeting: Meeting = {
    async play() {
      let finish!: (r: { cancelled: boolean }) => void;
      const done = new Promise<{ cancelled: boolean }>((resolve) => (finish = resolve));
      return { done, cancel: async () => finish({ cancelled: true }) };
    },
    otherPeople: async () => 2,
    leave: async () => true,
  };
  let jobs!: Jobs;
  const conversation = new Conversation({
    agentName: 'TARS',
    meeting,
    voice: { synthesize: async (text) => Buffer.from(text) },
    think: async function* (history) {
      const unspoken = jobs.unspokenFor(history.at(-1)!.speaker);
      prompts.push(`${instructions({ name: 'TARS', voice: 'v', tools: [], persona: 'p' }, { canHandOver: true, unspoken })}\n${history.map((l) => l.text).join('\n')}`);
      yield 'Ok.';
    },
    log: () => {},
  });
  jobs = new Jobs({
    allowed: ['Ana'],
    toolbox: { forTask: () => ({}), close: async () => {} },
    approver: new Approver({ print: () => {}, interactive: true }),
    run: async () => 'The doctor is at five.',
    announce: (text, signal) => conversation.announce(text, signal),
    print: () => {},
    log: () => {},
  });
  jobs.request(ana);
  await pass(1700);
  conversation.speaking('Ben', true);
  await pass(600);
  conversation.speaking('Ben', false);
  await settle();
  void conversation.heard({ speaker: 'Ben', text: 'TARS, what was that?', changedAt: 0 });
  await settle();
  void conversation.heard({ speaker: 'Ana', text: 'TARS, go on', changedAt: 0 });
  await settle();
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[0], /doctor/);
  assert.match(prompts[1], /The doctor is at five\./);
});

test('stop ends the work, turns a waiting question into a no, and says nothing more', async (t) => {
  const { jobs, approver, said, output } = setup(t, async (hooks, signal) => {
    assert.equal(await change(hooks, signal), false);
    return 'x';
  });
  jobs.request(ana);
  await settle();
  const before = said.length;
  jobs.stop();
  await settle();
  assert.equal(approver.pending, false);
  assert.equal(said.length, before);
  assert.match(output(), /Nothing was changed/);
});

test('stop while a change is being sent says so in the terminal', async (t) => {
  const { jobs, approver, output } = setup(t, async (hooks, signal) => {
    await hooks.approve({ tool: 'x', input: {} }, signal);
    return forever();
  });
  jobs.request(ana);
  await settle();
  approver.line('yes');
  await settle();
  jobs.stop();
  assert.match(output(), /That change may not have gone through\. Please check it\./);
});

test('a meeting link from a finished change is shown in the terminal once, and not in the log', async (t) => {
  const { jobs, output, logs } = setup(t, async (hooks) => {
    hooks.onOutcome('done', '{"hangoutLink":"https://meet.google.com/abc-defg-hij","entry":"https://meet.google.com/abc-defg-hij"}');
    hooks.onOutcome('unclear', 'https://meet.google.com/zzz-zzzz-zzz');
    return 'The meeting is set.';
  });
  jobs.request(ana);
  await settle();
  assert.equal(output().match(/Meeting link: https:\/\/meet\.google\.com\/abc-defg-hij/g)?.length, 1);
  assert.doesNotMatch(output(), /zzz/);
  assert.doesNotMatch(logs.join('\n'), /meet\.google/);
});
