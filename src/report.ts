import type { Secrets } from './secrets.ts';

/**
 * What goes to stdout. Whether the stub is proven has to come first, so
 * lines wait until that is known, and are written as they come after it.
 */
export class Report {
  readonly #write: (text: string) => void;
  readonly #writeProgress: (text: string) => void;
  readonly #secrets: Secrets;
  #waiting: string[] | undefined = [];
  #afterStub: readonly string[] = [];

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

  /** What comes right after the stub's line: each named client that must be accepted. Replaces what was set before. */
  afterStub(lines: readonly string[]): void {
    this.#afterStub = lines;
  }

  /** For a command that has nothing to say of the stub: from here on, each line is written at once. */
  start(): void {
    const waiting = this.#waiting ?? [];
    this.#waiting = undefined;
    for (const text of waiting) this.line(text);
  }

  stub(proven: boolean): void {
    if (this.#waiting === undefined) return;
    this.#flush(
      proven
        ? 'Membership stub: proven by confirm-sign-in, for the settings of this run.'
        : 'Membership stub: UNPROVEN. Run confirm-sign-in once apply ends with code 0.',
    );
  }

  /** Writes what still waits, when a run ends before the stub's state was known. */
  end(): void {
    if (this.#waiting !== undefined && this.#waiting.length + this.#afterStub.length > 0) {
      this.#flush('Membership stub: UNPROVEN, as far as this run could tell before it ended.');
    }
  }

  #flush(first: string): void {
    const waiting = this.#waiting ?? [];
    this.#waiting = undefined;
    for (const text of [first, ...this.#afterStub, ...waiting]) this.line(text);
  }
}
