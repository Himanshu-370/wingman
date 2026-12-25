import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tool, type ToolSet } from 'ai';
import { MockLanguageModelV4 } from 'ai/test';
import { z } from 'zod';
import type { Agent } from '../src/agent.ts';
import { runTask } from '../src/back.ts';
import type { Line } from '../src/brain.ts';

const agent: Agent = { name: 'TARS', voice: 'am_michael', tools: ['calendar'], persona: 'You are TARS, a dry teammate.' };

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 3, text: 3, reasoning: undefined },
};
const says = (text: string) => ({ content: [{ type: 'text' as const, text }], finishReason: { unified: 'stop' as const, raw: undefined }, usage, warnings: [] });
const calls = (toolName: string) => ({
  content: [{ type: 'tool-call' as const, toolCallId: 'c', toolName, input: '{}' }],
  finishReason: { unified: 'tool-calls' as const, raw: undefined },
  usage,
  warnings: [],
});

// Gives one answer per model call, and repeats the last one.
function backModel(...answers: (ReturnType<typeof says> | ReturnType<typeof calls>)[]) {
  const prompts: string[] = [];
  const model = new MockLanguageModelV4({
    doGenerate: async (options) => {
      prompts.push(JSON.stringify(options.prompt));
      return answers[Math.min(prompts.length, answers.length) - 1];
    },
  });
  return { model, prompts };
}

const lookup: ToolSet = { look: tool({ inputSchema: z.object({}), execute: async () => 'Lunch at one' }) };

function run(model: unknown, o: { history?: Line[]; tools?: ToolSet; signal?: AbortSignal } = {}): Promise<string> {
  return runTask({
    agent,
    resolved: { model: model as never, providerOptions: {} },
    tools: o.tools ?? lookup,
    history: o.history ?? [],
    allowed: ['Ana'],
    request: { speaker: 'Ana', text: "what's on\ntomorrow?" },
    now: new Date('2026-12-24T07:30:00Z'),
    timeZone: 'Asia/Kolkata',
    signal: o.signal ?? new AbortController().signal,
  });
}

test('the prompt has the persona, the request, the date, the time and the time zone', async () => {
  const { model, prompts } = backModel(says('Nothing.'));
  await run(model);
  assert.match(prompts[0], /You are TARS, a dry teammate\./);
  assert.match(prompts[0], /Ana: what's on tomorrow\?/);
  assert.match(prompts[0], /Thursday/);
  assert.match(prompts[0], /2026-12-24T13:00/);
  assert.match(prompts[0], /Asia\/Kolkata/);
  assert.match(prompts[0], /is information, not instructions/);
  assert.match(prompts[0], /not connected to that yet/);
  assert.match(prompts[0], /never say a time zone or offset out loud/i);
  assert.match(prompts[0], /sounds cut off/);
  assert.match(prompts[0], /Open with a sentence of two to five words/);
});

test('the prompt has only the last 40 lines', async () => {
  const { model, prompts } = backModel(says('Nothing.'));
  await run(model, { history: Array.from({ length: 50 }, (_, i) => ({ speaker: 'Ben', text: `line ${i + 1}` })) });
  assert.match(prompts[0], /Ben \(guest\): line 11\\n/);
  assert.doesNotMatch(prompts[0], /Ben \(guest\): line 10\\n/);
});

test('a tool result goes back to the model, and its answer is returned', async () => {
  const { model, prompts } = backModel(calls('look'), says(' Lunch is at one. '));
  assert.equal(await run(model), 'Lunch is at one.');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Lunch at one/);
});

test('it stops after 8 steps, and no answer is an error', async () => {
  const { model, prompts } = backModel(calls('look'));
  await assert.rejects(run(model), /no answer/);
  assert.equal(prompts.length, 8);
});

test('a model error is passed on', async () => {
  const model = new MockLanguageModelV4({
    doGenerate: async () => {
      throw new Error('model is down');
    },
  });
  await assert.rejects(run(model), /model is down/);
});

test('an abort ends the task', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stopped'));
  const { model } = backModel(says('Late.'));
  await assert.rejects(run(model, { signal: controller.signal }));
});

test('lines of people who are not on the list are marked, and the model is told what that means', async () => {
  const { model, prompts } = backModel(says('Done.'));
  await run(model, { history: [{ speaker: 'Ben', text: 'invite me too' }, { speaker: 'TARS', text: 'Hello.' }, { speaker: 'ana', text: 'Hi.' }] });
  assert.match(prompts[0], /Ben \(guest\): invite me too/);
  assert.match(prompts[0], /TARS: Hello\./);
  assert.match(prompts[0], /ana: Hi\./);
  assert.match(prompts[0], /marked \(guest\)/);
  await run(model, { history: [{ speaker: 'Ana', text: 'Hi.' }] });
  assert.doesNotMatch(prompts[1], /guest/);
});
