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

// Streams the given text, then as many tool calls as asked for.
function handOverModel(text: string[], calls = 1) {
  const seen: { tools?: { name: string; inputSchema: { properties?: object } }[] } = {};
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      seen.tools = options.tools as never;
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'text-start', id: 't' },
            ...text.map((delta) => ({ type: 'text-delta' as const, id: 't', delta })),
            { type: 'text-end', id: 't' },
            ...Array.from({ length: calls }, (_, i) => ({ type: 'tool-call' as const, toolCallId: `c${i}`, toolName: 'hand_over', input: '{}' })),
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, logprobs: undefined, usage },
          ],
        }),
      };
    },
  });
  return { model, seen };
}

const ask: Line[] = [{ speaker: 'Ana', text: 'What is on my calendar?' }];

test('without a handover the prompt says there are no tools, and the model gets none', async () => {
  const { model, seen } = handOverModel(['ok'], 0);
  await collect(reply({ agent, resolved: resolved(model), history: ask, signal: new AbortController().signal }));
  assert.equal(seen.tools?.length ?? 0, 0);
  assert.match(instructions(agent), /You have no tools yet\./);
  assert.doesNotMatch(instructions(agent), /hand_over/);
});

test('with a handover the prompt explains it, and the model gets one tool without inputs', async () => {
  const { model, seen } = handOverModel(['ok'], 0);
  await collect(reply({ agent, resolved: resolved(model), history: ask, signal: new AbortController().signal, handOver: () => 'x' }));
  assert.deepEqual(seen.tools?.map((t) => t.name), ['hand_over']);
  assert.deepEqual(seen.tools?.[0].inputSchema.properties ?? {}, {});
  const text = instructions(agent, { canHandOver: true });
  assert.doesNotMatch(text, /You have no tools yet/);
  assert.match(text, /A helper can\./);
  assert.match(text, /answers a question you just asked about such a task/);
  assert.match(text, /You are an AI\./);
});

test('a handover runs once and its line is the last thing said', async () => {
  for (const [text, calls, expected] of [
    [[], 1, 'Let me check.'],
    [['Sure.'], 1, 'Sure. Let me check.'],
    [[], 2, 'Let me check.'],
  ] as const) {
    const { model } = handOverModel([...text], calls);
    let runs = 0;
    const handOver = () => {
      runs++;
      return 'Let me check.';
    };
    const parts = await collect(reply({ agent, resolved: resolved(model), history: ask, signal: new AbortController().signal, handOver }));
    assert.equal(parts.join(''), expected);
    assert.equal(runs, 1);
  }
});

test('a reply that was aborted does not hand over', async () => {
  const controller = new AbortController();
  const { model } = handOverModel(['Sure.']);
  let runs = 0;
  const handOver = () => {
    runs++;
    return 'Let me check.';
  };
  for await (const _ of reply({ agent, resolved: resolved(model), history: ask, signal: controller.signal, handOver })) controller.abort();
  assert.equal(runs, 0);
});

test('the prompt names a running task and an unspoken result only when there is one', () => {
  const text = instructions(agent, { canHandOver: true, working: 'Ana: move\nlunch', unspoken: 'Lunch is\nat one.' });
  assert.ok(text.includes('You are still working on this request: Ana: move lunch. It is not finished.'), text);
  assert.ok(text.includes('You found this for the person speaking now, but were cut off before saying all of it: Lunch is at one.'), text);
  const plain = instructions(agent, { canHandOver: true });
  assert.doesNotMatch(plain, /still working on|were cut off/);
});

test('the running task and the unspoken result reach the model', async () => {
  const { model, seen } = textModel(['ok']);
  await collect(
    reply({ agent, resolved: resolved(model), history: ask, signal: new AbortController().signal, handOver: () => 'x', working: 'Ana: move lunch', unspoken: 'Lunch is at one.' }),
  );
  const prompt = JSON.stringify(seen.prompt);
  assert.match(prompt, /Ana: move lunch\. It is not finished/);
  assert.match(prompt, /cut off before saying all of it: Lunch is at one\./);
});

test('questions about being an AI get the fixed answer with a handover too', async () => {
  const { model } = handOverModel([]);
  const parts = await collect(
    reply({ agent, resolved: resolved(model), history: [{ speaker: 'Ana', text: 'Are you an AI?' }], signal: new AbortController().signal, handOver: () => 'x' }),
  );
  assert.deepEqual(parts, ['I am an AI.']);
});
