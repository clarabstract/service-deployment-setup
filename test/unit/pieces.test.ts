import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { parse } from 'yaml';
import { parseCommand } from '../../src/cli.ts';
import { databaseUrl, parseDatabaseUrl } from '../../src/database/connection.ts';
import { Api, VendorError } from '../../src/http.ts';
import { parseConfig } from '../../src/config.ts';
import { checkOwnImage, parseImage } from '../../src/image.ts';
import { init, starterConfig } from '../../src/init.ts';
import { namesFor } from '../../src/names.ts';
import { newPassword } from '../../src/apply/passwords.ts';
import { Secrets } from '../../src/secrets.ts';
import { checkDescription, describeService } from '../../src/service-code/describe.ts';
import { StateDir, type SignInSubject } from '../../src/state-dir.ts';
import { MANAGEMENT_SCOPES } from '../../src/vendors/auth0.ts';
import { isWireId } from '../../src/wire-id.ts';
import { memberIn } from '../../src/auth0/token-claims.ts';
import { ADMIN_ON, DESCRIPTION, makeService } from '../support/fixture-service.ts';

const root = mkdtempSync(path.join(process.env['LOCALAPPDATA'] === undefined ? '/tmp' : path.join(process.env['LOCALAPPDATA'], 'Temp'), 'setup-unit-'));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

test('arguments', () => {
  const command = parseCommand(['apply', 'c.yaml', '--image', 'x', '--remake', 'database', '--remake', 'signing-key', '--adopt', '--check-other-api', '--remove-return-address', 'https://a.example/cb']);
  assert.deepEqual(command, { name: 'apply', config: 'c.yaml', image: 'x', newApi: false, adopt: true, remake: new Set(['database', 'signing-key']), acceptClients: new Set(), checkOtherApi: true, removeReturnAddresses: new Set(['https://a.example/cb']) });
  assert.deepEqual(parseCommand(['apply', 'c']), { name: 'apply', config: 'c', image: undefined, newApi: false, adopt: false, remake: new Set(), acceptClients: new Set(), checkOtherApi: false, removeReturnAddresses: new Set() });
  const accepting = parseCommand(['apply', 'c', '--adopt', '--accept-client', 'https://a.example/c', '--accept-client', 'https://b.example/c']);
  assert.deepEqual(accepting.name === 'apply' && [...accepting.acceptClients], ['https://a.example/c', 'https://b.example/c']);
  assert.deepEqual(parseCommand(['confirm-client', 'c', 'https://a.example/c']), { name: 'confirm-client', config: 'c', address: 'https://a.example/c' });
  const tenant = '01jdq8m2k4t9v6x3c5b7n0p2r4';
  assert.deepEqual(parseCommand(['add-script-key', 'c', '--role', 'SCRIPT', '--role', 'CHAT', '--write', '--person-tenant', tenant, '--last-day', '2027-02-28']), {
    name: 'add-script-key', config: 'c', replace: false, roles: ['SCRIPT', 'CHAT'], write: true, personTenant: tenant, lastDay: '2027-02-28',
  });
  for (const args of [
    ['add-script-key', 'c'], ['add-script-key', 'c', '--role', 'A', '--role', 'A'], ['add-script-key', 'c', '--replace', '--role', 'A'], ['add-script-key', 'c', '--replace', '--write'],
    ['add-script-key', 'c', '--role', 'A', '--person-tenant', 'x'], ['add-script-key', 'c', '--role', 'A', '--last-day', '2027-02-30'], ['add-script-key', 'c', '--role', 'A', '--adopt'],
    ['apply', 'c', '--role', 'A'], ['confirm-sign-in', 'c', '--write'], ['apply', 'c', '--remake', 'script'], ['apply', 'c', '--remove-return-address', 'a', '--remove-return-address', 'a'],
    [], ['deploy', 'c'], ['apply'], ['apply', '--image', 'x'], ['apply', 'c', 'd', '--image', 'x'], ['init', 'c', '--adopt'], ['apply', 'c', '--image', 'x', '--image', 'y'],
    ['apply', 'c', '--image', 'x', '--remake', 'neon'], ['apply', 'c', '--image', 'x', '--remake', 'database', '--remake', 'database'], ['apply', 'c', '--image', 'x', '--force'],
    ['apply', 'c', '--accept-client', 'a', '--accept-client', 'a'], ['confirm-client', 'c'], ['confirm-client', 'c', 'a', 'b'], ['confirm-client', 'c', 'a', '--adopt'], ['confirm-sign-in', 'c', 'a'],
  ]) {
    assert.throws(() => parseCommand(args), { code: 2 }, args.join(' '));
  }
});

test('init writes every key, new IDs and the scopes, and never over a file', () => {
  const file = path.join(root, 'c.yaml');
  init(file);
  const text = readFileSync(file, 'utf8');
  const config = parse(text);
  assert.equal(config.owner, undefined);
  assert.equal(config.service['is-membership-service'], false);
  assert.ok(!text.includes('spend-cap'));
  for (const scope of MANAGEMENT_SCOPES) assert.ok(starterConfig().includes(scope));
  assert.throws(() => init(file), { code: 2 });

  // What is commented out is in place once the # is gone, for either kind of service.
  const taken = (keys: RegExp) => text.replace(keys, '$1$2').replace(/<number>/g, '123').replace(/<[^>\n]*apps\.googleusercontent\.com>/, '1-a.apps.googleusercontent.com')
    .replace(/<tenant>/g, 'tenant').replace(/https:\/\/<a picture>/, 'https://a.example/logo.png').replace(/<smtp\.example\.com>/, 'smtp.example.com').replace(/<sign-in@example\.com>/, 'a@example.com')
    .replace(/<project ID>/, 'my-project').replace(/<organisation ID>/, 'org-1');
  const membership = parseConfig(
    taken(/^( *)# ((?:owner|membership-action|mail|sign-in-page):$|(?:google-account-id|user-id|household-id|  host|  from-address|  real-message-arrived|  name|  logo-address|  main-colour|  background-colour): .*)/gm)
      .replace('is-membership-service: false', 'is-membership-service: true').replace(/^ *sign-in-ways: .*$/m, ''), root);
  const ids = [membership.owner.userId, membership.owner.householdId, membership.membershipAction.userId];
  assert.ok(ids.every(isWireId));
  assert.equal(new Set(ids).size, 3);
  assert.equal(membership.auth0.mail?.host, 'smtp.example.com');
  assert.equal(membership.auth0.signInPage.mainColour, '#334455');
  const other = parseConfig(taken(/^( *)# ((?:name|custom-domain|shown-name|discord-client-id): .*)/gm), root);
  assert.deepEqual([other.service.name, other.service.shownName, other.auth0.discordClientId], ['my-service', 'My service', '123']);
});

test('images by digest from the places Cloud Run can take them', () => {
  const google = { project: 'my-project', region: 'us-west1' } as const;
  const digest = `@sha256:${'a'.repeat(64)}`;
  for (const name of ['docker.io/library/x', 'us-west1-docker.pkg.dev/my-project/repo/x', 'us-docker.pkg.dev/my-project/service-images/x']) assert.equal(parseImage(name + digest, google).ref, name + digest);
  for (const ref of ['ghcr.io/a/b:latest', `x${digest}`, `quay.io/a/b${digest}`, `us-east1-docker.pkg.dev/my-project/repo/x${digest}`, `us-west1-docker.pkg.dev/other/repo/x${digest}`]) {
    assert.throws(() => parseImage(ref, google), { code: 2 }, ref);
  }
  const shared = `us-docker.pkg.dev/my-project/service-images/`;
  checkOwnImage({ ref: `${shared}wish${digest}` }, 'my-project', 'wish');
  checkOwnImage({ ref: `us-west1-docker.pkg.dev/my-project/repo/x${digest}` }, 'my-project', 'wish');
  for (const other of ['wish-two', 'wish/x', 'other']) assert.throws(() => checkOwnImage({ ref: `${shared}${other}${digest}` }, 'my-project', 'wish'), { code: 2 }, other);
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
    ownerAuth0UserId: 'a', chatClientId: 'd', adminClientId: null, adminUi: false, roles: 'h', adminScope: 'i', namespace: 'e', audience: 'f', actionHash: 'g',
  };
  assert.equal(state.isProvenFor(subject), false);
  state.writeSignIn({ date: '2026-01-02T00:00:00.000Z', passedFor: subject, member: null });
  assert.equal(state.isProvenFor(subject), true);
  for (const key of Object.keys(subject)) assert.equal(state.isProvenFor({ ...subject, [key]: 'other' }), false, key);
  state.writeFailedSignIn({ date: '2026-01-03T00:00:00.000Z', found: 'x', serviceWasOpen: true });
  assert.equal(state.isProvenFor(subject), false);
  state.writeSignIn({ date: '2026-01-04T00:00:00.000Z', passedFor: subject, member: null });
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
  const check = (value: unknown, setsFixedCallers = false) => checkDescription(value, { setsFixedCallers });
  assert.equal(check(DESCRIPTION).adminUi, false);
  const on = check({ ...DESCRIPTION, ...ADMIN_ON });
  assert.deepEqual([on.adminUi, on.variables.signInApp, on.roles], [true, 'SIGN_IN_APP', ['CHAT', 'SCRIPT', 'ADMIN']]);
  const without = (setting: string) => DESCRIPTION.settings.filter((s) => s.setting !== setting);
  for (const change of [
    { audiencePath: '/' }, { schemas: ['service_deployment_setup'] }, { schemas: [] }, { roles: [{ name: 'SCRIPT' }] }, { scopes: { read: 'a', write: 'b' } }, { scopes: { read: 'a', write: 'b', admin: 'a' } }, { scopes: { read: 'a b', write: 'b', admin: 'c' } },
    { schemas: ['app', 'service_runtime'] }, { schemas: ['record_history'] }, { runtimeSchema: 'app' }, { runtimeSchema: undefined }, { maxDatabaseConnections: 0 }, { maxDatabaseConnections: '5' },
    { sharedTables: undefined }, { sharedTables: [{ name: 'a', insert: 'everyone', update: ['NOBODY'], delete: [] }] }, { sharedTables: [{ name: 'a', insert: 'anyone', update: [], delete: [] }] },
    { sharedTables: [{ name: 'a', insert: [], update: [], delete: [] }, { name: 'a', insert: [], update: [], delete: [] }] }, { settings: [...DESCRIPTION.settings, { setting: 'directDatabaseUrl', variable: 'D', required: true }] },
    { settings: without('trustedIssuers') }, { settings: [...DESCRIPTION.settings, { setting: 'mail', variable: 'MAIL', required: true }] }, { surfaces: undefined },
    { adminUi: undefined }, { adminUi: { signInReturnPath: '/other/' }, settings: ADMIN_ON.settings }, { adminUi: ADMIN_ON.adminUi }, { settings: ADMIN_ON.settings },
    { roles: [...DESCRIPTION.roles, { name: 'NOT A NAME' }] }, { roles: [...DESCRIPTION.roles, { name: 'CHAT' }] },
    { settings: DESCRIPTION.settings.map((s) => (s.setting === 'publicAddress' ? { ...s, variable: 'K_SERVICE' } : s)) },
  ]) {
    assert.throws(() => check({ ...DESCRIPTION, ...change }), { code: 2 }, JSON.stringify(change));
  }
});

test('the skills a service names are held to the contract', () => {
  const check = (skills: unknown) => checkDescription({ ...DESCRIPTION, skills }, { setsFixedCallers: false }).skills;
  assert.deepEqual(check(['shelf-help', '@own/a1']), ['shelf-help', '@own/a1']);
  // A host from before there were skills says nothing of them.
  assert.deepEqual([check(undefined), check([])], [[], []]);
  for (const wrong of ['a', {}, [null], [7], [{ name: 'a' }], [''], ['A'], ['a b'], ['../a'], ['/a'], ['a/b'], ['a--b'], ['a', 'a']]) {
    assert.throws(() => check(wrong), { code: 2, message: /skill/ }, JSON.stringify(wrong));
  }
});

test('the variable for fixed callers is needed only when the run gives the service one', () => {
  const settings = DESCRIPTION.settings.filter((s) => s.setting !== 'fixedCallerIssuers');
  assert.equal(checkDescription({ ...DESCRIPTION, settings }, { setsFixedCallers: false }).variables.fixedCallerIssuers, undefined);
  assert.throws(() => checkDescription({ ...DESCRIPTION, settings }, { setsFixedCallers: true }), { code: 2, message: /fixedCallerIssuers/ });
  assert.equal(checkDescription(DESCRIPTION, { setsFixedCallers: true }).variables.fixedCallerIssuers, 'FIXED_CALLERS');
});

test('a service is described in a process that sees no credential', async () => {
  const folder = path.join(root, 'service');
  makeService(folder, path.join(root, 'keys.json'));
  const environment = { ...process.env, AUTH0_CLIENT_SECRET: 'x', GOOGLE_OAUTH_ACCESS_TOKEN: 'y', NEON_API_KEY: 'z', TF_LOG: 'TRACE' };
  assert.equal((await describeService(folder, environment, { setsFixedCallers: false })).name, 'wish-service');
  writeFileSync(path.join(folder, 'index.js'), 'export const other = 1;');
  await assert.rejects(describeService(folder, environment, { setsFixedCallers: false }), { code: 2, message: /no export named service/ });
});

test('the member a token names is read from the Action’s claims alone', () => {
  const ns = 'https://a.test/';
  const good = { [`${ns}user_id`]: 'u', [`${ns}tenants`]: { h: ['CHAT', 'ADMIN'], other: ['CHAT'] }, [`${ns}default_tenant`]: 'h', [`${ns}tenant_names`]: { h: 'Home' }, sub: 's' };
  assert.deepEqual(memberIn(good, ns), { userId: 'u', tenantId: 'h', roles: ['CHAT', 'ADMIN'] });
  for (const change of [
    { [`${ns}admin`]: true }, { [`${ns}user_id`]: 7 }, { [`${ns}default_tenant`]: 'constructor' }, { [`${ns}tenants`]: ['h'] }, { [`${ns}tenants`]: { h: 'CHAT' } },
  ]) assert.ok(Array.isArray(memberIn({ ...good, ...change }, ns)), JSON.stringify(change));
  const { [`${ns}user_id`]: _, ...without } = good;
  assert.deepEqual(memberIn(without, ns), ['the claim user_id is missing']);
});
