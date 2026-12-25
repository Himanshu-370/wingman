import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const FAKE_KEY = 'test-key-not-real-0123456789';

const AGENT = ['---', 'name: TARS', 'voice: am_michael', 'tools: []', '---', 'You are TARS.', ''].join('\n');

type Result = { code: number | null; stdout: string; stderr: string };

// Each test gets its own folder with no keys.env, and no real API keys from this machine are passed on.
function project(o: { settings?: string; agent?: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), 'wingman-cli-'));
  if (o.agent !== false) {
    mkdirSync(join(dir, 'agents'));
    writeFileSync(join(dir, 'agents', 'tars.md'), AGENT);
  }
  if (o.settings !== undefined) writeFileSync(join(dir, 'settings.yaml'), o.settings);
  return dir;
}

const settings = (front: string) => `allowed_speakers: [Ada]\nmodel:\n  front: ${front}\n`;

// Replaces fetch before the CLI starts, so no model server or network is needed.
const stubFetch = (body: string) => ['--import', `data:text/javascript,${encodeURIComponent(body)}`];

function runCli(args: string[], o: { cwd: string; node?: string[]; env?: Record<string, string> }): Promise<Result> {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), ...o.env };
  for (const name of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'NODE_TEST_CONTEXT']) {
    if (!o.env || !(name in o.env)) delete env[name];
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [...(o.node ?? []), CLI, ...args], { cwd: o.cwd, env, timeout: 30_000 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

// A failure is one plain line on stderr, with exit code 1 and no stack trace.
function assertOneLine(result: Result, pattern: RegExp): void {
  assert.equal(result.code, 1, result.stderr);
  const lines = result.stderr.trim().split('\n');
  assert.equal(lines.length, 1, result.stderr);
  assert.match(lines[0], pattern);
  assert.doesNotMatch(result.stderr, /\n\s+at /);
}

test('no arguments prints the usage on one line and exits 1', async () => {
  const dir = project({});
  try {
    assertOneLine(await runCli([], { cwd: dir }), /^Usage: wingman join <agent> <meet link>/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('an extra argument is refused with the usage line', async () => {
  const dir = project({ settings: settings('ollama/qwen3.5:4b') });
  try {
    const result = await runCli(['join', 'tars', 'https://meet.google.com/abc-defg-hij', 'extra'], { cwd: dir });
    assertOneLine(result, /^Usage: wingman join/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a link that is not a full Meet link is refused', async () => {
  const dir = project({ settings: settings('ollama/qwen3.5:4b') });
  try {
    for (const link of ['https://example.com/abc-defg-hij', 'https://meet.google.com/abc-defg-hijk', 'meet.google.com/abc-defg-hij']) {
      assertOneLine(await runCli(['join', 'tars', link], { cwd: dir }), /^The link must be a Google Meet link/);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('an unknown agent names the file that is missing', async () => {
  const dir = project({ settings: settings('ollama/qwen3.5:4b') });
  try {
    assertOneLine(
      await runCli(['join', 'nobody', 'https://meet.google.com/abc-defg-hij'], { cwd: dir }),
      /^agents\/nobody\.md not found\. Check the agent name/,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a missing settings.yaml says how to create it', async () => {
  const dir = project({});
  try {
    assertOneLine(
      await runCli(['join', 'tars', 'https://meet.google.com/abc-defg-hij'], { cwd: dir }),
      /^settings\.yaml not found\. Create it with: cp settings\.example\.yaml settings\.yaml$/,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a missing API key names the variable and the file', async () => {
  const dir = project({ settings: settings('anthropic/claude-haiku-5-5') });
  try {
    assertOneLine(
      await runCli(['join', 'tars', 'https://meet.google.com/abc-defg-hij'], { cwd: dir }),
      /^ANTHROPIC_API_KEY is not set\. Add it to keys\.env in your Wingman folder\.$/,
    );
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('an unreachable Ollama names the model and says what to check, and nothing is created', async () => {
  const dir = project({ settings: settings('ollama/qwen3.5:4b') });
  try {
    const result = await runCli(['join', 'tars', 'https://meet.google.com/abc-defg-hij'], {
      cwd: dir,
      node: stubFetch('globalThis.fetch = async () => { throw new TypeError("fetch failed"); };'),
    });
    assertOneLine(result, /^Front model ollama\/qwen3\.5:4b did not answer: .*Check that Ollama is running and that qwen3\.5:4b is pulled/);
    assert.equal(existsSync(join(dir, '.wingman')), false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a long provider error with a key is shortened to one line and the key is not shown', async () => {
  const dir = project({ settings: settings('anthropic/claude-haiku-5-5') });
  try {
    const body = [
      'globalThis.fetch = async () => new Response(JSON.stringify({',
      '  type: "error",',
      '  error: { type: "authentication_error", message: "invalid x-api-key " + process.env.ANTHROPIC_API_KEY + " also sk-not-a-real-key" }',
      '}, null, 2), { status: 401, headers: { "content-type": "application/json" } });',
    ].join('\n');
    const result = await runCli(['join', 'tars', 'https://meet.google.com/abc-defg-hij'], {
      cwd: dir,
      node: stubFetch(body),
      env: { ANTHROPIC_API_KEY: FAKE_KEY },
    });
    assertOneLine(result, /^Front model anthropic\/claude-haiku-5-5 did not answer: /);
    assert.doesNotMatch(result.stderr, /test-key-not-real|sk-not-a-real-key/);
    assert.ok(result.stderr.trim().length < 400, result.stderr);
    assert.equal(existsSync(join(dir, '.wingman')), false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

const SERVER = fileURLToPath(new URL('./fixtures/tool-server.ts', import.meta.url));

const LINK = 'https://meet.google.com/abc-defg-hij';

// Every model answers OK, except one called "down". The start-up checks must fail before the voice loads:
// going on would open Chrome, so the run ends there with code 9.
const MODELS_OK = stubFetch(`const print = console.log;
console.log = (text) => (String(text).startsWith('Loading the') ? process.exit(9) : print(text));
globalThis.fetch = async (url, init) => {
  const { model } = JSON.parse(init.body);
  if (model === 'down') return new Response('{"error":{"message":"no such model"}}', { status: 404, headers: { 'content-type': 'application/json' } });
  return new Response(JSON.stringify({ id: 'x', object: 'chat.completion', created: 0, model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }), { headers: { 'content-type': 'application/json' } });
};`);

// A project whose agent uses the calendar tool, backed by the test program.
function toolProject(o: { speakers?: string; back?: string; tools?: boolean; check?: string }): { dir: string; log: string } {
  const dir = project({ agent: false });
  const log = join(dir, 'log');
  mkdirSync(join(dir, 'agents'));
  writeFileSync(join(dir, 'agents', 'tars.md'), AGENT.replace('tools: []', 'tools: [calendar]'));
  const tool = { command: process.execPath, args: [SERVER], env: { LOG: log }, check: o.check ?? 'sick', read: ['list', 'sick', 'get'], change: { set: 'get' } };
  writeFileSync(
    join(dir, 'settings.yaml'),
    JSON.stringify({
      allowed_speakers: JSON.parse(o.speakers ?? '["Ada"]'),
      model: { front: 'ollama/x', ...(o.back ? { back: o.back } : {}) },
      tools: o.tools === false ? {} : { calendar: tool },
    }),
  );
  return { dir, log };
}

test('an agent with tools needs a real name in allowed_speakers', async () => {
  for (const speakers of ['[]', '["Your Name"]', '[" "]']) {
    const { dir } = toolProject({ speakers });
    try {
      assertOneLine(await runCli(['join', 'tars', LINK], { cwd: dir, node: MODELS_OK }), /allowed_speakers.*as Meet shows it/);
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test('an agent tool that settings lack is named', async () => {
  const { dir } = toolProject({ tools: false });
  try {
    assertOneLine(await runCli(['join', 'tars', LINK], { cwd: dir, node: MODELS_OK }), /Agent tool "calendar" is not set up/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the back model needs its key, and has to answer', async () => {
  for (const [back, pattern] of [['anthropic/claude-sonnet-5-6', /ANTHROPIC_API_KEY/], ['ollama/down', /Back model ollama\/down did not answer/]] as const) {
    const { dir, log } = toolProject({ back });
    try {
      assertOneLine(await runCli(['join', 'tars', LINK], { cwd: dir, node: MODELS_OK }), pattern);
      assert.equal(existsSync(log), false, 'no tool program was started');
    } finally {
      rmSync(dir, { recursive: true });
    }
  }
});

test('a calendar that is signed out points to the README, and its program is stopped', async () => {
  const { dir, log } = toolProject({});
  try {
    const result = await runCli(['join', 'tars', LINK], { cwd: dir, node: MODELS_OK });
    assertOneLine(result, /Tool "calendar" started but is not working: Signed out\..*See "Calendar and meetings" in the README\.$/);
    const { pid } = JSON.parse(readFileSync(log, 'utf8').split('\n')[0]);
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.equal(existsSync(join(dir, '.wingman')), false);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
