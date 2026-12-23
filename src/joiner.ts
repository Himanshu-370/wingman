import type { BrowserContext, Page } from 'playwright-core';
import { join } from '@vibeconferencing/calls';
import { playwrightHost, type PlaywrightHost } from '@vibeconferencing/calls/hosts/playwright';
import type { Meeting } from './conversation.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const LEAVE_BUTTON = '[aria-label*="Leave call" i]';
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

// Clicks Leave through click(), then waits for the button to go. Returns whether Meet confirmed it. Never throws and never runs past 12 s.
// No button means the bot is not in the call, so it returns at once.
async function leaveWith(page: Page | undefined, click: () => Promise<unknown>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), 12_000);
  });
  const attempt = (async () => {
    try {
      if (!page || (await page.locator(LEAVE_BUTTON).count()) === 0) return false;
      await click();
      const gone = await page
        .waitForFunction(() => !document.querySelector('[aria-label*="Leave call" i]'), undefined, { timeout: 8000 })
        .then(
          () => true,
          () => false,
        );
      await sleep(2000); // closing Chrome right after the click leaves a ghost bot in the call
      return gone;
    } catch {
      return false;
    }
  })();
  try {
    return await Promise.race([attempt, cut]);
  } finally {
    clearTimeout(timer);
  }
}

export async function joinMeet(
  link: string,
  o: {
    name: string;
    profile: string;
    signal: AbortSignal;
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
    call = await join(link, { name: o.name, host, timeoutMs: 180_000, signal: o.signal, onState: o.onState });
    page = meetPage(host.context);
  } catch (error) {
    // The bot may have been admitted just before the abort or failure, so leave if Meet still shows the Leave button.
    const cut = meetPage(host.context);
    await leaveWith(cut, () => cut!.locator(LEAVE_BUTTON).first().click({ timeout: 3000 }));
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
  const isBot = (name: string) => name === o.name || name === 'You';
  call.on('caption', (c) => {
    if (!isBot(c.speaker)) o.onCaption({ id: c.id, speaker: c.speaker, text: c.text });
  });
  call.on('speaking', ({ name, speaking }) => {
    if (!isBot(name)) o.onSpeaking(name, speaking);
  });
  call.on('state', (state) => {
    o.onState(state);
    if (state === 'left' || state === 'removed') {
      ended = true;
      end();
    }
  });

  return {
    play: (wav) => call.speak(wav),
    async otherPeople() {
      return (await call.participants()).filter((p) => !p.isSelf).length;
    },
    async leave() {
      // Set first: leaving emits the 'left' state, which must not count as the call ending on its own.
      leaving = true;
      // Already removed or left: the bot is out, and there is nothing to click.
      const confirmed = ended ? true : await leaveWith(page, () => call.leave());
      await host.close().catch(() => {});
      return confirmed;
    },
  };
}
