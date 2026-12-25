import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

export type Agent = { name: string; heard_as?: string[]; voice: string; humor?: number; honesty?: number; tools: string[]; persona: string };

// Agent files can come from strangers, so unknown fields are rejected rather than ignored.
const FrontMatter = z.strictObject({
  name: z.string().trim().min(1).max(40).regex(/^\P{C}+$/u),
  heard_as: z.array(z.string().trim().min(1).max(40)).optional(), // how captions get the name wrong
  voice: z.string().regex(/^[a-z0-9_]+$/i).default('af_heart'),
  humor: z.number().min(0).max(100).optional(),
  honesty: z.number().min(0).max(100).optional(),
  tools: z.array(z.string()).default([]),
});

export function loadAgent(id: string, dir = 'agents'): Agent {
  if (!/^[a-z0-9-]+$/i.test(id)) throw new Error(`Invalid agent id "${id}": use letters, digits and dashes`);
  const file = join(dir, `${id}.md`);
  if (!existsSync(file)) throw new Error(`${file} not found. Check the agent name, or create the file.`);
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)^---(?:\n|$)([\s\S]*)$/m.exec(text);
  if (!match) throw new Error(`${file}: missing front matter (the --- lines at the top)`);

  let data: unknown;
  try {
    data = YAML.parse(match[1]);
  } catch {
    // The YAML parser's own message quotes the bad line, so it is not passed on.
    throw new Error(`${file}: front matter is not valid YAML`);
  }
  const parsed = FrontMatter.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue.code === 'unrecognized_keys') {
      // Only plain names are shown: a key can carry escape sequences that would reach the terminal.
      const key = /^[a-z_]{1,32}$/i.test(issue.keys[0]) ? `field "${issue.keys[0]}"` : 'an unknown field';
      throw new Error(`${file}: ${key} is not allowed`);
    }
    const field = issue.path.join('.');
    throw new Error(field ? `${file}: field "${field}" is missing or invalid` : `${file}: front matter is not a list of fields`);
  }

  const persona = match[2].trim();
  if (!persona) throw new Error(`${file}: persona (the text after the front matter) is empty`);
  return { ...parsed.data, persona };
}
