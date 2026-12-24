import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateText } from 'ai';
import { resolveModel } from '../src/models.ts';

const modelId = (model: unknown) => (model as { modelId: string }).modelId;

test('anthropic models run with thinking off and low effort', () => {
  const { model, providerOptions } = resolveModel('anthropic/claude-haiku-5-5');
  assert.equal(modelId(model), 'claude-haiku-5-5');
  assert.deepEqual(providerOptions, { anthropic: { thinking: { type: 'disabled' }, effort: 'low' } });
});

test('ollama models get model id without prefix and reasoning off', () => {
  const { model, providerOptions } = resolveModel('ollama/qwen3.5:4b');
  assert.equal(modelId(model), 'qwen3.5:4b');
  assert.deepEqual(providerOptions, { ollama: { reasoningEffort: 'none' } });
});

test('openai models have no extra options', () => {
  const { providerOptions } = resolveModel('openai/some-model');
  assert.deepEqual(providerOptions, {});
});

test('the back role leaves thinking alone, because some Claude models cannot turn it off', () => {
  assert.deepEqual(resolveModel('anthropic/claude-sonnet-5-6', 'back').providerOptions, { anthropic: { effort: 'low' } });
});

test('ollama and openai options are the same for both roles', () => {
  for (const id of ['ollama/qwen3.5:4b', 'openai/some-model']) {
    assert.deepEqual(resolveModel(id, 'back').providerOptions, resolveModel(id).providerOptions, id);
  }
});

test('unknown providers and bare names are rejected', () => {
  for (const id of ['nope/x', 'claude']) {
    assert.throws(() => resolveModel(id), /anthropic\/, openai\/ or ollama\//);
  }
});

// Fake HTTP responses so the request body can be checked without a network call.
async function requestBodyFor(id: string, reply: object): Promise<Record<string, unknown>> {
  const bodies: Record<string, unknown>[] = [];
  const realFetch = globalThis.fetch;
  const realKey = process.env.ANTHROPIC_API_KEY;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    const { model, providerOptions } = resolveModel(id);
    await generateText({ model, prompt: 'hi', providerOptions });
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = realKey;
  }
  assert.equal(bodies.length, 1);
  return bodies[0];
}

test('anthropic thinking-off option reaches the request', async () => {
  const body = await requestBodyFor('anthropic/claude-haiku-5-5', {
    id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5',
    content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.deepEqual(body.output_config, { effort: 'low' });
});

test('ollama reasoning-off option reaches the request', async () => {
  const body = await requestBodyFor('ollama/qwen3.5:4b', {
    id: 'x', object: 'chat.completion', created: 0, model: 'qwen3.5:4b',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  assert.equal(body.model, 'qwen3.5:4b');
  assert.equal(body.reasoning_effort, 'none');
});
