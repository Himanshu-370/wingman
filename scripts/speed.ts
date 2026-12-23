// Usage: node scripts/speed.ts <model id>... [--no-kokoro]
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { streamText } from 'ai';
import { resolveModel } from '../src/models.ts';
import { kokoroVoice, sayVoice, type Voice } from '../src/voice.ts';

const keysFile = fileURLToPath(new URL('../keys.env', import.meta.url));
if (existsSync(keysFile)) process.loadEnvFile(keysFile);

const RUNS = 5;
const PERSONA = 'You are TARS, a calm, dry-witted teammate on a team call. Reply in one or two short spoken sentences.';
const PROMPT = 'What should we do first today?';
const VOICE_SENTENCE = 'Please check the login bug before our Friday demo tomorrow.'; // 10 words

const args = process.argv.slice(2);
const modelIds = args.filter((arg) => !arg.startsWith('--'));
const noKokoro = args.includes('--no-kokoro');

function median(times: number[]): number {
  return [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)];
}

function report(label: string, times: number[]): string {
  return `${label}: median ${Math.round(median(times))} ms, slowest ${Math.round(Math.max(...times))} ms`;
}

function oneLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

// Milliseconds from request start until the reply has its first full sentence.
async function firstSentenceMs(modelId: string): Promise<number> {
  const { model, providerOptions } = resolveModel(modelId);
  const abort = new AbortController();
  let failure: unknown;
  const start = performance.now();
  const result = streamText({
    model,
    instructions: PERSONA,
    prompt: PROMPT,
    providerOptions,
    abortSignal: abort.signal,
    onError: ({ error }) => {
      failure = error;
    },
  });
  let text = '';
  for await (const chunk of result.textStream) {
    text += chunk;
    // Needs whitespace after the mark so "3.5" and "e.g." do not end the sentence early.
    if (/[.!?]\s/.test(text)) {
      const ms = performance.now() - start;
      abort.abort();
      return ms;
    }
  }
  if (failure) throw failure;
  if (text.trim()) return performance.now() - start; // a reply that ends without a following space
  throw new Error('reply was empty');
}

async function voiceMs(voice: Voice): Promise<number> {
  const start = performance.now();
  await voice.synthesize(VOICE_SENTENCE);
  return performance.now() - start;
}

for (const id of modelIds) {
  try {
    await firstSentenceMs(id); // warm-up
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) times.push(await firstSentenceMs(id));
    console.log(report(`${id} first sentence`, times));
  } catch (error) {
    console.log(`${id}: error: ${oneLine(error)}`);
  }
}

const voices: [string, () => Promise<Voice>][] = [['say', async () => sayVoice()]];
if (!noKokoro) voices.push(['kokoro af_heart', () => kokoroVoice('af_heart')]);

for (const [name, load] of voices) {
  try {
    const voice = await load();
    await voiceMs(voice); // warm-up
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) times.push(await voiceMs(voice));
    console.log(report(`${name} 10-word sentence`, times));
  } catch (error) {
    console.log(`${name}: error: ${oneLine(error)}`);
  }
}
