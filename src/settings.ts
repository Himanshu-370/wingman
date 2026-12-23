import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

export type Settings = { allowed_speakers: string[]; model: { front: string; back?: string }; tools: Record<string, unknown> };

const SettingsSchema = z.strictObject({
  allowed_speakers: z.array(z.string()),
  model: z.strictObject({ front: z.string().min(1), back: z.string().min(1).optional() }),
  tools: z.record(z.string(), z.unknown()).default({}),
});

const KEY_FOR_PROVIDER = new Map([
  ['anthropic', 'ANTHROPIC_API_KEY'],
  ['openai', 'OPENAI_API_KEY'],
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
    const field = issue.path.join('.');
    throw new Error(field ? `${file}: field "${field}" is missing or invalid` : `${file} must hold a list of fields`);
  }

  // Variables already set in the environment win over keys.env (Node's loader never overwrites).
  const keys = join(dir, 'keys.env');
  if (existsSync(keys)) process.loadEnvFile(keys);
  return parsed.data;
}

export function requireKey(modelId: string): void {
  const name = KEY_FOR_PROVIDER.get(modelId.split('/')[0]);
  if (name && !process.env[name]) throw new Error(`${name} is not set. Add it to keys.env in your Wingman folder.`);
}
