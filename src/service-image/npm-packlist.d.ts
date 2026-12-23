declare module 'npm-packlist' {
  import type { Stats } from 'node:fs';

  interface Tree {
    readonly path: string;
    readonly package: Record<string, unknown>;
    readonly isProjectRoot: boolean;
    readonly edgesOut: ReadonlyMap<string, never>;
  }
  interface Found {
    readonly st: Stats;
    readonly entry: string;
    /** Whether npm's rules take the entry as a file, and as a folder. */
    readonly file: boolean;
    readonly dir: boolean;
  }
  class Walker {
    constructor(tree: Tree, options?: object);
    readonly tree: Tree;
    readonly path: string;
    onstat(found: Found, then: () => void): void;
    walker(entry: string, options: object, then: () => void): void;
    walkerOpt(entry: string, options: object): object;
    on(event: 'done', listener: (files: string[]) => void): this;
    on(event: 'error', listener: (error: Error) => void): this;
    start(): this;
  }
  const packlist: { Walker: typeof Walker };
  export default packlist;
}
