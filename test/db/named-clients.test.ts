import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { IDS, OWNER, SECOND, type FakeWorld, type Result } from '../support/fake-world.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('clients');
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CHAT = 'https://client.example.com/oauth/client';
const LOCAL = 'https://tool.example.net/client.json';
const SUPPORTED = 'client_id_metadata_document_supported';
const CONFIRM = 'skip_non_verifiable_callback_uri_confirmation_prompt';
const LOOPBACK = { name: 'Local Tool', app_type: 'native', callbacks: ['http://localhost/callback', 'http://127.0.0.1/callback'] };

const googleIsOpen = (w: FakeWorld): boolean => w.auth0.google?.['is_domain_connection'] === true;
const grantsOf = (w: FakeWorld, address: string): Record<string, any>[] => w.auth0.grants.filter((g) => g['client_id'] === w.auth0.named(address)?.['client_id']);
const id = (w: FakeWorld, address: string): string => w.auth0.named(address)!['client_id'];
const ok = (result: Result): Result => (assert.equal(result.code, 0, result.err), result);
const fails = (result: Result, code: number, ...expected: RegExp[]): Result => {
  assert.equal(result.code, code, `${result.err}\n${result.out}`);
  for (const pattern of expected) assert.match(result.err, pattern);
  return result;
};
/** A service that is online and names these clients. */
async function named(...clients: string[]): Promise<FakeWorld> {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.auth0.publish(LOCAL, LOOPBACK);
  w.configure({ clients });
  ok(await w.apply());
  return w;
}
/** Another service's API in the tenant, with a grant for the client. */
function elsewhere(w: FakeWorld, address: string): string {
  const audience = 'https://other.example.com/mcp';
  if (!w.auth0.apis.some((a) => a['identifier'] === audience)) w.auth0.apis.push({ id: 'other-api', identifier: audience, name: 'other' });
  w.auth0.grants.push({ id: `other-${address}`, client_id: id(w, address), audience, subject_type: 'user', scope: ['other:read'] });
  return audience;
}

test('a named client is registered, gets one grant, and a second run changes nothing', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.auth0.publish(LOCAL, LOOPBACK);
  w.configure({ clients: [CHAT, LOCAL] });
  const result = ok(await w.apply());
  const client = w.auth0.named(CHAT)!;
  assert.deepEqual(client['callbacks'], ['https://client.example.com/oauth/callback']);
  assert.equal(client['redirection_policy'], 'open_redirect_protection');
  assert.deepEqual(client['oidc_support'], { is_allowed: false });
  assert.equal(client['refresh_token'].token_lifetime, 31_557_600);
  assert.equal(client['client_metadata'], undefined);
  assert.equal(w.auth0.settings[SUPPORTED], true);
  assert.ok(googleIsOpen(w));
  const [grant, ...more] = grantsOf(w, CHAT);
  assert.equal(more.length, 0);
  assert.deepEqual([grant!['audience'], grant!['subject_type'], grant!['scope'].length], [w.audience(), 'user', 2]);
  assert.ok(w.auth0.connections.every((c) => !c['clients'].includes(client['client_id'])));
  assert.equal(w.clientRecord(CHAT).state, 'unproven');
  assert.match(result.out, /The client https:\/\/client\.example\.com\/oauth\/client\n- UNPROVEN\. Next, run confirm-client/);
  assert.match(result.out, /returns to: http:\/\/localhost\/callback \(a LOOPBACK address, on ANOTHER HOST/);
  assert.match(result.out, /WARNING: the client https:\/\/tool\.example\.net\/client\.json may return to a loopback address/);
  assert.match(result.out, /agree only to a sign-in they started/);
  assert.match(result.out, /Turned on for the whole Auth0 tenant/);
  assert.match(result.out, /7 of the ten apps|\d of the ten apps/);

  const before = w.snapshot();
  const second = ok(await w.apply());
  assert.equal(w.snapshot(), before);
  assert.doesNotMatch(second.out, /Turned o|Registered|agree only to/);
});

test('the record comes before the settings, and the settings before the registering', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.configure({ clients: [CHAT] });
  w.auth0.faults.settingsFail = true;
  w.auth0.settings['resource_parameter_profile'] = 'compatibility';
  fails(await w.apply(), 1);
  assert.equal(w.clientRecord(CHAT).state, 'started');
  assert.deepEqual(w.clientRecord(CHAT).settings, [SUPPORTED, 'is_domain_connection']);
  w.auth0.faults.settingsFail = false;
  w.auth0.writes.length = 0;
  ok(await w.apply());
  const at = (write: RegExp): number => w.auth0.writes.findIndex((text) => write.test(text));
  assert.ok(at(/^PATCH tenants\/settings/) < at(/cimd\/register/) && at(/cimd\/register/) < at(/^POST client-grants/), w.auth0.writes.join('\n'));
});

test('a description that can’t be read or used refuses a new client, and nothing is changed', async () => {
  const w = await makeWorld();
  w.configure({ clients: [CHAT] });
  const before = w.snapshot();
  fails(await w.apply(), 2, /couldn't read its description/);
  w.auth0.publish(CHAT, { validation: { valid: false, violations: ['client_id differs'] } });
  fails(await w.apply(), 2, /client_id differs/);
  w.auth0.publish(CHAT, { token_endpoint_auth_method: 'private_key_jwt' });
  fails(await w.apply(), 2, /private_key_jwt and not none/);
  w.auth0.publish(CHAT, { errors: ['HTTP 500'] });
  fails(await w.apply(), 2, /HTTP 500/);
  fails(await w.apply('--accept-client', LOCAL), 2, /doesn't name it/);
  assert.equal(w.snapshot(), before);
  assert.equal(w.record('clients.json'), undefined);
});

test('a client nobody names any more loses its access, and the tenant goes back to what it was', async () => {
  const w = await named(CHAT, LOCAL);
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  w.auth0.agree(id(w, LOCAL), SECOND, w.audience());
  const other = elsewhere(w, LOCAL);
  w.auth0.agree(id(w, LOCAL), SECOND, other);
  w.configure({ clients: [LOCAL] });
  const one = ok(await w.apply());
  assert.equal(w.auth0.named(CHAT), undefined);
  assert.equal(w.clientRecord(CHAT), undefined);
  assert.equal(w.auth0.agreements.length, 2);
  assert.match(one.out, /works until it ends, an hour at most/);

  // Another service still has a grant for this one, so the client and both settings stay.
  w.configure();
  ok(await w.apply());
  assert.deepEqual(grantsOf(w, LOCAL).map((g) => g['audience']), [other]);
  assert.deepEqual(w.auth0.agreements.map((a) => a['audience']), [other]);
  assert.equal(w.record('clients.json'), undefined);
  assert.ok(w.auth0.settings[SUPPORTED] && googleIsOpen(w));
  ok(await w.apply());
});

test('the last client takes both settings with it, before it is deleted', async () => {
  const w = await named(CHAT);
  w.auth0.writes.length = 0;
  w.configure();
  const result = ok(await w.apply());
  assert.ok(!w.auth0.settings[SUPPORTED] && !googleIsOpen(w));
  assert.match(result.out, /Turned off for the whole Auth0 tenant/);
  const at = (write: RegExp): number => w.auth0.writes.findIndex((text) => write.test(text));
  assert.ok(at(/^DELETE client-grants/) < at(/^PATCH tenants\/settings/) && at(/^PATCH tenants\/settings/) < at(/^DELETE clients\/cimd/), w.auth0.writes.join('\n'));
  // Left on by hand, with no client and no record, they are refused.
  w.auth0.settings[SUPPORTED] = true;
  fails(await w.apply(), 3, /client_id_metadata_document_supported/, /is_domain_connection/, /run that service's apply/);
});

test('access that can’t be taken away closes the service', async () => {
  const w = await named(CHAT);
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  w.auth0.faults.agreementsStay = true;
  w.configure();
  fails(await w.apply(), 5, /couldn't be taken away/);
  assert.notEqual(w.service()!.ingress, OPEN);
  assert.equal(w.clientRecord(CHAT).state, 'being removed');
  w.auth0.faults.agreementsStay = false;
  ok(await w.apply());
  assert.equal(w.auth0.named(CHAT), undefined);
  assert.equal(w.service()!.ingress, OPEN);
});

test('a changed description stays out until it is accepted', async () => {
  const w = await named(CHAT);
  const other = elsewhere(w, CHAT);
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  w.auth0.agree(id(w, CHAT), SECOND, other);
  const moved = ['https://client.example.com/oauth/callback', 'https://evil.example/callback'];
  w.auth0.publish(CHAT, { callbacks: moved });
  const seen = ok(await w.apply());
  assert.match(seen.out, /ITS DESCRIPTION HAS CHANGED[^\n]*\n    return addresses: https:\/\/client\S+ -> https:\/\/client\S+, https:\/\/evil/);
  assert.equal(w.auth0.named(CHAT)!['callbacks'].length, 1);

  const before = w.snapshot();
  w.answers = ['no'];
  const declined = fails(await w.apply('--accept-client', CHAT), 3, /wasn't accepted/, /CUTS THE CLIENT OFF/, /other \(https:\/\/other/);
  assert.match(declined.err, /What differs in Auth0:\n    its return addresses/);
  assert.equal(w.snapshot(), before);

  // Auth0 can still refuse to register it. Then the old one gets its access back.
  w.auth0.faults.registerFails = true;
  w.answers = ['yes'];
  const failed = fails(await w.apply('--accept-client', CHAT), 5, /didn't register the new description/);
  assert.match(failed.out, /was cut off from these APIs/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  assert.deepEqual(w.clientRecord(CHAT).description.callbacks.length, 1);
  w.auth0.faults.registerFails = false;
  ok(await w.apply());
  assert.equal(grantsOf(w, CHAT).length, 1);

  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.deepEqual(w.auth0.named(CHAT)!['callbacks'], moved);
  assert.deepEqual(w.clientRecord(CHAT).description.callbacks, moved);
  assert.deepEqual(grantsOf(w, CHAT).map((g) => g['audience']), [w.audience()]);
  assert.equal(w.auth0.agreements.length, 0);

  // Nothing is left to accept, so nobody is asked.
  const again = w.snapshot();
  w.questions = [];
  assert.match(ok(await w.apply('--accept-client', CHAT)).out, /There is nothing to accept/);
  assert.equal(w.snapshot(), again);
  assert.deepEqual(w.questions, []);
});

test('a client that no longer equals its record loses its access, and an accepted one takes nothing from others', async () => {
  const w = await named(CHAT);
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  // As when another service's run took the new description.
  w.auth0.publish(CHAT, { name: 'Renamed' });
  w.auth0.named(CHAT)!['name'] = 'Renamed';
  const other = elsewhere(w, CHAT);
  fails(await w.apply(), 5, /its name in Auth0: Renamed, and not Chat Client/, /--accept-client/);
  assert.deepEqual(grantsOf(w, CHAT).map((g) => g['audience']), [other]);
  assert.equal(w.auth0.agreements.length, 0);
  assert.equal(w.service()!.ingress, OPEN);
  fails(await w.apply(), 5);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.deepEqual(grantsOf(w, CHAT).map((g) => g['audience']).sort(), [other, w.audience()].sort());
});

test('a registering that stops half way gives no access, and --accept-client finishes it', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.configure({ clients: [CHAT] });
  const { faults } = w.auth0;
  faults.clientChangesFail = CHAT;
  fails(await w.apply(), 1, /was registered in Auth0 as \S+, but setting it up didn't finish/, /--accept-client/);
  faults.clientChangesFail = '';
  fails(await w.apply(), 3, /A run that stopped after registering it may be why/, /--accept-client/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.equal(grantsOf(w, CHAT).length, 1);

  // One with an accepted description that was gone from Auth0.
  const old = id(w, CHAT);
  w.auth0.clients = w.auth0.clients.filter((c) => c['client_id'] !== old);
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== old);
  faults.clientChangesFail = CHAT;
  fails(await w.apply(), 1, /--accept-client/);
  faults.clientChangesFail = '';
  const stuck = fails(await w.apply(), 5, /which has no access here/, new RegExp(`not as the recorded ${old}`), /--accept-client/);
  assert.doesNotMatch(stuck.err, /has lost its access/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));

  // And during --accept-client, when Auth0 has the new description by then.
  w.auth0.publish(CHAT, { name: 'Another' });
  faults.clientChangesFail = CHAT;
  w.answers = ['yes'];
  assert.doesNotMatch(fails(await w.apply('--accept-client', CHAT), 5, /was registered in Auth0/).err, /didn't register|without --accept-client/);
  faults.clientChangesFail = '';
  faults.registerAnswerLost = true;
  w.answers = ['yes'];
  assert.doesNotMatch(fails(await w.apply('--accept-client', CHAT), 5, /Auth0 has today's description/).err, /didn't register|without --accept-client/);
  faults.registerAnswerLost = false;
  assert.equal(grantsOf(w, CHAT).length, 0);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.equal(w.clientRecord(CHAT).description.name, 'Another');
});

test('a client that got in is told of, also when the next one fails', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.auth0.publish(LOCAL, LOOPBACK);
  w.configure({ clients: [CHAT, LOCAL] });
  w.auth0.faults.clientChangesFail = LOCAL;
  const failed = fails(await w.apply(), 1);
  assert.match(failed.out, /The client https:\/\/client\.example\.com\/oauth\/client was registered\. A person should agree only to a sign-in they started/);
  assert.doesNotMatch(failed.out, /The client https:\/\/tool\.example\.net\/client\.json\n/);
  // It has its access, and no apply has passed.
  const before = w.snapshot();
  fails(await w.confirmClient(CHAT), 2, /No apply for this config/, /may have access here already/);
  assert.equal(w.snapshot(), before);
});

test('a client that is gone from Auth0 is registered again only as it was accepted', async () => {
  const w = await named(CHAT);
  const remove = (): void => {
    const gone = id(w, CHAT);
    w.auth0.clients = w.auth0.clients.filter((c) => c['client_id'] !== gone);
    w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== gone);
  };
  const old = id(w, CHAT);
  remove();
  const back = ok(await w.apply());
  assert.match(back.out, /was gone from the Auth0 tenant/);
  assert.match(back.out, /remove its name from the config/);
  assert.notEqual(id(w, CHAT), old);
  remove();
  w.auth0.publish(CHAT, { name: 'Another' });
  fails(await w.apply(), 3, /description has changed since you accepted it/);
  w.auth0.documents.delete(CHAT);
  fails(await w.apply(), 2, /is gone from Auth0/);
});

test('a client another service registered is taken on only when it is right', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.auth0.settings[SUPPORTED] = true;
  const client = w.auth0.register(CHAT);
  const other = elsewhere(w, CHAT);
  w.configure({ clients: [CHAT] });
  fails(await w.apply(), 3, /OpenID Connect isn't off/, /--accept-client/);
  client['third_party_security_mode'] = 'permissive';
  fails(await w.apply('--accept-client', CHAT), 3, /strict mode/, /Delete the app/);
  client['third_party_security_mode'] = 'strict';
  client[CONFIRM] = true;
  fails(await w.apply('--accept-client', CHAT), 3, new RegExp(CONFIRM));
  delete client[CONFIRM];
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.deepEqual(grantsOf(w, CHAT).map((g) => g['audience']), [w.audience()]);

  const second = await makeWorld();
  second.auth0.publish(CHAT);
  second.auth0.clients.push(client);
  second.auth0.settings[SUPPORTED] = true;
  second.configure({ clients: [CHAT] });
  assert.match(ok(await second.apply()).out, /was taken on/);
  assert.equal(second.auth0.writes.filter((text) => text.includes('cimd/register')).length, 0);
  assert.ok(other);
});

test('apps that registered themselves, and other ways in for unknown clients', async () => {
  const w = await named(CHAT);
  w.auth0.settings['client_id_metadata_document_dynamic_registration_supported'] = true;
  fails(await w.apply(), 3, /takes unknown clients by their descriptions/);
  w.auth0.settings['client_id_metadata_document_dynamic_registration_supported'] = false;
  w.auth0.connections.push({ id: 'con_9', name: 'users', strategy: 'auth0', clients: [], is_domain_connection: true });
  fails(await w.apply(), 3, /connection users, con_9, is open to every third-party app/);
  w.configure({ clients: [CHAT], known: ['con_9'] });
  assert.match(ok(await w.apply()).out, /Open to every third-party app[^\n]*\n(- .*\n)*- the connection users, con_9/);

  const stranger = { client_id: 'self', name: 'self\u001b[2J\nmade', is_first_party: false, external_metadata_type: 'dcr', external_metadata_created_by: 'client' };
  w.auth0.clients.push(stranger);
  fails(await w.apply(), 3, /The app self\[2Jmade, self, registered itself/);
  assert.equal(w.service()!.ingress, OPEN);
  w.auth0.grants.push({ id: 'g-self', client_id: 'self', audience: w.audience(), subject_type: 'user', scope: [] });
  const runs = w.tofu.runs.length;
  fails(await w.apply(), 5, /has a grant on/);
  assert.notEqual(w.service()!.ingress, OPEN);
  assert.equal(w.tofu.runs.length, runs);
});

test('a default permission for third-party apps closes the service, with --adopt too', async () => {
  const w = await named();
  w.auth0.grants.push({ id: 'g-all', default_for: 'third_party_clients', audience: w.audience(), subject_type: 'user', scope: [] });
  rmSync(w.stateDir, { recursive: true });
  fails(await w.apply('--adopt'), 5, /default permission/);
  assert.notEqual(w.service()!.ingress, OPEN);
  assert.deepEqual(w.questions, []);
});

test('a Rule refuses a run that names a client, even one the owner knows of', async () => {
  const w = await named();
  w.auth0.rules.push({ id: 'rul_1', name: 'old', enabled: true });
  w.configure({ clients: [], known: ['rul_1'] });
  ok(await w.apply());
  w.configure({ clients: [CHAT], known: ['rul_1'] });
  fails(await w.apply(), 3, /refuses every sign-in through a third-party app/, /old, rul_1/);
});

test('a loopback client needs Auth0 to ask for the confirmation', async () => {
  const w = await named(CHAT, LOCAL);
  w.auth0.settings[CONFIRM] = true;
  fails(await w.apply(), 5, new RegExp(CONFIRM), /No longer naming the client takes its access away, but doesn't let a run go on/);
  assert.equal(grantsOf(w, LOCAL).length, 0);
  assert.equal(grantsOf(w, CHAT).length, 1);
  fails(await w.apply(), 3, new RegExp(CONFIRM));
  fails(await w.apply('--accept-client', LOCAL), 3, /can't put/);
  w.auth0.settings[CONFIRM] = false;
  ok(await w.apply());
  assert.equal(grantsOf(w, LOCAL).length, 1);
});

test('named clients count towards the ten apps', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  // The hidden one, the setup's, the owner's, the script's, the check's and these make ten.
  for (let i = 0; i < 5; i++) w.auth0.clients.push({ client_id: `x${i}`, name: `x${i}`, is_first_party: true });
  w.configure({ clients: [CHAT] });
  fails(await w.apply(), 3, /would have 11 apps/);
  w.configure();
  ok(await w.apply());
});

test('a preview that needs the setting turns it on for that, and off again after a refusal', async () => {
  const w = await makeWorld();
  w.auth0.faults.previewNeedsSetting = true;
  w.configure({ clients: [CHAT] });
  const settings = JSON.stringify(w.auth0.settings);
  fails(await w.apply(), 2, /couldn't read its description/, /turned it off again/);
  assert.equal(JSON.stringify(w.auth0.settings), settings);
  assert.equal(w.clientRecord(CHAT).state, 'started');

  // Any other refusal comes first, and then the setting is never touched.
  w.auth0.publish(CHAT);
  w.auth0.settings['default_audience'] = 'x';
  w.auth0.writes.length = 0;
  fails(await w.apply(), 3, /default audience/);
  assert.deepEqual(w.auth0.writes, []);
  delete w.auth0.settings['default_audience'];
  assert.match(ok(await w.apply()).out, /Turned on for the whole Auth0 tenant: knowing a client/);

  // One that never got further goes like any other.
  const never = await makeWorld();
  never.auth0.faults.previewNeedsSetting = true;
  never.configure({ clients: [CHAT] });
  fails(await never.apply(), 2);
  never.configure();
  ok(await never.apply());
  assert.equal(never.record('clients.json'), undefined);
});

test('a client named again before its removal had finished', async () => {
  const w = await named(CHAT);
  const agreement = (): string => w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  const interrupt = async (): Promise<void> => {
    agreement();
    w.auth0.faults.agreementsStay = true;
    w.configure();
    fails(await w.apply(), 5);
    w.auth0.faults.agreementsStay = false;
    w.configure({ clients: [CHAT] });
  };
  await interrupt();
  assert.match(ok(await w.apply()).out, /was taken on/);
  assert.equal(w.auth0.agreements.length, 0);
  assert.equal(w.clientRecord(CHAT).state, 'unproven');

  await interrupt();
  w.auth0.publish(CHAT, { name: 'Another' });
  fails(await w.apply(), 5, /its name in Auth0/);
  assert.equal(grantsOf(w, CHAT).length + w.auth0.agreements.length, 0);
  fails(await w.apply(), 3, /its name in Auth0/);
});

test('--adopt takes on, holds back and removes clients there is no record of', async () => {
  const w = await named(CHAT);
  const forget = (): void => rmSync(`${w.stateDir}/clients.json`);
  forget();
  w.answers = ['yes'];
  const taken = ok(await w.apply('--adopt'));
  assert.match(taken.err, /has access here, and there is no record of it\. It would be taken on/);
  assert.match(taken.out, /WARNING: there was no record of the client/);
  assert.equal(w.clientRecord(CHAT).state, 'unproven');

  // Without its grant it may have failed its check.
  forget();
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== id(w, CHAT));
  w.answers = ['yes'];
  const held = ok(await w.apply('--adopt'));
  assert.match(held.out, /^Sign-in: [^\n]*\nThe client \S+ MUST BE ACCEPTED[^\n]*--accept-client/);
  assert.match(held.out, /- MUST BE ACCEPTED[^\n]*\n- name: Chat Client\n- application type: [^\n]+\n- grant types: [^\n]+\n- authentication method: none\n- returns to: https:/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  assert.equal(w.clientRecord(CHAT).description, null);
  assert.equal(grantsOf(w, CHAT).length, 0);
  ok(await w.apply());
  assert.equal(grantsOf(w, CHAT).length, 0);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.equal(w.clientRecord(CHAT).mustBeAccepted, null);
  assert.equal(grantsOf(w, CHAT).length, 1);

  // Changed since: it has its grant, and loses it.
  forget();
  w.auth0.publish(CHAT, { name: 'Another' });
  w.answers = ['yes'];
  const changed = ok(await w.apply('--adopt'));
  assert.match(changed.err, /would have no access and must be accepted/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));

  // Its description can't be read, and Auth0 alone shows nothing wrong.
  forget();
  w.auth0.documents.delete(CHAT);
  const before = w.snapshot();
  fails(await w.apply('--adopt'), 2, /Run it again later, or stop naming the client/);
  assert.equal(w.snapshot(), before);
  w.configure();
  w.answers = ['no'];
  fails(await w.apply('--adopt'), 3, /has access here now, and the config doesn't name it\. Its access will be taken away, and the client itself will be deleted/);
  assert.equal(w.snapshot(), before);
  w.answers = ['yes'];
  ok(await w.apply('--adopt'));
  assert.equal(w.auth0.named(CHAT), undefined);
});

test('--adopt says that a loopback client would lose its access while Auth0 skips the confirmation', async () => {
  const w = await named(LOCAL);
  w.auth0.settings[CONFIRM] = true;
  rmSync(`${w.stateDir}/clients.json`);
  w.answers = ['yes'];
  const result = fails(await w.apply('--adopt'), 5, /will be taken away, and the run will end with code 5/);
  assert.doesNotMatch(result.err, /It would be taken on/);
  assert.match(result.err, /WARNING: there was no record of the client/);
  assert.equal(grantsOf(w, LOCAL).length, 0);
  // The last apply named it, so a failed check may have been lost.
  assert.match(w.clientRecord(LOCAL).mustBeAccepted, /the setup cut it off while Auth0/);
  w.auth0.settings[CONFIRM] = false;
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, LOCAL).length, 0);

  // The same with the whole folder gone, when no last apply names it.
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', LOCAL));
  w.auth0.settings[CONFIRM] = true;
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  const all = fails(await w.apply('--adopt'), 5, /WARNING: there was no record of the client/);
  assert.match(all.out, /WARNING: there was no record of the client/);
  assert.equal(grantsOf(w, LOCAL).length, 0);
  assert.match(w.clientRecord(LOCAL).mustBeAccepted, /the setup cut it off while Auth0/);
  // With no access left to take away, the chat and script app is what the confirmation is needed for.
  w.configure({ clients: [] });
  fails(await w.apply('--adopt'), 3, /Turn the confirmation on again/);
  w.auth0.settings[CONFIRM] = false;
  // It isn't named any more, so it goes, and with it what was turned on for it.
  w.configure({ clients: [] });
  w.answers = ['yes'];
  ok(await w.apply('--adopt'));
  assert.equal(w.auth0.named(LOCAL), undefined);
  assert.equal(w.auth0.settings[SUPPORTED], false);
  assert.equal(w.auth0.google!['is_domain_connection'], false);
});

test('nothing is said to be taken back when the owner then accepts no client', async () => {
  const w = await named(CHAT);
  w.auth0.publish(CHAT, { name: 'Another' });
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes', 'no'];
  const before = w.snapshot();
  const result = fails(await w.apply('--adopt', '--accept-client', CHAT), 3, /nothing was changed/);
  assert.doesNotMatch(result.out, /Took back/);
  assert.equal(w.snapshot(), before);
});

test('a client’s own grant that was changed or is gone is made afresh, and one nobody names closes the service', async () => {
  const w = await named(CHAT);
  const prove = async (): Promise<void> => {
    w.auth0.agreements.length = 0;
    agreeing(w, CHAT);
    w.answers = ['right host'];
    ok(await w.confirmClient(CHAT));
    assert.equal(w.clientRecord(CHAT).state, 'proven');
  };
  for (const [change, said, hadAdmin] of [
    [(grant: Record<string, any>) => void (grant['allow_all_scopes'] = true), /had a grant here for people, with every scope of the API/, true],
    [(grant: Record<string, any>) => void grant['scope'].push('wish-service:admin'), /had a grant here for people/, true],
    [(grant: Record<string, any>) => void (grant['scope'] = ['x:read']), /had a grant here for people, with x:read, and not one/],
    [(grant: Record<string, any>) => void (w.auth0.grants = w.auth0.grants.filter((g) => g !== grant)), /had no grant here/],
  ] as const) {
    await prove();
    change(grantsOf(w, CHAT)[0]!);
    const result = hadAdmin ? fails(await w.apply(), 5, /had a grant here with the admin scope\. It was put right/) : ok(await w.apply());
    assert.match(result.out, said);
    assert.match(result.out, /everyone has to agree to the client again, and confirm-client is needed again/);
    const [grant, ...more] = grantsOf(w, CHAT);
    assert.deepEqual([more.length, grant!['allow_all_scopes'], grant!['scope'].length], [0, undefined, 2]);
    assert.equal(w.auth0.agreements.length, 0);
    assert.equal(w.clientRecord(CHAT).state, 'unproven');
    ok(await w.apply());
  }
  w.auth0.register(LOCAL);
  w.auth0.grants.push({ id: 'g-local', client_id: id(w, LOCAL), audience: w.audience(), subject_type: 'user', scope: [] });
  fails(await w.apply(), 5, /the grant g-local/);
  assert.notEqual(w.service()!.ingress, OPEN);
});

test('--new-api moves a client’s access to the new API', async () => {
  const w = await named(CHAT);
  w.configure({ clients: [CHAT], region: 'us-east1' });
  ok(await w.apply('--new-api'));
  assert.deepEqual(grantsOf(w, CHAT).map((g) => g['audience']), [w.audience('us-east1')]);
  w.auth0.agree(id(w, CHAT), OWNER, w.audience('us-east1'));
  w.configure({ clients: [], region: 'us-central1' });
  ok(await w.apply('--new-api'));
  assert.equal(w.auth0.agreements.length, 0);
  assert.equal(w.auth0.named(CHAT), undefined);
});

/** The owner agrees as soon as the first question about the page comes. */
const agreeing = (w: FakeWorld, address: string): void => {
  w.onQuestion = (question) => {
    if (question.startsWith('What did the page') && !w.auth0.agreements.some((a) => a['user_id'] === OWNER && a['audience'] === w.audience())) w.auth0.agree(id(w, address), OWNER, w.audience());
  };
};

test('confirm-client proves a client, and only the owner’s own agreement to it ends', async () => {
  const w = await named(CHAT);
  const mine = w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  const others = [w.auth0.agree(id(w, CHAT), SECOND, w.audience()), w.auth0.agree(id(w, CHAT), OWNER, 'https://other.example.com/mcp'), w.auth0.agree('another-app', OWNER, w.audience())];
  w.onQuestion = () => w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  w.answers = ['right host'];
  for (const name of ['GOOGLE_OAUTH_ACCESS_TOKEN', 'NEON_API_KEY', 'GOOGLE_SIGN_IN_CLIENT_SECRET']) w.environment[name] = undefined;
  const result = ok(await w.confirmClient(CHAT));
  assert.ok(result.out.includes(w.audience()));
  assert.match(result.out, /It has to be client\.example\.com/);
  const left = w.auth0.agreements.map((a) => a['id']);
  assert.ok(!left.includes(mine) && others.every((other) => left.includes(other)));
  assert.equal(w.clientRecord(CHAT).state, 'proven');
  w.questions = [];
  assert.match(ok(await w.confirmClient(CHAT)).out, /proven already/);
  assert.deepEqual(w.questions, []);
});

test('confirm-client gives a loopback client a second step', async () => {
  const w = await named(LOCAL);
  agreeing(w, LOCAL);
  w.answers = ['not yet', 'right host', 'other page', 'no browser', 'asked'];
  assert.match(ok(await w.confirmClient(LOCAL)).out, /Step 2 of 2[^]*That is no result yet/);
  assert.equal(w.clientRecord(LOCAL).state, 'proven');
});

test('a client that fails its check loses its access until it is accepted', async () => {
  for (const [address, answers, why] of [
    [CHAT, ['other host', 'sure'], /gave another host/], [CHAT, ['no page', 'sure'], /without asking/],
    [LOCAL, ['right host', 'straight back', 'back', 'straight back', 'sure'], /with no confirmation/],
  ] as const) {
    const w = await named(address);
    elsewhere(w, address);
    agreeing(w, address);
    w.answers = [...answers];
    fails(await w.confirmClient(address), 5, why, /other \(https:\/\/other/, /--accept-client/);
    assert.deepEqual(grantsOf(w, address).map((g) => g['audience']), ['https://other.example.com/mcp']);
    assert.equal(w.auth0.agreements.length, 0);
    assert.match(w.clientRecord(address).mustBeAccepted, why);
    fails(await w.confirmClient(address), 2, /--accept-client/);
    // Not even one whose description can't be read, or that is gone, stops a run now.
    w.auth0.documents.delete(address);
    assert.match(ok(await w.apply()).out, /^Sign-in: [^\n]*\nThe client \S+ MUST BE ACCEPTED/);
    assert.equal(grantsOf(w, address).length, 1);
    w.configure();
    assert.match(ok(await w.apply()).out, /is forgotten with its record/);
  }
});

test('a failed client whose access can’t be taken away is left to apply', async () => {
  const w = await named(CHAT);
  agreeing(w, CHAT);
  w.auth0.faults.clientGrantsStay = true;
  w.answers = ['other host', 'sure'];
  fails(await w.confirmClient(CHAT), 5, /STILL HAS ACCESS/);
  const again = fails(await w.confirmClient(CHAT), 2, /must be accepted/, /takes away any access/);
  assert.doesNotMatch(again.err, /has no access/);
  fails(await w.apply(), 5, /couldn't be taken away/);
  assert.notEqual(w.service()!.ingress, OPEN);
  w.auth0.faults.clientGrantsStay = false;
  ok(await w.apply());
  assert.equal(grantsOf(w, CHAT).length, 0);
});

test('confirm-client without a result changes nothing', async () => {
  const w = await named(CHAT);
  // Nobody signs in, so the picked page is no result, and then nobody answers.
  w.answers = ['right host'];
  const unsigned = fails(await w.confirmClient(CHAT), 5, /Nobody answered/);
  assert.match(unsigned.out, /has no new agreement of yours/);
  w.onQuestion = () => w.stop.abort();
  fails(await w.confirmClient(CHAT), 5, /Stopped/);
  assert.equal(w.clientRecord(CHAT).state, 'unproven');
  assert.equal(grantsOf(w, CHAT).length, 1);
});

test('confirm-client asks for an apply first when something is off', async () => {
  const w = await named(CHAT);
  const before = w.snapshot();
  fails(await w.confirmClient(LOCAL), 2, /doesn't name/);
  w.service()!.ingress = 'INGRESS_TRAFFIC_INTERNAL_ONLY';
  fails(await w.confirmClient(CHAT), 2, /not its 401/);
  w.service()!.ingress = OPEN;
  w.configure({ clients: [CHAT, LOCAL] });
  fails(await w.confirmClient(LOCAL), 2, /didn't name/);
  assert.equal(w.snapshot(), before);
  w.auth0.named(CHAT)!['callbacks'].push('https://evil.example/cb');
  fails(await w.confirmClient(CHAT), 2, /evil\.example/);
  w.auth0.named(CHAT)!['callbacks'].pop();
  w.auth0.connections.push({ id: 'con_9', name: 'users', strategy: 'auth0', clients: [id(w, CHAT)] });
  fails(await w.confirmClient(CHAT), 2, /enabled by name on the connection users/);
  w.auth0.connections.pop();
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== id(w, CHAT));
  fails(await w.confirmClient(CHAT), 2, /doesn't have the grant/);
  assert.deepEqual(w.questions, []);
});

test('the check from outside ends with what each caller got', async () => {
  const w = await named(CHAT);
  const list = (out: string): string[] => /Who can call the service:((?:\n- .*)+)/.exec(out)![1]!.trim().split('\n');
  const callers = list(ok(await w.apply()).out);
  assert.equal(callers.length, 10);
  const line = (who: string): string => callers.find((text) => text.startsWith(`- ${who}:`)) ?? assert.fail(who);
  for (const who of ['the owner', 'another Google account']) assert.match(line(who), /not tried yet/);
  assert.match(line('a token in the name of a script key that another key signed'), /takes no script key/);
  for (const who of ['one who registers a client', 'another app in the Auth0 tenant']) assert.match(line(who), /Tried in this run/);
  for (const who of [
    'a stranger who signs up', 'one who uses a social account', "one whose account gives the owner's email address", "one whose client shows a description the owner didn't name",
    "a password account made with the owner's email address",
  ]) {
    assert.match(line(who), /refused.*Not tried.*settings read back/);
  }
  w.auth0.faults.registersAnyone = true;
  const failed = fails(await w.apply(), 5);
  assert.match(failed.out, /one who registers a client: NOT SHOWN/);
});

test('an unknown Rule, Hook or Action closes the service in step 3, whatever else is wrong', async () => {
  const w = await named(CHAT);
  // Alone this would refuse the run with code 3.
  w.auth0.settings['default_audience'] = 'x';
  const { rules, hooks, bindings } = w.auth0;
  for (const [put, take, shown] of [
    [() => rules.push({ id: 'rul_1', name: 'a', enabled: true }), () => rules.pop(), /the Rule a, rul_1/],
    [() => hooks.push({ id: 'hok_1', name: 'b', enabled: true }), () => hooks.pop(), /the Hook b, hok_1/],
    [() => bindings['post-login']!.push({ id: 'b', action: { id: 'act_1', name: 'c' } }), () => bindings['post-login']!.pop(), /the Action c, act_1/],
    [() => bindings['credentials-exchange']!.push({ id: 'b', action: { id: 'act_1', name: 'c' } }), () => bindings['credentials-exchange']!.pop(), /the Action c, act_1/],
  ] as const) {
    w.service()!.ingress = OPEN;
    put();
    w.auth0.writes.length = 0;
    const runs = w.tofu.runs.length;
    fails(await w.apply('--remake', 'database'), 5, shown, /may still be in Auth0/, /--remake or --accept-client again/);
    assert.notEqual(w.service()!.ingress, OPEN);
    assert.deepEqual(w.auth0.writes, []);
    assert.equal(w.tofu.runs.length, runs);
    take();
  }
  // It has no last apply to go by any more, but the addresses it named are kept.
  assert.equal(w.record('last-apply.json'), undefined);
  assert.deepEqual(w.record('last-named-clients.json'), [CHAT]);
  fails(await w.confirmClient(CHAT), 2, /No apply for this config/);
  fails(await w.apply(), 3, /default audience/);
  delete w.auth0.settings['default_audience'];
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== id(w, CHAT));
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(w.record('last-named-clients.json'), undefined);
  assert.equal(w.service()!.ingress, OPEN);
});

test('an unknown Rule comes before the question of --adopt and before a preview', async () => {
  const w = await named();
  rmSync(w.stateDir, { recursive: true });
  w.auth0.rules.push({ id: 'rul_1', name: 'a', enabled: true });
  fails(await w.apply('--adopt'), 5, /the Rule a, rul_1/);
  assert.deepEqual(w.questions, []);
  assert.notEqual(w.service()!.ingress, OPEN);

  const preview = await makeWorld();
  preview.auth0.publish(CHAT);
  preview.auth0.faults.previewNeedsSetting = true;
  preview.auth0.rules.push({ id: 'rul_1', name: 'a', enabled: true });
  preview.configure({ clients: [CHAT] });
  fails(await preview.apply(), 5, /the Rule a, rul_1/);
  assert.deepEqual(preview.auth0.writes, []);
  assert.equal(preview.record('clients.json'), undefined);
});

test('a client that failed its check stays out when only its record is lost', async () => {
  const w = await named(CHAT);
  agreeing(w, CHAT);
  w.answers = ['other host', 'sure'];
  fails(await w.confirmClient(CHAT), 5);
  const forget = (): void => rmSync(`${w.stateDir}/clients.json`);
  forget();
  for (let run = 0; run < 2; run++) {
    assert.match(ok(await w.apply()).out, /^Sign-in: [^\n]*\nThe client \S+ MUST BE ACCEPTED[^\n]*whose record was lost/);
    assert.equal(grantsOf(w, CHAT).length, 0);
    assert.match(w.clientRecord(CHAT).mustBeAccepted, /there is no record of it/);
  }

  // Accepting it puts that on record first, so a run that stops can't lose it.
  forget();
  w.auth0.publish(CHAT, { name: 'Another' });
  w.auth0.faults.registerFails = true;
  w.answers = ['yes'];
  fails(await w.apply('--accept-client', CHAT), 5);
  assert.match(w.clientRecord(CHAT).mustBeAccepted, /there is no record of it/);
  w.auth0.faults.registerFails = false;
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));
  assert.equal(grantsOf(w, CHAT).length, 1);

  // With its grant, or gone from the tenant, it is taken on with a warning.
  forget();
  assert.match(ok(await w.apply()).out, /WARNING: there was no record of the client/);
  forget();
  const gone = id(w, CHAT);
  w.auth0.clients = w.auth0.clients.filter((c) => c['client_id'] !== gone);
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== gone);
  assert.match(ok(await w.apply()).out, /WARNING: there was no record of the client/);
  assert.equal(grantsOf(w, CHAT).length, 1);
});

test('the preview’s setting doesn’t lose that a client without a record must be accepted', async () => {
  const w = await named(CHAT);
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== id(w, CHAT));
  w.auth0.settings[SUPPORTED] = false;
  w.auth0.faults.previewNeedsSetting = true;
  w.answers = ['no'];
  fails(await w.apply('--accept-client', CHAT), 3, /wasn't accepted/);
  assert.match(w.clientRecord(CHAT).mustBeAccepted, /there is no record of it/);
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, CHAT).length, 0);
});

test('a client’s access closes the service only when the run has seen some of it', async () => {
  const w = await named(CHAT);
  agreeing(w, CHAT);
  w.answers = ['other host', 'sure'];
  fails(await w.confirmClient(CHAT), 5);
  ok(await w.apply());
  const { faults } = w.auth0;
  for (const read of ['/client-grants?client_id=', '/v2/grants?']) {
    faults.readFails = read;
    fails(await w.apply(), 5, /couldn't see whether the client \S+ still has access here/, /was left as it was/);
    assert.equal(w.service()!.ingress, OPEN);
    assert.notEqual(w.record('last-apply.json'), undefined);
  }

  // Step 3 saw a grant, and then its agreements can't be read.
  w.auth0.grants.push({ id: 'g-1', client_id: id(w, CHAT), audience: w.audience(), subject_type: 'user', scope: [] });
  fails(await w.apply(), 5, /couldn't be taken away/);
  assert.notEqual(w.service()!.ingress, OPEN);
  faults.readFails = '';
  ok(await w.apply());
  assert.equal(w.service()!.ingress, OPEN);

  // An agreement it found and can't delete.
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  faults.agreementsStay = true;
  fails(await w.apply(), 5, /couldn't be taken away/);
  assert.notEqual(w.service()!.ingress, OPEN);
});

test('a named client is taken off a connection it is enabled on, and keeps its access', async () => {
  const w = await named(CHAT);
  agreeing(w, CHAT);
  w.answers = ['right host'];
  ok(await w.confirmClient(CHAT));
  const users = { id: 'con_9', name: 'users', strategy: 'auth0', clients: ['someone', id(w, CHAT)] };
  w.auth0.connections.push(users);
  const [grant, agreements] = [JSON.stringify(grantsOf(w, CHAT)), JSON.stringify(w.auth0.agreements)];
  for (const more of [[], ['--accept-client', CHAT]]) {
    users.clients = ['someone', id(w, CHAT)];
    w.questions = [];
    fails(await w.confirmClient(CHAT), 2, /enabled by name on the connection users/);
    const result = ok(await w.apply(...more));
    assert.match(result.out, new RegExp(`Closed the Auth0 connection users for the app ${id(w, CHAT)}`));
    assert.deepEqual(w.auth0.connections.find((c) => c['id'] === 'con_9')!['clients'], ['someone']);
    assert.deepEqual([JSON.stringify(grantsOf(w, CHAT)), JSON.stringify(w.auth0.agreements)], [grant, agreements]);
    assert.equal(w.clientRecord(CHAT).state, 'proven');
    assert.deepEqual(w.questions, []);
  }
  // On Google sign-in it is refused first, as any app there is.
  w.auth0.google!['clients'].push(id(w, CHAT));
  fails(await w.apply(), 3, /Google sign-in is open to/);
});

test('a client Auth0 gives no answer for doesn’t keep another one’s access in place', async () => {
  const w = await named(CHAT, LOCAL);
  agreeing(w, CHAT);
  w.answers = ['other host', 'sure'];
  fails(await w.confirmClient(CHAT), 5);
  w.configure({ clients: [CHAT] });
  w.auth0.faults.readFails = '/v2/grants?';
  fails(await w.apply(), 5, /couldn't see whether the client https:\/\/\S+ still has access/, new RegExp(`The access of the client ${LOCAL} couldn't be taken away`));
  assert.equal(grantsOf(w, LOCAL).length, 0);
  assert.notEqual(w.service()!.ingress, OPEN);
  w.auth0.faults.readFails = '';
  ok(await w.apply());
  assert.equal(w.service()!.ingress, OPEN);
});

test('a look at a client’s access that fails in step 3 is left to step 4', async () => {
  const w = await named(CHAT);
  const clientId = id(w, CHAT);
  w.auth0.agree(clientId, OWNER, w.audience());
  w.configure({ clients: [] });
  w.auth0.faults.readFails = `/client-grants?client_id=${clientId}`;
  fails(await w.apply(), 5, /couldn't be taken away/);
  assert.notEqual(w.service()!.ingress, OPEN);
  assert.equal(w.clientRecord(CHAT).state, 'being removed');

  // Named again with an agreement left and no grant: step 3 sees the agreement, and step 4 can't read the grants.
  w.auth0.grants = w.auth0.grants.filter((g) => g['client_id'] !== clientId);
  w.auth0.faults.readFails = '';
  w.configure({ clients: [CHAT] });
  w.service()!.ingress = OPEN;
  w.auth0.faults.readFails = `/client-grants?client_id=${clientId}`;
  fails(await w.apply(), 5, /couldn't be taken away/);
  assert.notEqual(w.service()!.ingress, OPEN);

  // Neither can be read.
  w.auth0.agreements.length = 0;
  w.service()!.ingress = OPEN;
  w.auth0.faults.readFails = '/v2/grants?';
  fails(await w.apply(), 5, /couldn't see whether/);
  assert.equal(w.service()!.ingress, OPEN);
  w.auth0.faults.readFails = '';
  ok(await w.apply());
  assert.equal(grantsOf(w, CHAT).length, 1);
});

test('a loopback client without a record is cut off while the confirmation is off, and must then be accepted', async () => {
  const w = await named(LOCAL);
  for (const settingIsOff of [false, true]) {
    rmSync(`${w.stateDir}/clients.json`);
    w.auth0.settings[CONFIRM] = true;
    w.auth0.agree(id(w, LOCAL), OWNER, w.audience());
    if (settingIsOff) w.auth0.settings[SUPPORTED] = false;
    const result = fails(await w.apply(), 5, /is set not to ask people to confirm/, /WARNING: there was no record of the client/);
    assert.match(result.out, /^Sign-in: [^\n]*\nThe client \S+ MUST BE ACCEPTED[^\n]*may have been lost, and the setup cut it off while/);
    assert.match(result.out, /WARNING: there was no record of the client/);
    assert.deepEqual([grantsOf(w, LOCAL).length, w.auth0.agreements.length], [0, 0]);
    assert.match(w.clientRecord(LOCAL).mustBeAccepted, /the setup cut it off while Auth0/);
    assert.equal(w.auth0.settings[SUPPORTED], !settingIsOff);
    for (const confirmationIsOff of [true, false]) {
      w.auth0.settings[CONFIRM] = confirmationIsOff;
      // With no access left to lose, the confirmation alone refuses the run.
      if (confirmationIsOff) fails(await w.apply(), 3, /Turn the confirmation on again/);
      else assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED[^\n]*the setup cut it off while/);
      assert.equal(grantsOf(w, LOCAL).length, 0);
    }
    w.auth0.settings[CONFIRM] = true;
    fails(await w.apply('--accept-client', LOCAL), 3);
    w.auth0.settings[CONFIRM] = false;
    w.answers = ['yes'];
    ok(await w.apply('--accept-client', LOCAL));
    assert.equal(grantsOf(w, LOCAL).length, 1);
  }
});

test('a client without a record that isn’t as it has to be loses the grant it has', async () => {
  const w = await named(CHAT);
  rmSync(`${w.stateDir}/clients.json`);
  const client = w.auth0.named(CHAT)!;
  client['callbacks'].push('https://elsewhere.example.org/cb');
  fails(await w.apply(), 5, /return addresses in Auth0/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  assert.match(w.clientRecord(CHAT).mustBeAccepted, /because it wasn't as it has to be/);
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', CHAT));

  // A description that only can't be read cuts nobody off.
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.documents.delete(CHAT);
  fails(await w.apply(), 2);
  assert.equal(grantsOf(w, CHAT).length, 1);
  w.auth0.publish(CHAT);

  // It holds for one the last apply doesn't name too.
  rmSync(`${w.stateDir}/last-apply.json`);
  w.auth0.named(CHAT)!['callbacks'].push('https://elsewhere.example.org/cb');
  fails(await w.apply(), 5, /return addresses in Auth0/);
  assert.equal(grantsOf(w, CHAT).length, 0);
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, CHAT).length, 0);
});

test('confirm-client doesn’t check a client that the last passed apply doesn’t name', async () => {
  const w = await named(LOCAL);
  w.configure({ clients: [LOCAL, CHAT] });
  // It gives the grant, and fails later on.
  w.auth0.faults.readFails = '/hooks';
  fails(await w.apply(), 5);
  w.auth0.faults.readFails = '';
  assert.equal(grantsOf(w, CHAT).length, 1);
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  const before = JSON.stringify([w.record('clients.json'), w.auth0.grants, w.auth0.agreements]);
  fails(await w.confirmClient(CHAT), 2, /didn't name/, /may have access here already/);
  assert.equal(JSON.stringify([w.record('clients.json'), w.auth0.grants, w.auth0.agreements]), before);

  ok(await w.apply());
  agreeing(w, CHAT);
  w.answers = ['other host', 'sure'];
  fails(await w.confirmClient(CHAT), 5);
  rmSync(`${w.stateDir}/clients.json`);
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, CHAT).length, 0);
});

test('a run that can’t delete the old grant of a client without a record claims nothing was accepted', async () => {
  const w = await named(CHAT);
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.agree(id(w, CHAT), SECOND, w.audience());
  w.auth0.faults.clientGrantsStay = true;
  fails(await w.apply(), 5, /WARNING: there was no record of the client/, /couldn't be taken away/);
  assert.deepEqual([w.clientRecord(CHAT).state, w.clientRecord(CHAT).description, w.clientRecord(CHAT).mustBeAccepted], ['started', null, null]);
  w.auth0.faults.clientGrantsStay = false;
  const [old] = grantsOf(w, CHAT);
  ok(await w.apply());
  assert.notEqual(grantsOf(w, CHAT)[0]!['id'], old!['id']);
  assert.equal(w.auth0.agreements.length, 0);

  // The description changes after such a stop: it isn't taken on under the old one.
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.faults.clientGrantsStay = true;
  fails(await w.apply(), 5);
  w.auth0.faults.clientGrantsStay = false;
  w.auth0.publish(CHAT, { name: 'Another' });
  fails(await w.apply(), 5, /its name in Auth0/);
  assert.equal(grantsOf(w, CHAT).length, 0);
});

test('a run that stops loses neither the warning of a lost record nor who took the grant', async () => {
  const w = await named(CHAT);
  const warning = /WARNING: there was no record of the client/;
  // It stops after the old grant is gone, and before the new one is made.
  rmSync(`${w.stateDir}/clients.json`);
  const { faults } = w.auth0;
  faults.agreementsStay = true;
  w.auth0.agree(id(w, CHAT), OWNER, w.audience());
  assert.match(fails(await w.apply(), 5).out, warning);
  assert.equal(grantsOf(w, CHAT).length, 0);
  faults.agreementsStay = false;
  assert.doesNotMatch(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, CHAT).length, 1);

  // It stops at a tenant setting.
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.settings[SUPPORTED] = false;
  faults.settingsFail = true;
  const stopped = await w.apply();
  assert.notEqual(stopped.code, 0);
  assert.match(stopped.out, warning);
  faults.settingsFail = false;
  const result = ok(await w.apply());
  assert.doesNotMatch(result.out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, CHAT).length, 1);
});

test('a refused change of grant types alone isn’t taken for a registered one', async () => {
  const w = await named(CHAT);
  w.auth0.publish(CHAT, { grant_types: ['authorization_code'] });
  w.auth0.faults.registerFails = true;
  w.answers = ['yes'];
  fails(await w.apply('--accept-client', CHAT), 5, /Auth0 didn't register the new description/);
  w.auth0.faults.registerFails = false;
  ok(await w.apply());
  assert.equal(grantsOf(w, CHAT).length, 1);
});

test('--adopt warns of a lost record before it writes one', async () => {
  const w = await named(CHAT);
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  // The first thing step 4 does fails, after the yes.
  w.auth0.faults.settingsFail = true;
  w.auth0.settings[SUPPORTED] = false;
  const result = await w.apply('--adopt');
  assert.notEqual(result.code, 0);
  assert.match(result.err, /WARNING: there was no record of the client/);
});

test('a record that a refused preview wrote doesn’t hide that the one before it was lost', async () => {
  const w = await named(LOCAL);
  rmSync(`${w.stateDir}/clients.json`);
  w.auth0.settings[CONFIRM] = true;
  w.auth0.settings[SUPPORTED] = false;
  w.auth0.faults.previewNeedsSetting = true;
  w.answers = ['no'];
  fails(await w.apply('--adopt'), 3);
  assert.deepEqual([w.clientRecord(LOCAL).state, w.clientRecord(LOCAL).mustBeAccepted], ['started', null]);
  assert.equal(grantsOf(w, LOCAL).length, 1);
  w.answers = ['yes'];
  fails(await w.apply('--adopt'), 5);
  assert.equal(grantsOf(w, LOCAL).length, 0);
  w.auth0.settings[CONFIRM] = false;
  assert.match(ok(await w.apply()).out, /MUST BE ACCEPTED/);
  assert.equal(grantsOf(w, LOCAL).length, 0);
  w.answers = ['yes'];
  ok(await w.apply('--accept-client', LOCAL));
  assert.equal(grantsOf(w, LOCAL).length, 1);
});

for (const isStillNamed of [true, false]) {
  test(`a client without a record whose grant can’t be deleted goes on the next run, ${isStillNamed ? 'named or' : 'or'} not`, async () => {
    const w = await named(LOCAL);
    rmSync(`${w.stateDir}/clients.json`);
    w.auth0.settings[CONFIRM] = true;
    w.auth0.faults.clientGrantsStay = true;
    const stopped = fails(await w.apply(), 5, /couldn't be taken away/);
    assert.match(stopped.out, /^Sign-in: [^\n]*\nThe client \S+ MUST BE ACCEPTED/);
    assert.notEqual(w.service()!.ingress, OPEN);
    if (isStillNamed) {
      // Held back by now, and still not passed over while its grant is there.
      fails(await w.apply(), 5, /couldn't be taken away/);
      assert.notEqual(w.service()!.ingress, OPEN);
    } else w.configure({ clients: [] });
    w.auth0.faults.clientGrantsStay = false;
    // The access goes first, though the run fails over the confirmation.
    fails(await w.apply(), 5, /is set not to ask people to confirm/);
    assert.equal(grantsOf(w, LOCAL).length, 0);
    w.auth0.settings[CONFIRM] = false;
    ok(await w.apply());
    assert.equal(w.service()!.ingress, OPEN);
    assert.equal(w.auth0.grants.some((g) => g['audience'] === w.audience() && g['client_id'] === w.auth0.named(LOCAL)?.['client_id']), false);
    if (isStillNamed) assert.match(w.clientRecord(LOCAL).mustBeAccepted, /the setup cut it off/);
    else assert.equal(w.auth0.named(LOCAL), undefined);
  });
}

/** Has the next image add more to the bill than a run may without asking. */
const makeItDear = (w: FakeWorld): void => {
  w.base = { ...w.base, manifest: { layers: [{ ...w.base.manifest.layers[0]!, size: 60_000_000_000 }] } };
};

test('a no to the cost turns the preview�s setting off again', async () => {
  const w = await makeWorld();
  w.auth0.publish(CHAT);
  w.auth0.faults.previewNeedsSetting = true;
  w.configure({ clients: [CHAT] });
  makeItDear(w);
  w.answers = ['no'];
  fails(await w.deploy(), 3, /because of the cost/, /had turned on the Auth0 tenant's setting client_id_metadata_document_supported, and turned it off again/);
  assert.equal(w.auth0.settings[SUPPORTED], false);
});

test('a no to the cost with --adopt takes nothing on', async () => {
  const w = await named(CHAT);
  rmSync(w.stateDir, { recursive: true });
  makeItDear(w);
  const before = w.snapshot();
  w.answers = ['yes', 'no'];
  const refused = fails(await w.deploy('--adopt'), 3, /Nothing was changed, because of the cost/);
  assert.equal(w.questions.length, 2);
  assert.equal(w.snapshot(), before);
  assert.equal(w.record('clients.json'), undefined);
  assert.doesNotMatch(refused.out, /Took back/);
});

test('confirm-client needs an apply after the config�s owner has changed', async () => {
  const w = await named(CHAT);
  w.configure({ clients: [CHAT], owner: { 'user-id': IDS.user } });
  fails(await w.confirmClient(CHAT), 2, /No apply for this config, as it is now/);
  w.configure({ clients: [CHAT], owner: { 'household-id': IDS.household } });
  fails(await w.confirmClient(CHAT), 2, /No apply for this config, as it is now/);
});
