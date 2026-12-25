import type { Line } from './brain.ts';
import { shouldAnswer } from './gate.ts';
import { isAllowed } from './jobs.ts';
import { sentences } from './sentences.ts';
import type { Utterance } from './turns.ts';
import type { Voice } from './voice.ts';

export interface Meeting {
  // Must queue the clip and return its handle without waiting for anything else: a clip cannot be cancelled before then.
  play(wav: Buffer): Promise<{ done: Promise<{ cancelled: boolean }>; cancel(): Promise<void> }>;
  otherPeople(): Promise<number>;
  leave(): Promise<boolean>;
}

type Clip = Awaited<ReturnType<Meeting['play']>>;

type Answer = {
  ctrl: AbortController; // the whole answer: a newer one, an interruption or stop
  model: AbortController; // only the model call, so a slow reply is cut without touching speech
  changedAt: number;
  clips: Set<Clip>;
  finished: Promise<void>[];
  playing: boolean;
  complete: boolean; // false once any sentence failed or was cut off
  waiting?: Line[]; // what was asked, for as long as nothing was said or started in return
  timer?: ReturnType<typeof setTimeout>;
};

// Thinking that began at a short pause, before it was sure that the person had finished.
type Draft = { key: string; ctrl: AbortController; it: AsyncIterator<Said>; first: Promise<IteratorResult<Said>> };

// A function stands for something that must only start once the answer is really given, such as a task. It returns the line to say.
type Said = string | (() => string);

type Options = {
  agentName: string;
  meeting: Meeting;
  voice: Voice;
  think: (history: Line[], signal: AbortSignal) => AsyncIterable<Said>;
  log: (type: string, data: object) => void;
};

const APOLOGY = 'Sorry, I had a problem answering that.';
const REPLY_MS = 10_000;
const TALK_MS = 500;
// The prompt forbids this, but the small local model said it anyway.
const DENIES_AI = /\bI(?:['\u2019]m| am) (?:not (?:an? )?(?:AI|bot|robot|machine|computer|program)|(?:an? )?(?:real |actual )?(?:human|person))\b/i;
const MAX_SENTENCES = 3; // small models ramble, whatever the prompt says
// Captions trail the voice, and a question only counts as finished 1.2 s after its last caption. Less would talk over it.
const QUIET_MS = 1500;
const GIVE_UP_MS = 60_000;
const POLL_MS = 100;

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

export class Conversation {
  private o: Options;
  private history: Line[] = [];
  private current?: Answer;
  private seq = 0; // numbers utterances in arrival order
  private latest = 0; // the newest utterance that was addressed to us
  private talking = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  private stopped = false;
  private noiseAt = Date.now(); // when anyone last spoke, the agent included, or a caption last changed
  private draft?: Draft;
  private hints = 0;
  private announcing: Promise<unknown> = Promise.resolve();

  constructor(o: Options) {
    // A log that throws (a full disk, say) must not reject heard() or kill the process from a timer.
    this.o = {
      ...o,
      log: (type, data) => {
        try {
          o.log(type, data);
        } catch {
          // ignored on purpose
        }
      },
    };
  }

  async heard(u: Utterance): Promise<void> {
    if (this.stopped) return;
    this.history.push(this.lineOf(u));
    this.o.log('heard', { speaker: u.speaker, text: u.text });
    const id = ++this.seq;
    this.hints++; // a hint still being looked at is out of date now
    const end = this.history.length;
    let people = 2;
    try {
      people = await this.o.meeting.otherPeople();
    } catch (error) {
      this.fail('otherPeople', error);
    }
    if (this.stopped || id < this.latest) return;
    if (this.ignores(u.text, people)) return;
    this.latest = id;
    const { history, waiting } = this.withWaiting(this.history.slice(0, end));
    if (this.current) this.abort(this.current);
    await this.take(u.changedAt, (a) => {
      a.waiting = waiting;
      return this.run(a, this.reply(a, history), true);
    });
  }

  // The agent's own lines carry its name, so nobody else may use it: a guest could fake a question of the agent's.
  private lineOf(u: Utterance): Line {
    return { speaker: isAllowed(u.speaker, [this.o.agentName]) ? `${u.speaker} (guest)` : u.speaker, text: u.text };
  }

  // Someone who adds words before the answer starts is still on the same request. Without this, "Delete the standup." and then "yeah" would lose it.
  private withWaiting(history: Line[]): { history: Line[]; waiting: Line[] } {
    const last = history[history.length - 1];
    const before = this.current?.waiting ?? [];
    if (before[0]?.speaker !== last.speaker) return { history, waiting: [last] };
    const waiting = [...before, last];
    return { history: [...history.filter((l) => !waiting.includes(l)), { speaker: last.speaker, text: waiting.map((l) => l.text).join(' ') }], waiting };
  }

  // Takes the words so far at a short pause, and starts thinking about them. heard() uses that if the words stay the same.
  async expect(u: Utterance): Promise<void> {
    const hint = ++this.hints;
    this.draft?.ctrl.abort();
    this.draft = undefined;
    const people = await this.o.meeting.otherPeople().catch(() => 2);
    if (this.stopped || hint !== this.hints || this.ignores(u.text, people)) return;
    const { history } = this.withWaiting([...this.history, this.lineOf(u)]);
    const ctrl = new AbortController();
    const it = this.o.think(history, ctrl.signal)[Symbol.asyncIterator]();
    const first = it.next();
    first.catch(() => {}); // reported once the answer is needed
    this.draft = { key: JSON.stringify(history), ctrl, it, first };
  }

  private ignores(text: string, people: number): boolean {
    // A quick noise such as "yeah" must not cut off a reply.
    if (this.current?.playing && wordCount(text) <= 2 && !shouldAnswer(text, this.o.agentName, 2)) return true;
    return !shouldAnswer(text, this.o.agentName, people);
  }

  // Says something nobody is waiting for, once the call is quiet. Resolves to true if all of it was spoken.
  // The signal drops it while it still waits.
  announce(text: string, signal?: AbortSignal): Promise<boolean> {
    const ready = Date.now();
    const next = this.announcing.then(async () => {
      if (!(await this.quiet(signal))) return false;
      const once = async function* () {
        yield text;
      };
      const a = await this.take(ready, (a) => this.run(a, once(), false));
      return a.complete && !a.ctrl.signal.aborted;
    });
    this.announcing = next;
    return next;
  }

  captioned(): void {
    this.noiseAt = Date.now();
  }

  private async quiet(signal?: AbortSignal): Promise<boolean> {
    const start = Date.now();
    while (!this.stopped && !signal?.aborted && Date.now() - start < GIVE_UP_MS) {
      if (this.current || this.talking.size) this.noiseAt = Date.now();
      if (Date.now() - this.noiseAt >= QUIET_MS) return true;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    return false;
  }

  // Makes this the one thing being said, and waits until it ends or is aborted.
  private async take(changedAt: number, work: (a: Answer) => Promise<void>): Promise<Answer> {
    const a: Answer = {
      ctrl: new AbortController(),
      model: new AbortController(),
      changedAt,
      clips: new Set(),
      finished: [],
      playing: false,
      complete: true,
    };
    this.current = a;
    // A model that ignores abort must not hold up the next answer, so stop waiting as soon as this one is aborted.
    const gone = new Promise<void>((resolve) => a.ctrl.signal.addEventListener('abort', () => resolve(), { once: true }));
    await Promise.race([work(a), gone]);
    if (this.current === a) this.current = undefined;
    this.noiseAt = Date.now();
    return a;
  }

  speaking(name: string, on: boolean): void {
    if (this.stopped) return;
    this.noiseAt = Date.now();
    if (!on) {
      clearTimeout(this.talking.get(name));
      this.talking.delete(name);
      return;
    }
    if (this.talking.has(name)) return;
    const a = this.current;
    if (!a?.playing) {
      this.talking.set(name, undefined); // speech that began before playback does not interrupt it
      return;
    }
    this.talking.set(
      name,
      setTimeout(() => {
        this.talking.set(name, undefined);
        if (!a.playing) return;
        this.o.log('interrupted', { by: name });
        this.abort(a);
      }, TALK_MS),
    );
  }

  stop(): void {
    this.stopped = true;
    this.draft?.ctrl.abort();
    if (this.current) this.abort(this.current);
    for (const timer of this.talking.values()) clearTimeout(timer);
    this.talking.clear();
  }

  private async run(a: Answer, chunks: AsyncIterable<string>, isReply: boolean): Promise<void> {
    let said = 0;
    try {
      for await (const text of sentences(chunks)) {
        if (!(await this.speak(a, isReply && DENIES_AI.test(text) ? 'I am an AI.' : text, true, isReply))) {
          a.complete = false;
          break;
        }
        if (isReply && ++said === MAX_SENTENCES) break;
      }
    } catch (error) {
      if (!a.ctrl.signal.aborted) {
        this.fail('think', error);
        await this.speak(a, APOLOGY, false, true);
      }
    }
    a.model.abort();
    await Promise.all(a.finished);
    a.playing = false;
  }

  // Each wait for the next text gets the full 10 s. Synthesis and playback happen between waits, so they do not count.
  private reply(a: Answer, history: Line[]): AsyncIterable<string> {
    const draft = this.draft;
    this.draft = undefined;
    if (draft?.key === JSON.stringify(history)) {
      a.model.signal.addEventListener('abort', () => draft.ctrl.abort(), { once: true });
      let first: Draft['first'] | undefined = draft.first;
      const next = () => {
        const result = first ?? draft.it.next();
        first = undefined;
        return result;
      };
      return { [Symbol.asyncIterator]: () => ({ next: () => this.wait(a, next) }) };
    }
    draft?.ctrl.abort();
    const it = this.o.think(history, a.model.signal)[Symbol.asyncIterator]();
    return { [Symbol.asyncIterator]: () => ({ next: () => this.wait(a, () => it.next()) }) };
  }

  private wait(a: Answer, next: () => Promise<IteratorResult<Said>>): Promise<IteratorResult<string>> {
    if (a.ctrl.signal.aborted) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        a.model.abort();
        reject(new Error('no reply within 10 s'));
      }, REPLY_MS);
      a.timer = timer;
      next()
        .then(({ done, value }) => {
          if (done || a.model.signal.aborted) resolve({ done: true, value: undefined });
          else if (typeof value === 'function') {
            a.waiting = undefined;
            resolve({ done: false, value: value() });
          } else resolve({ done: false, value });
        })
        .catch(reject)
        .finally(() => clearTimeout(timer));
    });
  }

  // Returns false when the answer should stop speaking, because it was aborted or the voice failed.
  private async speak(a: Answer, text: string, remember: boolean, isReply: boolean): Promise<boolean> {
    if (a.ctrl.signal.aborted) return false;
    let wav: Buffer;
    try {
      wav = await this.o.voice.synthesize(text);
    } catch (error) {
      this.fail('voice', error);
      return false;
    }
    if (a.ctrl.signal.aborted) return false;
    const first = !a.playing;
    a.playing = true;
    let clip: Clip;
    try {
      clip = await this.o.meeting.play(wav);
    } catch (error) {
      this.fail('play', error);
      return false;
    }
    if (a.ctrl.signal.aborted) {
      void this.cancel(clip); // play() resolved after the abort, so the abort never saw this clip
      return false;
    }
    if (first) {
      const waited = Date.now() - a.changedAt;
      if (isReply) this.o.log('first-sound', { afterCaptionMs: waited });
      else this.o.log('announce-sound', { afterReadyMs: waited });
    }
    a.waiting = undefined;
    a.clips.add(clip);
    a.finished.push(
      clip.done
        .then(
          ({ cancelled }) => {
            if (cancelled) {
              a.complete = false;
              return;
            }
            if (remember) this.history.push({ speaker: this.o.agentName, text });
            this.o.log('said', { text });
          },
          (error: unknown) => {
            a.complete = false;
            this.fail('done', error);
          },
        )
        .finally(() => a.clips.delete(clip)),
    );
    return true;
  }

  private abort(a: Answer): void {
    a.ctrl.abort();
    a.model.abort();
    clearTimeout(a.timer);
    a.playing = false;
    // Cancel together: cancelling one clip alone would let the next queued clip start.
    void Promise.all([...a.clips].map((clip) => this.cancel(clip)));
  }

  private cancel(clip: Clip): Promise<void> {
    return clip.cancel().catch((error: unknown) => this.fail('cancel', error));
  }

  private fail(where: string, error: unknown): void {
    this.o.log('error', { where, message: error instanceof Error ? error.message : String(error) });
  }
}
