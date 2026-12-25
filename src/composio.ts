import { z } from 'zod';

// Everything that is special about Composio. The tools themselves speak MCP, which toolbox.ts handles for any program or address.
const ORIGIN = 'https://backend.composio.dev';
const SESSIONS = `${ORIGIN}/api/v3.1/tool_router/session`;

const Session = z.object({ session_id: z.string(), mcp: z.object({ url: z.string() }) });
const Apps = z.object({
  items: z.array(z.object({ slug: z.string(), name: z.string(), is_no_auth: z.boolean().optional(), connected_account: z.object({ status: z.string() }).nullish() })),
});
const Link = z.object({ redirect_url: z.url({ protocol: /^https$/ }) });

export async function openSession(o: { apps: string[]; tools: string[]; key: string; signal: AbortSignal }): Promise<{ url: string; missing: { app: string; link: string }[] }> {
  if (o.key.startsWith('ck_')) throw new Error('COMPOSIO_API_KEY is a "For You" key. Wingman needs a project key, which starts with ak_');
  const stray = o.tools.find((tool) => !o.apps.some((app) => belongs(tool, app)));
  if (stray) throw new Error(`"${stray}" belongs to none of the apps listed under composio`);

  async function call<T>(schema: z.ZodType<T>, path: string, body?: object): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${SESSIONS}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-api-key': o.key, 'content-type': 'application/json' },
        body: body && JSON.stringify(body),
        redirect: 'error', // a redirect would carry the key to another address
        signal: o.signal,
      });
    } catch {
      throw new Error('Composio could not be reached. Check your internet connection');
    }
    if (response.status === 401 || response.status === 403) throw new Error('COMPOSIO_API_KEY was refused. Check the key and its permissions in keys.env');
    if (response.status === 429) throw new Error('Composio says its limit is used up for now');
    if (!response.ok) throw new Error(`Composio answered ${response.status}`);
    const parsed = schema.safeParse(await response.json().catch(() => undefined));
    if (!parsed.success) throw new Error('Composio gave an answer that Wingman does not understand');
    return parsed.data;
  }

  const session = await call(Session, '', {
    user_id: 'wingman', // the same for everyone, since each person has their own key. Never a name or an address
    toolkits: { enable: o.apps },
    tools: Object.fromEntries(o.apps.map((app) => [app, { enable: o.tools.filter((tool) => belongs(tool, app)) }])),
    manage_connections: { enable: false },
    workbench: { enable: false },
    preload: { tools: 'all' },
    search: { enable: false },
    execute: { enable_multi_execute: false },
  });
  if (URL.parse(session.mcp.url)?.origin !== ORIGIN) throw new Error('Composio gave an unexpected address, so the key was not sent there');

  const id = encodeURIComponent(session.session_id);
  const { items } = await call(Apps, `/${id}/toolkits?limit=50`);
  const signedOut = items.filter((app) => o.apps.includes(app.slug) && !app.is_no_auth && app.connected_account?.status !== 'ACTIVE');
  const missing = await Promise.all(signedOut.map(async (app) => ({ app: app.name, link: (await call(Link, `/${id}/link`, { toolkit: app.slug })).redirect_url })));
  return { url: session.mcp.url, missing };
}

const belongs = (tool: string, app: string) => tool.toLowerCase().startsWith(`${app.toLowerCase()}_`);
