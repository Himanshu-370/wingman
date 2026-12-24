import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
