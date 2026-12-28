import type { Secrets } from './secrets.ts';

/**
 * What goes to stdout. Whether sign-in is proven has to come first, so
 * lines wait until that is known, and are written as they come after it.
 */
export class Report {
  readonly #write: (text: string) => void;
  readonly #writeProgress: (text: string) => void;
  readonly #secrets: Secrets;
  #waiting: string[] | undefined = [];
  #afterFirst: readonly string[] = [];

  constructor(write: (text: string) => void, writeProgress: (text: string) => void, secrets: Secrets) {
    this.#write = write;
    this.#writeProgress = writeProgress;
    this.#secrets = secrets;
  }

  line(text: string): void {
    if (this.#waiting === undefined) this.#write(`${this.#secrets.clean(text)}\n`);
    else this.#waiting.push(text);
  }

  /** What the run is doing now, at once and on stderr, so that a long step doesn't look stuck. */
  doing(text: string): void {
    this.#writeProgress(`${this.#secrets.clean(text)}\n`);
  }

  /** What comes right after the first line: each named client that must be accepted. Replaces what was set before. */
  afterFirst(lines: readonly string[]): void {
    this.#afterFirst = lines;
  }

  /** For a command that has nothing to say of sign-in: from here on, each line is written at once. */
  start(): void {
    const waiting = this.#waiting ?? [];
    this.#waiting = undefined;
    for (const text of waiting) this.line(text);
  }

  signIn(proven: boolean): void {
    if (this.#waiting === undefined) return;
    this.#flush(
      proven
        ? 'Sign-in: proven by confirm-sign-in, for the settings of this run.'
        : 'Sign-in: UNPROVEN. Run confirm-sign-in once apply ends with code 0.',
    );
  }

  /** Writes what still waits, when a run ends before that was known. */
  end(): void {
    if (this.#waiting !== undefined && this.#waiting.length + this.#afterFirst.length > 0) {
      this.#flush('Sign-in: UNPROVEN, as far as this run could tell before it ended.');
    }
  }

  #flush(first: string): void {
    const waiting = this.#waiting ?? [];
    this.#waiting = undefined;
    for (const text of [first, ...this.#afterFirst, ...waiting]) this.line(text);
  }
}
