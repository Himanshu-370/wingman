// A tiny stdio tool program for tests. It notes its process id, two environment variables and every call in the file LOG names.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const log = (entry: object) => appendFileSync(process.env.LOG!, `${JSON.stringify(entry)}\n`);
log({ pid: process.pid, extra: process.env.EXTRA, key: process.env.ANTHROPIC_API_KEY });
if (process.env.MODE === 'exit') process.exit(3);

const id = { eventId: { type: 'string' } };
const tools = [
  { name: 'list', inputSchema: { type: 'object', properties: {} } },
  { name: 'sick', inputSchema: { type: 'object', properties: {} } },
  { name: 'get', inputSchema: { type: 'object', properties: id } },
  { name: 'set', inputSchema: { type: 'object', properties: { ...id, title: { type: 'string' }, sendUpdates: { type: 'string', enum: ['all', 'none'], default: 'all' } } } },
  { name: 'broken', inputSchema: { type: 'object', properties: id } },
  { name: 'hang', inputSchema: { type: 'object', properties: id } },
  { name: 'secret', inputSchema: { type: 'object', properties: {} } },
];

const text = (value: string, isError = false) => ({ content: [{ type: 'text', text: value }], isError });

function call(name: string, args: Record<string, unknown>) {
  if (name === 'list') return text('one, two');
  if (name === 'sick') return text('Signed out.\nPlease sign in \u001b[31magain', true);
  if (name === 'get') return args.eventId === 'gone' ? text('Event not found', true) : text(`Event ${args.eventId}: Lunch`);
  if (name === 'broken') return text('It failed', true);
  return text('ok');
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return; // a notification
  const send = (body: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body })}\n`);
  if (process.env.MODE === 'silent') return;
  if (message.method === 'initialize') {
    send({ result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } } });
  } else if (message.method === 'tools/list') {
    send({ result: { tools } });
  } else if (message.method === 'tools/call') {
    const { name, arguments: args = {} } = message.params;
    log({ call: name, args });
    if (name !== 'hang') send({ result: call(name, args) });
  } else {
    send({ error: { code: -32601, message: 'Method not found' } });
  }
});
