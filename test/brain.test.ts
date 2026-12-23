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

async function collect(iterable: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const part of iterable) out.push(part);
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
  const parts: string[] = [];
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
  const parts: string[] = [];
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
  'Are you an AI?',
  'TARS, are you human or a bot?',
  'wait, are you a real person?',
  'Are you real?',
  'am I talking to a human?',
  'so you\'re a bot',
  'are you actually an A.I.?',
];

for (const text of AI_QUESTIONS) {
  test(`"${text}" gets the fixed answer without calling the model`, async () => {
    const { model, seen } = textModel(['ok']);
    const parts = await collect(reply({ agent, resolved: resolved(model), history: [{ speaker: 'Ana', text }], signal: new AbortController().signal }));
    assert.deepEqual(parts, ['I am an AI.']);
    assert.equal(seen.calls, 0);
  });
}

for (const text of ['are you done with the AI feature?', 'Should the support bot go live on Monday?', 'are you ready?', 'what do you think of the new AI feature?']) {
  test(`"${text}" goes to the model`, async () => {
    const { model, seen } = textModel(['ok']);
    const parts = await collect(reply({ agent, resolved: resolved(model), history: [{ speaker: 'Ana', text }], signal: new AbortController().signal }));
    assert.deepEqual(parts, ['ok']);
    assert.equal(seen.calls, 1);
  });
}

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
