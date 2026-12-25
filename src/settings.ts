import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

// read and change list the tools the agent may use. change maps each one to the read tool that shows what it is about to change,
// or to null when there is nothing to show yet.
// A tool is either a program on this machine (command) or apps reached through Composio (composio).
// set fills in fields the model left out, so that a program's own default, such as emailing every guest, is not used unseen.
export type ToolConfig = {
  command?: string;
  composio?: string[];
  args: string[];
  env: Record<string, string>;
  check?: string; // a read tool without required inputs, called once at the start
  read: string[];
  change: Record<string, string | null>;
  set: Record<string, string | number | boolean>;
  show: string[]; // the fields of an item worth reading before a yes; all of them when empty
};

export type Settings = { allowed_speakers: string[]; model: { front: string; back?: string }; tools: Record<string, ToolConfig> };

const ToolSchema = z
  .strictObject({
    command: z.string().min(1).optional(),
    composio: z.array(z.string().regex(/^[a-z0-9_-]+$/)).min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    check: z.string().optional(),
    read: z.array(z.string()).default([]),
    change: z.record(z.string(), z.string().nullable()).default({}),
    set: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
    show: z.array(z.string()).default([]),
  })
  .superRefine((t, ctx) => {
    if (!t.command === !t.composio) ctx.addIssue('needs either command or composio');
    for (const name of t.read) if (name in t.change) ctx.addIssue(`"${name}" is in both read and change`);
    for (const name of [t.check, ...Object.values(t.change)]) {
      if (name && !t.read.includes(name)) ctx.addIssue(`"${name}" must be listed under read`);
    }
  });

const SettingsSchema = z.strictObject({
  allowed_speakers: z.array(z.string()),
  model: z.strictObject({ front: z.string().min(1), back: z.string().min(1).optional() }),
  tools: z.record(z.string().regex(/^[a-z0-9-]+$/i), ToolSchema).default({}),
});

const KEY_FOR_PROVIDER = new Map([
  ['anthropic', 'ANTHROPIC_API_KEY'],
  ['openai', 'OPENAI_API_KEY'],
  ['composio', 'COMPOSIO_API_KEY'],
]);

export function loadSettings(dir = '.'): Settings {
  const file = join(dir, 'settings.yaml');
  if (!existsSync(file)) throw new Error(`${file} not found. Create it with: cp settings.example.yaml settings.yaml`);

  let data: unknown;
  try {
    data = YAML.parse(readFileSync(file, 'utf8'));
  } catch {
    // The YAML parser's own message quotes the bad line, so it is not passed on.
    throw new Error(`${file} is not valid YAML`);
  }
  const parsed = SettingsSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue.code === 'unrecognized_keys') {
      // Only plain names are shown: a key can carry escape sequences that would reach the terminal.
      const key = /^[a-z_]{1,32}$/i.test(issue.keys[0]) ? `field "${issue.keys[0]}"` : 'an unknown field';
      throw new Error(`${file}: ${key} is not allowed`);
    }
    // A key can carry escape sequences that would reach the terminal.
    const plain = (text: string) => text.replace(/[^\w ."-]/g, '?');
    const field = plain(issue.path.join('.'));
    if (issue.code === 'custom') throw new Error(`${file}: field "${field}": ${plain(issue.message)}`);
    throw new Error(field ? `${file}: field "${field}" is missing or invalid` : `${file} must hold a list of fields`);
  }

  // Variables already set in the environment win over keys.env (Node's loader never overwrites).
  const keys = join(dir, 'keys.env');
  if (existsSync(keys)) process.loadEnvFile(keys);
  return parsed.data;
}

// Takes a model ID, or just the name of a provider.
export function requireKey(id: string): void {
  const name = KEY_FOR_PROVIDER.get(id.split('/')[0]);
  if (name && !process.env[name]) throw new Error(`${name} is not set. Add it to keys.env in your Wingman folder.`);
}
