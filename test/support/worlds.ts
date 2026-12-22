import { rmSync } from 'node:fs';
import { after, afterEach } from 'node:test';
import { FakeWorld, tempRoot } from './fake-world.ts';

/** Gives each test worlds of its own, and drops them when it ends. */
export function worlds(label: string): () => Promise<FakeWorld> {
  const root = tempRoot(label);
  const open: FakeWorld[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((world) => world.drop()));
  });
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return async () => {
    const world = await FakeWorld.make(root);
    open.push(world);
    return world;
  };
}
