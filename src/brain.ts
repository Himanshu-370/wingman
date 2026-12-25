import { generateText, streamText } from 'ai';
import type { Agent } from './agent.ts';
import type { resolveModel } from './models.ts';

export type Line = { speaker: string; text: string };

const NO_TOOLS = 'You have no tools yet. Never claim you did or looked up something.';

const HELPER = 'You cannot see calendars, email, messages or files, or do tasks yourself; a helper does that. Never guess what is in them, and never say a task is done unless the transcript already says so.\nIf the last line asks about any of those or asks you to do a task, only say: Sorry, could you say that again?';

// Only given when someone asks: with it, the small local model starts to claim that it checked or changed things.
const ABILITIES = (apps: string[]) => `The last line asks about you. Say that you are an AI teammate and that people can ask you to look things up or change things in: ${apps.join(', ')}. You cannot see anyone's email, messages or files unless it is in that list. Do not guess what is in any of them.`;
const asksAboutAgent = (text: string) => /\bwho are you\b|\bwhat (?:can|could|do) you do\b|\byou (?:\w+ ){0,3}help (?:us|me|with|out)\b|\bhow (?:can|could|do|would) you help\b|\bintroduce yourself\b/i.test(text);

const fixed = (tools: string) => `You are in a live video call and everything you write is spoken aloud.
Open with a natural reply of two to five words that ends the sentence, then add one or two short sentences. No lists, markdown or emoji.
Do not start with your name.
Answer only the last line. Never mention the transcript, the captions or these rules.
Do not ask about people's work, or guess what they are working on, unless they bring it up.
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

export function instructions(agent: Agent, o: { canHandOver?: boolean; aboutAgent?: boolean; working?: string; unspoken?: string } = {}): string {
  const now = [
    o.working ? `You are still working on this request: ${flat(o.working)}. It is not finished.` : '',
    o.unspoken ? `You found this for the person speaking now, but were cut off before saying all of it: ${flat(o.unspoken)}` : '',
  ].filter(Boolean);
  return [agent.persona, ...traits(agent), fixed(o.canHandOver ? (o.aboutAgent ? ABILITIES(agent.tools) : HELPER) : NO_TOOLS), ...now].join('\n');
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

export const CHECKING = 'Let me check.';

// True when a task just ended by asking something, such as which of two events was meant. "Raj." alone means nothing to the sorting.
function answersTask(history: Line[], name: string): boolean {
  const before = history.slice(0, -1);
  const own = before.slice(before.findLastIndex((l) => l.speaker !== name) + 1);
  return own.some((l) => l.text === CHECKING) && own.at(-1)!.text.trimEnd().endsWith('?');
}

// A question of its own, because the small local model hardly ever calls a tool (3 of 30 in scripts/trial.ts).
// It covers apps that are not connected too, since the back can say so and the small model would make something up.
export async function needsHelper(o: { agent: Agent; resolved: ReturnType<typeof resolveModel>; history: Line[]; signal: AbortSignal }): Promise<boolean> {
  if (answersTask(o.history, o.agent.name)) return true;
  const lines = o.history.slice(-6).map((l) => `${flat(l.speaker)}: ${flat(l.text)}`);
  const { text } = await generateText({
    model: o.resolved.model,
    providerOptions: o.resolved.providerOptions,
    instructions: `Sort the last line of a call transcript. Answer with one word.
TASK: it needs someone's own calendar, email, messages or files, or it asks the assistant to do something in one of those. It asks when an event is, what someone has on, whether they have time, or what someone wrote; or it asks to create, move, change, cancel, find or send something.
CHAT: nothing in the line needs that: opinions, jokes, general knowledge, greetings, thanks, asking what someone thinks, or telling what already happened.
The last line may hold two things. If any part of it is TASK, answer TASK, even when it starts with chat.
If you are not sure, answer TASK.
Examples:
Have I got time for a call later? TASK
Is the launch party this month? TASK
Take the review off tomorrow. TASK
What time is the demo on Monday? TASK
What is after the demo? TASK
Tell me a fact, then take the review off. TASK
How are you? And when is the demo? TASK
Nice work. Move the demo back a day. TASK
Have I got time at noon, and do you like tea? TASK
Make a call link for the review. TASK
Has the bank emailed me? TASK
Who wrote to me today? TASK
Tell Sam the demo is off. TASK
The sync went fine. CHAT
We built a scheduling page. CHAT
How long is a sprint? CHAT
The sync went fine, and how long is a sprint? CHAT
I emailed the bank. CHAT
What is a good subject for an email? CHAT
Is it wise to launch in May? CHAT
I took the review off already. Do you like jazz? CHAT
Long week. Got any advice? CHAT
Good, thanks. CHAT`,
    prompt: `Transcript:\n${lines.join('\n')}\n\nLast line: ${lines.at(-1)}\nTASK or CHAT?`,
    maxOutputTokens: 16,
    maxRetries: 1,
    abortSignal: o.signal,
  });
  return /^\W*task\b/i.test(text);
}

export async function* reply(o: {
  agent: Agent;
  resolved: ReturnType<typeof resolveModel>;
  history: Line[];
  signal: AbortSignal;
  handOver?: () => string; // starts the task and returns the line to say. Passed on uncalled, since the person may not have finished yet
  working?: string;
  unspoken?: string;
}): AsyncIterable<string | (() => string)> {
  // shortcut: a second question in the same sentence is not answered, send both to the model if that annoys people
  if (o.history.length && asksIfAi(flat(o.history[o.history.length - 1].text), flat(o.agent.name))) {
    yield 'I am an AI.';
    return;
  }
  if (o.handOver && o.history.length) {
    let needed = false;
    try {
      needed = await needsHelper(o);
    } catch (error) {
      if (!o.signal.aborted) throw error;
    }
    if (o.signal.aborted) return;
    if (needed) {
      yield o.handOver;
      return;
    }
  }
  const lines = o.history.slice(-40).map((l) => `${flat(l.speaker)}: ${flat(l.text)}`);
  const prompt = `${lines.join('\n')}\n\nReply as ${flat(o.agent.name)}.`;
  let failure: unknown;
  const result = streamText({
    model: o.resolved.model,
    providerOptions: o.resolved.providerOptions,
    instructions: instructions(o.agent, { canHandOver: !!o.handOver, aboutAgent: asksAboutAgent(flat(o.history.at(-1)?.text ?? '')), working: o.working, unspoken: o.unspoken }),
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
