// Usage: node scripts/speed.ts <model id>... [--no-kokoro]
// Times what the caller hears: model first sentence, then the agent's voice (or say) speaking it.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadAgent } from '../src/agent.ts';
import { reply } from '../src/brain.ts';
import { resolveModel } from '../src/models.ts';
import { sentences } from '../src/sentences.ts';
import { kokoroVoice, sayVoice, type Voice } from '../src/voice.ts';

const keysFile = fileURLToPath(new URL('../keys.env', import.meta.url));
if (existsSync(keysFile)) process.loadEnvFile(keysFile);

const QUESTIONS = [
  'What should we do first today?',
  'Did anyone check the login bug yet?',
  'Can you sum up the standup in one line?',
  'Is the demo still on for Friday?',
  'What is the risk if we skip the code review?',
  'Should I take the billing ticket or will you?',
  'Who is taking the release notes?',
  'Any ideas for a team lunch on Thursday?',
];

const args = process.argv.slice(2);
const modelIds = args.filter((arg) => !arg.startsWith('--'));
const noKokoro = args.includes('--no-kokoro');

const agent = loadAgent('tars');
const say = sayVoice();

function median(times: number[]): number {
  const sorted = [...times].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 ? sorted[Math.floor(mid)] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function oneLine(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0];
}

async function timed(task: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await task();
  return performance.now() - start;
}

// Milliseconds from the start of the question until the reply has its first full sentence.
async function opening(modelId: string, question: string): Promise<{ sentence: string; ms: number }> {
  const abort = new AbortController();
  const start = performance.now();
  const chunks = reply({
    agent,
    resolved: resolveModel(modelId),
    history: [{ speaker: 'Ana', text: question }],
    signal: abort.signal,
  }) as AsyncIterable<string>; // it only hands over functions when it gets handOver
  for await (const sentence of sentences(chunks)) {
    const ms = performance.now() - start;
    abort.abort(); // the rest of the reply is not needed for this measure
    return { sentence, ms };
  }
  throw new Error('reply was empty');
}

async function runModel(modelId: string, kokoro: Voice | null): Promise<void> {
  await opening(modelId, QUESTIONS[0]); // warm-up
  await say.synthesize('Ready.');
  const kokoroSums: number[] = [];
  const saySums: number[] = [];
  for (const [i, question] of QUESTIONS.entries()) {
    const { sentence, ms } = await opening(modelId, question);
    const words = sentence.split(/\s+/).length;
    const parts = [`${i + 1}. "${sentence}" (${words} ${words === 1 ? 'word' : 'words'}) first sentence ${Math.round(ms)} ms`];
    const saySpeak = await timed(() => say.synthesize(sentence));
    saySums.push(ms + saySpeak);
    parts.push(`say ${Math.round(saySpeak)} ms, sum ${Math.round(ms + saySpeak)} ms`);
    if (kokoro) {
      const kokoroSpeak = await timed(() => kokoro.synthesize(sentence));
      kokoroSums.push(ms + kokoroSpeak);
      parts.push(`kokoro ${Math.round(kokoroSpeak)} ms, sum ${Math.round(ms + kokoroSpeak)} ms`);
    }
    console.log(parts.join('; '));
  }
  if (kokoro) console.log(`kokoro ${agent.voice}: median sum ${Math.round(median(kokoroSums))} ms, slowest ${Math.round(Math.max(...kokoroSums))} ms`);
  console.log(`say: median sum ${Math.round(median(saySums))} ms, slowest ${Math.round(Math.max(...saySums))} ms`);
}

let kokoro: Voice | null = null;
if (!noKokoro) kokoro = await kokoroVoice(agent.voice);

for (const id of modelIds) {
  console.log(`\n${id}`);
  try {
    await runModel(id, kokoro);
  } catch (error) {
    console.log(`${id}: error: ${oneLine(error)}`);
  }
}
