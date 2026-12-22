/** The exit codes of the contract, in its own words where they are short. */
export const EXIT = {
  ok: 0,
  other: 1,
  badInput: 2,
  refused: 3,
  databaseOrRevision: 4,
  checkFailed: 5,
  domainNotReady: 6,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * Ends the run with one of the contract's exit codes. The message goes to
 * stderr as it is, so it never holds a credential, a token or the text of a
 * statement that sets a password.
 */
export class SetupError extends Error {
  override readonly name = 'SetupError';
  readonly code: ExitCode;
  constructor(code: ExitCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const badInput = (message: string): SetupError => new SetupError(EXIT.badInput, message);
export const refused = (message: string): SetupError => new SetupError(EXIT.refused, message);
export const checkFailed = (message: string): SetupError => new SetupError(EXIT.checkFailed, message);
