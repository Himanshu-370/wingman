import type { Line } from './brain.ts';
import { shouldAnswer } from './gate.ts';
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
  timer?: ReturnType<typeof setTimeout>;
};

type Options = {
  agentName: string;
  meeting: Meeting;
  voice: Voice;
  think: (history: Line[], signal: AbortSignal) => AsyncIterable<string>;
  log: (type: string, data: object) => void;
};

const APOLOGY = 'Sorry, I had a problem answering that.';
const REPLY_MS = 10_000;
const TALK_MS = 500;

const wordCount = (text: string) => text.split(/\s+/).filter(Boolean).length;

export class Conversation {
  private o: Options;
  private history: Line[] = [];
  private current?: Answer;
  private seq = 0; // numbers utterances in arrival order
  private latest = 0; // the newest utterance that was addressed to us
  private talking = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  private stopped = false;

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
    this.history.push({ speaker: u.speaker, text: u.text });
    this.o.log('heard', { speaker: u.speaker, text: u.text });
    const id = ++this.seq;
    const end = this.history.length;
    let people = 2;
    try {
      people = await this.o.meeting.otherPeople();
    } catch (error) {
      this.fail('otherPeople', error);
    }
    if (this.stopped || id < this.latest) return;
    // A quick noise such as "yeah" must not cut off a reply.
    if (this.current?.playing && wordCount(u.text) <= 2 && !shouldAnswer(u.text, this.o.agentName, 2)) return;
    if (!shouldAnswer(u.text, this.o.agentName, people)) return;
    this.latest = id;
    if (this.current) this.abort(this.current);
    const a: Answer = {
      ctrl: new AbortController(),
      model: new AbortController(),
      changedAt: u.changedAt,
      clips: new Set(),
      finished: [],
      playing: false,
    };
    this.current = a;
    // A model that ignores abort must not hold up the next answer, so stop waiting as soon as this one is aborted.
    const gone = new Promise<void>((resolve) => a.ctrl.signal.addEventListener('abort', () => resolve(), { once: true }));
    await Promise.race([this.run(a, this.history.slice(0, end)), gone]);
  }

  speaking(name: string, on: boolean): void {
    if (this.stopped) return;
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
    if (this.current) this.abort(this.current);
    for (const timer of this.talking.values()) clearTimeout(timer);
    this.talking.clear();
  }

  private async run(a: Answer, history: Line[]): Promise<void> {
    try {
      for await (const text of sentences(this.reply(a, history))) {
        if (!(await this.speak(a, text))) break;
      }
    } catch (error) {
      if (!a.ctrl.signal.aborted) {
        this.fail('think', error);
        await this.speak(a, APOLOGY, false);
      }
    }
    a.model.abort();
    await Promise.all(a.finished);
    a.playing = false;
  }

  // Each wait for the next text gets the full 10 s. Synthesis and playback happen between waits, so they do not count.
  private reply(a: Answer, history: Line[]): AsyncIterable<string> {
    const it = this.o.think(history, a.model.signal)[Symbol.asyncIterator]();
    return { [Symbol.asyncIterator]: () => ({ next: () => this.wait(a, it) }) };
  }

  private wait(a: Answer, it: AsyncIterator<string>): Promise<IteratorResult<string>> {
    if (a.ctrl.signal.aborted) return Promise.resolve({ done: true, value: undefined });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        a.model.abort();
        reject(new Error('no reply within 10 s'));
      }, REPLY_MS);
      a.timer = timer;
      it.next().then(
        (result) => {
          clearTimeout(timer);
          resolve(result);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }

  // Returns false when the answer should stop speaking, because it was aborted or the voice failed.
  private async speak(a: Answer, text: string, fromModel = true): Promise<boolean> {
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
    if (first) this.o.log('first-sound', { afterCaptionMs: Date.now() - a.changedAt });
    a.clips.add(clip);
    a.finished.push(
      clip.done
        .then(
          ({ cancelled }) => {
            if (cancelled) return;
            if (fromModel) this.history.push({ speaker: this.o.agentName, text });
            this.o.log('said', { text });
          },
          (error: unknown) => this.fail('done', error),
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
