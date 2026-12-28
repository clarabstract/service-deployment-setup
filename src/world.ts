import type { Connect } from './database/connection.ts';
import type { Fetch } from './http.ts';
import type { Infrastructure } from './infrastructure/infrastructure.ts';
import type { OpenTofuOptions } from './infrastructure/open-tofu.ts';
import type { BaseImage } from './service-image/base-image.ts';

export interface Choice<T extends string> {
  readonly value: T;
  /** What the owner reads. */
  readonly name: string;
}

/** Everything outside the process that a command touches, so that a test can stand in for it. */
export interface World {
  readonly environment: NodeJS.ProcessEnv;
  readonly fetch: Fetch;
  readonly connect: Connect;
  readonly infrastructure: (options: OpenTofuOptions) => Infrastructure;
  /** What every service's image is built on. */
  readonly baseImage: () => BaseImage;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** All of standard input. */
  readonly readInput: () => Promise<string>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Asks the owner, and gives the line they type; an empty text when there is nobody to ask. */
  readonly ask: (question: string) => Promise<string>;
  /** Has the owner pick one of the choices. The first is what a stray Enter picks. Gives undefined when there is nobody to ask, the owner stops, or `noLongerAsked` is aborted. */
  readonly choose: <T extends string>(question: string, choices: readonly Choice<T>[], noLongerAsked?: AbortSignal) => Promise<T | undefined>;
  /** Opens an address in the owner's browser, and gives false when it can't. */
  readonly openPage: (address: string, inPrivate: boolean) => Promise<boolean>;
  /** Aborted when the owner stops the command. */
  readonly stop: AbortSignal;
}
