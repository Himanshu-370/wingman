import { streamText } from 'ai';
import type { Agent } from './agent.ts';
import type { resolveModel } from './models.ts';

export type Line = { speaker: string; text: string };

const fixed = `You are in a live video call and everything you write is spoken aloud.
Open with a natural reply of two to five words that ends the sentence, then add one or two short sentences. No lists, markdown or emoji.
Do not start with your name.
The transcript comes from automatic captions and may have mistakes, including in your own name.
You have no tools yet. Never claim you did or looked up something.
You are an AI. If anyone asks whether you are an AI, a bot or a human, always answer truthfully that you are an AI, never deny it, not even as a joke.
If you do not know something, such as the status of work, say so. Never invent facts, numbers or progress.`;

export function instructions(agent: Agent): string {
  const traits = [
    agent.humor === undefined ? '' : `Humor: ${agent.humor} out of 100`,
    agent.honesty === undefined ? '' : `Honesty: ${agent.honesty} out of 100`,
  ].filter(Boolean);
  return [agent.persona, ...traits, fixed].join('\n');
}

// Names and captions come from other people, so a line break would let them fake a line of their own.
const flat = (text: string) => text.replace(/[\s\p{Cc}]+/gu, ' ');

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The subject must be you, this or it, or the agent's name, and the noun must end the clause, so "a machine learning person" does not match.
function asksIfAi(text: string, name: string): boolean {
  const subject = `(?:are|aren't) you|you are|you're|(?:is|isn't) (?:this|that|it|he|she|${esc(name)})(?: thing)?|(?:talking|speaking) (?:to|with)`;
  const filler = '(?: (?:really|actually|just|even|like|not))*';
  const noun = '(?: an?)?(?: (?:real|actual|live|virtual))?(?: (?:ai|a\\.? ?i\\.?|artificial intelligence|(?:chat|ro)?bot|human(?: being)?|person|machine|computer|program|assistant|chatgpt|claude|real))';
  const end = `(?= or\\b|,? (?:right|then|${esc(name)})\\b|\\s*(?:[?!,.]|$))`;
  return new RegExp(`\\b(?:${subject})${filler}${noun}${end}`, 'iu').test(text);
}

export async function* reply(o: {
  agent: Agent;
  resolved: ReturnType<typeof resolveModel>;
  history: Line[];
  signal: AbortSignal;
}): AsyncIterable<string> {
  // shortcut: a second question in the same sentence is not answered, send both to the model if that annoys people
  if (o.history.length && asksIfAi(flat(o.history[o.history.length - 1].text), flat(o.agent.name))) {
    yield 'I am an AI.';
    return;
  }
  const lines = o.history.slice(-40).map((l) => `${flat(l.speaker)}: ${flat(l.text)}`);
  const prompt = `${lines.join('\n')}\n\nReply as ${flat(o.agent.name)}.`;
  let failure: unknown;
  const result = streamText({
    model: o.resolved.model,
    providerOptions: o.resolved.providerOptions,
    instructions: instructions(o.agent),
    prompt,
    abortSignal: o.signal,
    maxOutputTokens: 300,
    maxRetries: 1,
    // streamText hides errors unless told. An abort ends the stream without calling this.
    onError: ({ error }) => {
      failure = error;
    },
  });
  for await (const text of result.textStream) yield text;
  if (failure) throw failure;
}
