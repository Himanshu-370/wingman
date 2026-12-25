import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Line } from '../src/brain.ts';
import { Conversation, type Meeting } from '../src/conversation.ts';
import type { Utterance } from '../src/turns.ts';
import type { Voice } from '../src/voice.ts';

const APOLOGY = 'Sorry, I had a problem answering that.';

type Think = (history: Line[], signal: AbortSignal) => AsyncIterable<string | (() => string)>;
type Entry = { type: string; data: Record<string, unknown> };
type FakeClip = {
  text: string;
  cancelled: boolean;
  done: Promise<{ cancelled: boolean }>;
  end(): void;
  cancel(): Promise<void>;
};

// Every test gets fake timers, so nothing waits in real time.
const timed = (name: string, body: (t: TestContext) => Promise<void>) =>
  test(name, (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    return body(t);
  });

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const forever = () => new Promise<never>(() => {});
const aborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
// Lets queued promise callbacks run. Only setTimeout is mocked, so this is real.
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function* lines(...parts: string[]): AsyncGenerator<string> {
  yield* parts;
}

// What a real model does when its call is aborted: the stream throws.
async function* answerUntilAborted(signal: AbortSignal): AsyncGenerator<string> {
  yield 'One. ';
  await aborted(signal);
  throw new Error('aborted');
}

async function* failing(): AsyncGenerator<string> {
  throw new Error('model down');
}

const say = (text: string, speaker = 'Ana'): Utterance => ({ speaker, text, changedAt: Date.now() });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function fakeClip(text: string): FakeClip & { fail(error: Error): void } {
  let finish!: (result: { cancelled: boolean }) => void;
  let reject!: (error: Error) => void;
  const done = new Promise<{ cancelled: boolean }>((resolve, rej) => {
    finish = resolve;
    reject = rej;
  });
  done.catch(() => {}); // as in the library: a caller needn't await it
  const clip = {
    text,
    cancelled: false,
    done,
    end: () => finish({ cancelled: false }),
    fail: (error: Error) => reject(error),
    async cancel() {
      clip.cancelled = true;
      finish({ cancelled: true });
    },
  };
  return clip;
}

function setup(think: Think, others: () => Promise<number> = async () => 2, logThrows = false) {
  const clips: FakeClip[] = [];
  const logs: Entry[] = [];
  const synth: string[] = [];
  const hooks: {
    voiceGate?: Promise<void>;
    voiceFail?: Error;
    playGate?: Promise<void>;
    playFail?: Error;
    doneFail?: Error;
  } = {};
  const voice: Voice = {
    async synthesize(text) {
      synth.push(text);
      if (hooks.voiceFail) {
        const error = hooks.voiceFail;
        hooks.voiceFail = undefined;
        throw error;
      }
      await hooks.voiceGate;
      return Buffer.from(text);
    },
  };
  const meeting: Meeting = {
    async play(wav) {
      await hooks.playGate;
      if (hooks.playFail) {
        const error = hooks.playFail;
        hooks.playFail = undefined;
        throw error;
      }
      const clip = fakeClip(wav.toString());
      if (hooks.doneFail) {
        clip.fail(hooks.doneFail);
        hooks.doneFail = undefined;
      }
      clips.push(clip);
      return clip;
    },
    otherPeople: others,
    async leave() {
      return true;
    },
  };
  const conv = new Conversation({
    agentName: 'TARS',
    meeting,
    voice,
    think,
    log: (type, data) => {
      logs.push({ type, data: data as Record<string, unknown> });
      if (logThrows) throw new Error('disk full');
    },
  });
  return { conv, clips, logs, synth, hooks };
}

// Queues like the real library's speak(): each clip waits its turn on a promise chain and the handle comes back at once.
function queuedMeeting() {
  let queue: Promise<void> = Promise.resolve();
  const started: string[] = [];
  const clips: FakeClip[] = [];
  const meeting: Meeting = {
    async play(wav) {
      const text = wav.toString();
      let finish!: (result: { cancelled: boolean }) => void;
      const done = new Promise<{ cancelled: boolean }>((resolve) => (finish = resolve));
      done.catch(() => {});
      const clip: FakeClip = {
        text,
        cancelled: false,
        done,
        end: () => finish({ cancelled: false }),
        async cancel() {
          clip.cancelled = true;
          finish({ cancelled: true });
        },
      };
      queue = queue.then(() => {
        if (clip.cancelled) return;
        started.push(text);
        return done.then(() => undefined);
      });
      clips.push(clip);
      return clip;
    },
    otherPeople: async () => 2,
    async leave() {
      return true;
    },
  };
  return { meeting, started, clips };
}

timed('plays two sentences in order and synthesizes the second before the first ends', async () => {
  const { conv, clips, synth } = setup(() => lines('First one. ', 'Second one.'));
  const answer = conv.heard(say('TARS, hi'));
  await settle();
  assert.deepEqual(synth, ['First one.', 'Second one.']);
  assert.deepEqual(
    clips.map((c) => c.text),
    ['First one.', 'Second one.'],
  );
  assert.equal(clips[0].cancelled, false);
  clips[0].end();
  clips[1].end();
  await answer;
});

timed('keeps an unaddressed utterance in history and gives it no reply', async () => {
  const seen: Line[][] = [];
  const { conv, clips } = setup((history) => {
    seen.push(history);
    return lines('Yes.');
  });
  await conv.heard(say('just chatting'));
  assert.equal(seen.length, 0);
  assert.equal(clips.length, 0);
  const answer = conv.heard(say('TARS, you there?'));
  await settle();
  assert.deepEqual(
    seen[0].map((l) => l.text),
    ['just chatting', 'TARS, you there?'],
  );
  clips[0].end();
  await answer;
});

timed('a second request while thinking aborts the first, even if the model ignores abort', async () => {
  const seen: Line[][] = [];
  let firstSignal!: AbortSignal;
  const { conv, synth, clips } = setup((history, signal) => {
    seen.push(history);
    if (seen.length === 1) {
      firstSignal = signal;
      return (async function* () {
        await forever();
      })();
    }
    return lines('Second answer.');
  });
  const first = conv.heard(say('TARS, one'));
  await settle();
  const second = conv.heard(say('TARS, two'));
  await first;
  await settle();
  assert.equal(firstSignal.aborted, true);
  assert.deepEqual(synth, ['Second answer.']);
  assert.equal(seen[1].at(-1)?.text, 'TARS, one TARS, two');
  clips[0].end();
  await second;
});

timed('cancels playback and aborts the model when someone talks over it for 500 ms', async (t) => {
  let signal!: AbortSignal;
  const { conv, clips, logs, synth } = setup((_history, s) => {
    signal = s;
    return answerUntilAborted(s);
  });
  const answer = conv.heard(say('TARS, go'));
  await settle();
  conv.speaking('Ben', true);
  t.mock.timers.tick(499);
  assert.equal(clips[0].cancelled, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(clips[0].cancelled, true);
  assert.equal(signal.aborted, true);
  assert.deepEqual(
    logs.filter((l) => l.type === 'interrupted'),
    [{ type: 'interrupted', data: { by: 'Ben' } }],
  );
  assert.deepEqual(synth, ['One.']);
  await answer;
});

timed('does not interrupt for speech that began before playback', async (t) => {
  const { conv, clips } = setup(() => lines('One.'));
  conv.speaking('Ben', true);
  const answer = conv.heard(say('TARS, go'));
  await settle();
  t.mock.timers.tick(2000);
  assert.equal(clips[0].cancelled, false);
  clips[0].end();
  await answer;
});

timed('does not interrupt for speech that stops before 500 ms', async (t) => {
  const { conv, clips } = setup(() => lines('One.'));
  const answer = conv.heard(say('TARS, go'));
  await settle();
  conv.speaking('Ben', true);
  t.mock.timers.tick(300);
  conv.speaking('Ben', false);
  t.mock.timers.tick(1000);
  assert.equal(clips[0].cancelled, false);
  clips[0].end();
  await answer;
});

timed('one speaker going quiet does not clear another speaker’s timer', async (t) => {
  const { conv, clips, logs } = setup((_history, s) => answerUntilAborted(s));
  const answer = conv.heard(say('TARS, go'));
  await settle();
  conv.speaking('Ben', true); // fires at 500 ms
  t.mock.timers.tick(100);
  conv.speaking('Cy', true); // fires at 600 ms
  t.mock.timers.tick(100);
  conv.speaking('Ben', false);
  t.mock.timers.tick(399);
  assert.equal(clips[0].cancelled, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(clips[0].cancelled, true);
  assert.deepEqual(
    logs.filter((l) => l.type === 'interrupted'),
    [{ type: 'interrupted', data: { by: 'Cy' } }],
  );
  await answer;
});

timed('quick noises during playback go into history only and do not stop the reply', async () => {
  const seen: Line[][] = [];
  const { conv, clips } = setup(
    (history) => {
      seen.push(history);
      return lines('One.');
    },
    async () => 1,
  );
  const answer = conv.heard(say('hello'));
  await settle();
  await conv.heard(say('yeah'));
  await conv.heard(say('mm hm'));
  assert.equal(clips.length, 1);
  assert.equal(clips[0].cancelled, false);
  clips[0].end();
  await answer;
  const next = conv.heard(say('hello again'));
  await settle();
  assert.deepEqual(
    seen[1].map((l) => l.text),
    ['hello', 'yeah', 'mm hm', 'One.', 'hello again'],
  );
  clips[1].end();
  await next;
});

timed('in a one-to-one call, a longer line during playback takes over from the reply', async () => {
  const { conv, clips } = setup(() => lines('One.'), async () => 1);
  const first = conv.heard(say('hello'));
  await settle();
  const second = conv.heard(say('tell me a joke now'));
  await first;
  await settle();
  assert.equal(clips[0].cancelled, true);
  clips[1].end();
  await second;
});

timed('records only the sentences that finished playing as the agent’s lines', async () => {
  const seen: Line[][] = [];
  const { conv, clips } = setup((history) => {
    seen.push(history);
    if (seen.length === 1) return lines('One. ', 'Two.');
    if (seen.length === 2) return lines('Three.');
    return lines();
  });
  const first = conv.heard(say('TARS, a'));
  await settle();
  clips[0].end();
  await settle();
  const second = conv.heard(say('TARS, b'));
  await first;
  await settle();
  assert.equal(clips[1].cancelled, true);
  clips[2].end();
  await second;
  await conv.heard(say('TARS, c'));
  assert.deepEqual(
    seen[2].map((l) => `${l.speaker}: ${l.text}`),
    ['Ana: TARS, a', 'TARS: One.', 'Ana: TARS, b', 'TARS: Three.', 'Ana: TARS, c'],
  );
});

timed('says one apology when the model fails, then answers the next request', async () => {
  const seen: Line[][] = [];
  const { conv, synth, clips, logs } = setup((history) => {
    seen.push(history);
    return seen.length === 1 ? failing() : lines('Fine.');
  });
  const first = conv.heard(say('TARS, a'));
  await settle();
  assert.deepEqual(synth, [APOLOGY]);
  assert.equal(logs.filter((l) => l.type === 'error' && l.data.where === 'think').length, 1);
  clips[0].end();
  await first;
  const second = conv.heard(say('TARS, b'));
  await settle();
  clips[1].end();
  await second;
  assert.deepEqual(synth, [APOLOGY, 'Fine.']);
  assert.equal(
    seen[1].some((l) => l.text === APOLOGY),
    false,
  );
});

timed('apologises after the sentences already spoken when the model gives nothing for 10 s', async (t) => {
  let signal!: AbortSignal;
  const { conv, synth, clips } = setup((_history, s) => {
    signal = s;
    return (async function* () {
      yield 'One. ';
      await forever();
    })();
  });
  const answer = conv.heard(say('TARS, a'));
  await settle();
  t.mock.timers.tick(9999);
  await settle();
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(signal.aborted, true);
  assert.deepEqual(synth, ['One.', APOLOGY]);
  clips[0].end();
  clips[1].end();
  await answer;
});

timed('does not count playback time toward the 10 s limit', async (t) => {
  const { conv, synth, clips } = setup(async function* () {
    yield 'One. ';
    await sleep(9000);
    yield 'Two.';
  });
  const answer = conv.heard(say('TARS, a'));
  await settle();
  t.mock.timers.tick(9000);
  await settle();
  assert.deepEqual(synth, ['One.', 'Two.']);
  clips[0].end();
  clips[1].end();
  await answer;
});

timed('a voice failure is logged, gets no apology, and the next request still works', async () => {
  const { conv, synth, clips, logs, hooks } = setup(() => lines('Fine.'));
  hooks.voiceFail = new Error('voice down');
  await conv.heard(say('TARS, a'));
  assert.deepEqual(synth, ['Fine.']);
  assert.deepEqual(
    logs.filter((l) => l.type === 'error').map((l) => l.data.where),
    ['voice'],
  );
  const second = conv.heard(say('TARS, b'));
  await settle();
  assert.deepEqual(synth, ['Fine.', 'Fine.']);
  clips[0].end();
  await second;
});

timed('does not play a sentence that finishes synthesizing after an abort', async () => {
  let release!: () => void;
  const { conv, clips, synth, hooks } = setup((history) =>
    history.at(-1)?.text === 'TARS, a' ? lines('Old.') : lines('New.'),
  );
  hooks.voiceGate = new Promise((resolve) => (release = resolve));
  const first = conv.heard(say('TARS, a'));
  await settle();
  assert.deepEqual(synth, ['Old.']);
  hooks.voiceGate = undefined;
  const second = conv.heard(say('TARS, b'));
  await settle();
  release();
  await first;
  await settle();
  assert.deepEqual(
    clips.map((c) => c.text),
    ['New.'],
  );
  clips[0].end();
  await second;
});

timed('cancels a clip whose play() resolves after an abort', async () => {
  let release!: () => void;
  const { conv, clips, hooks } = setup(() => lines('Old.'));
  hooks.playGate = new Promise((resolve) => (release = resolve));
  const answer = conv.heard(say('TARS, a'));
  await settle();
  conv.stop();
  await answer;
  release();
  await settle();
  assert.equal(clips.length, 1);
  assert.equal(clips[0].cancelled, true);
});

timed('stop cancels the current answer, clears its timers and makes later calls do nothing', async (t) => {
  const seen: Line[][] = [];
  const { conv, clips, logs, synth } = setup((history, signal) => {
    seen.push(history);
    return answerUntilAborted(signal);
  });
  const answer = conv.heard(say('TARS, a'));
  await settle();
  conv.speaking('Ben', true);
  conv.stop();
  await answer;
  assert.equal(clips[0].cancelled, true);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(synth, ['One.']);
  await conv.heard(say('TARS, b'));
  conv.speaking('Cy', true);
  assert.equal(seen.length, 1);
  assert.deepEqual(
    logs.filter((l) => l.type === 'interrupted'),
    [],
  );
});

timed('requires the name when the number of people cannot be read', async () => {
  const { conv, clips, logs } = setup(
    () => lines('Hi.'),
    async () => {
      throw new Error('no roster');
    },
  );
  await conv.heard(say('hello there'));
  assert.equal(clips.length, 0);
  assert.equal(logs.filter((l) => l.type === 'error' && l.data.where === 'otherPeople').length, 1);
  const answer = conv.heard(say('TARS, hi'));
  await settle();
  clips[0].end();
  await answer;
});

timed('answers only the newest addressed utterance when people counts arrive out of order', async () => {
  const counts: ReturnType<typeof deferred<number>>[] = [];
  const seen: Line[][] = [];
  const { conv, clips } = setup(
    (history) => {
      seen.push(history);
      return lines('Reply.');
    },
    () => {
      const count = deferred<number>();
      counts.push(count);
      return count.promise;
    },
  );
  const older = conv.heard(say('TARS, first'));
  const newer = conv.heard(say('TARS, second'));
  counts[1].resolve(3);
  await settle();
  counts[0].resolve(3);
  await older;
  await settle();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].at(-1)?.text, 'TARS, second');
  clips[0].end();
  await newer;
});

timed('logs how long after the caption changed the first sound was ready', async (t) => {
  const { conv, clips, logs } = setup(async function* () {
    await sleep(250);
    yield 'Hi.';
  });
  const answer = conv.heard(say('TARS, hi'));
  await settle();
  t.mock.timers.tick(250);
  await settle();
  assert.deepEqual(
    logs.find((l) => l.type === 'first-sound')?.data,
    { afterCaptionMs: 250 },
  );
  clips[0].end();
  await answer;
});

timed('logs first-sound once, even when the first clip ends before the next sentence', async (t) => {
  const { conv, clips, logs } = setup(async function* () {
    yield 'One. ';
    await sleep(100);
    yield 'Two.';
  });
  const answer = conv.heard(say('TARS, hi'));
  await settle();
  clips[0].end();
  await settle();
  t.mock.timers.tick(100);
  await settle();
  clips[1].end();
  await answer;
  assert.equal(logs.filter((l) => l.type === 'first-sound').length, 1);
});

timed('an abort cancels a queued clip before the library starts it, and the next answer plays', async () => {
  const { meeting, started, clips } = queuedMeeting();
  const seen: Line[][] = [];
  const conv = new Conversation({
    agentName: 'TARS',
    meeting,
    voice: { async synthesize(text) { return Buffer.from(text); } },
    think: (history) => {
      seen.push(history);
      return seen.length === 1 ? lines('One. ', 'Two.') : lines('Three.');
    },
    log: () => {},
  });
  const first = conv.heard(say('TARS, a'));
  await settle();
  assert.deepEqual(started, ['One.']);
  const second = conv.heard(say('TARS, b'));
  await first;
  await settle();
  clips[2].end();
  await second;
  assert.deepEqual(started, ['One.', 'Three.']);
});

timed('a log that throws neither rejects heard(), stops an interruption, nor blocks the next answer', async (t) => {
  let call = 0;
  const { conv, clips } = setup(
    (_history, signal) => {
      call += 1;
      if (call === 1) return lines('Hi.');
      if (call === 2) return answerUntilAborted(signal);
      return lines('Yes.');
    },
    undefined,
    true,
  );
  const first = conv.heard(say('TARS, a'));
  await settle();
  clips[0].end();
  await first;
  const second = conv.heard(say('TARS, b'));
  await settle();
  conv.speaking('Ben', true);
  t.mock.timers.tick(500);
  await settle();
  assert.equal(clips[1].cancelled, true);
  await second;
  const third = conv.heard(say('TARS, c'));
  await settle();
  clips[2].end();
  await third;
  assert.equal(clips.length, 3);
});

timed('a play() that rejects is logged, is not in history, and the next request still works', async () => {
  const seen: Line[][] = [];
  const { conv, clips, logs, hooks } = setup((history) => {
    seen.push(history);
    return seen.length === 1 ? lines('Bad.') : lines('Good.');
  });
  hooks.playFail = new Error('call ended');
  await conv.heard(say('TARS, a'));
  assert.deepEqual(
    logs.filter((l) => l.type === 'error').map((l) => l.data.where),
    ['play'],
  );
  const second = conv.heard(say('TARS, b'));
  await settle();
  assert.deepEqual(
    seen[1].map((l) => l.text),
    ['TARS, a', 'TARS, b'],
  );
  clips[0].end();
  await second;
});

timed('a clip whose done() rejects is logged, is not in history, and the next request still works', async () => {
  const seen: Line[][] = [];
  const { conv, clips, logs, hooks } = setup((history) => {
    seen.push(history);
    return seen.length === 1 ? lines('Bad.') : lines('Good.');
  });
  hooks.doneFail = new Error('playback broke');
  await conv.heard(say('TARS, a'));
  assert.deepEqual(
    logs.filter((l) => l.type === 'error').map((l) => l.data.where),
    ['done'],
  );
  const second = conv.heard(say('TARS, b'));
  await settle();
  assert.deepEqual(
    seen[1].map((l) => l.text),
    ['TARS, a', 'TARS, b'],
  );
  clips[1].end();
  await second;
});

// Moves the clock in small steps, so that code waiting in between gets to run.
async function pass(t: TestContext, ms: number): Promise<void> {
  for (let done = 0; done < ms; done += 100) {
    t.mock.timers.tick(100);
    await settle();
  }
}

timed('an announcement waits for 1.5 s of quiet, then says every sentence and remembers them', async (t) => {
  let seen: Line[] = [];
  const { conv, clips, logs } = setup((history) => {
    seen = history;
    return lines('Ok.');
  });
  const said = conv.announce('Lunch is at one. The standup is at ten.');
  await pass(t, 1400);
  assert.equal(clips.length, 0);
  await pass(t, 200);
  assert.deepEqual(clips.map((c) => c.text), ['Lunch is at one.', 'The standup is at ten.']);
  clips.forEach((c) => c.end());
  assert.equal(await said, true);
  assert.equal(logs.some((l) => l.type === 'first-sound'), false);
  void conv.heard(say('TARS, thanks'));
  await settle();
  assert.deepEqual(seen.map((l) => `${l.speaker}: ${l.text}`), ['TARS: Lunch is at one.', 'TARS: The standup is at ten.', 'Ana: TARS, thanks']);
});

timed('an announcement waits while someone talks, and while captions still change', async (t) => {
  const { conv, clips } = setup(() => lines('Ok.'));
  conv.speaking('Ana', true);
  void conv.announce('Done.');
  await pass(t, 3000);
  conv.speaking('Ana', false);
  await pass(t, 1000);
  conv.captioned();
  await pass(t, 1300);
  assert.equal(clips.length, 0);
  await pass(t, 400);
  assert.equal(clips.length, 1);
});

timed('an announcement waits for a reply that is being thought out or spoken', async (t) => {
  const gate = deferred<void>();
  const { conv, clips } = setup(async function* () {
    await gate.promise;
    yield 'My reply.';
  });
  const answer = conv.heard(say('TARS, hi'));
  void conv.announce('Done.');
  await pass(t, 3000);
  assert.equal(clips.length, 0);
  gate.resolve();
  await pass(t, 3000);
  assert.deepEqual(clips.map((c) => c.text), ['My reply.']);
  clips[0].end();
  await answer;
  await pass(t, 1700);
  assert.deepEqual(clips.map((c) => c.text), ['My reply.', 'Done.']);
});

timed('two announcements are said in order', async (t) => {
  const { conv, clips } = setup(() => lines('Ok.'));
  const first = conv.announce('One.');
  const second = conv.announce('Two.');
  await pass(t, 3000);
  assert.deepEqual(clips.map((c) => c.text), ['One.']);
  clips[0].end();
  assert.equal(await first, true);
  await pass(t, 1700);
  clips[1].end();
  assert.equal(await second, true);
});

timed('talking over an announcement stops it, and the unspoken part reaches nobody', async (t) => {
  let seen: Line[] = [];
  const { conv, clips } = setup((history) => {
    seen = history;
    return lines('Ok.');
  });
  const said = conv.announce('You have two things. Lunch with Ana is at one.');
  await pass(t, 1700);
  clips[0].end();
  await settle();
  conv.speaking('Ben', true);
  await pass(t, 600);
  assert.equal(clips[1].cancelled, true);
  assert.equal(await said, false);
  conv.speaking('Ben', false);
  void conv.heard(say('TARS, what were you saying?', 'Ben'));
  await settle();
  assert.deepEqual(seen.map((l) => l.text), ['You have two things.', 'TARS, what were you saying?']);
});

timed('a new request replaces the announcement that is playing, and one still waiting is said later', async (t) => {
  const { conv, clips } = setup(() => lines('My reply.'));
  const first = conv.announce('One.');
  const second = conv.announce('Two.');
  await pass(t, 1700);
  const answer = conv.heard(say('TARS, how are you today?'));
  await settle();
  assert.equal(await first, false);
  assert.deepEqual(clips.map((c) => c.text), ['One.', 'My reply.']);
  clips[1].end();
  await answer;
  await pass(t, 1700);
  assert.equal(clips[2].text, 'Two.');
  clips[2].end();
  assert.equal(await second, true);
});

timed('an announcement gives up when nobody pauses for 60 s', async (t) => {
  const { conv, clips } = setup(() => lines('Ok.'));
  conv.speaking('Ana', true);
  const said = conv.announce('Done.');
  await pass(t, 60_200);
  assert.equal(await said, false);
  assert.equal(clips.length, 0);
});

timed('stop ends playing and waiting announcements', async (t) => {
  const { conv, clips } = setup(() => lines('Ok.'));
  const first = conv.announce('One.');
  const second = conv.announce('Two.');
  await pass(t, 1700);
  conv.stop();
  assert.equal(clips[0].cancelled, true);
  await pass(t, 200);
  assert.deepEqual([await first, await second], [false, false]);
  assert.equal(await conv.announce('Three.'), false);
});

timed('an announcement whose voice fails is not counted as said', async (t) => {
  const { conv, hooks } = setup(() => lines('Ok.'));
  hooks.voiceFail = new Error('no voice');
  const said = conv.announce('One.');
  await pass(t, 1700);
  assert.equal(await said, false);
});

timed('an announcement that is no longer needed is dropped while it waits, but not once it plays', async (t) => {
  const { conv, clips } = setup(() => lines('Ok.'));
  const controller = new AbortController();
  const waiting = conv.announce('Old news.', controller.signal);
  await pass(t, 500);
  controller.abort();
  await pass(t, 3000);
  assert.equal(await waiting, false);
  assert.equal(clips.length, 0);
  const second = new AbortController();
  const playing = conv.announce('Fresh.', second.signal);
  await pass(t, 1700);
  second.abort();
  await pass(t, 200);
  assert.equal(clips[0].cancelled, false);
  clips[0].end();
  assert.equal(await playing, true);
});

timed('an early hint starts the thinking, and the same words later use it', async (t) => {
  const asked: string[] = [];
  const { conv, clips } = setup(async function* (history) {
    asked.push(history.map((l) => l.text).join('|'));
    yield 'Hi.';
  });
  const u = say('TARS hello');
  void conv.expect(u);
  await settle();
  assert.deepEqual(asked, ['TARS hello']);
  assert.equal(clips.length, 0); // nothing is said before the person has finished
  void conv.heard(u);
  await settle();
  assert.deepEqual(asked, ['TARS hello']);
  assert.equal(clips[0].text, 'Hi.');
});

timed('an early hint that turns out different is dropped', async (t) => {
  const asked: string[] = [];
  const signals: AbortSignal[] = [];
  const { conv, clips } = setup(async function* (history, signal) {
    asked.push(history.at(-1)!.text);
    signals.push(signal);
    yield `Reply to ${history.at(-1)!.text}.`;
  });
  void conv.expect(say('TARS delete the'));
  await settle();
  void conv.expect(say('TARS delete the test'));
  await settle();
  assert.equal(signals[0].aborted, true);
  void conv.heard(say('TARS delete the test now'));
  await settle();
  assert.equal(signals[1].aborted, true);
  assert.deepEqual(asked, ['TARS delete the', 'TARS delete the test', 'TARS delete the test now']);
  assert.deepEqual(clips.map((c) => c.text), ['Reply to TARS delete the test now.']);
});

timed('a task never starts on an early hint, only once the person has finished', async (t) => {
  let started = 0;
  const { conv, clips } = setup(async function* () {
    yield () => {
      started++;
      return 'Let me check.';
    };
  });
  const u = say('TARS delete the test');
  void conv.expect(u);
  await settle();
  assert.equal(started, 0);
  void conv.heard(u);
  await settle();
  assert.equal(started, 1);
  assert.equal(clips[0].text, 'Let me check.');
});

timed('an early hint not meant for the agent, or after the end, starts nothing', async (t) => {
  let asked = 0;
  const { conv } = setup(async function* () {
    asked++;
    yield 'Hi.';
  });
  void conv.expect(say('hello Ben'));
  await settle();
  conv.stop();
  void conv.expect(say('TARS hello'));
  await settle();
  assert.equal(asked, 0);
});

timed('an announcement does not wait again when the call has been quiet for a while', async (t) => {
  const { conv, clips, logs } = setup(() => lines('x'));
  conv.captioned();
  t.mock.timers.tick(1500);
  void conv.announce('Lunch is at one.');
  await settle();
  assert.deepEqual(clips.map((c) => c.text), ['Lunch is at one.']);
  assert.deepEqual(logs.filter((l) => l.type === 'announce-sound').map((l) => l.data), [{ afterReadyMs: 0 }]);
});

timed('a task that cannot start gives the apology instead of silence', async () => {
  const { conv, clips } = setup(async function* () {
    yield () => {
      throw new Error('no task');
    };
  });
  void conv.heard(say('TARS delete the test'));
  await settle();
  assert.deepEqual(clips.map((c) => c.text), [APOLOGY]);
});

timed('a reply stops after three sentences, and the model is told to stop too', async () => {
  let signal!: AbortSignal;
  const { conv, clips } = setup((_history, s) => {
    signal = s;
    return lines('One. ', 'Two. ', 'Three. ', 'Four. ', 'Five.');
  });
  void conv.heard(say('TARS, who are you?'));
  await settle();
  assert.deepEqual(clips.map((c) => c.text), ['One.', 'Two.', 'Three.']);
  assert.equal(signal.aborted, true);
});

timed('the result of a task is said in full', async (t) => {
  const { conv, clips } = setup(() => lines('x'));
  void conv.announce('One. Two. Three. Four. Five.');
  await pass(t, 1700);
  assert.equal(clips.length, 5);
});

timed('a sentence that denies being an AI is never said', async () => {
  for (const [text, want] of [
    ["I'm not an AI.", 'I am an AI.'],
    ['I am not a robot, Ana.', 'I am an AI.'],
    ["I'm a human like you.", 'I am an AI.'],
    ['I\u2019m a real person.', 'I am an AI.'],
    ["I'm an AI, not a human.", "I'm an AI, not a human."],
    ["I'm not a fan of Mondays.", "I'm not a fan of Mondays."],
  ]) {
    const { conv, clips } = setup(() => lines(text));
    void conv.heard(say('TARS, what do you think of Mondays?'));
    await settle();
    assert.deepEqual(clips.map((c) => c.text), [want]);
  }
});

timed('words added before the answer starts belong to the same request', async () => {
  const asked: string[] = [];
  const started: string[] = [];
  const sorted = deferred<void>();
  const { conv, clips } = setup(async function* (history, signal) {
    const text = history.at(-1)!.text;
    asked.push(text);
    if (asked.length < 3) await Promise.race([sorted.promise, aborted(signal)]);
    if (signal.aborted) return;
    yield () => {
      started.push(text);
      return 'Let me check.';
    };
  });
  void conv.heard(say('TARS, delete the standup.'));
  await settle();
  void conv.heard(say('Yeah, TARS.'));
  await settle();
  void conv.heard(say('TARS, the one on Friday.'));
  await settle();
  assert.deepEqual(started, ['TARS, delete the standup. Yeah, TARS. TARS, the one on Friday.']);
  assert.equal(clips.length, 1);
});

timed('a request that already started, or that someone else made, is not repeated', async () => {
  const asked: Line[][] = [];
  const { conv } = setup(async function* (history, signal) {
    asked.push(history);
    if (history.at(-1)!.speaker === 'Ben') await aborted(signal);
    else yield () => 'Let me check.';
  });
  void conv.heard(say('TARS, delete the standup.'));
  await settle();
  void conv.heard(say('TARS, thanks.', 'Ben'));
  await settle();
  void conv.heard(say('TARS, how are you?'));
  await settle();
  assert.deepEqual(asked.map((h) => h.at(-1)!.text), ['TARS, delete the standup.', 'TARS, thanks.', 'TARS, how are you?']);
  assert.equal(asked[2].length, 3);
});

timed('a person who calls themselves by the name of the agent is told apart from it', async () => {
  let seen: Line[] = [];
  const { conv } = setup((history) => {
    seen = history;
    return lines('Yes.');
  });
  void conv.heard(say('Should I delete the standup?', 'tars '));
  await settle();
  void conv.heard(say('Yes, TARS.'));
  await settle();
  assert.deepEqual(seen.map((l) => l.speaker), ['tars  (guest)', 'Ana']);
});
