import type { BrowserContext, Page } from 'playwright-core';
import { join } from '@vibeconferencing/calls';
import { playwrightHost, type PlaywrightHost } from '@vibeconferencing/calls/hosts/playwright';
import type { Meeting } from './conversation.ts';

const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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
  let page: Page;
  try {
    call = await join(link, { name: o.name, host, timeoutMs: 180_000, signal: o.signal, onState: o.onState });
    page = host.context.pages()[0];
  } catch (error) {
    await host.close().catch(() => {});
    throw error;
  }

  let leaving = false;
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
    if (state === 'left' || state === 'removed') end();
  });

  return {
    play: (wav) => call.speak(wav),
    async otherPeople() {
      return (await call.participants()).filter((p) => !p.isSelf).length;
    },
    async leave() {
      // Set first: leaving emits the 'left' state, which must not count as the call ending on its own.
      leaving = true;
      let confirmed = false;
      try {
        await call.leave();
        confirmed = await page.waitForFunction(() => !document.querySelector('[aria-label*="Leave call" i]'), undefined, { timeout: 8000 }).then(
          () => true,
          () => false,
        );
        await sleep(2000); // closing Chrome right after the click leaves a ghost bot in the call
      } catch {
        // the page was already gone, so there is nothing more to confirm
      } finally {
        await host.close().catch(() => {});
      }
      return confirmed;
    },
  };
}
