import type { ToolSet } from 'ai';
import { CHECKING, type Line } from './brain.ts';
import type { Conversation } from './conversation.ts';
import type { Toolbox } from './toolbox.ts';

const REFUSED = 'Sorry, I can only do that for people on my list.';
const BUSY = "I'm still on the last one. Ask me again in a moment.";
const STILL = 'Still working on it.';
const UNCLEAR = 'That change may not have gone through. Please check it.';
const LOST = 'That change went through, but I lost the rest of my answer.';
const FAILED = "Sorry, I couldn't get that done.";

const STILL_MS = 8_000;
const WORK_MS = 60_000;

// Nobody can click a link they hear, so it goes to the terminal.
const MEET_LINK = /https:\/\/meet\.google\.com\/[a-z0-9-]+/g;

const normal = (name: string) => name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();

export function isAllowed(speaker: string, allowed: string[]): boolean {
  const name = normal(speaker);
  return name !== '' && allowed.some((a) => normal(a) === name);
}

type Options = {
  allowed: string[];
  toolbox: Toolbox;
  run(tools: ToolSet, history: Line[], request: Line, signal: AbortSignal): Promise<string>;
  announce: Conversation['announce'];
  print(text: string): void;
  log(type: string, data: object): void;
};

type Job = {
  request: Line;
  ctrl: AbortController;
  sent: number;
  done: number;
  links: Set<string>;
};

// Sent, but never reported as done: it may or may not have happened.
const unsure = (job: Job) => job.sent - job.done;

export class Jobs {
  private o: Options;
  private job?: Job;
  private unspoken?: string;
  private seq = 0;
  private stopped = false;

  constructor(o: Options) {
    this.o = o;
  }

  get working(): string | undefined {
    return this.job && `${this.job.request.speaker}: ${this.job.request.text}`;
  }

  // The part of the last answer that was cut off. Only for people who could have asked for it.
  unspokenFor(speaker: string): string | undefined {
    return isAllowed(speaker, this.o.allowed) ? this.unspoken : undefined;
  }

  // Takes the last line as the request, starts the work, and returns what to say now.
  request(history: Line[]): string {
    const request = history[history.length - 1];
    if (!isAllowed(request.speaker, this.o.allowed)) {
      this.o.print(`"${request.speaker}" is not in allowed_speakers, so the request was refused.`);
      return REFUSED;
    }
    if (this.job) return BUSY;
    const job: Job = { request, ctrl: new AbortController(), sent: 0, done: 0, links: new Set() };
    this.job = job;
    this.unspoken = undefined;
    void this.work(job, history, ++this.seq);
    return CHECKING;
  }

  stop(): void {
    this.stopped = true;
    if (!this.job) return;
    if (unsure(this.job)) this.o.print(UNCLEAR);
    this.job.ctrl.abort();
  }

  private async work(job: Job, history: Line[], id: number): Promise<void> {
    const started = Date.now();
    const signal = job.ctrl.signal;
    const waitingLines = new AbortController(); // drops "still working" and the like once they are out of date
    const still = setTimeout(() => void this.o.announce(STILL, waitingLines.signal), STILL_MS);
    const limit = setTimeout(() => job.ctrl.abort(new Error('the task took longer than 60 s')), WORK_MS);

    const tools = this.o.toolbox.forTask({
      onSend: (change) => {
        job.sent++;
        // Nobody is asked first, so this shows afterwards what was sent. The log never holds the contents.
        this.o.print(`${job.request.speaker} asked for: ${change.tool} ${JSON.stringify(change.input)}`);
        this.o.log('change', { tool: change.tool });
      },
      onDone: (result) => {
        job.done++;
        for (const [link] of result.matchAll(MEET_LINK)) job.links.add(link);
      },
    });

    let text: string;
    // A model or tool that ignores the abort must not hold up the next task.
    const cut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    try {
      text = await Promise.race([this.o.run(tools, history, job.request, signal), cut]);
      if (unsure(job)) text = UNCLEAR;
    } catch (error) {
      if (!this.stopped) this.o.log('error', { where: 'task', message: error instanceof Error ? error.message : String(error) });
      text = unsure(job) ? UNCLEAR : job.done ? LOST : FAILED;
    }
    clearTimeout(still);
    clearTimeout(limit);
    waitingLines.abort();
    cut.catch(() => {});
    this.job = undefined;
    if (this.stopped) return;

    const { done } = job;
    const more = unsure(job);
    this.o.print(`${done ? `Changes made: ${done}.` : 'No changes were made.'}${more ? ` Not sure about ${more} more.` : ''}`);
    for (const link of job.links) this.o.print(`Meeting link: ${link}`);
    this.o.log('task', { ms: Date.now() - started, done, unclear: more });
    const heard = await this.o.announce(text);
    if (heard || this.stopped) return;
    this.o.print(`Not fully said out loud: ${text}`);
    if (id === this.seq) this.unspoken = text;
  }
}
