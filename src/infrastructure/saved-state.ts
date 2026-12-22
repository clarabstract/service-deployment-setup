import { readFileSync } from 'node:fs';
import { SetupError } from '../setup-error.ts';

type Attributes = Readonly<Record<string, any>>;

/** What one OpenTofu state file records, by resource address. Only read: OpenTofu alone writes it. */
export class SavedState {
  readonly #resources: ReadonlyMap<string, Attributes>;
  constructor(resources: ReadonlyMap<string, Attributes>) {
    this.#resources = resources;
  }
  has(address: string): boolean {
    return this.#resources.has(address);
  }
  attributes(address: string): Attributes | undefined {
    return this.#resources.get(address);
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
  for (const resource of state.resources) {
    if (resource.mode !== 'managed') continue;
    for (const instance of resource.instances ?? []) {
      const key = instance.index_key === undefined ? '' : `[${JSON.stringify(instance.index_key)}]`;
      resources.set(`${resource.type}.${resource.name}${key}`, instance.attributes ?? {});
    }
  }
  return new SavedState(resources);
}
