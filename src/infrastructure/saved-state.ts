import { readFileSync } from 'node:fs';
import { SetupError } from '../setup-error.ts';

type Attributes = Readonly<Record<string, any>>;

/** What one OpenTofu state file records, by resource address. Only read: OpenTofu alone writes it. */
export class SavedState {
  readonly #resources: ReadonlyMap<string, Attributes>;
  /** The resources whose making failed halfway, which OpenTofu would delete and make again. */
  readonly tainted: readonly string[];
  constructor(resources: ReadonlyMap<string, Attributes>, tainted: readonly string[] = []) {
    this.#resources = resources;
    this.tainted = tainted;
  }
  has(address: string): boolean {
    return this.#resources.has(address);
  }
  attributes(address: string): Attributes | undefined {
    return this.#resources.get(address);
  }
  get addresses(): string[] {
    return [...this.#resources.keys()];
  }
  /** The `for_each` keys of a resource. */
  keys(resource: string): string[] {
    const keys: string[] = [];
    for (const address of this.#resources.keys()) {
      if (address.startsWith(`${resource}[`)) keys.push(JSON.parse(address.slice(resource.length + 1, -1)) as string);
    }
    return keys;
  }
  get isEmpty(): boolean {
    return this.#resources.size === 0;
  }
}

export function readSavedState(file: string): SavedState {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new SavedState(new Map());
    throw new SetupError(1, `${file} can't be read.`);
  }
  let state: any;
  try {
    state = JSON.parse(text);
  } catch {
    state = undefined;
  }
  if (state?.version !== 4 || !Array.isArray(state.resources)) {
    throw new SetupError(1, `${file} isn't an OpenTofu state this setup can read. Restore it from ${file}.backup.`);
  }
  const resources = new Map<string, Attributes>();
  const tainted: string[] = [];
  for (const resource of state.resources) {
    if (resource.mode !== 'managed') continue;
    for (const instance of resource.instances ?? []) {
      const key = instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`;
      const address = `${resource.type}.${resource.name}${key}`;
      resources.set(address, instance.attributes ?? {});
      if (instance.status === 'tainted') tainted.push(address);
    }
  }
  return new SavedState(resources, tainted);
}
