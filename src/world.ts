import type { Connect } from './database/connection.ts';
import type { Fetch } from './http.ts';
import type { Infrastructure } from './infrastructure/infrastructure.ts';
import type { OpenTofuOptions } from './infrastructure/open-tofu.ts';
import type { BaseImage } from './service-image/base-image.ts';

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
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Asks the owner, and gives the line they type; an empty text when there is nobody to ask. */
  readonly ask: (question: string) => Promise<string>;
  /** Aborted when the owner stops the command. */
  readonly stop: AbortSignal;
}
