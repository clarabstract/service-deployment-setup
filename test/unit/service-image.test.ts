import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { after, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { extract } from 'tar-stream';
import { readBaseImage } from '../../src/service-image/base-image.ts';
import type { Layer } from '../../src/service-image/layer.ts';
import { findNeededPackages } from '../../src/service-image/needed-packages.ts';
import { checkStateDir, packService } from '../../src/service-image/pack-service.ts';
import { FAKE_BASE, sha256 } from '../support/fake-registry.ts';
import { tempRoot } from '../support/fake-world.ts';

const root = tempRoot('image');
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

type Files = Record<string, string>;
const KEY = `-----BEGIN PRIVATE KEY-----\n${'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj'.repeat(2)}\n-----END PRIVATE KEY-----\n`;
const REGISTRY = 'https://registry.example.com/x.tgz';

const write = (folder: string, files: Files): void => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
    writeFileSync(path.join(folder, name), text);
  }
};
const manifest = (name: string, more: object = {}): string => JSON.stringify({ name, version: '1.0.0', files: ['dist'], ...more });
const record = (packages: Record<string, object>): string => JSON.stringify({ packages });

/** A service `svc` that links to `lib` beside it, with a downloaded package `dep` that has one of its own. */
function make(change: { service?: object; lib?: object; dep?: object; files?: Files; records?: Record<string, object> } = {}): { folder: string; config: string } {
  const top = mkdtempSync(path.join(root, 'case-'));
  const at = (name: string): string => path.join(top, 'work', name);
  write(top, { 'config.yaml': 'x: 1' });
  write(at('svc'), {
    'package.json': manifest('svc', { scripts: { start: 'node ./dist/main.js' }, dependencies: { dep: '1', lib: 'file:../lib' }, optionalDependencies: { rare: '1' }, ...change.service }),
    'dist/main.js': 'main', 'notes.txt': 'not listed', '.env': 'SECRET=1',
    'node_modules/dep/package.json': JSON.stringify({ name: 'dep', version: '1.0.0', dependencies: { inner: '1' }, ...change.dep }),
    'node_modules/dep/.hidden': 'kept', 'node_modules/dep/test/key.pem': KEY,
    'node_modules/dep/node_modules/inner/package.json': JSON.stringify({ name: 'inner', version: '2.0.0' }),
    'node_modules/unused/package.json': '{}', 'node_modules/.cache/x': 'x',
    'node_modules/.package-lock.json': record({
      'node_modules/dep': { version: '1.0.0', resolved: REGISTRY }, 'node_modules/dep/node_modules/inner': { version: '2.0.0', inBundle: true },
      'node_modules/lib': { resolved: '../lib', link: true }, ...change.records,
    }),
  });
  write(at('lib'), { 'package.json': manifest('lib', { peerDependencies: { dep: '1' }, ...change.lib }), 'dist/index.js': 'lib', 'src/index.ts': 'not listed',
    'node_modules/dep/package.json': JSON.stringify({ name: 'dep', version: '3.0.0' }), 'node_modules/.package-lock.json': record({ 'node_modules/dep': { version: '3.0.0', resolved: REGISTRY } }) });
  write(top, change.files ?? {});
  symlinkSync(at('lib'), path.join(at('svc'), 'node_modules', 'lib'), 'junction');
  return { folder: at('svc'), config: path.join(top, 'config.yaml') };
}
const pack = ({ folder, config }: { folder: string; config: string }, skills?: readonly string[]) => packService(findNeededPackages(folder), config, FAKE_BASE, skills);

async function entriesOf(layer: Layer): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const tar = extract();
  tar.end(gunzipSync(layer.content));
  for await (const entry of tar) {
    const { name, type, linkname, uid, gid, mtime, mode } = entry.header;
    assert.deepEqual([uid, gid, mtime?.getTime()], [0, 0, 0]);
    if (type === 'directory') assert.equal(mode, 0o755);
    else found[name] = type === 'symlink' ? `-> ${linkname}` : (await buffer(entry)).toString();
    entry.resume();
  }
  return found;
}

test('an image holds what the service lists and needs, in the places Node finds it', async () => {
  const image = await pack(make());
  const [downloaded, local] = await Promise.all(image.layers.map(entriesOf));
  assert.deepEqual(Object.keys(downloaded!).sort(), [
    'app/lib/node_modules/dep/package.json', 'app/svc/node_modules/dep/.hidden', 'app/svc/node_modules/dep/node_modules/inner/package.json',
    'app/svc/node_modules/dep/package.json', 'app/svc/node_modules/dep/test/key.pem',
  ]);
  assert.deepEqual(Object.keys(local!).sort(), ['app/lib/dist/index.js', 'app/lib/package.json', 'app/svc/dist/main.js', 'app/svc/node_modules/lib', 'app/svc/package.json']);
  assert.equal(local!['app/svc/node_modules/lib'], '-> ../../lib');
  assert.deepEqual(image.leftOut, ['rare']);
  assert.deepEqual(image.contents, ['svc: dist/ (1 file), package.json', 'lib: dist/ (1 file), package.json', 'Downloaded packages: 3']);

  const config = JSON.parse(image.config.content.toString());
  assert.deepEqual([config.config.WorkingDir, config.config.Entrypoint, config.config.Cmd, config.config.User], ['/app/svc', ['node'], ['dist/main.js'], 'node']);
  assert.ok(config.config.Env.includes('NODE_ENV=production') && config.config.Env.includes('PATH=/usr/bin'));
  assert.equal(config.rootfs.diff_ids.length, 3);
  for (const layer of image.layers) {
    assert.equal(sha256(layer.content), layer.digest);
    assert.equal(sha256(gunzipSync(layer.content)), layer.diffId);
  }
  // Nothing says where or by whom it was made.
  for (const text of [image.config.content, image.manifest]) assert.ok(!text.toString().includes(path.basename(root)));
});

test('the same files give the same image, and any other file another', async () => {
  const first = make();
  const image = await pack(first);
  utimesSync(path.join(first.folder, 'dist', 'main.js'), new Date(1), new Date(1));
  assert.equal((await pack(first)).contentId, image.contentId);
  assert.equal((await pack(make())).contentId, image.contentId);
  assert.notEqual((await pack(make({ files: { 'work/lib/dist/index.js': 'changed' } }))).contentId, image.contentId);
});

const refusals: [string, Parameters<typeof make>[0], RegExp][] = [
  ['no files list', { service: { files: undefined } }, /svc: its package\.json has no files list/],
  ['no files list in a linked package', { lib: { files: undefined } }, /lib: its package\.json has no files list/],
  ...['*', './*', '.', '**/*.json', 'dist/../*', '{dist,x}', '!!*', 'dist\n*', '/', '..', '\\dist'].map((entry): [string, Parameters<typeof make>[0], RegExp] =>
    [`the files entry ${JSON.stringify(entry)}`, { service: { files: ['dist', entry] } }, /in its files list/]),
  ['a files entry that is a link out of the package', { service: { files: ['dist', 'out/deep'] } }, /svc: out is a link to .*outside the package/],
  ['a record that says otherwise', { files: { 'work/node_modules/.package-lock.json': record({ 'svc/node_modules/dep': { version: '1.0.0', resolved: 'file:../dep' } }) } }, /dep: its package\.json has no files list/],
  ['a dot file', { files: { 'work/svc/dist/.env': 'x' } }, /dist\/\.env can't go into the image: its name/],
  ['a file in a dot folder of a linked package', { files: { 'work/lib/dist/.cache/x': 'x' } }, /lib: dist\/\.cache\/x can't go/],
  ...['a.pem', 'a.KEY', 'a.p12', 'terraform.tfstate.backup', 'x.tfvars'].map((name): [string, Parameters<typeof make>[0], RegExp] =>
    [`the name ${name}`, { files: { [`work/svc/dist/${name}`]: 'x' } }, /keys and saved state/]),
  ['a private key', { files: { 'work/svc/dist/a.js': `const key = \`${KEY}\`` } }, /dist\/a\.js can't go into the image: it holds a private key/],
  ['a private key in JSON', { files: { 'work/svc/dist/account.json': JSON.stringify({ private_key: KEY }) } }, /holds a private key/],
  ['a private key in UTF-16', { files: { 'work/svc/dist/a.txt': [...KEY].join('\0') } }, /holds a private key/],
  ['a key that main names', { service: { main: 'key.pem' }, files: { 'work/svc/key.pem': 'x' } }, /svc: key\.pem can't go/],
  ['a compiled add-on', { files: { 'work/svc/node_modules/dep/build/x.node': 'x' } }, /dep: build\/x\.node is a compiled Node add-on/],
  ['another system', { dep: { os: ['win32'] } }, /dep doesn't run on 64-bit Intel Linux/],
  ['not this processor', { dep: { cpu: ['!x64'] } }, /dep doesn't run on/],
  ['a package that is missing', { service: { dependencies: { gone: '1' } } }, /svc needs gone, which isn't installed/],
  ['a package with no record', { records: { 'node_modules/dep': {} } }, /no record that fits dep.*Install again with npm/],
  ['a package of another version than its record', { records: { 'node_modules/dep': { version: '1.0.1', resolved: REGISTRY } } }, /no record that fits dep/],
  ['a copied folder with no files list', { records: { 'node_modules/dep': { version: '1.0.0', resolved: 'file:../dep' } } }, /dep: its package\.json has no files list/],
  ['a start script that does more', { service: { scripts: { start: 'tsc && node dist/main.js' } } }, /start script/],
  ['a start script with an option', { service: { scripts: { start: 'node --inspect dist/main.js' } } }, /start script/],
  ['a start file that is left out', { service: { scripts: { start: 'node notes.txt' } } }, /runs notes\.txt, which doesn't go into the image/],
  ['another Node', { service: { engines: { node: '>=26' } } }, /engines\.node is >=26, and the image has Node 24\.24\.0/],
];
for (const [what, change, expected] of refusals) {
  test(`no image is made with ${what}`, async () => {
    const made = make(change);
    if (what.startsWith('a files entry that is a link')) symlinkSync(mkdtempSync(path.join(root, 'outside-')), path.join(made.folder, 'out'), 'junction');
    await assert.rejects(pack(made), (error: Error & { code: number }) => error.code === 2 && expected.test(error.message) && !error.message.includes('MIIE'));
  });
}

test('main, browser and bin add the file they name, and nothing by a wildcard or a folder', async () => {
  const files = { 'work/svc/more/one.js': '1', 'work/svc/more/two.js': '2' };
  const contents = async (service: object): Promise<string> => (await pack(make({ service, files }))).contents[0]!;
  assert.equal(await contents({ main: './more/one.js' }), 'svc: dist/ (1 file), more/ (1 file), package.json');
  assert.equal(await contents({ bin: { x: 'more/two.js' } }), 'svc: dist/ (1 file), more/ (1 file), package.json');
  for (const value of ['**', '*', 'more', 'more/*', '.', '../lib', '!**']) {
    for (const service of [{ main: value }, { browser: value }, { bin: value }, { bin: { x: value } }]) {
      assert.equal(await contents(service), 'svc: dist/ (1 file), package.json', JSON.stringify(service));
    }
  }
});

test("packages spread over the owner's home folder aren't put together", async () => {
  const one = make();
  const before = { ...process.env };
  try {
    process.env['HOME'] = process.env['USERPROFILE'] = path.dirname(one.folder);
    await assert.rejects(pack(one), /the nearest folder that holds the service and all its packages is/);
  } finally {
    for (const key of ['HOME', 'USERPROFILE']) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
  }
});

test('a public key or the mere words of a key are no secret, and a ! entry takes a file out', async () => {
  const image = await pack(make({
    service: { files: ['./dist', '!dist/local.pem'] },
    files: { 'work/svc/dist/local.pem': KEY, 'work/svc/dist/a.js': "text.includes('-----BEGIN PRIVATE KEY-----')", 'work/svc/dist/b.txt': KEY.replaceAll('PRIVATE', 'PUBLIC') },
  }));
  assert.equal(image.contents[0], 'svc: dist/ (3 files), package.json');
});

test("the setup's config, and links that lead out of a package, stop the image", async () => {
  const one = make({ files: { 'work/svc/dist/setup.yaml': 'x: 1' } });
  await assert.rejects(pack({ ...one, config: path.join(one.folder, 'dist', 'setup.yaml') }), /setup\.yaml can't go into the image: it is the setup's config/);
  const outside = mkdtempSync(path.join(root, 'outside-'));
  for (const place of ['dist', 'node_modules/dep']) {
    const two = make();
    symlinkSync(outside, path.join(two.folder, place, 'out'), 'junction');
    await assert.rejects(pack(two), /out is a link to .*outside the package/);
  }
  // One that no files entry names is of no concern.
  const three = make();
  symlinkSync(outside, path.join(three.folder, 'elsewhere'), 'junction');
  await pack(three);
});

test('a state folder in the service or in a package linked to it is refused, before it exists too', () => {
  const { folder } = make();
  const needed = findNeededPackages(folder);
  for (const bad of [path.join(folder, 'state', 'deep'), path.join(folder, '..', 'lib', 'state'), path.join(folder, 'node_modules', 'lib', 'state')]) {
    assert.throws(() => checkStateDir(bad, needed), { code: 2 }, bad);
  }
  checkStateDir(path.join(folder, '..', 'state'), needed);
});

test('the base image on record is whole', () => {
  const { config, manifest: { layers }, digest } = readBaseImage();
  assert.match(digest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(config.rootfs.diff_ids.length, layers.length);
  assert.deepEqual([config.os, config.architecture], ['linux', 'amd64']);
  assert.ok(config.config.Env?.some((entry) => /^NODE_VERSION=24\./.test(entry)));
});

const SHA = 'a1'.repeat(20);
/** A service with a skill `help`, installed as npm's record says. */
const withSkill = (resolved: string | undefined, files = ['SKILL.md', 'scripts/a.py'], version = '1.0.0') => {
  const made = make({
    service: { dependencies: { dep: '1', lib: 'file:../lib', help: 'x' } },
    records: { 'node_modules/help': { version, ...(resolved === undefined ? {} : { resolved }) } },
  });
  write(path.join(made.folder, 'node_modules', 'help'), { 'package.json': manifest('help', { files }), 'SKILL.md': 'x', 'scripts/a.py': 'y', 'scripts/b.py': 'z', 'package-lock.json': '{}' });
  return made;
};

test('the files of a skill go in with its package, and are listed with their commit and sums', async () => {
  for (const [resolved, commit] of [
    [`git+ssh://git@github.com/x/help.git#${SHA}`, SHA], [`git+https://example.com/help.git#${SHA}`, SHA], [`git+file:///C:/x/help#${'b'.repeat(64)}`, 'b'.repeat(64)],
  ] as const) {
    const image = await pack(withSkill(resolved), ['help']);
    const local = await entriesOf(image.layers[1]!);
    assert.deepEqual(Object.keys(local).filter((name) => name.includes('/help/')).sort(), ['SKILL.md', 'package.json', 'scripts/a.py'].map((name) => `app/svc/node_modules/help/${name}`));
    assert.equal(image.contents.at(-1), `Chats get the skill help, installed from commit ${commit}, with these files:\n  SKILL.md ${sha256(Buffer.from('x'))}\n  scripts/a.py ${sha256(Buffer.from('y'))}`);
  }
});

for (const [what, made] of Object.entries({
  'downloaded from the registry': () => withSkill(REGISTRY),
  'installed from a folder': () => withSkill('file:../help'),
  'installed from a tarball': () => withSkill('file:../help-1.0.0.tgz'),
  'with a commit cut short': () => withSkill(`git+ssh://git@github.com/x/help.git#${SHA.slice(0, 12)}`),
  'with a branch for a commit': () => withSkill('git+ssh://git@github.com/x/help.git#main'),
  'with no commit': () => withSkill('git+ssh://git@github.com/x/help.git'),
  'with a record that has no source': () => withSkill(undefined),
  'of another version than recorded': () => withSkill(`git+ssh://git@github.com/x/help.git#${SHA}`, undefined, '2.0.0'),
})) {
  test(`a skill ${what} doesn't go online`, async () => {
    await assert.rejects(pack(made(), ['help']), { code: 2, message: /the skill help: npm has no record that it was installed from a git repository at one commit/ });
  });
}

test("a skill that is linked in doesn't go online, whatever the record says", async () => {
  const made = make({ lib: { files: ['SKILL.md'] }, files: { 'work/lib/SKILL.md': 'x' }, records: { 'node_modules/lib': { version: '1.0.0', resolved: `git+ssh://git@github.com/x/lib.git#${SHA}` } } });
  await assert.rejects(pack(made, ['lib']), { code: 2, message: /the skill lib: npm has no record/ });
  await assert.rejects(pack(made, ['gone']), { code: 2, message: /the skill gone: npm has no record/ });
});

test('a skill that would be short of a file in the image is refused', async () => {
  // npm never takes a lock file, whatever `files` says.
  await assert.rejects(pack(withSkill(`git+ssh://git@github.com/x/help.git#${SHA}`, ['SKILL.md', 'package-lock.json']), ['help']), { code: 2, message: /the skill help: package-lock\.json wouldn't go into the image/ });
});
