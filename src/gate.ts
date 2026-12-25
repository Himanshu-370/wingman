const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Captions often get the name wrong: "TARS" came out as "Taurus", "haters" and "Armtars" in real calls.
// Only listed versions count. Taking any word that ends in the name also turned "avatars" and "guitars" into "TARS".
// A wrong name only counts where someone would call the agent: on its own between punctuation, or before a request.
// Without that, "the stars are out" would wake it.
export function fixName(text: string, agentName: string, heardAs: string[]): string {
  const wrong = heardAs.map(esc).join('|');
  if (!wrong) return text;
  const lead = '(?:(?:hey|hi|hello|ok|okay|um|uh|so|cool|also|and|but|well|yes|no|please|thanks|thank you)[\\s,]+)*';
  const request = '(?:can|could|would|will) you|please|what|when|where|who|how|tell';
  return text.replace(new RegExp(`((?:^|[.,!?;:])\\s*${lead})(?:${wrong})(?=\\s*(?:[.,!?;:]|$)|\\s+(?:${request})(?!\\p{L}))`, 'giu'), (_, before: string) => before + agentName);
}

// One other person means a one-to-one call, so nobody needs to say the name.
export function shouldAnswer(text: string, agentName: string, otherPeople: number): boolean {
  if (otherPeople === 1) return true;
  // Not \b: it does not treat accented letters as word characters. \p{M} keeps combining marks inside words.
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${esc(agentName)}(?![\\p{L}\\p{M}\\p{N}])`, 'iu').test(text);
}
