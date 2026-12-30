import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { sha256 } from '../support/fake-registry.ts';
import { IMAGE, type FakeWorld } from '../support/fake-world.ts';
import { WITH_SKILL } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('image');
const code = (w: FakeWorld, text: string): void => writeFileSync(`${w.folder}/service/index.js`, `export const service = {}; // ${text}`);
const stored = (w: FakeWorld) => w.google.registry.image('us', 'service-images', w.name);
const digestOf = (w: FakeWorld): string => w.service()!.image.split('@')[1]!;

test('apply makes the image, uploads it once, and says what is in it', async () => {
  const w = await makeWorld();
  const first = await w.deploy();
  assert.equal(first.code, 0, first.err);
  assert.match(w.service()!.image, new RegExp(`^us-docker\\.pkg\\.dev/my-project/service-images/${w.name}@sha256:[0-9a-f]{64}$`));
  assert.match(first.out, /Image: us-docker.* was made on 2026-12-01\. What went into it:\n- wish-service: index\.js, migrations\/ \(1 file\), package\.json\n- Downloaded packages: 1/);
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

  const back = await w.deploy('--image', `us-docker.pkg.dev/my-project/service-images/${w.name}@${digests[1]}`);
  assert.equal(back.code, 0, back.err);
  assert.equal(digestOf(w), digests[1]);
  assert.deepEqual(kept(), digests.slice(1).sort());

  // An image from elsewhere is never kept, and doesn't push out the last one that passed.
  assert.equal((await w.deploy('--image', IMAGE)).code, 0);
  assert.ok(kept().includes(digests[1]!));
  const gone = await w.deploy('--image', `us-docker.pkg.dev/my-project/service-images/${w.name}@${digests[0]}`);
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

test("an image that isn't the setup's is never deleted", async () => {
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
});

test("the shared repository's settings are put right, and nobody else may have access to it", async () => {
  const w = await makeWorld();
  assert.match((await w.deploy()).out, /Made the image repository service-images/);
  const settings = w.google.registry.settings.get('us/service-images')!;
  assert.equal(settings['vulnerabilityScanningConfig'].enablementConfig, 'DISABLED');
  settings['vulnerabilityScanningConfig'] = {};
  assert.match((await w.deploy()).out, /Put the settings of the image repository service-images right/);
  assert.equal(w.google.registry.settings.get('us/service-images')!['vulnerabilityScanningConfig'].enablementConfig, 'DISABLED');
  w.google.registry.roles.set('us/service-images', [{ role: 'roles/artifactregistry.reader', members: ['allUsers'] }]);
  w.google.registry.changes.length = 0;
  code(w, 'new');
  const result = await w.deploy();
  assert.equal(result.code, 5);
  assert.match(result.err, /Somebody was given access to the image repository[^]*reader for allUsers/);
  assert.deepEqual(w.google.registry.changes, []);
  assert.equal(w.service()!.created, 1);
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

test('what is known of the images outlasts a lost folder', async () => {
  const w = await makeWorld();
  for (const text of ['one', 'two']) {
    code(w, text);
    assert.equal((await w.deploy()).code, 0);
  }
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  const result = await w.deploy('--adopt');
  assert.equal(result.code, 0, result.err);
  assert.equal(stored(w)!.manifests.size, 2);
});

test('what an earlier version kept images in goes, unless something in it is not the setup’s or runs now', async () => {
  const w = await makeWorld();
  assert.equal((await w.deploy()).code, 0);
  const { registry } = w.google;
  const old = `us-west1/${w.name}-images`;
  const image = (tag: string) => ({ blobs: new Map(), manifests: new Map([['sha256:x', Buffer.from('{"config":{"digest":"c","size":1},"layers":[]}')]]), tags: new Map([[tag, 'sha256:x']]) });
  registry.settings.set(old, { sizeBytes: '10500000000' });
  registry.repositories.set(old, new Map([['service', image('by-hand')]]));
  const kept = await w.deploy();
  assert.equal(kept.code, 0, kept.err);
  assert.match(kept.out, /adds \$0\.00 to the monthly bill at Google, which is then \$1\.00/);
  assert.match(kept.out, /Kept the old image repository wish-\S+-images in us-west1: it holds an image that isn't the setup's/);
  registry.repositories.set(old, new Map([['service', image('setup-0123')]]));
  const gone = await w.deploy();
  assert.equal(gone.code, 0, gone.err);
  assert.match(gone.out, /takes \$1\.00 off the monthly bill at Google, which is then \$0\.00/);
  assert.match(gone.out, /Deleted the old image repository wish-\S+-images in us-west1/);
  assert.ok(!registry.repositories.has(old));
});

/** Installs the skill the service names as npm does a package from a git repository. */
function installSkill(w: FakeWorld, text: string): string {
  const service = path.join(w.folder, 'service');
  const folder = path.join(service, 'node_modules', 'shelf-help');
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, 'package.json'), JSON.stringify({ name: 'shelf-help', version: '1.0.0', files: ['SKILL.md'] }));
  writeFileSync(path.join(folder, 'SKILL.md'), text);
  const change = (file: string, more: (content: any) => void): void => {
    const content = JSON.parse(readFileSync(file, 'utf8'));
    more(content);
    writeFileSync(file, JSON.stringify(content));
  };
  change(path.join(service, 'package.json'), (content) => { content.dependencies['shelf-help'] = 'git+ssh://git@example.com/shelf-help.git'; });
  change(path.join(service, 'node_modules', '.package-lock.json'), (content) => {
    content.packages['node_modules/shelf-help'] = { version: '1.0.0', resolved: `git+ssh://git@example.com/shelf-help.git#${'1'.repeat(40)}` };
  });
  return folder;
}

test("a service's skills go into its image as they are installed, and a changed one makes another", async () => {
  const w = await makeWorld();
  w.describe(WITH_SKILL);
  installSkill(w, 'one');
  const first = await w.deploy();
  assert.equal(first.code, 0, first.err);
  assert.ok(first.out.includes('- shelf-help: SKILL.md, package.json\n'), first.out);
  assert.ok(first.out.includes(`- Chats get the skill shelf-help, installed from commit ${'1'.repeat(40)}, with these files:\n  SKILL.md ${sha256(Buffer.from('one'))}\n`), first.out);

  const digest = digestOf(w);
  assert.equal((await w.deploy()).code, 0);
  assert.equal(digestOf(w), digest);
  installSkill(w, 'two');
  assert.equal((await w.deploy()).code, 0);
  assert.notEqual(digestOf(w), digest);

  const given = await w.deploy('--image', IMAGE);
  assert.equal(given.code, 0, given.err);
  assert.match(given.out, /No skill was checked/);
});

test("a skill that can't be used ends the run before anything is changed", async () => {
  const w = await makeWorld();
  w.describe(WITH_SKILL);
  const before = w.snapshot();
  const missing = await w.deploy();
  assert.equal(missing.code, 2);
  assert.match(missing.err, /shelf-help: SKILL\.md is missing/);
  const folder = installSkill(w, `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj'.repeat(2)}`);
  const secret = await w.deploy();
  assert.equal(secret.code, 2);
  assert.match(secret.err, /shelf-help: SKILL\.md can't go into the image: it holds a private key/);
  rmSync(path.join(folder, 'SKILL.md'));
  assert.equal((await w.deploy()).code, 2);
  assert.equal(w.snapshot(), before);
});
