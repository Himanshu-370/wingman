import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { KokoroTTS } from 'kokoro-js';

export interface Voice {
  synthesize(text: string): Promise<Buffer>;
}

type KokoroVoice = NonNullable<NonNullable<Parameters<KokoroTTS['generate']>[1]>['voice']>;

export async function kokoroVoice(name: string): Promise<Voice> {
  const events = ['uncaughtException', 'unhandledRejection'] as const;
  const before = events.map((event) => new Set(process.listeners(event)));
  try {
    // Loaded here, not at the top, so a machine without Kokoro can still use say.
    const { KokoroTTS } = await import('kokoro-js');
    const tts = await KokoroTTS.from_pretrained('onnx-community/Kokoro-82M-v1.0-ONNX', { dtype: 'fp32', device: 'cpu' });
    // kokoro-js prints its whole voice table before it throws for an unknown name, so check first.
    if (!Object.hasOwn(tts.voices, name)) throw new Error(`Kokoro has no voice named "${name}"`);
    const voice = name as KokoroVoice;
    // The first clip is slow while the model warms up, so pay that cost before the call starts.
    await tts.generate('Ready.', { voice });
    return {
      async synthesize(text) {
        const audio = await tts.generate(text, { voice });
        return Buffer.from(audio.toWav());
      },
    };
  } finally {
    // phonemizer adds listeners that make every unhandled rejection fatal, so a stray error would end the process before the bot left the call.
    events.forEach((event, i) => {
      for (const listener of process.listeners(event)) if (!before[i].has(listener)) process.off(event, listener);
    });
  }
}

// Makes one fixed line ahead of time, so that it can be said without a wait.
export async function prepared(voice: Voice, line: string): Promise<Voice> {
  const wav = await voice.synthesize(line);
  return { synthesize: async (text) => (text === line ? wav : voice.synthesize(text)) };
}

export function sayVoice(): Voice {
  return {
    async synthesize(text) {
      const file = join(tmpdir(), `wingman-${randomUUID()}.wav`);
      try {
        // Text goes in on stdin so it is never read as an option, even when it starts with "-".
        await new Promise<void>((resolve, reject) => {
          const child = spawn('say', ['-f', '-', '-o', file, '--data-format=LEI16@24000']);
          child.on('error', reject);
          child.stdin.on('error', reject); // say can exit before it reads all of stdin
          child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`say exited with ${code}`))));
          child.stdin.end(text);
        });
        return await readFile(file);
      } finally {
        await rm(file, { force: true });
      }
    },
  };
}
