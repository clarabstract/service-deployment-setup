// The admin page's app and the tenant's Google sign-in, as `apply` sees to them.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { GOOGLE_CLIENT, type FakeWorld } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('admin-page');
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

const adminApp = (w: FakeWorld) => w.auth0.client(`${w.name}-admin`);
const stubSecrets = (w: FakeWorld): Record<string, string> => [...w.auth0.actionSecrets.values()].find((s) => 'OWNER_AUTH0_USER_ID' in s)!;
const told = (w: FakeWorld): unknown[] => w.tofu.runs.filter((r) => r.root === 'auth0').map((r) => r.variables['admin_told']);

async function online(admin = true): Promise<FakeWorld> {
  const w = await makeWorld();
  if (admin) w.describe(ADMIN_ON);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  return w;
}

test('with the admin UI on, its app is made, read back, and only then told to the stub', async () => {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  const app = adminApp(w)!;
  const page = `${w.audience().replace('/mcp', '')}/admin/`;
  assert.deepEqual([app['app_type'], app['callbacks'], app['allowed_logout_urls'], app['web_origins'], app['grant_types']], ['spa', [page], [page], [], ['authorization_code']]);
  assert.deepEqual(told(w), [false, true]);
  assert.equal(stubSecrets(w)['ADMIN_UI_CLIENT_ID'], app['client_id']);
  assert.equal(stubSecrets(w)['SERVICE_ROLES'], 'CHAT SCRIPT ADMIN');
  assert.deepEqual(JSON.parse(w.service()!.settings['SIGN_IN_APP']!), { issuer: 'https://tenant.example.auth0.com/', clientId: app['client_id'] });
  assert.ok(result.out.includes(`Admin page: ${page}`));

  // Google sign-in is open to the two apps people sign in through, and every other connection to none of the service's.
  const owner = w.auth0.client(`${w.name}-owner`)!;
  assert.deepEqual([...w.auth0.google!['clients']].sort(), [app['client_id'], owner['client_id']].sort());
  assert.deepEqual(w.auth0.connections[0]!['clients'], ['someone-else']);
  assert.equal(w.auth0.google!['options'].upstream_params.prompt.value, 'select_account');

  const before = w.snapshot();
  const again = await w.apply();
  assert.equal(again.code, 0, again.err);
  assert.equal(w.snapshot(), before);
  assert.equal(told(w).at(-1), true);
});

test('with the admin UI off, there is no such app, and the service gets no setting for it', async () => {
  const w = await online(false);
  assert.equal(adminApp(w), undefined);
  assert.ok(!('ADMIN_UI_CLIENT_ID' in stubSecrets(w)));
  assert.ok(!('SIGN_IN_APP' in w.service()!.settings));
});

test('turning the admin UI off takes the app from the stub first, and then deletes it', async () => {
  const w = await online();
  w.describe();
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.equal(adminApp(w), undefined);
  assert.equal(w.auth0.grants.length, 2);
  assert.equal(w.tofu.deletedWhileTold, false);
  assert.ok(!('ADMIN_UI_CLIENT_ID' in stubSecrets(w)));
  assert.ok(!('SIGN_IN_APP' in w.service()!.settings));
  assert.match(result.out, /The admin UI is off, so its app in Auth0 was deleted/);
  assert.equal((await w.apply()).code, 0);
});

test('the admin page’s app that is about to be deleted doesn’t count towards the ten', async () => {
  const w = await online();
  while (w.auth0.clients.filter((c) => c['global'] !== true).length < 10) w.auth0.clients.push({ client_id: `x${w.auth0.clients.length}`, name: 'x', is_first_party: true });
  assert.equal((await w.apply()).code, 3);
  w.describe();
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
});

test('an app of the admin page’s deleted by hand leaves the state too, or is made again', async () => {
  const w = await online();
  const old = adminApp(w)!['client_id'];
  const remove = (): void => {
    const id = adminApp(w)!['client_id'];
    w.auth0.clients = w.auth0.clients.filter((c) => c['client_id'] !== id);
    w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== id);
    for (const connection of w.auth0.connections) connection['clients'] = connection['clients'].filter((c: string) => c !== id);
  };
  remove();
  const made = await w.apply();
  assert.equal(made.code, 0, made.err);
  assert.notEqual(adminApp(w)!['client_id'], old);
  assert.equal(stubSecrets(w)['ADMIN_UI_CLIENT_ID'], adminApp(w)!['client_id']);
  remove();
  w.describe();
  assert.equal((await w.apply()).code, 0);
});

test('--adopt takes the admin page’s app back, and deletes it when the admin UI is off by now', async () => {
  const w = await online();
  const id = adminApp(w)!['client_id'];
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  const back = await w.apply('--adopt');
  assert.equal(back.code, 0, back.err);
  assert.equal(adminApp(w)!['client_id'], id);
  rmSync(w.stateDir, { recursive: true });
  w.describe();
  w.answers = ['yes'];
  const off = await w.apply('--adopt');
  assert.equal(off.code, 0, off.err);
  assert.match(off.err, /which is then deleted because the admin UI is off/);
  assert.equal(adminApp(w), undefined);
});

test('a drifted app is taken from the stub until it is right again', async () => {
  const w = await online();
  adminApp(w)!['callbacks'].push('https://elsewhere.example/');
  const from = told(w).length;
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(told(w).slice(from), [false, true]);
  assert.equal(adminApp(w)!['callbacks'].length, 1);
});

test('an app that keeps another way back closes the service, and the next run takes it from the stub', async () => {
  const w = await online();
  w.auth0.faults.newApp = { web_origins: ['https://elsewhere.example'] };
  const result = await w.apply();
  // The first run finds it right and OpenTofu's own run spoils it, so the read-back is what sees it.
  assert.equal(result.code, 5);
  assert.match(result.err, /web origin https:\/\/elsewhere\.example/);
  assert.equal(w.service()!.ingress, CLOSED);
  const still = await w.apply();
  assert.equal(still.code, 5);
  assert.match(still.err, /wasn't told of it/);
  assert.ok(!('ADMIN_UI_CLIENT_ID' in stubSecrets(w)));
  w.auth0.faults.newApp = {};
  const right = await w.apply();
  assert.equal(right.code, 0, right.err);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
});

test('roles whose claims the stub would refuse are code 2 before anything is made', async () => {
  const w = await makeWorld();
  w.describe({ ...ADMIN_ON, roles: [...ADMIN_ON.roles, ...Array.from({ length: 100 }, (_, i) => ({ name: `${'R'.repeat(40)}${i}` }))] });
  const before = w.snapshot();
  const result = await w.apply();
  assert.equal(result.code, 2);
  assert.match(result.err, /4096/);
  assert.equal(w.snapshot(), before);
});

test('Google sign-in open to an app nobody named refuses the run', async () => {
  const w = await online();
  const google = w.auth0.google!;
  const refused = async (expected: RegExp): Promise<void> => {
    const before = w.snapshot();
    const result = await w.apply();
    assert.equal(result.code, 3, result.err);
    assert.match(result.err, expected);
    assert.equal(w.snapshot(), before);
  };
  w.auth0.clients.push({ client_id: 'default', name: 'Default App', is_first_party: true });
  google['clients'].push('default');
  await refused(/Default App, default/);
  w.configure({ otherApps: ['default'] });
  const listed = await w.apply();
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /Default App, default, not this service's, listed in the config/);

  // Another service's app is known by the setup's mark, unless it is a third party's.
  const other: Record<string, any> = { client_id: 'other', name: 'other-owner', is_first_party: true, client_metadata: { 'service-deployment-setup': 'other' } };
  w.auth0.clients.push(other);
  google['clients'].push('other');
  const marked = await w.apply();
  assert.equal(marked.code, 0, marked.err);
  assert.match(marked.out, /other-owner, other, not this service's, marked as made by the setup/);
  other['is_first_party'] = false;
  await refused(/isn't first-party/);
  other['is_first_party'] = true;
  google['is_domain_connection'] = true;
  await refused(/third-party apps/);
});

test('the Google client’s secret is asked for when it is needed, and only then', async () => {
  const w = await makeWorld();
  w.environment['GOOGLE_SIGN_IN_CLIENT_SECRET'] = undefined;
  const before = w.snapshot();
  const lacking = await w.apply();
  assert.equal(lacking.code, 2);
  assert.match(lacking.err, /lacks GOOGLE_SIGN_IN_CLIENT_SECRET/);
  assert.equal(w.snapshot(), before);
  w.environment['GOOGLE_SIGN_IN_CLIENT_SECRET'] = GOOGLE_CLIENT.secret;
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.auth0.google!['options'].client_secret, GOOGLE_CLIENT.secret);

  // Given again, it is written again. Left out, nothing is.
  w.auth0.google!['options'].client_secret = 'old-google-secret-0123456789';
  assert.match((await w.apply()).out, /new keys/);
  assert.equal(w.auth0.google!['options'].client_secret, GOOGLE_CLIENT.secret);
  w.environment['GOOGLE_SIGN_IN_CLIENT_SECRET'] = undefined;
  assert.ok(!(await w.apply()).out.includes("Google sign-in new keys"));

  // Another option put right keeps the secret, if Auth0 shows it.
  w.auth0.google!['options'].upstream_params = {};
  const fixed = await w.apply();
  assert.equal(fixed.code, 0, fixed.err);
  assert.equal(w.auth0.google!['options'].upstream_params.prompt.value, 'select_account');
  assert.equal(w.auth0.google!['options'].client_secret, GOOGLE_CLIENT.secret);
  w.auth0.google!['options'].upstream_params = {};
  w.auth0.faults.hidesSecret = true;
  assert.equal((await w.apply()).code, 2);
  w.auth0.google!['options'].upstream_params = { prompt: { value: 'select_account' } };
  assert.equal((await w.apply()).code, 0);

  w.configure({ googleClient: '999-new.apps.googleusercontent.com' });
  const changed = await w.apply();
  assert.equal(changed.code, 2);
  assert.match(changed.err, /doesn't have that client ID/);
});

test('without the options scopes the run says that Auth0 doesn’t show the options', async () => {
  const w = await makeWorld();
  w.auth0.faults.hidesOptions = true;
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /doesn't show the options of Google sign-in/);
});

test('another Google connection is shown and left alone', async () => {
  const w = await makeWorld();
  w.auth0.connections.push({ id: 'con_w', name: 'work', strategy: 'google-apps', clients: ['someone-else'] });
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /leaves alone:\n- work, of the kind google-apps, con_w/);
  assert.deepEqual(w.auth0.connections.find((c) => c['id'] === 'con_w')!['clients'], ['someone-else']);
});
