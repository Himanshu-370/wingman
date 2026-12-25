import { createMCPClient, type MCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';
import type { ToolSet } from 'ai';
import { openSession } from './composio.ts';
import type { Settings, ToolConfig } from './settings.ts';

export type Change = { tool: string; input: unknown; current?: string };
// unclear: it was sent, but nobody can say whether it happened.
export type Outcome = 'done' | 'declined' | 'unclear';

type TaskHooks = { approve(c: Change, signal: AbortSignal): Promise<boolean>; onOutcome(o: Outcome, result?: string): void };

export interface Toolbox {
  forTask(o: TaskHooks): ToolSet;
  close(): Promise<void>;
}

type Definition = Awaited<ReturnType<MCPClient['listTools']>>['tools'][number];
type Opened = { name: string; config: ToolConfig; client: MCPClient; definitions: Map<string, Definition>; tools: ToolSet };

const START_MS = 20_000;

// Text from a tool program ends up in the terminal, so it is kept to one plain line.
const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 200);
const reason = (error: unknown) => plain(error instanceof Error ? error.message : String(error));

type Result = { content?: { type: string; text?: string }[]; isError?: boolean };
const textOf = (result: unknown) => ((result as Result).content ?? []).map((part) => part.text ?? `(${part.type})`).join('\n');

// Composio puts its own verdict in the text: {"successful": false, "error": "..."}.
function verdict(result: unknown): { successful?: unknown; error?: unknown; data?: unknown } {
  try {
    return JSON.parse(textOf(result)) ?? {};
  } catch {
    return {};
  }
}
const failed = (result: unknown) => (result as Result).isError === true || verdict(result).successful === false;
const whyFailed = (result: unknown) => {
  const { error } = verdict(result);
  return plain(typeof error === 'string' ? error : textOf(result));
};

// The item as it is now, cut down to the fields worth reading. Shown whole when none of them is there.
function itemOf(result: unknown, show: string[]): string {
  const whole = verdict(result);
  const item = (whole.data ?? whole) as Record<string, unknown>;
  const kept = Object.entries(item).filter(([key]) => show.includes(key));
  return kept.length ? JSON.stringify(Object.fromEntries(kept)) : textOf(result);
}

async function transportFor(config: ToolConfig, timeout: number) {
  if (!config.composio) return new StdioMCPTransport({ command: config.command!, args: config.args, env: config.env, stderr: 'ignore' });
  const key = process.env.COMPOSIO_API_KEY ?? '';
  const session = await openSession({ apps: config.composio, tools: [...config.read, ...Object.keys(config.change)], key, signal: AbortSignal.timeout(timeout) });
  if (session.missing.length) {
    // The spaces keep the brackets out of the link when it is clicked in a terminal.
    const links = session.missing.map(({ app, link }) => `${plain(app)} ( ${link} )`).join(', ');
    throw new NotConnected(`Not connected yet: ${links}. Open each link, sign in, then join again`);
  }
  return { type: 'http' as const, url: session.url, headers: { 'x-api-key': key }, redirect: 'error' as const };
}

class NotConnected extends Error {}

async function open(name: string, config: ToolConfig, timeout: number): Promise<Opened> {
  let client: MCPClient;
  try {
    client = await createMCPClient({
      transport: await transportFor(config, timeout),
      clientName: 'wingman',
      initializationOptions: { timeout },
      onUncaughtError: () => {}, // a program that dies later makes its next call fail, which is handled there
    });
  } catch (error) {
    if (error instanceof NotConnected) throw error;
    throw new Error(`Tool "${name}" did not start: ${reason(error)}`);
  }
  try {
    const definitions = new Map<string, Definition>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ params: { cursor }, options: { timeout } });
      for (const definition of page.tools) definitions.set(definition.name, definition);
      cursor = page.nextCursor;
    } while (cursor);
    const wanted = [...config.read, ...Object.keys(config.change)];
    const missing = wanted.find((tool) => !definitions.has(tool));
    if (missing) throw new Error(`Tool "${name}" has no "${plain(missing)}". Check read and change in settings.yaml.`);
    if (config.check) {
      const result = await client.callTool({ name: config.check, arguments: {}, options: { timeout } }).catch((error: unknown) => {
        throw new Error(`Tool "${name}" started but is not working: ${reason(error)}`);
      });
      if (failed(result)) throw new Error(`Tool "${name}" started but is not working: ${whyFailed(result)}`);
    }
    const tools = client.toolsFromDefinitions({ tools: wanted.map((tool) => definitions.get(tool)!) }) as ToolSet;
    return { name, config, client, definitions, tools };
  } catch (error) {
    await client.close().catch(() => {});
    throw error;
  }
}

const propertiesOf = (definition: Definition) => (definition.inputSchema.properties ?? {}) as Record<string, { default?: unknown }>;

// What the program would fill in by itself, such as emailing every guest, has to be on screen before the yes.
function withDefaults(input: Record<string, unknown>, definition: Definition, set: ToolConfig['set']): Record<string, unknown> {
  const full = { ...input };
  for (const [key, property] of Object.entries(propertiesOf(definition))) {
    const value = set[key] ?? property.default;
    if (full[key] === undefined && value !== undefined) full[key] = value;
  }
  return full;
}

function guarded({ name, config, client, definitions, tools }: Opened, hooks: TaskHooks, turn: <T>(work: () => Promise<T>) => Promise<T>, state: { declined: boolean }): ToolSet {
  const out: ToolSet = {};
  for (const tool of config.read) out[`${name}_${tool}`] = tools[tool];
  for (const [tool, show] of Object.entries(config.change)) {
    const send = tools[tool].execute!;
    const execute: typeof send = (input, options) =>
      turn(async () => {
        const signal = options.abortSignal ?? new AbortController().signal;
        const decline = () => {
          state.declined = true;
          hooks.onOutcome('declined');
          return new Error('The person said no. Nothing was changed. Do not try again.');
        };
        signal.throwIfAborted();
        if (state.declined) throw decline();
        const full = withDefaults(input as Record<string, unknown>, definitions.get(tool)!, config.set);
        let current: string | undefined;
        if (show) {
          const known = propertiesOf(definitions.get(show)!);
          const args = Object.fromEntries(Object.entries(full).filter(([key]) => key in known));
          const result = await client.callTool({ name: show, arguments: args, options: { signal } });
          if (failed(result)) throw new Error(`Could not read the item first, so nothing was changed: ${whyFailed(result)}`);
          current = itemOf(result, config.show);
        }
        if (!(await hooks.approve({ tool: `${name}_${tool}`, input: full, current }, signal))) throw decline();
        signal.throwIfAborted();
        try {
          const result = await send(full, options);
          if (failed(result)) hooks.onOutcome('unclear');
          else hooks.onOutcome('done', textOf(result));
          return result;
        } catch (error) {
          hooks.onOutcome('unclear');
          throw error;
        }
      });
    out[`${name}_${tool}`] = { ...tools[tool], execute } as ToolSet[string];
  }
  return out;
}

export async function openToolbox(names: string[], settings: Settings, timeout = START_MS): Promise<Toolbox> {
  for (const name of names) {
    if (!Object.hasOwn(settings.tools, name)) throw new Error(`Agent tool "${plain(name)}" is not set up in settings.yaml`);
  }
  const results = await Promise.allSettled([...new Set(names)].map((name) => open(name, settings.tools[name], timeout)));
  const opened = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
  const close = async () => {
    await Promise.all(opened.map(({ client }) => client.close().catch(() => {})));
  };
  const bad = results.find((r) => r.status === 'rejected');
  if (bad) {
    await close();
    throw bad.reason;
  }
  return {
    forTask(hooks) {
      // The model may ask for several changes at once. One at a time, so a no to the first covers the rest.
      let last: Promise<unknown> = Promise.resolve();
      const turn = <T>(work: () => Promise<T>): Promise<T> => {
        const next = last.then(work);
        last = next.catch(() => {});
        return next;
      };
      const state = { declined: false };
      return Object.assign({}, ...opened.map((o) => guarded(o, hooks, turn, state)));
    },
    close,
  };
}
