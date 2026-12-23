const abbreviations = new Set(['mr', 'mrs', 'ms', 'dr', 'st', 'vs', 'e.g', 'i.e']);

// Index just past the first sentence end in text, or -1. A mark only ends a sentence when whitespace follows it.
function boundary(text: string): number {
  for (const m of text.matchAll(/[.!?]\s/g)) {
    const i = m.index;
    const word = text.slice(0, i).match(/\S*$/)?.[0].toLowerCase() ?? '';
    if (!abbreviations.has(word)) return i + 1;
  }
  return -1;
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

// Yields each sentence as soon as it is complete. Leaving the loop early closes the source.
export async function* sentences(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let buffer = '';
  for await (const chunk of chunks) {
    buffer += chunk.replace(/[*_#`]/g, '');
    let end: number;
    while ((end = boundary(buffer)) !== -1) {
      const sentence = buffer.slice(0, end).trim();
      buffer = buffer.slice(end);
      if (hasWords(sentence)) yield sentence;
    }
  }
  const rest = buffer.trim();
  if (hasWords(rest)) yield rest;
}
