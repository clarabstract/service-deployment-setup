import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { parse } from 'yaml';
import { parseCommand } from '../../src/cli.ts';
import { databaseUrl, parseDatabaseUrl } from '../../src/database/connection.ts';
import { Api, VendorError } from '../../src/http.ts';
import { parseImage } from '../../src/image.ts';
import { init, starterConfig } from '../../src/init.ts';
import { namesFor } from '../../src/names.ts';
import { newPassword } from '../../src/apply/passwords.ts';
import { Secrets } from '../../src/secrets.ts';
import { checkDescription, describeService } from '../../src/service-code/describe.ts';
import { StateDir, type SignInSubject } from '../../src/state-dir.ts';
import { MANAGEMENT_SCOPES } from '../../src/vendors/auth0.ts';
import { isWireId } from '../../src/wire-id.ts';
import { membershipProblems } from '../../src/auth0/token-claims.ts';
import { ADMIN_ON, DESCRIPTION, makeService } from '../support/fixture-service.ts';

const root = mkdtempSync(path.join(process.env['LOCALAPPDATA'] === undefined ? '/tmp' : path.join(process.env['LOCALAPPDATA'], 'Temp'), 'setup-unit-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

test('arguments', () => {
  const command = parseCommand(['apply', 'c.yaml', '--image', 'x', '--remake', 'database', '--remake', 'script', '--adopt']);
  assert.deepEqual(command, { name: 'apply', config: 'c.yaml', image: 'x', newApi: false, adopt: true, remake: new Set(['database', 'script']), acceptClients: new Set() });
  assert.deepEqual(parseCommand(['apply', 'c']), { name: 'apply', config: 'c', image: undefined, newApi: false, adopt: false, remake: new Set(), acceptClients: new Set() });
  const accepting = parseCommand(['apply', 'c', '--adopt', '--accept-client', 'https://a.example/c', '--accept-client', 'https://b.example/c']);
  assert.deepEqual(accepting.name === 'apply' && [...accepting.acceptClients], ['https://a.example/c', 'https://b.example/c']);
  assert.deepEqual(parseCommand(['confirm-client', 'c', 'https://a.example/c']), { name: 'confirm-client', config: 'c', address: 'https://a.example/c' });
  for (const args of [
    [], ['deploy', 'c'], ['apply'], ['apply', '--image', 'x'], ['apply', 'c', 'd', '--image', 'x'], ['init', 'c', '--adopt'], ['apply', 'c', '--image', 'x', '--image', 'y'],
    ['apply', 'c', '--image', 'x', '--remake', 'neon'], ['apply', 'c', '--image', 'x', '--remake', 'script', '--remake', 'script'], ['apply', 'c', '--image', 'x', '--force'],
    ['apply', 'c', '--accept-client', 'a', '--accept-client', 'a'], ['confirm-client', 'c'], ['confirm-client', 'c', 'a', 'b'], ['confirm-client', 'c', 'a', '--adopt'], ['confirm-sign-in', 'c', 'a'],
  ]) {
    assert.throws(() => parseCommand(args), { code: 2 }, args.join(' '));
  }
});

test('init writes every key, three new IDs and the scopes, and never over a file', () => {
  const file = path.join(root, 'c.yaml');
  init(file);
  const config = parse(readFileSync(file, 'utf8'));
  assert.ok([config.owner['user-id'], config.owner['household-id'], config.script['user-id']].every(isWireId));
  assert.equal(new Set([config.owner['user-id'], config.owner['household-id'], config.script['user-id']]).size, 3);
  for (const scope of MANAGEMENT_SCOPES) assert.ok(starterConfig().includes(scope));
  for (const url of config.owner['redirect-urls']) assert.ok(!url.includes('http:'));
  assert.throws(() => init(file), { code: 2 });
});

test('images by digest from the places Cloud Run can take them', () => {
  const google = { project: 'my-project', region: 'us-west1', spendCap: 1 } as const;
  const digest = `@sha256:${'a'.repeat(64)}`;
  for (const name of ['docker.io/library/x', 'us-west1-docker.pkg.dev/my-project/repo/x']) assert.equal(parseImage(name + digest, google).ref, name + digest);
  for (const ref of ['ghcr.io/a/b:latest', `x${digest}`, `quay.io/a/b${digest}`, `us-east1-docker.pkg.dev/my-project/repo/x${digest}`, `us-west1-docker.pkg.dev/other/repo/x${digest}`]) {
    assert.throws(() => parseImage(ref, google), { code: 2 }, ref);
  }
});

test('text for the owner loses every secret, as it is or encoded', () => {
  const secrets = new Secrets();
  secrets.add('p@ss word/123');
  const cleaned = secrets.clean(`p@ss word/123 ${encodeURIComponent('p@ss word/123')} postgresql://u:other@h/d eyJhbGciOi.eyJzdWIi.sig`);
  assert.equal(cleaned, '[removed] [removed] postgresql://[removed] [removed]');
});

test('a database address reads back only as it was written', () => {
  const target = { host: 'ep.neon.test', port: 5432, database: 'service', user: 'a-login', password: newPassword() };
  assert.deepEqual(parseDatabaseUrl(databaseUrl(target)), target);
  assert.equal(parseDatabaseUrl(databaseUrl(target).replace('verify-full', 'require')), undefined);
});

test('names stay within Google’s 30 characters for an account', () => {
  assert.equal(namesFor('wishes', 'p').accountId, 'wishes');
  for (const name of ['a', 'a'.repeat(49)]) assert.match(namesFor(name, 'p').accountId, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
});

test('the state folder', () => {
  mkdirSync(path.join(root, 'repo', '.git'), { recursive: true });
  assert.throws(() => new StateDir(path.join(root, 'repo', 'deep', 'state')), { code: 2 });
  const state = new StateDir(path.join(root, 'state'));
  const unlock = state.lock();
  assert.throws(() => state.lock(), { code: 3 });
  unlock();
  const lock = path.join(state.folder, 'lock');
  writeFileSync(lock, '999999999');
  state.lock()();
  assert.equal(existsSync(lock), false);
  // A run that opened the service and couldn't close it hands that on.
  const first = state.lock();
  state.openedForChecks = true;
  first();
  const next = new StateDir(state.folder);
  const done = next.lock();
  assert.equal(next.openedForChecks, true);
  next.openedForChecks = false;
  assert.equal(next.openedForChecks, false);
  done();
  assert.equal(existsSync(lock), false);

  const subject: SignInSubject = {
    googleAccountId: 'a', ownerUserId: 'b', householdId: 'c', ownerClientId: 'd', adminClientId: null, roles: 'h', namespace: 'e', audience: 'f', stubHash: 'g',
  };
  assert.equal(state.isProvenFor(subject), false);
  state.writeSignIn({ date: '2026-01-02T00:00:00.000Z', passedFor: subject });
  assert.equal(state.isProvenFor(subject), true);
  for (const key of Object.keys(subject)) assert.equal(state.isProvenFor({ ...subject, [key]: 'other' }), false, key);
  state.writeFailedSignIn({ date: '2026-01-03T00:00:00.000Z', found: 'x', serviceWasOpen: true });
  assert.equal(state.isProvenFor(subject), false);
  state.writeSignIn({ date: '2026-01-04T00:00:00.000Z', passedFor: subject });
  assert.equal(state.standingFailure(), undefined);
});

test('a vendor’s busy answers are tried again, and a change is never sent twice after a server error', async () => {
  const api = (statuses: number[]) => {
    let calls = 0;
    const client = new Api({
      vendor: 'V', base: 'https://v.test', secrets: new Secrets(), headers: () => ({}), sleep: async () => {},
      fetch: async () => (calls++, new Response('{"error":"nope"}', { status: statuses.shift() ?? 200 })),
    });
    return { client, calls: () => calls };
  };
  const read = api([503, 429, 500]);
  await read.client.get('/x');
  assert.equal(read.calls(), 4);
  const change = api([429, 503]);
  await assert.rejects(change.client.request('POST', '/x', {}), (error: VendorError) => error.status === 503 && error.code === 'nope');
  assert.equal(change.calls(), 2);
});

test('a description is held to the contract', () => {
  assert.equal(checkDescription(DESCRIPTION).adminUi, false);
  const on = checkDescription({ ...DESCRIPTION, ...ADMIN_ON });
  assert.deepEqual([on.adminUi, on.variables.signInApp, on.roles], [true, 'SIGN_IN_APP', ['CHAT', 'SCRIPT', 'ADMIN']]);
  const without = (setting: string) => DESCRIPTION.settings.filter((s) => s.setting !== setting);
  for (const change of [
    { audiencePath: '/' }, { schemas: ['service_deployment_setup'] }, { schemas: [] }, { roles: [{ name: 'CHAT' }] }, { scopes: { read: 'a', write: 'a' } },
    { settings: without('trustedIssuers') }, { settings: [...DESCRIPTION.settings, { setting: 'mail', variable: 'MAIL', required: true }] }, { surfaces: undefined },
    { adminUi: undefined }, { adminUi: { signInReturnPath: '/other/' }, settings: ADMIN_ON.settings }, { adminUi: ADMIN_ON.adminUi }, { settings: ADMIN_ON.settings },
    { roles: [...DESCRIPTION.roles, { name: 'NOT A NAME' }] }, { roles: [...DESCRIPTION.roles, { name: 'CHAT' }] },
    { settings: DESCRIPTION.settings.map((s) => (s.setting === 'publicAddress' ? { ...s, variable: 'K_SERVICE' } : s)) },
  ]) {
    assert.throws(() => checkDescription({ ...DESCRIPTION, ...change }), { code: 2 }, JSON.stringify(change));
  }
});

test('a service is described in a process that sees no credential', async () => {
  const folder = path.join(root, 'service');
  makeService(folder, path.join(root, 'keys.json'));
  const environment = { ...process.env, AUTH0_CLIENT_SECRET: 'x', GOOGLE_OAUTH_ACCESS_TOKEN: 'y', NEON_API_KEY: 'z', TF_LOG: 'TRACE' };
  assert.equal((await describeService(folder, environment)).name, 'wish-service');
  writeFileSync(path.join(folder, 'index.js'), 'export const other = 1;');
  await assert.rejects(describeService(folder, environment), { code: 2, message: /no export named service/ });
});

test('the claims in the namespace are exactly the stub’s three', () => {
  const ns = 'https://a.test/';
  const expected = { userId: 'u', householdId: 'h', role: 'SCRIPT' } as const;
  const token = (payload: object): string => `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`;
  const good = { [`${ns}user_id`]: 'u', [`${ns}tenants`]: { h: ['SCRIPT'] }, [`${ns}default_tenant`]: 'h', sub: 's' };
  assert.deepEqual(membershipProblems(token(good), ns, expected), []);
  for (const change of [{ [`${ns}default_tenant`]: undefined }, { [`${ns}tenants`]: { h: ['SCRIPT', 'CHAT'] } }, { [`${ns}admin`]: true }, { [`${ns}user_id`]: 'v' }]) {
    assert.equal(membershipProblems(token({ ...good, ...change }), ns, expected).length, 1, JSON.stringify(change));
  }
});
