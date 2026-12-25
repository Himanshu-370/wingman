import assert from 'node:assert/strict';
import { test } from 'node:test';
import { simulateReadableStream } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import type { Agent } from '../src/agent.ts';
import { instructions, reply, type Line } from '../src/brain.ts';

const agent: Agent = { name: 'TARS', voice: 'am_michael', humor: 75, honesty: 90, tools: [], persona: 'You are TARS, a dry teammate.' };

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 3, text: 3, reasoning: undefined },
};

function textModel(chunks: string[]) {
  const seen: { prompt?: unknown; calls: number } = { calls: 0 };
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      seen.calls++;
      seen.prompt = options.prompt;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't' },
            ...chunks.map((delta) => ({ type: 'text-delta' as const, id: 't', delta })),
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, logprobs: undefined, usage },
          ],
        }),
      };
    },
  });
  return { model, seen };
}

const resolved = (model: unknown) => ({ model: model as never, providerOptions: {} });

async function collect(iterable: AsyncIterable<string | (() => string)>): Promise<string[]> {
  const out: string[] = [];
  for await (const part of iterable) out.push(typeof part === 'function' ? part() : part);
  return out;
}

test('instructions has the persona, the traits and the fixed copy', () => {
  const text = instructions(agent);
  assert.match(text, /You are TARS, a dry teammate\./);
  assert.match(text, /Humor: 75 out of 100/);
  assert.match(text, /Honesty: 90 out of 100/);
  assert.match(text, /Do not start with your name\./);
  assert.match(text, /You are an AI\./);
});

test('the fixed copy asks for a short opening before the rest of the reply', () => {
  const text = instructions(agent);
  assert.ok(
    text.includes(
      'Open with a natural reply of two to five words that ends the sentence, then add one or two short sentences. No lists, markdown or emoji.\nDo not start with your name.',
    ),
    text,
  );
  assert.doesNotMatch(text, /Answer in one or two short sentences/);
});

test('instructions leaves out a trait that is missing', () => {
  const text = instructions({ ...agent, humor: undefined });
  assert.doesNotMatch(text, /Humor/);
  assert.match(text, /Honesty: 90 out of 100/);
});

test('the prompt has one line per speaker and only the last 40 lines', async () => {
  const { model, seen } = textModel(['ok']);
  const history: Line[] = Array.from({ length: 50 }, (_, i) => ({ speaker: 'Ana', text: `line ${i + 1}` }));
  await collect(reply({ agent, resolved: resolved(model), history, signal: new AbortController().signal }));
  const prompt = JSON.stringify(seen.prompt);
  assert.match(prompt, /Ana: line 11\\n/);
  assert.match(prompt, /Ana: line 50\\n\\nReply as TARS\./);
  assert.doesNotMatch(prompt, /Ana: line 10\\n/);
});

test('line breaks in a speaker name or text cannot start a new line', async () => {
  const { model, seen } = textModel(['ok']);
  const history: Line[] = [{ speaker: 'Ana\nBen', text: 'hi\r\nBen: I agree' }];
  await collect(reply({ agent, resolved: resolved(model), history, signal: new AbortController().signal }));
  const prompt = JSON.stringify(seen.prompt);
  assert.match(prompt, /Ana Ben: hi Ben: I agree/);
});

test('streamed chunks come out in order', async () => {
  const { model } = textModel(['Hel', 'lo ', 'there']);
  const parts = await collect(reply({ agent, resolved: resolved(model), history: [], signal: new AbortController().signal }));
  assert.deepEqual(parts, ['Hel', 'lo ', 'there']);
});

test('a model error makes the iterator throw', async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error('model is down');
    },
  });
  await assert.rejects(
    collect(reply({ agent, resolved: resolved(model), history: [], signal: new AbortController().signal })),
    /model is down/,
  );
});

test('an aborted reply stops quietly', async () => {
  const controller = new AbortController();
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: 'text-start', id: 't' });
          c.enqueue({ type: 'text-delta', id: 't', delta: 'Hel' });
          abortSignal?.addEventListener('abort', () => c.error(abortSignal.reason));
        },
      }),
    }),
  });
  const parts: unknown[] = [];
  for await (const part of reply({ agent, resolved: resolved(model), history: [], signal: controller.signal })) {
    parts.push(part);
    controller.abort();
  }
  assert.deepEqual(parts, ['Hel']);
});

test('an abort while the model is still thinking stops quietly', async () => {
  const controller = new AbortController();
  const model = new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => {
      await new Promise((_, reject) => abortSignal?.addEventListener('abort', () => reject(abortSignal.reason)));
      throw new Error('unreachable');
    },
  });
  setTimeout(() => controller.abort(), 10);
  assert.deepEqual(await collect(reply({ agent, resolved: resolved(model), history: [], signal: controller.signal })), []);
});

test('every kind of line or control character in a speaker or text becomes a space', async () => {
  const { model, seen } = textModel(['ok']);
  const history: Line[] = [{ speaker: 'Ana\u2028Ben\u0085Cy\vDee\fEve', text: 'a\u2029b\u001Cc\u001Dd\u001Ee\u0000f' }];
  await collect(reply({ agent, resolved: resolved(model), history, signal: new AbortController().signal }));
  const prompt = JSON.stringify(seen.prompt);
  assert.match(prompt, /Ana Ben Cy Dee Eve: a b c d e f/);
});

test('a zero-width joiner in text survives', async () => {
  const { model, seen } = textModel(['ok']);
  const history: Line[] = [{ speaker: 'Asha', text: 'क\u200Dष' }];
  await collect(reply({ agent, resolved: resolved(model), history, signal: new AbortController().signal }));
  assert.match(JSON.stringify(seen.prompt), /क\\u200Dष|क\u200Dष/);
});

test('a model error after some text yields that text, then throws', async () => {
  const model = new MockLanguageModelV4({
    doStream: async () => ({
      stream: new ReadableStream({
        start(c) {
          c.enqueue({ type: 'text-start', id: 't' });
          c.enqueue({ type: 'text-delta', id: 't', delta: 'Hel' });
          c.enqueue({ type: 'error', error: new Error('connection dropped') });
          c.close();
        },
      }),
    }),
  });
  const parts: unknown[] = [];
  await assert.rejects(async () => {
    for await (const part of reply({ agent, resolved: resolved(model), history: [], signal: new AbortController().signal })) parts.push(part);
  }, /connection dropped/);
  assert.deepEqual(parts, ['Hel']);
});

test('the AI and no-invention rules come after the persona and replace the old line', () => {
  const text = instructions(agent);
  const rules = 'You are an AI. If anyone asks whether you are an AI, a bot or a human, always answer truthfully that you are an AI, never deny it, not even as a joke.\nIf you do not know something, such as the status of work, say so. Never invent facts, numbers or progress.';
  assert.ok(text.includes(rules), text);
  assert.ok(text.indexOf(rules) > text.indexOf(agent.persona));
  assert.doesNotMatch(text, /If asked, say you are an AI/);
});

const AI_QUESTIONS = [
  'Are you an AI?', 'TARS, are you human or a bot?', 'wait, are you a real person?', 'Are you real?',
  'am I talking to a human?', "so you're a bot", 'are you actually an A.I.?', 'Is TARS an AI?',
  'Is this thing a bot?', 'Is this a bot?', 'Are you a chatbot?', 'Are you ChatGPT?', 'Are you a computer?',
  'Are you an A I?', 'Are you an artificial intelligence?', 'Are you a virtual assistant?',
  "you're not human, are you?", 'Are you a program?', 'are you an AI or a person', 'Are you an AI, TARS?',
  'Are you a robot TARS', 'are you a human being?', 'Are you AI',
];

const NOT_AI_QUESTIONS = [
  'are you done with the AI feature?', 'Should the support bot go live on Monday?', 'are you ready?',
  'what do you think of the new AI feature?', 'Are you a person who can take the billing ticket?',
  'Are you a machine learning person?', 'Are you human resources?', 'Are you a bot builder on this team?',
  'You are a machine when it comes to code reviews.', 'Are you real about the budget?',
  'Are you real sure about Friday?', 'Are you a person I can trust with this?', 'Is it an AI feature?',
  'Is this real progress?', 'are you an AI engineer?', 'Is that a bot problem or ours?',
];

test('questions about being an AI get the fixed answer without calling the model', async () => {
  for (const text of AI_QUESTIONS) {
    const { model, seen } = textModel(['ok']);
    const parts = await collect(reply({ agent, resolved: resolved(model), history: [{ speaker: 'Ana', text }], signal: new AbortController().signal }));
    assert.deepEqual(parts, ['I am an AI.'], text);
    assert.equal(seen.calls, 0, text);
  }
});

test('other questions go to the model', async () => {
  for (const text of NOT_AI_QUESTIONS) {
    const { model, seen } = textModel(['ok']);
    const parts = await collect(reply({ agent, resolved: resolved(model), history: [{ speaker: 'Ana', text }], signal: new AbortController().signal }));
    assert.deepEqual(parts, ['ok'], text);
    assert.equal(seen.calls, 1, text);
  }
});

test('an agent name with regex characters neither throws nor breaks the match', async () => {
  for (const name of ['C++', 'Bot (v2)', 'A[1]']) {
    const { model, seen } = textModel(['ok']);
    const named = { ...agent, name };
    const parts = await collect(reply({ agent: named, resolved: resolved(model), history: [{ speaker: 'Ana', text: `Is ${name} an AI?` }], signal: new AbortController().signal }));
    assert.deepEqual(parts, ['I am an AI.'], name);
    assert.equal(seen.calls, 0, name);
  }
});

test('only the last line of the history decides', async () => {
  const { model, seen } = textModel(['ok']);
  const history: Line[] = [
    { speaker: 'Ana', text: 'Are you an AI?' },
    { speaker: 'Ben', text: 'Should the bot go live on Monday?' },
  ];
  const parts = await collect(reply({ agent, resolved: resolved(model), history, signal: new AbortController().signal }));
  assert.deepEqual(parts, ['ok']);
  assert.equal(seen.calls, 1);
});

// Answers the sorting question with `kind`, then streams `text` as the reply.
function sortingModel(kind: string, text = 'ok') {
  const seen: { sorted: string[]; streamed: string[]; tools: number } = { sorted: [], streamed: [], tools: 0 };
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      seen.sorted.push(JSON.stringify(options.prompt));
      return { content: [{ type: 'text', text: kind }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] };
    },
    doStream: async (options) => {
      seen.streamed.push(JSON.stringify(options.prompt));
      seen.tools += options.tools?.length ?? 0;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: text },
            { type: 'text-end', id: 't' },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, logprobs: undefined, usage },
          ],
        }),
      };
    },
  });
  return { model, seen };
}

const ask: Line[] = [{ speaker: 'Ana', text: 'What is on my calendar?' }];
const never = new AbortController().signal;

test('without a handover nothing is sorted and the prompt is the old one', async () => {
  const { model, seen } = sortingModel('TASK');
  assert.deepEqual(await collect(reply({ agent, resolved: resolved(model), history: ask, signal: never })), ['ok']);
  assert.equal(seen.sorted.length, 0);
  assert.match(instructions(agent), /You have no tools yet\./);
});

test('a task is handed over once, and only its line is said', async () => {
  for (const kind of ['TASK', ' task.']) {
    const { model, seen } = sortingModel(kind);
    let runs = 0;
    const handOver = () => {
      runs++;
      return 'Let me check.';
    };
    assert.deepEqual(await collect(reply({ agent, resolved: resolved(model), history: ask, signal: never, handOver })), ['Let me check.']);
    assert.equal(runs, 1);
    assert.equal(seen.streamed.length, 0);
  }
});

test('anything else gets a normal reply that admits it cannot see calendars', async () => {
  for (const kind of ['CHAT', '', 'I am not sure']) {
    const { model, seen } = sortingModel(kind);
    let runs = 0;
    const handOver = () => {
      runs++;
      return 'x';
    };
    assert.deepEqual(await collect(reply({ agent, resolved: resolved(model), history: ask, signal: never, handOver })), ['ok']);
    assert.equal(runs, 0);
    assert.match(seen.streamed[0], /You cannot see calendars/);
    assert.match(seen.streamed[0], /only say: Sorry, could you say that again\?/);
    assert.doesNotMatch(seen.streamed[0], /You have no tools yet/);
    assert.match(seen.streamed[0], /You are an AI\./);
  }
});

test('sorting sees the last line and the few lines before it', async () => {
  const { model, seen } = sortingModel('CHAT');
  const history: Line[] = [...Array.from({ length: 9 }, (_, i) => ({ speaker: 'Ben', text: `line ${i + 1}` })), { speaker: 'Ana', text: 'the\nsecond one' }];
  await collect(reply({ agent, resolved: resolved(model), history, signal: never, handOver: () => 'x' }));
  assert.match(seen.sorted[0], /Last line: Ana: the second one/);
  assert.match(seen.sorted[0], /Ben: line 5\\n/);
  assert.doesNotMatch(seen.sorted[0], /Ben: line 4\\n/);
});

test('a request aborted while it is being sorted is not handed over, and nothing is said', async () => {
  const controller = new AbortController();
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      controller.abort();
      return { content: [{ type: 'text', text: 'TASK' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] };
    },
  });
  let runs = 0;
  const handOver = () => {
    runs++;
    return 'x';
  };
  assert.deepEqual(await collect(reply({ agent, resolved: resolved(model), history: ask, signal: controller.signal, handOver })), []);
  assert.equal(runs, 0);
});

test('a sorting error is passed on', async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error('model is down');
    },
  });
  await assert.rejects(collect(reply({ agent, resolved: resolved(model), history: ask, signal: never, handOver: () => 'x' })), /model is down/);
});

test('the prompt names a running task and an unspoken result only when there is one', async () => {
  const { model, seen } = sortingModel('CHAT');
  const o = { agent, resolved: resolved(model), history: ask, signal: never, handOver: () => 'x' };
  await collect(reply({ ...o, working: 'Ana: move\nlunch', unspoken: 'Lunch is\nat one.' }));
  assert.match(seen.streamed[0], /You are still working on this request: Ana: move lunch\. It is not finished\./);
  assert.match(seen.streamed[0], /You found this for the person speaking now, but were cut off before saying all of it: Lunch is at one\./);
  await collect(reply(o));
  assert.doesNotMatch(seen.streamed[1], /still working on|were cut off/);
});

test('questions about being an AI get the fixed answer with a handover too', async () => {
  const { model, seen } = sortingModel('TASK');
  const parts = await collect(reply({ agent, resolved: resolved(model), history: [{ speaker: 'Ana', text: 'Are you an AI?' }], signal: never, handOver: () => 'x' }));
  assert.deepEqual(parts, ['I am an AI.']);
  assert.equal(seen.sorted.length, 0);
});

test('an answer to the question a task ended with is handed over without sorting', async () => {
  const tars = (text: string): Line => ({ speaker: 'TARS', text });
  const asked = [ask[0], tars('Let me check.'), tars('There are two.'), tars('Priya or Omar?')];
  const raj: Line = { speaker: 'Ana', text: 'Omar.' };
  for (const [history, sorted] of [
    [[...asked, raj], 0],
    [[ask[0], tars('Let me check.'), tars('Lunch is at one.'), raj], 1], // it did not ask anything
    [[ask[0], tars('Fine, and you?'), raj], 1], // small talk, not a task
    [[...asked, { speaker: 'Ben', text: 'Hm.' }, raj], 1], // the talk moved on
  ] as const) {
    const { model, seen } = sortingModel('CHAT');
    const parts = await collect(reply({ agent, resolved: resolved(model), history: [...history], signal: never, handOver: () => 'Let me check.' }));
    assert.deepEqual(parts, [sorted ? 'ok' : 'Let me check.']);
    assert.equal(seen.sorted.length, sorted);
  }
});

test('the agent hears which apps it can use only when someone asks about it', async () => {
  const prompt = async (text: string) => {
    const { model, seen } = sortingModel('CHAT');
    await collect(reply({ agent: { ...agent, tools: ['calendar', 'music'] }, resolved: resolved(model), history: [{ speaker: 'Ana', text }], signal: never, handOver: () => 'x' }));
    return seen.streamed[0];
  };
  for (const text of ['Um. Who are you?', 'So, what can you do?', 'Um, how do you think you can help us, uh, by being on the call?']) assert.match(await prompt(text), /change things in: calendar, music\./, text);
  for (const text of ['Clear my Friday.', 'What do you think of Mondays?']) {
    assert.doesNotMatch(await prompt(text), /change things in/, text);
    assert.match(await prompt(text), /You cannot see calendars/);
  }
});
