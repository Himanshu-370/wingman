export type Utterance = { speaker: string; text: string; changedAt: number };

type Turn = { reported: number; text: string | null; timer?: ReturnType<typeof setTimeout>; early?: ReturnType<typeof setTimeout> };

// Long enough to skip the gaps between words, and early enough to hide most of the thinking in the pause.
const EARLY_MS = 400;

const words = (text: string) => text.split(/\s+/).filter(Boolean);

// Meet keeps growing one caption while the same person talks, so only words not reported yet count.
export class Turns {
  private onDone: (u: Utterance) => void;
  private onPause: (u: Utterance) => void;
  private pauseMs: number;
  private open = new Map<string | number, Turn>();

  // onPause gets the words so far at a short pause. The person may still go on.
  constructor(onDone: (u: Utterance) => void, pauseMs = 1200, onPause: (u: Utterance) => void = () => {}) {
    this.onDone = onDone;
    this.onPause = onPause;
    this.pauseMs = pauseMs;
  }

  update({ id, speaker, text }: { id: string | number; speaker: string; text: string }): void {
    const turn = this.open.get(id) ?? { reported: 0, text: null };
    this.open.set(id, turn);
    if (turn.text === text) return; // the "final" repeat carries no new words
    turn.text = text;
    const changedAt = Date.now();
    const all = words(text);
    const fresh = () => all.slice(turn.reported).join(' ');
    clearTimeout(turn.early);
    clearTimeout(turn.timer);
    turn.early = setTimeout(() => {
      if (fresh()) this.onPause({ speaker, text: fresh(), changedAt });
    }, EARLY_MS);
    turn.timer = setTimeout(() => {
      const text = fresh();
      turn.reported = all.length;
      if (text) this.onDone({ speaker, text, changedAt });
    }, this.pauseMs);
  }

  stop(): void {
    for (const turn of this.open.values()) {
      clearTimeout(turn.early);
      clearTimeout(turn.timer);
    }
  }
}
