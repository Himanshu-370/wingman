export type Utterance = { speaker: string; text: string; changedAt: number };

type Turn = { reported: number; text: string | null; timer?: ReturnType<typeof setTimeout> };

const words = (text: string) => text.split(/\s+/).filter(Boolean);

// Meet keeps growing one caption while the same person talks, so only words not reported yet count.
export class Turns {
  private onDone: (u: Utterance) => void;
  private pauseMs: number;
  private open = new Map<string | number, Turn>();

  constructor(onDone: (u: Utterance) => void, pauseMs = 1200) {
    this.onDone = onDone;
    this.pauseMs = pauseMs;
  }

  update({ id, speaker, text }: { id: string | number; speaker: string; text: string }): void {
    const turn = this.open.get(id) ?? { reported: 0, text: null };
    this.open.set(id, turn);
    if (turn.text === text) return; // the "final" repeat carries no new words
    turn.text = text;
    const changedAt = Date.now();
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => {
      const all = words(text);
      const fresh = all.slice(turn.reported).join(' ');
      turn.reported = all.length;
      if (fresh) this.onDone({ speaker, text: fresh, changedAt });
    }, this.pauseMs);
  }

  stop(): void {
    for (const turn of this.open.values()) clearTimeout(turn.timer);
  }
}
