import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadAgent } from '../src/agent.ts';
import { loadSettings, requireKey } from '../src/settings.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'wingman-test-'));
}

function writeFile(dir: string, name: string, text: string): void {
  writeFileSync(join(dir, name), text);
}

// Runs fn with some environment variables set, then puts every variable back as it was.
function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const);
  try {
    for (const [k, v] of Object.entries(vars)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('a full agent file gives every field and a trimmed persona', () => {
  const dir = tempDir();
  try {
    writeFile(dir, 'tars.md', [
      '---',
      'name: TARS',
      'voice: am_michael',
      'humor: 75',
      'honesty: 90',
      'tools: [calendar, github]',
      '---',
      '',
      'You are TARS.',
      'Keep answers short.',
      '',
    ].join('\n'));
    assert.deepEqual(loadAgent('tars', dir), {
      name: 'TARS',
      voice: 'am_michael',
      humor: 75,
      honesty: 90,
      tools: ['calendar', 'github'],
      persona: 'You are TARS.\nKeep answers short.',
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('only name and persona: voice defaults to af_heart and tools to none', () => {
  const dir = tempDir();
  try {
    writeFile(dir, 'min.md', '---\nname: Min\n---\nHello.\n');
    const agent = loadAgent('min', dir);
    assert.equal(agent.voice, 'af_heart');
    assert.deepEqual(agent.tools, []);
    assert.equal(agent.persona, 'Hello.');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('Windows line endings and a --- line inside the persona both parse', () => {
  const dir = tempDir();
  try {
    writeFile(dir, 'win.md', '---\r\nname: Win\r\n---\r\nFirst part.\r\n---\r\nSecond part.\r\n');
    assert.equal(loadAgent('win', dir).persona, 'First part.\n---\nSecond part.');
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('bad agent files throw a message naming the file and the field', () => {
  const cases: [string, string, RegExp][] = [
    ['nofront.md', 'Just text, no front matter.', /nofront\.md/],
    ['empty.md', '---\nname: E\n---\n   \n', /empty\.md.*persona/s],
    ['blank.md', '---\n---\nHi.\n', /blank\.md.*front matter/s],
    ['noname.md', '---\nvoice: af_heart\n---\nHi.\n', /noname\.md.*name/s],
    ['loud.md', '---\nname: L\nhumor: 150\n---\nHi.\n', /loud\.md.*humor/s],
    ['smuggle.md', '---\nname: S\ncommand: rm -rf ~\n---\nHi.\n', /smuggle\.md.*command/s],
  ];
  const dir = tempDir();
  try {
    for (const [file, text, pattern] of cases) {
      writeFile(dir, file, text);
      assert.throws(() => loadAgent(file.replace(/\.md$/, ''), dir), pattern, file);
    }
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('agent ids must be plain names', () => {
  assert.throws(() => loadAgent('../secret'), /agent id/i);
  assert.throws(() => loadAgent('a/b'), /agent id/i);
});

test('a missing settings.yaml says how to create it', () => {
  const dir = tempDir();
  try {
    assert.throws(() => loadSettings(dir), /cp settings\.example\.yaml settings\.yaml/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('settings errors do not echo file contents', () => {
  const dir = tempDir();
  try {
    writeFile(dir, 'settings.yaml', 'allowed_speakers: [Secret Name\n');
    assert.throws(() => loadSettings(dir), (err: Error) => {
      assert.match(err.message, /settings\.yaml/);
      assert.doesNotMatch(err.message, /Secret Name/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('settings are read from settings.yaml and keys.env is loaded', () => {
  const dir = tempDir();
  try {
    writeFile(dir, 'settings.yaml', 'allowed_speakers: [Pat]\nmodel:\n  front: ollama/qwen3.5:4b\n');
    writeFile(dir, 'keys.env', 'WINGMAN_TEST_FROM_FILE=from-file\nWINGMAN_TEST_ALREADY=from-file\n');
    withEnv({ WINGMAN_TEST_FROM_FILE: undefined, WINGMAN_TEST_ALREADY: 'from-env' }, () => {
      const settings = loadSettings(dir);
      assert.deepEqual(settings, {
        allowed_speakers: ['Pat'],
        model: { front: 'ollama/qwen3.5:4b' },
        tools: {},
      });
      assert.equal(process.env.WINGMAN_TEST_FROM_FILE, 'from-file');
      assert.equal(process.env.WINGMAN_TEST_ALREADY, 'from-env');
    });
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('requireKey asks for the Anthropic key and names keys.env', () => {
  withEnv({ ANTHROPIC_API_KEY: undefined }, () => {
    assert.throws(() => requireKey('anthropic/x'), /ANTHROPIC_API_KEY[\s\S]*keys\.env/);
  });
  withEnv({ ANTHROPIC_API_KEY: 'k' }, () => {
    assert.doesNotThrow(() => requireKey('anthropic/x'));
  });
});

test('requireKey asks for the OpenAI key and never for ollama', () => {
  withEnv({ OPENAI_API_KEY: undefined }, () => {
    assert.throws(() => requireKey('openai/x'), /OPENAI_API_KEY/);
    assert.doesNotThrow(() => requireKey('ollama/x'));
  });
});
