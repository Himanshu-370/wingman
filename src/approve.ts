import type { Change } from './toolbox.ts';

const MAX = 4000;

// Event titles and names come from strangers. Hidden characters could turn text around or hide part of it, so they are spelled out.
const visible = (text: string) => text.replace(/[^\P{C}\n]|[\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
const indented = (text: string) => visible(text).split('\n').map((line) => `  ${line}`).join('\n');

const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/;
// Calendars often answer in UTC, which is easy to misread.
const localTime = (_: string, value: unknown) => (typeof value === 'string' && TIME.test(value) ? `${new Date(value).toLocaleString('sv-SE').slice(0, 16)} (your time)` : value);

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text, localTime), null, 2);
  } catch {
    return text;
  }
}

export class Approver {
  private o: { print(text: string): void; interactive: boolean; timeoutMs?: number };
  private answer?: (text: string) => void;
  private last: Promise<unknown> = Promise.resolve();

  constructor(o: { print(text: string): void; interactive: boolean; timeoutMs?: number }) {
    this.o = o;
  }

  get pending(): boolean {
    return this.answer !== undefined;
  }

  ask(c: Change, by: string, signal: AbortSignal): Promise<boolean> {
    const next = this.last.then(() => this.question(c, by, signal));
    this.last = next;
    return next;
  }

  // Takes a typed line. Returns false when no question is waiting for one.
  line(text: string): boolean {
    if (!this.answer) return false;
    this.answer(text);
    return true;
  }

  private question(c: Change, by: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.o.interactive) {
      this.o.print('A change was asked for, but a yes needs a terminal to type in. Nothing was changed.');
      return Promise.resolve(false);
    }
    const input = JSON.stringify(c.input, null, 2);
    if (input.length > MAX) {
      this.o.print(`${visible(by)} asked for a change that is too long to show (${visible(c.tool)}). Nothing was changed.`);
      return Promise.resolve(false);
    }
    const current = c.current === undefined ? undefined : pretty(c.current);
    this.o.print(
      [
        `\n--- ${visible(by)} asked for a change ---`,
        `Tool: ${visible(c.tool)}`,
        ...(current === undefined ? [] : [`Now:\n${indented(current.length > MAX ? `${current.slice(0, MAX)} (cut)` : current)}`]),
        `Change:\n${indented(input)}`,
        'Anything the tool does beyond these fields is up to the tool.',
        'Type yes and press Enter to allow it. Anything else means no.',
      ].join('\n'),
    );
    return new Promise((resolve) => {
      const end = (allowed: boolean, note: string) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stopped);
        this.answer = undefined;
        this.o.print(note);
        resolve(allowed);
      };
      const stopped = () => end(false, 'Stopped. Nothing was changed.');
      const timer = setTimeout(() => end(false, 'No answer in time. Nothing was changed.'), this.o.timeoutMs ?? 120_000);
      signal.addEventListener('abort', stopped, { once: true });
      this.answer = (text) => {
        const allowed = text.trim().toLowerCase() === 'yes';
        end(allowed, allowed ? 'Allowed.' : 'Nothing was changed.');
      };
    });
  }
}
