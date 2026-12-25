import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { openSession } from '../src/composio.ts';
import type { Settings, ToolConfig } from '../src/settings.ts';
import { openToolbox, type Change, type Outcome } from '../src/toolbox.ts';

const KEY = 'ak_test-key-not-real';
const BASE = 'https://backend.composio.dev/api/v3.1/tool_router/session';
const MCP = 'https://backend.composio.dev/mcp/s1';

type Seen = { method: string; url: string; headers: Headers; body: any; redirect?: string };
type Fake = { status?: number; mcpUrl?: string; signedOut?: string[]; failing?: string[]; down?: boolean };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const DEFINITIONS = [
  { name: 'GOOGLECALENDAR_EVENTS_LIST', inputSchema: { type: 'object', properties: {} } },
  { name: 'GOOGLECALENDAR_EVENTS_GET', inputSchema: { type: 'object', properties: { event_id: { type: 'string' } } } },
  { name: 'GOOGLECALENDAR_CREATE_EVENT', inputSchema: { type: 'object', properties: { summary: { type: 'string' }, send_updates: { type: 'string' } } } },
  { name: 'GOOGLECALENDAR_DELETE_EVENT', inputSchema: { type: 'object', properties: { event_id: { type: 'string' } } } },
  { name: 'GOOGLEMEET_CREATE_MEET', inputSchema: { type: 'object', properties: {} } },
];

// Stands in for Composio: the session, the list of apps, the sign-in links and the tools themselves.
function composio(t: TestContext, o: Fake = {}) {
  const seen: Seen[] = [];
  const called: { name: string; args: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    seen.push({ method: init.method ?? 'GET', url, headers: new Headers(init.headers), body, redirect: init.redirect });
    if (o.down) throw new TypeError('fetch failed');
    if (o.status) return json({ error: { message: `Refused ${KEY}` } }, o.status);
    if (url === BASE) return json({ session_id: 's1', mcp: { type: 'http', url: o.mcpUrl ?? MCP } }, 201);
    if (url.startsWith(`${BASE}/s1/toolkits`)) {
      const app = (slug: string, name: string) => ({ slug, name, is_no_auth: false, connected_account: o.signedOut?.includes(slug) ? null : { id: 'c', status: 'ACTIVE' } });
      return json({ items: [app('googlecalendar', 'Google Calendar'), app('googlemeet', 'Google Meet')] });
    }
    if (url === `${BASE}/s1/link`) return json({ redirect_url: `https://connect.composio.dev/link/lk_${body.toolkit}` }, 201);
    if (url !== MCP || init.method !== 'POST') return new Response(null, { status: 405 });
    if (body.id === undefined) return new Response(null, { status: 202 });
    const result = (value: object) => json({ jsonrpc: '2.0', id: body.id, result: value });
    if (body.method === 'initialize') return result({ protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'c', version: '1' } });
    if (body.method === 'tools/list') return result({ tools: DEFINITIONS });
    if (body.method === 'tools/call') {
      const { name, arguments: args } = body.params;
      called.push({ name, args });
      // Marked as failed only in the text, the case that is easy to miss.
      const bad = o.failing?.includes(name);
      return result({ content: [{ type: 'text', text: JSON.stringify(bad ? { successful: false, data: {}, error: 'Sign-in\nended' } : { successful: true, data: { summary: 'Lunch', etag: 'x1', start: { dateTime: '2026-12-26T11:30:00Z' } }, log_id: 'l1' }) }] });
    }
    return json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } });
  });
  return { seen, called };
}

const session = (tools = ['GOOGLECALENDAR_EVENTS_LIST', 'GOOGLEMEET_CREATE_MEET'], key = KEY) =>
  openSession({ apps: ['googlecalendar', 'googlemeet'], tools, key, signal: AbortSignal.timeout(5000) });
const messageOf = (promise: Promise<unknown>) => promise.then(() => assert.fail('it should have thrown'), (error: Error) => error.message);

test('a session asks for exactly the listed apps and tools, with everything else off and no name in it', async (t) => {
  const { seen } = composio(t);
  assert.deepEqual(await session(), { url: MCP, missing: [] });
  assert.equal(seen[0].url, BASE);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].headers.get('x-api-key'), KEY);
  assert.deepEqual(seen[0].body, {
    user_id: 'wingman',
    toolkits: { enable: ['googlecalendar', 'googlemeet'] },
    tools: { googlecalendar: { enable: ['GOOGLECALENDAR_EVENTS_LIST'] }, googlemeet: { enable: ['GOOGLEMEET_CREATE_MEET'] } },
    manage_connections: { enable: false },
    workbench: { enable: false },
    preload: { tools: 'all' },
    search: { enable: false },
    execute: { enable_multi_execute: false },
  });
  assert.ok(seen.every((s) => s.redirect === 'error'));
});

test('an app that is not signed in comes back with its sign-in link', async (t) => {
  composio(t, { signedOut: ['googlemeet'] });
  assert.deepEqual((await session()).missing, [{ app: 'Google Meet', link: 'https://connect.composio.dev/link/lk_googlemeet' }]);
});

test('a tool of an app that is not listed is named, and nothing is sent', async (t) => {
  const { seen } = composio(t);
  assert.match(await messageOf(session(['GMAIL_SEND_EMAIL'])), /"GMAIL_SEND_EMAIL" belongs to none of the apps/);
  assert.equal(seen.length, 0);
});

test('a session on another address is refused, so the key cannot go there', async (t) => {
  for (const mcpUrl of ['https://evil.example/mcp', 'http://backend.composio.dev/mcp', 'https://backend.composio.dev.evil.example/mcp']) {
    composio(t, { mcpUrl });
    assert.match(await messageOf(session()), /unexpected address/);
    t.mock.restoreAll();
  }
});

test('a wrong key, a used-up limit and no internet each give one line without the key', async (t) => {
  for (const [fake, pattern] of [[{ status: 401 }, /COMPOSIO_API_KEY was refused/], [{ status: 429 }, /limit/], [{ status: 500 }, /answered 500/], [{ down: true }, /could not be reached/]] as const) {
    composio(t, fake);
    const message = await messageOf(session());
    assert.match(message, pattern);
    assert.doesNotMatch(message, /\n|ak_test/);
    t.mock.restoreAll();
  }
});

test('a "For You" key is explained before anything is sent', async (t) => {
  const { seen } = composio(t);
  assert.match(await messageOf(session(undefined, 'ck_test-key-not-real')), /project key.*ak_/);
  assert.equal(seen.length, 0);
});

// ---- The toolbox on top of it

const CONFIG: ToolConfig = {
  composio: ['googlecalendar', 'googlemeet'],
  args: [],
  env: {},
  check: 'GOOGLECALENDAR_EVENTS_LIST',
  read: ['GOOGLECALENDAR_EVENTS_LIST', 'GOOGLECALENDAR_EVENTS_GET'],
  change: { GOOGLECALENDAR_CREATE_EVENT: null, GOOGLECALENDAR_DELETE_EVENT: 'GOOGLECALENDAR_EVENTS_GET', GOOGLEMEET_CREATE_MEET: null },
  set: { send_updates: 'none' },
  show: ['summary', 'start'],
};

async function open(t: TestContext, fake: Fake = {}) {
  const saved = process.env.COMPOSIO_API_KEY;
  process.env.COMPOSIO_API_KEY = KEY;
  t.after(() => {
    if (saved === undefined) delete process.env.COMPOSIO_API_KEY;
    else process.env.COMPOSIO_API_KEY = saved;
  });
  const server = composio(t, fake);
  const settings: Settings = { allowed_speakers: ['Ana'], model: { front: 'ollama/x' }, tools: { calendar: CONFIG } };
  const box = await openToolbox(['calendar'], settings, 3000);
  t.after(() => box.close());
  const asked: Change[] = [];
  const outcomes: Outcome[] = [];
  const tools = box.forTask({
    approve: async (change) => {
      asked.push(change);
      return true;
    },
    onOutcome: (o) => outcomes.push(o),
  });
  const run = async (name: string, input: object) => tools[`calendar_${name}`].execute!(input, { toolCallId: 'c', messages: [], context: undefined as never });
  return { ...server, tools, asked, outcomes, run };
}

test('the listed tools work over the internet, with the key only sent to Composio and no redirects', async (t) => {
  const { tools, seen, run } = await open(t);
  assert.equal(Object.keys(tools).length, 5);
  assert.match(JSON.stringify(await run('GOOGLECALENDAR_EVENTS_LIST', {})), /Lunch/);
  for (const s of seen) {
    assert.equal(new URL(s.url).host, 'backend.composio.dev');
    assert.equal(s.redirect, 'error');
  }
});

test('a set value fills a gap, shows before the yes, and never overrules the request', async (t) => {
  const { asked, called, run } = await open(t);
  await run('GOOGLECALENDAR_CREATE_EVENT', { summary: 'Lunch' });
  await run('GOOGLECALENDAR_CREATE_EVENT', { summary: 'Lunch', send_updates: 'all' });
  await run('GOOGLEMEET_CREATE_MEET', {});
  const inputs = [{ summary: 'Lunch', send_updates: 'none' }, { summary: 'Lunch', send_updates: 'all' }, {}];
  assert.deepEqual(asked.map((a) => a.input), inputs);
  assert.deepEqual(called.slice(1).map((c) => c.args), inputs);
});

test('before a yes, only the fields worth reading are shown, or all of them if none is there', async (t) => {
  const { asked, run } = await open(t);
  await run('GOOGLECALENDAR_DELETE_EVENT', { event_id: 'e1' });
  assert.deepEqual(JSON.parse(asked[0].current!), { summary: 'Lunch', start: { dateTime: '2026-12-26T11:30:00Z' } });
  CONFIG.show = ['title'];
  t.after(() => (CONFIG.show = ['summary', 'start']));
  t.mock.restoreAll();
  const second = await open(t);
  await second.run('GOOGLECALENDAR_DELETE_EVENT', { event_id: 'e1' });
  assert.match(second.asked[0].current!, /etag/);
});

test('a failure that only the text admits counts as a failure', async (t) => {
  const { asked, outcomes, run } = await open(t, { failing: ['GOOGLECALENDAR_EVENTS_GET', 'GOOGLECALENDAR_CREATE_EVENT'] });
  await run('GOOGLECALENDAR_CREATE_EVENT', { summary: 'Lunch' });
  assert.deepEqual(outcomes, ['unclear']);
  await assert.rejects(run('GOOGLECALENDAR_DELETE_EVENT', { event_id: 'e1' }), /nothing was changed: Sign-in ended$/);
  assert.equal(asked.length, 1);
});

test('a failing check and an app that is not signed in stop the start', async (t) => {
  assert.equal(await messageOf(open(t, { failing: ['GOOGLECALENDAR_EVENTS_LIST'] })), 'Tool "calendar" started but is not working: Sign-in ended');
  t.mock.restoreAll();
  assert.equal(
    await messageOf(open(t, { signedOut: ['googlecalendar', 'googlemeet'] })),
    'Not connected yet: Google Calendar ( https://connect.composio.dev/link/lk_googlecalendar ), Google Meet ( https://connect.composio.dev/link/lk_googlemeet ). Open each link, sign in, then join again',
  );
});
