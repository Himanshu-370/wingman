// One other person means a one-to-one call, so nobody needs to say the name.
export function shouldAnswer(text: string, agentName: string, otherPeople: number): boolean {
  if (otherPeople === 1) return true;
  // Not \b: it does not treat accented letters as word characters. \p{M} keeps combining marks inside words.
  const escaped = agentName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${escaped}(?![\\p{L}\\p{M}\\p{N}])`, 'iu').test(text);
}
