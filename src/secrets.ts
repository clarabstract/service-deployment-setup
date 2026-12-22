/**
 * The credentials, tokens and codes this run holds, so that no text it
 * prints or throws can carry one. A last line of defence: the code that
 * writes a message never puts one in to begin with.
 */
export class Secrets {
  readonly #values = new Set<string>();

  /** Remembers `value` and gives it back. */
  add<T extends string>(value: T): T {
    // A very short text would blank out ordinary words.
    if (value.length >= 8) {
      this.#values.add(value);
      this.#values.add(encodeURIComponent(value));
      this.#values.add(Buffer.from(value).toString('base64'));
      this.#values.add(JSON.stringify(value).slice(1, -1));
    }
    return value;
  }

  clean(text: string): string {
    let cleaned = text;
    for (const value of [...this.#values].sort((a, b) => b.length - a.length)) cleaned = cleaned.replaceAll(value, '[removed]');
    return cleaned
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[removed]')
      .replace(/\b(postgres(?:ql)?:\/\/)[^\s"']+/g, '$1[removed]');
  }
}
