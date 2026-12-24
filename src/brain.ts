import { streamText, tool } from 'ai';
import { z } from 'zod';
import type { Agent } from './agent.ts';
import type { resolveModel } from './models.ts';

export type Line = { speaker: string; text: string };

const NO_TOOLS = 'You have no tools yet. Never claim you did or looked up something.';

const HAND_OVER = `You cannot see calendars or do tasks yourself. A helper can.
If the last line asks about someone's calendar, schedule, meetings or free time, or asks you to create, change or cancel something, call hand_over and write nothing else.
Also call hand_over if the last line answers a question you just asked about such a task, for example which of two events was meant.
For anything else, just reply. Never guess what is on a calendar, and never say a task is done unless the transcript already says so.`;

const fixed = (tools: string) => `You are in a live video call and everything you write is spoken aloud.
Open with a natural reply of two to five words that ends the sentence, then add one or two short sentences. No lists, markdown or emoji.
Do not start with your name.
The transcript comes from automatic captions and may have mistakes, including in your own name.
${tools}
You are an AI. If anyone asks whether you are an AI, a bot or a human, always answer truthfully that you are an AI, never deny it, not even as a joke.
If you do not know something, such as the status of work, say so. Never invent facts, numbers or progress.`;

// Names and captions come from other people, so a line break would let them fake a line of their own.
export const flat = (text: string) => text.replace(/[\s\p{Cc}]+/gu, ' ');

export function traits(agent: Agent): string[] {
  return [
    agent.humor === undefined ? '' : `Humor: ${agent.humor} out of 100`,
    agent.honesty === undefined ? '' : `Honesty: ${agent.honesty} out of 100`,
  ].filter(Boolean);
}

export function instructions(agent: Agent, o: { canHandOver?: boolean; working?: string; unspoken?: string } = {}): string {
  const now = [
    o.working ? `You are still working on this request: ${flat(o.working)}. It is not finished.` : '',
    o.unspoken ? `You found this for the person speaking now, but were cut off before saying all of it: ${flat(o.unspoken)}` : '',
  ].filter(Boolean);
  return [agent.persona, ...traits(agent), fixed(o.canHandOver ? HAND_OVER : NO_TOOLS), ...now].join('\n');
}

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
  handOver?: () => string; // starts the task and returns the line to say
  working?: string;
  unspoken?: string;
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
    instructions: instructions(o.agent, { canHandOver: !!o.handOver, working: o.working, unspoken: o.unspoken }),
    // No inputs on purpose: the task is always the person's own words, never the model's version of them.
    tools: o.handOver ? { hand_over: tool({ description: 'Give the last request to the helper.', inputSchema: z.object({}) }) } : undefined,
    prompt,
    abortSignal: o.signal,
    maxOutputTokens: 300,
    maxRetries: 1,
    // streamText hides errors unless told. An abort ends the stream without calling this.
    onError: ({ error }) => {
      failure = error;
    },
  });
  let spoke = false;
  for await (const part of result.fullStream) {
    if (part.type === 'text-delta') {
      spoke = true;
      yield part.text;
    }
    if (part.type === 'tool-call' && o.handOver && !o.signal.aborted) {
      const line = o.handOver();
      if (spoke) yield ' '; // keeps the line a sentence of its own
      yield line;
      return;
    }
  }
  if (failure) throw failure;
}
