const abbreviations = new Set(['mr', 'mrs', 'ms', 'dr', 'st', 'vs', 'e.g', 'i.e']);

// Index of the whitespace that ends the first sentence in text, or -1. The mark may be followed by closing quotes or brackets.
function boundary(text: string): number {
  for (const m of text.matchAll(/[.!?]["'”’)\]]*\s/g)) {
    const word = text.slice(0, m.index).match(/[^\s"'“”‘’()[\]]*$/)?.[0].toLowerCase() ?? '';
    if (!abbreviations.has(word)) return m.index + m[0].length - 1;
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
