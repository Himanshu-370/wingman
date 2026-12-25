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
      'heard_as: [taurus, stars]',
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
      heard_as: ['taurus', 'stars'],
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

// Error text can reach the user's terminal, so it must never carry control characters.
const CONTROL = /\p{C}/u;

function messageOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    return (err as Error).message;
  }
  assert.fail('expected a throw');
}

function agentFile(front: string): string {
  const dir = tempDir();
  writeFile(dir, 'x.md', `---\n${front}\n---\nHi.\n`);
  return dir;
}

test('an escape sequence as an unknown agent field is not echoed', () => {
  const dir = agentFile('name: E\n"\\e[2J": 1');
  try {
    const message = messageOf(() => loadAgent('x', dir));
    assert.doesNotMatch(message, CONTROL);
    assert.match(message, /an unknown field/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('an escape sequence as an unknown settings key is not echoed', () => {
  const dir = tempDir();
  try {
    writeFile(dir, 'settings.yaml', '"\\e[2J": 1\nallowed_speakers: []\nmodel:\n  front: ollama/x\n');
    const message = messageOf(() => loadSettings(dir));
    assert.doesNotMatch(message, CONTROL);
    assert.match(message, /an unknown field/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a name with control characters is rejected without echoing it', () => {
  const dir = agentFile('name: "\\e[31mEvil"');
  try {
    const message = messageOf(() => loadAgent('x', dir));
    assert.doesNotMatch(message, CONTROL);
    assert.match(message, /field "name"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a blank name is rejected', () => {
  const dir = agentFile('name: "   "');
  try {
    assert.match(messageOf(() => loadAgent('x', dir)), /field "name"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a name longer than 40 characters is rejected', () => {
  const dir = agentFile(`name: ${'x'.repeat(41)}`);
  try {
    assert.match(messageOf(() => loadAgent('x', dir)), /field "name"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a voice outside letters, digits and underscores is rejected', () => {
  const dir = agentFile('name: V\nvoice: "../etc/passwd"');
  try {
    const message = messageOf(() => loadAgent('x', dir));
    assert.doesNotMatch(message, CONTROL);
    assert.match(message, /field "voice"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('broken YAML in an agent file does not quote the source', () => {
  const dir = agentFile('name: [unclosed secret-text');
  try {
    const message = messageOf(() => loadAgent('x', dir));
    assert.doesNotMatch(message, /secret-text/);
    assert.doesNotMatch(message, CONTROL);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

const CALENDAR = `    command: node
    args: [build/index.js]
    env:
      GOOGLE_OAUTH_CREDENTIALS: /Users/you/keys.json
    check: list-calendars
    read: [list-calendars, list-events, get-event]
    change: [create-event, update-event]
`;

// Loads a settings.yaml with this text under tools: calendar:.
function withTool(tool: string, fn: (load: () => ReturnType<typeof loadSettings>) => void, name = 'calendar'): void {
  const dir = tempDir();
  try {
    writeFile(dir, 'settings.yaml', `allowed_speakers: [Pat]\nmodel:\n  front: ollama/x\ntools:\n  ${name}:\n${tool}`);
    fn(() => loadSettings(dir));
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test('a full tool block loads', () => {
  withTool(CALENDAR, (load) => {
    assert.deepEqual(load().tools, {
      calendar: {
        command: 'node',
        args: ['build/index.js'],
        env: { GOOGLE_OAUTH_CREDENTIALS: '/Users/you/keys.json' },
        check: 'list-calendars',
        read: ['list-calendars', 'list-events', 'get-event'],
        change: ['create-event', 'update-event'],
        set: {},
      },
    });
  });
});

test('a tool needs only a command', () => {
  withTool('    command: node\n', (load) => {
    assert.deepEqual(load().tools, { calendar: { command: 'node', args: [], env: {}, read: [], change: [], set: {} } });
  });
});

test('mistakes in a tool block throw one line naming the field', () => {
  const cases: [string, RegExp][] = [
    ['    args: [x]\n', /tools\.calendar": needs either command or composio/],
    ['    command: node\n    composio: [gmail]\n', /needs either command or composio/],
    ['    composio: []\n', /tools\.calendar\.composio/],
    ['    composio: [gmail]\n    set: { a: [1] }\n', /tools\.calendar\.set\.a/],
    [`${CALENDAR}    shell: true\n`, /"shell" is not allowed/],
    [CALENDAR.replace('list-events,', 'update-event,'), /"update-event" is in both read and change/],
    [CALENDAR.replace('check: list-calendars', 'check: ping'), /"ping" must be listed under read/],
  ];
  for (const [text, pattern] of cases) {
    withTool(text, (load) => {
      const message = messageOf(load);
      assert.match(message, pattern);
      assert.doesNotMatch(message, /\n/);
    });
  }
});

test('a tool name with odd characters is refused without echoing them', () => {
  withTool('    command: node\n', (load) => assert.doesNotMatch(messageOf(load), CONTROL), '"a\\e[31m"');
});

test('apps through Composio load, and need the Composio key', () => {
  withTool('    composio: [googlecalendar]\n    set: { send_updates: none }\n', (load) => {
    assert.deepEqual(load().tools, { calendar: { composio: ['googlecalendar'], args: [], env: {}, read: [], change: [], set: { send_updates: 'none' } } });
  });
  const saved = process.env.COMPOSIO_API_KEY;
  delete process.env.COMPOSIO_API_KEY;
  try {
    assert.throws(() => requireKey('composio'), /COMPOSIO_API_KEY is not set/);
  } finally {
    if (saved !== undefined) process.env.COMPOSIO_API_KEY = saved;
  }
});

test('a caption language is optional and has to look like a language tag', () => {
  const dir = tempDir();
  try {
    const load = (line: string) => {
      writeFile(dir, 'settings.yaml', `allowed_speakers: [Pat]\nmodel:\n  front: ollama/x\n${line}`);
      return loadSettings(dir).caption_language;
    };
    assert.equal(load(''), undefined);
    assert.equal(load('caption_language: en-IN\n'), 'en-IN');
    assert.match(messageOf(() => load('caption_language: "Indian English"\n')), /field "caption_language"/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
