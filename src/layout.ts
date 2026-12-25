const WIDTH = 76;

/** Breaks a text between words, so that a terminal doesn't break it inside one. A longer word, such as an address, stays whole. */
export function wrap(text: string, first = '', rest = first): string {
  const lines: string[] = [];
  let line = first;
  let isEmpty = true;
  for (const word of text.split(' ')) {
    if (!isEmpty && line.length + 1 + word.length > WIDTH) {
      lines.push(line);
      line = rest;
      isEmpty = true;
    }
    line += isEmpty ? word : ` ${word}`;
    isEmpty = false;
  }
  return [...lines, line].join('\n');
}

/** One step for a person to do: a heading, what to do in order, and the address it is about on a line of its own. */
export function stepText(heading: string, todo: readonly string[], address?: string): string {
  const rule = '-'.repeat(WIDTH);
  return [
    '', rule, heading, rule, '',
    ...todo.map((text, i) => wrap(text, `  ${i + 1}. `, '     ')),
    ...(address === undefined ? [] : ['', '  The address:', '', `  ${address}`]),
    '',
  ].join('\n');
}
