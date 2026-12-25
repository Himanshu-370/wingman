import type { BrowserContext, Page } from 'playwright-core';
import { join, type Call, type Participant } from '@vibeconferencing/calls';
import { playwrightHost, type PlaywrightHost } from '@vibeconferencing/calls/hosts/playwright';
import type { Meeting } from './conversation.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
// The same two matches the library uses: its aria-label, and its tooltip fallback for a hidden toolbar.
const LEAVE_SELECTOR = '[aria-label*="Leave call" i], [data-tooltip="Leave call"]';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Runs in the page before the library. The library reads Meet's captions once a second, which adds up to a second to every reply.
export function fasterCaptions(): void {
  const start = window.setInterval.bind(window) as (fn: () => void, ms?: number, ...rest: unknown[]) => number;
  // Known by its caller, _observe: Meet wraps every timer's function in its own, so the function itself cannot be recognised.
  const faster = (fn: () => void, ms?: number, ...rest: unknown[]) => start(fn, ms === 1000 && /\b_observe\b/.test(new Error().stack ?? '') ? 200 : ms, ...rest);
  window.setInterval = faster as typeof window.setInterval;
}

type LanguagePage = { __vibeconfCall: { setCaptionLanguage(tag: string): Promise<{ ok: boolean; language?: string; error?: string }> } };

// Meet writes the captions in one language per person, and it is the bot's own that counts here. Returns what happened, for the terminal.
// The library can do this, but its public Call has no method for it. It clicks through Meet's settings, which can take a while.
export async function setCaptionLanguage(page: Page | undefined, tag: string): Promise<string> {
  try {
    if (!page) throw new Error('no Meet page');
    // shortcut: Meet renamed the menu in October 2026 and library 0.1.0-alpha.2 looks for the old name, so it gets that back. Drop this from alpha.4 on.
    const r = await page.evaluate((t) => {
      const rename = setInterval(() => {
        for (const menu of document.querySelectorAll('[role="combobox"]')) {
          const label = menu.getAttribute('aria-labelledby')?.split(/\s+/).map((id) => document.getElementById(id)?.textContent).join(' ');
          if (/meeting language/i.test(menu.getAttribute('aria-label') || label || '')) menu.setAttribute('aria-label', 'Language of the meeting');
        }
      }, 100);
      return (window as unknown as LanguagePage).__vibeconfCall.setCaptionLanguage(t).finally(() => clearInterval(rename));
    }, tag);
    if (r.ok) return `Caption language: ${r.language}`;
    throw new Error(r.error);
  } catch (error) {
    return `The caption language was not changed: ${error instanceof Error ? error.message : error}`;
  }
}

// The Meet tab, not a tab restored by Chrome. Undefined when there is none.
function meetPage(context: BrowserContext): Page | undefined {
  return context.pages().find((p) => {
    try {
      return new URL(p.url()).hostname === 'meet.google.com';
    } catch {
      return false;
    }
  });
}

const hasLeaveButton = (page: Page) => page.evaluate((sel) => !!document.querySelector(sel), LEAVE_SELECTOR).catch(() => false);

// A DOM click, like the library's own, so it still works when the toolbar is hidden.
const clickLeave = (page: Page) =>
  page.evaluate((sel) => {
    const button = document.querySelector<HTMLElement>(sel);
    if (!button) return false;
    button.click();
    return true;
  }, LEAVE_SELECTOR);

// Waits up to 8 s for the button to go, then 2 s more so Meet can finish leaving before Chrome closes. Returns whether it went.
async function confirmGone(page: Page): Promise<boolean> {
  const gone = await page
    .waitForFunction((sel) => !document.querySelector(sel), LEAVE_SELECTOR, { timeout: 8000 })
    .then(
      () => true,
      () => false,
    );
  await sleep(2000);
  return gone;
}

// Runs work, but never past 12 s, and never throws: a failure counts as false.
async function bounded(work: () => Promise<boolean>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 12_000);
  });
  try {
    return await Promise.race([work().catch(() => false), cut]);
  } finally {
    clearTimeout(timer);
  }
}

// Passes on who starts and stops talking, except the bot. Meet may show the bot under another name, such as its Google account's.
// shortcut: a person with exactly that name cannot interrupt by voice alone, only through their captions, until the library's events carry an id.
export function watchSpeaking(call: Call, name: string, onSpeaking: (name: string, on: boolean) => void): void {
  const own = new Set([name, 'You']);
  const learn = (people: Participant[]) => {
    for (const p of people) {
      if (!p.isSelf || own.has(p.name)) continue;
      own.add(p.name);
      onSpeaking(p.name, false); // the bot's own voice may already have been reported under this name
    }
  };
  call.on('participants', learn);
  call.on('speaking', (s) => {
    if (!own.has(s.name)) onSpeaking(s.name, s.speaking);
  });
  call.participants().then(learn).catch(() => {}); // the event above still brings the name later
}

// Leaves the call and returns whether that was confirmed. Never throws, and takes at most 12 s.
export function leaveCall(call: Call, page: Page | undefined, ended: () => boolean): Promise<boolean> {
  return bounded(async () => {
    const found = page ? await hasLeaveButton(page) : false;
    // Ended and no button: the bot is out.
    if (ended() && !found) return true;
    // The library's own leave is a no-op once it considers the call over, so the page click below does the work then.
    await call.leave().catch(() => {});
    if (!found) {
      await sleep(2000);
      return false;
    }
    if (ended()) await clickLeave(page!);
    return confirmGone(page!);
  });
}

export async function joinMeet(
  link: string,
  o: {
    name: string;
    profile: string;
    signal: AbortSignal;
    captionLanguage?: string;
    onNote(text: string): void;
    onState(s: string): void;
    onCaption(c: { id: string | number; speaker: string; text: string }): void;
    onSpeaking(name: string, on: boolean): void;
    onEnd(): void;
  },
): Promise<Meeting> {
  const before = SIGNALS.map((signal) => new Set(process.listeners(signal)));
  const host = (await playwrightHost({ userDataDir: o.profile })) as PlaywrightHost & { context: BrowserContext };
  // Playwright closes Chrome on these signals by itself, before the bot can click Leave. Its exit handler stays, so Chrome still closes on exit.
  SIGNALS.forEach((signal, i) => {
    for (const listener of process.listeners(signal)) if (!before[i].has(listener)) process.off(signal, listener);
  });

  let call: Awaited<ReturnType<typeof join>>;
  let page: Page | undefined;
  try {
    await host.context.addInitScript(fasterCaptions);
    call = await join(link, { name: o.name, host, timeoutMs: 180_000, signal: o.signal, onState: o.onState });
    page = meetPage(host.context);
  } catch (error) {
    // The bot may have been admitted just before the abort or failure, so leave if Meet still shows the Leave button.
    const cut = meetPage(host.context);
    await bounded(async () => {
      if (!cut || !(await hasLeaveButton(cut))) return false;
      await clickLeave(cut);
      return confirmGone(cut);
    });
    await host.close().catch(() => {});
    throw error;
  }

  let leaving = false;
  let ended = false;
  let over = false;
  const end = () => {
    if (leaving || over) return;
    over = true;
    o.onEnd();
  };
  // Not filtered by the learned names: Meet labels the bot's captions "You", and its account name may match a real person's.
  call.on('caption', (c) => {
    if (c.speaker !== o.name && c.speaker !== 'You') o.onCaption({ id: c.id, speaker: c.speaker, text: c.text });
  });
  watchSpeaking(call, o.name, o.onSpeaking);
  call.on('state', (state) => {
    o.onState(state);
    if (state === 'left' || state === 'removed') {
      ended = true;
      end();
    }
  });

  // Not awaited: the bot can already talk meanwhile.
  if (o.captionLanguage) void setCaptionLanguage(page, o.captionLanguage).then((note) => leaving || over || o.onNote(note));

  return {
    play: (wav) => call.speak(wav),
    async otherPeople() {
      return (await call.participants()).filter((p) => !p.isSelf).length;
    },
    async leave() {
      // Set first: leaving emits the 'left' state, which must not count as the call ending on its own.
      leaving = true;
      const confirmed = await leaveCall(call, page, () => ended);
      await host.close().catch(() => {});
      return confirmed;
    },
  };
}
