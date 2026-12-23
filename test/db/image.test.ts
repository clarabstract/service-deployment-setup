import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha256 } from '../support/fake-registry.ts';
import { IMAGE, type FakeWorld } from '../support/fake-world.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('image');
const code = (w: FakeWorld, text: string): void => writeFileSync(`${w.folder}/service/index.js`, `export const service = {}; // ${text}`);
const stored = (w: FakeWorld, region = 'us-west1') => w.google.registry.image(region, `${w.name}-images`);
const digestOf = (w: FakeWorld): string => w.service()!.image.split('@')[1]!;

test('apply makes the image, uploads it once, and says what is in it', async () => {
  const w = await makeWorld();
  const first = await w.deploy();
  assert.equal(first.code, 0, first.err);
  assert.match(w.service()!.image, new RegExp(`^us-west1-docker\\.pkg\\.dev/my-project/${w.name}-images/service@sha256:[0-9a-f]{64}$`));
  assert.match(first.out, /Image: us-west1.* was made on 2026-12-01\. What went into it:\n- wish-service: index\.js, migrations\/ \(1 file\), package\.json\n- Downloaded packages: 1/);
  assert.equal(stored(w)!.tags.get('passed'), digestOf(w));

  const before = w.snapshot();
  w.google.registry.changes.length = 0;
  const second = await w.deploy();
  assert.equal(second.code, 0, second.err);
  assert.equal(w.snapshot(), before);
  assert.deepEqual(w.google.registry.changes, []);
  assert.ok(!/OpenTofu|Uploaded|Started|Deleted/.test(second.out), second.out);
});

test('the running image and the one before it are kept, and either can be run again', async () => {
  const w = await makeWorld();
  const digests: string[] = [];
  for (const text of ['one', 'two', 'three']) {
    code(w, text);
    const result = await w.deploy();
    assert.equal(result.code, 0, result.err);
    digests.push(digestOf(w));
  }
  assert.equal(new Set(digests).size, 3);
  const kept = (): string[] => [...stored(w)!.manifests.keys()].sort();
  assert.deepEqual(kept(), digests.slice(1).sort());

  const back = await w.deploy('--image', `us-west1-docker.pkg.dev/my-project/${w.name}-images/service@${digests[1]}`);
  assert.equal(back.code, 0, back.err);
  assert.equal(digestOf(w), digests[1]);
  assert.deepEqual(kept(), digests.slice(1).sort());

  // An image from elsewhere is never kept, and doesn't push out the last one that passed.
  assert.equal((await w.deploy('--image', IMAGE)).code, 0);
  assert.ok(kept().includes(digests[1]!));
  const gone = await w.deploy('--image', `us-west1-docker.pkg.dev/my-project/${w.name}-images/service@${digests[0]}`);
  assert.equal(gone.code, 2);
  assert.match(gone.err, /isn't there/);
});

test('images whose revision never started are deleted, and the last good one stays', async () => {
  const w = await makeWorld();
  assert.equal((await w.deploy()).code, 0);
  const good = digestOf(w);
  w.revisionFails = true;
  for (const text of ['bad one', 'bad two', 'bad three']) {
    code(w, text);
    assert.equal((await w.deploy()).code, 4);
    assert.ok(stored(w)!.manifests.has(good));
    assert.equal(stored(w)!.manifests.size, 2, text);
  }
  w.revisionFails = false;
  assert.equal((await w.deploy()).code, 0);
  assert.equal(stored(w)!.manifests.size, 2);
});

test("an image that isn't the setup's is never deleted, but counts", async () => {
  const w = await makeWorld();
  assert.equal((await w.deploy()).code, 0);
  const mine = stored(w)!;
  const foreign = Buffer.from(JSON.stringify({ config: { digest: 'sha256:x', size: 1 }, layers: [] }));
  mine.manifests.set(sha256(foreign), foreign);
  mine.tags.set('by-hand', sha256(foreign));
  for (const text of ['one', 'two', 'three']) {
    code(w, text);
    assert.equal((await w.deploy()).code, 0);
  }
  assert.ok(mine.manifests.has(sha256(foreign)));

  w.google.imageBytes = 499_999_900;
  const before = w.snapshot();
  code(w, 'one too many');
  const refused = await w.deploy();
  assert.equal(refused.code, 3);
  assert.match(refused.err, /Artifact Registry would hold 501 MB in my-project, and 500 MB are free/);
  assert.equal(w.snapshot(), before);
});

test('what is deleted before an upload counts as free again', async () => {
  const w = await makeWorld();
  assert.equal((await w.deploy()).code, 0);
  w.revisionFails = true;
  code(w, randomBytes(4000).toString('hex'));
  assert.equal((await w.deploy()).code, 4);
  w.revisionFails = false;
  // Not a byte is left, but the image that never started goes first, and is larger.
  w.google.imageBytes = 500_000_000 - w.google.registry.bytes(`us-west1/${w.name}-images`);
  code(w, 'small');
  const result = await w.deploy();
  assert.equal(result.code, 0, result.err);
});

test('a run whose checks passed is a good one, even when the image can\'t be noted', async () => {
  const w = await makeWorld();
  w.google.registry.tagsFail = true;
  const result = await w.deploy();
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /couldn't be noted as one that passed.*Run apply again/);
  assert.equal(stored(w)!.tags.get('passed'), undefined);
  w.google.registry.tagsFail = false;
  assert.equal((await w.deploy()).code, 0);
  assert.equal(stored(w)!.tags.get('passed'), digestOf(w));
});

test('an image that passed all but the custom domain counts as passed', async () => {
  const w = await makeWorld();
  w.configure({ domain: 'wish.example.com' });
  assert.equal((await w.deploy()).code, 6);
  assert.equal(stored(w)!.tags.get('passed'), digestOf(w));
});

test('Docker Hub out of reach ends a first run with code 1, and the next one goes on', async () => {
  const w = await makeWorld();
  w.google.registry.hubIsDown = true;
  const down = await w.deploy();
  assert.equal(down.code, 1);
  assert.match(down.err, /couldn't be read from Docker Hub/);
  assert.equal(w.service(), undefined);
  w.google.registry.hubIsDown = false;
  assert.equal((await w.deploy()).code, 0);
  // From then on it isn't needed, not even for new code.
  w.google.registry.hubIsDown = true;
  code(w, 'new');
  assert.equal((await w.deploy()).code, 0);
});

test('a registry that was only just turned on is waited for', async () => {
  const w = await makeWorld();
  w.google.registry.refusals = 3;
  const result = await w.deploy();
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /doesn't take the image yet/);
});

test('a service that can\'t be packed ends with code 2 before anything is changed', async () => {
  const w = await makeWorld();
  writeFileSync(`${w.folder}/service/migrations/.env`, 'x');
  const before = w.snapshot();
  const result = await w.deploy();
  assert.equal(result.code, 2);
  assert.match(result.err, /migrations\/\.env can't go into the image/);
  assert.equal(w.snapshot(), before);
  assert.equal(w.tofu.runs.length, 0);
});

test('--adopt takes the image repository back, with what is known of its images', async () => {
  const w = await makeWorld();
  for (const text of ['one', 'two']) {
    code(w, text);
    assert.equal((await w.deploy()).code, 0);
  }
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  const result = await w.deploy('--adopt');
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /the image repository wish-\S+-images/);
  assert.equal(stored(w)!.manifests.size, 2);
});

test('a new region gets a repository of its own, and the old one goes unless someone else uses it', async () => {
  for (const isShared of [false, true]) {
    const w = await makeWorld();
    assert.equal((await w.deploy()).code, 0);
    if (isShared) w.google.registry.repositories.get(`us-west1/${w.name}-images`)!.set('other', { blobs: new Map(), manifests: new Map([['sha256:x', Buffer.from('{"config":{"digest":"c","size":1},"layers":[]}')]]), tags: new Map() });
    w.configure({ region: 'us-east1' });
    const moved = await w.deploy('--new-api');
    assert.equal(moved.code, 0, moved.err);
    assert.equal(stored(w, 'us-east1')!.manifests.size, 1);
    assert.equal(w.google.registry.repositories.has(`us-west1/${w.name}-images`), isShared);
    assert.equal(/Kept the old image repository/.test(moved.out), isShared);
  }
});
