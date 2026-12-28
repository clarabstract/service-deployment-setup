// The two apps that all services share and the tenant's Google sign-in, as `apply` sees to them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_APP, CHAT_APP } from '../../src/auth0/apps.ts';
import { MEMBERSHIP_ORIGIN } from '../support/fake-auth0.ts';
import { GOOGLE_CLIENT, type FakeWorld } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('admin-page');
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

const adminApp = (w: FakeWorld) => w.auth0.client(ADMIN_APP.name)!;
const chatApp = (w: FakeWorld) => w.auth0.client(CHAT_APP.name)!;
const pageOf = (w: FakeWorld): string => `${w.audience().replace('/mcp', '')}/admin/`;
const MEMBERSHIP_PAGE = `${MEMBERSHIP_ORIGIN}/admin/`;
const entryOf = (w: FakeWorld) => w.auth0.actionSettings.services.find((entry) => entry.audience === w.audience())!;
const grantOf = (w: FakeWorld, app: { [key: string]: any }) => w.auth0.grants.find((g) => g['client_id'] === app['client_id'] && g['audience'] === w.audience());

async function online(admin = true): Promise<FakeWorld> {
  const w = await makeWorld();
  if (admin) w.describe(ADMIN_ON);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  return w;
}

test('with the admin UI on, the shared app may return to its page, and the grant comes before the address', async () => {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  const [admin, chat, page] = [adminApp(w), chatApp(w), pageOf(w)];
  assert.deepEqual([admin['callbacks'], admin['allowed_logout_urls']], [[MEMBERSHIP_PAGE, page], [MEMBERSHIP_PAGE, page]]);
  for (const app of [admin, chat]) assert.deepEqual(grantOf(w, app)!['scope'], ['wish-service:read', 'wish-service:write', 'wish-service:admin']);
  assert.equal(entryOf(w).adminPageAddress, page);
  assert.equal(entryOf(w).adminPagesClientId, admin['client_id']);
  assert.deepEqual(entryOf(w).roles, ['CHAT', 'SCRIPT', 'ADMIN']);
  assert.deepEqual(JSON.parse(w.service()!.settings['SIGN_IN_APP']!), { issuer: 'https://tenant.example.auth0.com/', clientId: admin['client_id'] });
  assert.ok(result.out.includes(`Admin page: ${page}`));
  const { writes } = w.auth0;
  const at = (what: string): number => writes.lastIndexOf(what);
  assert.ok(writes.indexOf('POST client-grants') < at(`PATCH clients/${admin['client_id']}`) && at(`PATCH clients/${admin['client_id']}`) < at(`PATCH actions/actions/${w.auth0.action!['id']}`), writes.join('\n'));

  // The app made for all services is an app of the kind the contract says.
  assert.deepEqual([chat['app_type'], chat['token_endpoint_auth_method'], chat['grant_types']], ['native', 'none', ['authorization_code', 'refresh_token']]);
  assert.deepEqual([chat['refresh_token'].rotation_type, chat['refresh_token'].token_lifetime, admin['refresh_token'].token_lifetime], ['rotating', 31_557_600, 604_800]);
  // Google sign-in is open to the two, and every other connection to neither.
  assert.deepEqual([...w.auth0.google!['clients']].sort(), [admin['client_id'], chat['client_id']].sort());
  assert.deepEqual(w.auth0.connections[0]!['clients'], ['someone-else']);
  assert.equal(w.auth0.google!['options'].upstream_params.prompt.value, 'select_account');

  const before = w.snapshot();
  writes.length = 0;
  const again = await w.apply();
  assert.equal(again.code, 0, again.err);
  assert.equal(w.snapshot(), before);
  assert.deepEqual(writes.filter((what) => what.includes('actions') || what.startsWith('PATCH clients')), []);
});

test('with the admin UI off, the service has no part in the admin pages’ app', async () => {
  const w = await online(false);
  assert.deepEqual(adminApp(w)['callbacks'], [MEMBERSHIP_PAGE]);
  assert.equal(grantOf(w, adminApp(w)), undefined);
  assert.equal(entryOf(w).adminPageAddress, undefined);
  assert.ok(!('SIGN_IN_APP' in w.service()!.settings));
});

test('turning the admin UI off takes the page from the Action first, and then the grant and the address', async () => {
  const w = await online();
  w.describe();
  w.auth0.writes.length = 0;
  const grant = grantOf(w, adminApp(w))!['id'];
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  const { writes } = w.auth0;
  const order = [`PATCH actions/actions/${w.auth0.action!['id']}`, `DELETE client-grants/${grant}`, `PATCH clients/${adminApp(w)['client_id']}`].map((what) => writes.indexOf(what));
  assert.ok(order[0]! >= 0 && order[0]! < order[1]! && order[1]! < order[2]!, writes.join('\n'));
  assert.deepEqual([adminApp(w)['callbacks'], adminApp(w)['allowed_logout_urls']], [[MEMBERSHIP_PAGE], [MEMBERSHIP_PAGE]]);
  assert.equal(entryOf(w).adminPageAddress, undefined);
  assert.match(result.out, /The admin UI is off, so .* lost its grant/);
  const again = await w.apply();
  assert.equal(again.code, 0, again.err);
});

test('an app that is over the free plan’s ten refuses the run', async () => {
  const w = await online();
  while (w.auth0.clients.length < 10) w.auth0.clients.push({ client_id: `x${w.auth0.clients.length}`, name: 'x', is_first_party: true });
  const result = await w.apply();
  assert.equal(result.code, 3);
  assert.match(result.err, /would have 1\d apps, with the one the check makes and deletes, and its free plan has 10/);
});

test('a shared app deleted by hand is made again, and two with one mark refuse the run', async () => {
  const w = await online();
  for (const app of [chatApp, adminApp]) {
    const id = app(w)['client_id'];
    w.auth0.clients = w.auth0.clients.filter((c) => c['client_id'] !== id);
    w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== id);
    for (const connection of w.auth0.connections) connection['clients'] = connection['clients'].filter((c: string) => c !== id);
    const made = await w.apply();
    assert.equal(made.code, 0, made.err);
    assert.match(made.out, /^Sign-in: UNPROVEN/);
    assert.notEqual(app(w)['client_id'], id);
  }
  assert.equal(entryOf(w).adminPagesClientId, adminApp(w)['client_id']);
  const before = w.auth0.clients;
  w.auth0.clients = [...before, { ...chatApp(w), client_id: 'cli_twin' }];
  const twice = await w.apply();
  assert.equal(twice.code, 3);
  assert.match(twice.err, /2 apps marked as the chat and script app: cli_\S+ and cli_twin/);
  // An app that isn't first-party can carry any mark, and is never taken for the setup's.
  w.auth0.clients = [...before, { ...chatApp(w), client_id: 'cli_twin', is_first_party: false }];
  assert.equal((await w.apply()).code, 0);
});

test('a shared app’s own settings are put right, and what could hand a sign-in to others closes the service', async () => {
  const w = await online();
  chatApp(w)['refresh_token'] = { ...chatApp(w)['refresh_token'], infinite_token_lifetime: true };
  chatApp(w)['app_type'] = 'spa';
  const put = await w.apply();
  assert.equal(put.code, 0, put.err);
  assert.match(put.out, /Put app_type, refresh_token of the chat and script app right/);
  assert.equal(chatApp(w)['refresh_token'].infinite_token_lifetime, false);

  for (const [app, change, expected] of [
    [adminApp, { web_origins: ['https://elsewhere.example'] }, /web origin https:\/\/elsewhere\.example/],
    [adminApp, { callbacks: [MEMBERSHIP_PAGE, pageOf(w), 'https://elsewhere.example/admin/'] }, /which is no service's admin page/],
    [chatApp, { grant_types: ['authorization_code', 'refresh_token', 'password'] }, /grant type password/],
    [chatApp, { allowed_logout_urls: ['https://elsewhere.example/'] }, /logout address/],
  ] as const) {
    const client = app(w);
    const right = Object.fromEntries(Object.keys(change).map((key) => [key, client[key]]));
    Object.assign(client, change);
    const result = await w.apply();
    assert.equal(result.code, 5, String(expected));
    assert.match(result.err, expected);
    assert.equal(w.service()!.ingress, CLOSED);
    Object.assign(client, right);
    const fixed = await w.apply();
    assert.equal(fixed.code, 0, fixed.err);
    assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
  }
  // A page whose service lost its grant is left to that service's own run, and fails this one.
  w.auth0.apis.push({ id: 'api_o', identifier: 'https://other.example/mcp', name: 'other' });
  adminApp(w)['callbacks'].push('https://other.example/admin/');
  const other = await w.apply();
  assert.equal(other.code, 5);
  assert.match(other.err, /though it has no grant on the API other/);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
});

test('a grant nobody named on the membership service’s API fails the run', async () => {
  const w = await online();
  w.auth0.grants.push({ id: 'cgr_other', client_id: chatApp(w)['client_id'], audience: `${MEMBERSHIP_ORIGIN}/mcp`, subject_type: 'user', scope: [] });
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /the membership service's API has the grant cgr_other/);
});

test('what the admin UI needs of the config is code 2 before anything is made', async () => {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  w.configure({ mine: false });
  const before = w.snapshot();
  const result = await w.apply();
  assert.equal(result.code, 2);
  assert.match(result.err, /all-first-party-apps-are-mine has to be true/);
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
