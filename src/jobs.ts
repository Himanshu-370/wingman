import type { ToolSet } from 'ai';
import type { Approver } from './approve.ts';
import { CHECKING, type Line } from './brain.ts';
import type { Conversation } from './conversation.ts';
import type { Outcome, Toolbox } from './toolbox.ts';

const REFUSED = 'Sorry, I can only do that for people on my list.';
const BUSY = "I'm still on the last one. Ask me again in a moment.";
const STILL = 'Still working on it.';
const NEEDS_YES = 'I need a yes in the terminal before I change that.';
const DECLINED = 'Okay, I left it as it was.';
const PARTLY = 'I made part of the change and left the rest. Please check what changed.';
const UNCLEAR = 'That change may not have gone through. Please check it.';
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

// A timer that can stand still while the person decides.
function workTimer(ms: number, fire: () => void) {
  let left = ms;
  let since = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    left -= Date.now() - since;
  };
  const resume = () => {
    if (timer || left <= 0) return;
    since = Date.now();
    timer = setTimeout(() => {
      timer = undefined;
      left = 0;
      fire();
    }, left);
  };
  resume();
  return { pause, resume };
}

type Options = {
  allowed: string[];
  toolbox: Toolbox;
  approver: Approver;
  run(tools: ToolSet, history: Line[], request: Line, signal: AbortSignal): Promise<string>;
  announce: Conversation['announce'];
  print(text: string): void;
  log(type: string, data: object): void;
};

type Job = {
  request: Line;
  ctrl: AbortController;
  outcomes: Outcome[];
  allowed: number; // changes that got a yes
  links: Set<string>;
};

const count = (job: Job, outcome: Outcome) => job.outcomes.filter((o) => o === outcome).length;
// A change that got a yes but never reported back may or may not have happened.
const unsure = (job: Job) => job.allowed - Math.min(job.allowed, count(job, 'done') + count(job, 'unclear')) + count(job, 'unclear');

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
    const job: Job = { request, ctrl: new AbortController(), outcomes: [], allowed: 0, links: new Set() };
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
    const still = workTimer(STILL_MS, () => void this.o.announce(STILL, waitingLines.signal));
    const limit = workTimer(WORK_MS, () => job.ctrl.abort(new Error('the task took longer than 60 s')));

    const tools = this.o.toolbox.forTask({
      approve: async (change, s) => {
        still.pause();
        limit.pause();
        const answered = new AbortController();
        void this.o.announce(NEEDS_YES, answered.signal);
        const allowed = await this.o.approver.ask(change, job.request.speaker, s);
        answered.abort();
        this.o.log('change', { tool: change.tool, allowed });
        if (allowed) job.allowed++;
        still.resume();
        limit.resume();
        return allowed;
      },
      onOutcome: (outcome, result) => {
        job.outcomes.push(outcome);
        if (outcome === 'done') for (const [link] of result?.matchAll(MEET_LINK) ?? []) job.links.add(link);
      },
    });

    let text: string;
    // A model or tool that ignores the abort must not hold up the next task.
    const cut = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    try {
      text = await Promise.race([this.o.run(tools, history, job.request, signal), cut]);
      if (unsure(job)) text = UNCLEAR;
      else if (count(job, 'declined')) text = count(job, 'done') ? PARTLY : DECLINED;
    } catch (error) {
      if (!this.stopped) this.o.log('error', { where: 'task', message: error instanceof Error ? error.message : String(error) });
      text = job.allowed || count(job, 'done') || count(job, 'unclear') ? UNCLEAR : FAILED;
    }
    still.pause();
    limit.pause();
    waitingLines.abort();
    cut.catch(() => {});
    this.job = undefined;
    if (this.stopped) return;

    const done = count(job, 'done');
    const more = unsure(job);
    this.o.print(`${done ? `Changes made: ${done}.` : 'No changes were made.'}${more ? ` Not sure about ${more} more.` : ''}`);
    for (const link of job.links) this.o.print(`Meeting link: ${link}`);
    this.o.log('task', { ms: Date.now() - started, done, declined: count(job, 'declined'), unclear: more });
    const heard = await this.o.announce(text);
    if (heard || this.stopped) return;
    this.o.print(`Not fully said out loud: ${text}`);
    if (id === this.seq) this.unspoken = text;
  }
}
