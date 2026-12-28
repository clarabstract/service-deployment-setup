// The ways of signing in besides Google, what a password depends on, and how
// the sign-in page looks. All of it is the tenant's, for every service.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADMIN_APP, CHAT_APP } from '../../src/auth0/apps.ts';
import { DISCORD_CLIENT, type FakeWorld } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('ways');
const MAIL = { host: 'mail.example.com', 'from-address': 'sign-in@example.com', 'real-message-arrived': true };
const MAIL_PASSWORD = 'mail-password-0123456789';

const connection = (w: FakeWorld, name: string): Record<string, any> | undefined => w.auth0.connections.find((c) => c['name'] === name);
const isOpen = (w: FakeWorld, name: string, app: string = CHAT_APP.name): boolean => connection(w, name)?.['clients'].includes(w.auth0.client(app)?.['client_id']) === true;
const PASSWORD = 'Username-Password-Authentication';
const provider = (): Record<string, any> => ({
  name: 'smtp', enabled: true, default_from_address: MAIL['from-address'], credentials: { smtp_host: MAIL.host, smtp_user: 'u', smtp_pass: MAIL_PASSWORD },
});
/** A tenant whose membership Action sends messages, and a mail provider that was set up by hand. */
async function withMail(): Promise<FakeWorld> {
  const w = await makeWorld();
  w.auth0.changeSettings((settings) => ({ ...settings, membershipService: { ...settings.membershipService!, sendsMessages: true } }));
  w.auth0.mail = provider();
  w.configure({ ways: ['google', 'password'], mail: MAIL });
  return w;
}

test('Discord needs its secret once, and is opened to the shared apps after the entry says so', async () => {
  const w = await makeWorld();
  w.configure({ ways: ['google', 'discord'] });
  const before = w.snapshot();
  const refused = await w.apply();
  assert.equal(refused.code, 2);
  assert.match(refused.err, /lacks DISCORD_SIGN_IN_CLIENT_SECRET/);
  assert.equal(w.snapshot(), before);

  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  let entryCameFirst: boolean | undefined;
  w.auth0.onWrite = (what, body) => {
    const discord = connection(w, 'discord');
    if (discord !== undefined && what === `PATCH connections/${discord['id']}/clients` && JSON.stringify(body).includes('"status":true')) entryCameFirst ??= w.auth0.actionSettings.services.length === 1;
  };
  const made = await w.apply();
  assert.equal(made.code, 0, made.err);
  assert.equal(entryCameFirst, true);
  assert.ok(isOpen(w, 'discord'));
  const { options, strategy, is_domain_connection } = connection(w, 'discord')!;
  assert.deepEqual([strategy, is_domain_connection, options.client_id, options.scope], ['oauth2', false, DISCORD_CLIENT.id, 'identify email']);
  assert.match(options.scripts.fetchUserProfile, /email_verified: user\.verified === true/);
  assert.match(made.out, new RegExp(`- discord: ${w.name}`));

  // The secret isn't needed again, and nothing changes.
  delete w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'];
  const still = w.snapshot();
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.snapshot(), still);
});

test('the code that reads a Discord profile counts an address as verified only on Discord’s own word', async () => {
  const w = await makeWorld();
  w.configure({ ways: ['discord'] });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  assert.equal((await w.apply()).code, 0);
  const profileOf = (status: number, user: unknown): Promise<any> => new Promise((resolve, reject) => {
    const request = { get: (_: unknown, back: (error: unknown, response: object, body: unknown) => void) => back(null, { statusCode: status }, user) };
    const read = new Function('request', `return ${connection(w, 'discord')!['options'].scripts.fetchUserProfile}`)(request);
    read('token', {}, (error: Error | null, profile: unknown) => (error === null ? resolve(profile) : reject(error)));
  });
  assert.equal((await profileOf(200, { id: '1', username: 'a', email: 'a@example.com', verified: true })).email_verified, true);
  for (const verified of [false, undefined, 'true', 1]) assert.equal((await profileOf(200, { id: '1', username: 'a', email: 'a@example.com', verified })).email_verified, false);
  await assert.rejects(profileOf(401, { id: '1' }));
  await assert.rejects(profileOf(200, {}));
  await assert.rejects(profileOf(200, { id: 1 }));
});

test('Discord’s options are put right, and one the setup doesn’t write is taken out', async () => {
  const w = await makeWorld();
  w.configure({ ways: ['google', 'discord'] });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  assert.equal((await w.apply()).code, 0);
  delete w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'];
  const { options } = connection(w, 'discord')!;
  options.scripts.fetchUserProfile = 'function f(a, c, cb) { cb(null, { user_id: "1", email_verified: true }); }';
  options.upstream_params = { x: { value: 'y' } };
  const fixed = await w.apply();
  assert.equal(fixed.code, 0, fixed.err);
  assert.match(fixed.out, /Put the settings of the Auth0 tenant's Discord sign-in right/);
  const now = connection(w, 'discord')!['options'];
  assert.match(now.scripts.fetchUserProfile, /discord\.com\/api/);
  assert.equal(now.upstream_params, undefined);
  assert.equal(now.client_secret, DISCORD_CLIENT.secret);
  // Without a secret to send, wrong options can't be put right.
  now.scope = 'guilds';
  w.auth0.faults.hidesSecret = true;
  const stuck = await w.apply();
  assert.equal(stuck.code, 2);
  assert.match(stuck.err, /doesn't show the secret/);
});

test('a way that a service drops is closed only when no other service offers it', async () => {
  const w = await makeWorld();
  w.configure({ ways: ['google', 'discord'] });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  assert.equal((await w.apply()).code, 0);
  const other = await makeWorld(w);
  other.configure({ ways: ['google', 'discord'] });
  const second = await other.apply();
  assert.equal(second.code, 0, second.err);

  w.configure();
  const kept = await w.apply();
  assert.equal(kept.code, 0, kept.err);
  assert.match(kept.out, /This service offers discord no more\. It stays on, because these still offer it/);
  assert.ok(isOpen(w, 'discord'));
  assert.equal((await other.apply()).code, 0);

  other.configure();
  // A run that ends between closing the way and the entry leaves nothing that the next one can't finish.
  other.auth0.faults.writeFails = 'PATCH actions/';
  assert.notEqual((await other.apply()).code, 0);
  other.auth0.faults.writeFails = '';
  const last = await other.apply();
  assert.equal(last.code, 0, last.err);
  assert.ok(!isOpen(w, 'discord'));
  assert.ok(connection(w, 'discord') !== undefined, 'no run deletes the connection');
  assert.ok(isOpen(w, 'google-oauth2'));
});

test('a shared app on a connection that no service offers is code 5, and is left as it is', async () => {
  const w = await makeWorld();
  assert.equal((await w.apply()).code, 0);
  connection(w, PASSWORD)!['clients'].push(w.auth0.client(CHAT_APP.name)!['client_id']);
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /which no service offers/);
  assert.ok(isOpen(w, PASSWORD));
});

test('a password is offered once the mail provider and what protects passwords have passed', async () => {
  const w = await withMail();
  w.describe(ADMIN_ON);
  w.auth0.connections = w.auth0.connections.filter((c) => c['name'] !== PASSWORD);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.equal(connection(w, PASSWORD)!['strategy'], 'auth0');
  assert.ok(isOpen(w, PASSWORD) && isOpen(w, PASSWORD, ADMIN_APP.name));
  assert.match(result.out, /mail provider .* sends as sign-in@example\.com: passed/);
  assert.ok(!`${result.out}${result.err}`.includes(MAIL_PASSWORD));
  assert.ok(!w.auth0.writes.some((what) => /emails|email-templates|attack-protection/.test(what)), 'the setup changes none of these');
  const before = w.snapshot();
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.snapshot(), before);
});

const refusals: [string, (w: FakeWorld) => void, RegExp][] = [
  ['the membership Action sends no messages', (w) => w.auth0.changeSettings((s) => ({ ...s, membershipService: { ...s.membershipService!, sendsMessages: false } })), /isn't set to send messages/],
  ['there is no mail provider', (w) => { w.auth0.mail = undefined; }, /no mail provider of its own/],
  ['the provider isn’t an SMTP server', (w) => { w.auth0.mail!['name'] = 'sendgrid'; }, /isn't an SMTP server/],
  ['the provider is off', (w) => { w.auth0.mail!['enabled'] = false; }, /mail provider is off/],
  ['the provider has another host', (w) => { w.auth0.mail!['credentials'].smtp_host = 'elsewhere.example.com'; }, /isn't auth0\.mail\.host/],
  ['the provider sends as another address', (w) => { w.auth0.mail!['default_from_address'] = 'x@example.com'; }, /isn't auth0\.mail\.from-address/],
  ['guessed passwords aren’t blocked', (w) => { w.auth0.protection['brute-force-protection'].enabled = false; }, /Brute-force Protection/],
  ['guessed passwords are only told of', (w) => { w.auth0.protection['brute-force-protection'].shields = ['user_notification']; }, /Brute-force Protection/],
  ['suspicious addresses aren’t throttled', (w) => { w.auth0.protection['suspicious-ip-throttling'].enabled = false; }, /Suspicious IP Throttling/],
  ['throttling leaves sign-ups out', (w) => { delete w.auth0.protection['suspicious-ip-throttling'].stage['pre-user-registration']; }, /doesn't cover sign-ups/],
  ['Auth0 mails a link to verify an address', (w) => { w.auth0.messages.set('verify_email', true); }, /its own mail asking people to verify/],
  ['Auth0 mails a code to verify an address', (w) => { w.auth0.messages.set('verify_email_by_code', true); }, /its own mail asking people to verify/],
];
for (const [name, break_, expected] of refusals) {
  test(`a password is refused when ${name}, and nothing is changed`, async () => {
    const w = await withMail();
    break_(w);
    const before = w.snapshot();
    const result = await w.apply();
    assert.equal(result.code, 3, result.err);
    assert.match(result.err, expected);
    assert.equal(w.snapshot(), before);
  });
}

test('when the mail provider fails on a later run, that run refuses and the password stays on', async () => {
  const w = await withMail();
  assert.equal((await w.apply()).code, 0);
  w.auth0.mail!['enabled'] = false;
  assert.equal((await w.apply()).code, 3);
  assert.ok(isOpen(w, PASSWORD));
});

test('the membership service sets the Action to send messages only once a real one has arrived', async () => {
  const w = await makeWorld('empty');
  w.describe(ADMIN_ON);
  w.auth0.membershipTakes = (token) => w.takesKeyOf(token);
  w.configure({ isMembershipService: true, mail: { ...MAIL, 'real-message-arrived': false } });
  const none = await w.apply();
  assert.equal(none.code, 3);
  assert.match(none.err, /no mail provider of its own/);
  w.auth0.mail = provider();
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  assert.equal(w.auth0.actionSettings.membershipService!.sendsMessages, false);
  w.configure({ isMembershipService: true, mail: MAIL });
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.auth0.actionSettings.membershipService!.sendsMessages, true);
  assert.ok(!isOpen(w, PASSWORD, ADMIN_APP.name), 'the membership service takes Google alone');
});

test('the sign-in page gets only what the config gives, and only where it differs', async () => {
  const w = await makeWorld();
  w.configure({ page: { name: 'Our things', 'main-colour': '#123456' } });
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  assert.equal(w.auth0.settings['friendly_name'], 'Our things');
  assert.deepEqual(w.auth0.branding, { colors: { primary: '#123456', page_background: '#ffffff' } });
  assert.match(first.out, /Changed the name and colours of the tenant's sign-in page/);

  w.auth0.writes.length = 0;
  assert.equal((await w.apply()).code, 0);
  assert.ok(!w.auth0.writes.some((what) => /^PATCH (branding|tenants)/.test(what)), w.auth0.writes.join('\n'));

  w.configure({ page: { 'logo-address': 'https://pictures.example.com/logo.png', 'background-colour': '#abcdef' } });
  assert.equal((await w.apply()).code, 0);
  assert.deepEqual(w.auth0.branding, { colors: { primary: '#123456', page_background: '#abcdef' }, logo_url: 'https://pictures.example.com/logo.png' });
  assert.equal(w.auth0.settings['friendly_name'], 'Our things');
});

test('Google is on for both shared apps even when the service offers only Discord', async () => {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  w.configure({ ways: ['discord'] });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  const made = await w.apply();
  assert.equal(made.code, 0, made.err);
  for (const app of [CHAT_APP.name, ADMIN_APP.name]) for (const way of ['google-oauth2', 'discord']) assert.ok(isOpen(w, way, app), `${app} on ${way}`);
  assert.deepEqual(w.auth0.actionSettings.services[0]!.waysToSignIn, ['discord']);
  // It is read back too.
  const google = connection(w, 'google-oauth2')!;
  const chat = w.auth0.client(CHAT_APP.name)!['client_id'];
  w.auth0.onWrite = (what) => { if (what === `PATCH connections/${google['id']}/clients`) queueMicrotask(() => { google['clients'] = google['clients'].filter((id: string) => id !== chat); }); };
  google['clients'] = google['clients'].filter((id: string) => id !== chat);
  const lost = await w.apply();
  assert.equal(lost.code, 5, lost.err);
  assert.match(lost.err, /isn't on the connection for google/);
});

test('a way dropped together with the audience is closed when the old API goes, and no sooner', async () => {
  const w = await makeWorld();
  w.configure({ ways: ['google', 'discord'] });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  assert.equal((await w.apply()).code, 0);
  w.configure({ region: 'us-east1' });
  w.misbehave = () => new Response(null, { status: 500 });
  assert.equal((await w.apply('--new-api')).code, 5);
  assert.ok(isOpen(w, 'discord'), 'the old service still offers it');
  w.misbehave = undefined;
  const moved = await w.apply('--new-api');
  assert.equal(moved.code, 0, moved.err);
  assert.ok(!isOpen(w, 'discord'));
  assert.ok(isOpen(w, 'google-oauth2'));
  assert.match(moved.out, /- discord: none/);
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
});

test('a shared app that a run made and left on Auth0�s own connections is taken off them by the next one', async () => {
  const w = await makeWorld();
  w.auth0.onWrite = (what) => { if (what === 'POST clients') w.auth0.faults.writeFails = 'PATCH connections/'; };
  assert.notEqual((await w.apply()).code, 0);
  assert.ok(isOpen(w, PASSWORD), 'Auth0 put it there');
  w.auth0.faults.writeFails = '';
  const order: string[] = [];
  w.auth0.onWrite = (what, body) => {
    if (/^PATCH connections\/.*\/clients$/.test(what)) order.push(JSON.stringify(body).includes('"status":true') ? 'on' : 'off');
    else if (/^PATCH clients\//.test(what)) order.push('address');
    else if (what === 'POST client-grants') order.push('grant');
  };
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  // The check from outside makes and deletes an app of its own after these.
  assert.deepEqual(order.filter((what, i) => what !== order[i - 1]).slice(0, 4), ['off', 'address', 'grant', 'on']);
  assert.ok(!isOpen(w, PASSWORD));
  assert.ok(isOpen(w, 'google-oauth2'));
});

test('an unfinished app that Auth0 keeps on a connection gets no address and no grant', async () => {
  const w = await makeWorld();
  const password = connection(w, PASSWORD)!;
  w.auth0.onWrite = (what) => {
    if (what === `PATCH connections/${password['id']}/clients`) queueMicrotask(() => password['clients'].push(w.auth0.client(CHAT_APP.name)!['client_id']));
  };
  const stuck = await w.apply();
  assert.equal(stuck.code, 5, stuck.err);
  assert.match(stuck.err, /Auth0 still shows it on Username-Password-Authentication/);
  assert.deepEqual(w.auth0.client(CHAT_APP.name)!['callbacks'], []);
  assert.deepEqual(w.auth0.grants.filter((g) => g['audience'] === w.audience()), []);
});

test('the membership service�s run takes an unfinished chat app off every connection, and turns none on for it', async () => {
  const m = await makeWorld('empty');
  m.describe(ADMIN_ON);
  m.configure({ isMembershipService: true });
  assert.equal((await m.apply()).code, 0);
  const w = await makeWorld(m);
  w.auth0.onWrite = (what) => { if (what === 'POST clients') w.auth0.faults.writeFails = 'PATCH connections/'; };
  assert.notEqual((await w.apply()).code, 0);
  w.auth0.onWrite = () => {};
  w.auth0.faults.writeFails = '';
  const again = await m.apply();
  assert.equal(again.code, 0, again.err);
  assert.ok(!isOpen(m, PASSWORD) && !isOpen(m, 'google-oauth2'));
  const other = await w.apply();
  assert.equal(other.code, 0, other.err);
  assert.ok(isOpen(w, 'google-oauth2'));
  assert.equal((await m.apply()).code, 0);
});
