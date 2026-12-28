// The one membership Action of a tenant: made by the membership service's
// run, with an entry that each other service's run keeps right.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { CHAT_APP } from '../../src/auth0/apps.ts';
import { ACTION_NAME, KEY_SECRET, withSettings } from '../../src/auth0/membership-action.ts';
import { IDS, OWNER, SECOND, type FakeWorld } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('action');
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

async function membershipService(change: Parameters<FakeWorld['configure']>[0] = {}): Promise<FakeWorld> {
  const w = await makeWorld('empty');
  w.describe(ADMIN_ON);
  w.configure({ isMembershipService: true, ...change });
  w.auth0.membershipTakes = (token) => w.takesKeyOf(token);
  return w;
}
const callers = (w: FakeWorld): any[] => JSON.parse(w.service()!.revisions[w.service()!.ready - 1]!.settings['FIXED_CALLERS'] ?? '[]');
const signingKey = (w: FakeWorld): any => JSON.parse(w.auth0.actionSecrets.get(w.auth0.action!['id'])![KEY_SECRET]!);
const keyIsTaken = (w: FakeWorld): boolean => callers(w).some((one) => one.issuer === 'https://auth0-membership-action.invalid/' && one.publicKey.x === signingKey(w).x);

test('the membership service’s run makes the Action, and another service’s sign-in then works through it', async () => {
  const m = await membershipService();
  const first = await m.apply();
  assert.equal(first.code, 0, first.err);
  const { auth0 } = m;
  assert.deepEqual(auth0.action!['secrets'].map((s: { name: string }) => s.name), [KEY_SECRET]);
  assert.deepEqual(auth0.actionSettings.membershipService!.owner, { auth0UserId: OWNER, userId: IDS.user, tenantId: IDS.household });
  assert.equal(auth0.actionSettings.services.length, 0);
  assert.deepEqual(callers(m)[0].caller, { userId: IDS.action, tenantId: IDS.household, roles: ['SCRIPT'], scopes: ['wish-service:write', 'wish-service:admin'] });
  assert.ok(keyIsTaken(m));
  assert.equal(auth0.apis.find((a) => a['identifier'] === m.audience())!['subject_type_authorization'].client.policy, 'deny_all');
  assert.equal(auth0.client('Chat clients and scripts'), undefined);

  const before = m.snapshot();
  const second = await m.apply();
  assert.equal(second.code, 0, second.err);
  assert.equal(m.snapshot(), before);

  const w = await makeWorld(m);
  const added = await w.apply();
  assert.equal(added.code, 0, added.err);
  assert.deepEqual(auth0.actionSettings.services.map((entry) => entry.audience), [w.audience()]);
  assert.equal(auth0.bindings['post-login']!.length, 1);
  assert.equal(auth0.clients.filter((c) => c['name'] === 'Admin pages').length, 1);
  assert.ok(keyIsTaken(m));

  // Neither is let in before the owner says so, whoever they are.
  w.letIn(OWNER);
  const users = [OWNER, SECOND];
  auth0.faults.showsNoForm = true;
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\S+\/authorize\S+/.exec(text)?.[0];
    if (url !== undefined) void auth0.authorize(new URL(url), users.shift()!).then((back) => fetch(back!));
  };
  w.answers = ['none'];
  const signedIn = await w.confirm();
  assert.equal(signedIn.code, 0, signedIn.err);
  assert.deepEqual(auth0.knownServices.map((service) => service['audience']), [w.audience()]);

  // Its own later runs leave the other's part alone.
  const again = await m.apply();
  assert.equal(again.code, 0, again.err);
  assert.equal(auth0.actionSettings.services.length, 1);
});

test('without the membership service, or before it has its key, no other service goes online', async () => {
  const w = await makeWorld('empty');
  const before = w.snapshot();
  const none = await w.apply();
  assert.equal(none.code, 3);
  assert.match(none.err, /The membership Action isn't in Auth0\. Run the membership service's apply first/);
  assert.equal(w.snapshot(), before);
  const keyless = await makeWorld();
  keyless.auth0.action!['secrets'] = [];
  const early = await keyless.apply();
  assert.equal(early.code, 3);
  assert.match(early.err, /has no key yet/);
});

test('which service is the membership service can’t change', async () => {
  const w = await makeWorld();
  w.auth0.changeSettings((settings) => ({ ...settings, membershipAudience: w.audience() }));
  assert.match((await w.apply()).err, /names this service as the membership service. It can't change/);
  const other = await makeWorld();
  other.describe(ADMIN_ON);
  other.configure({ isMembershipService: true });
  const result = await other.apply();
  assert.equal(result.code, 3);
  assert.match(result.err, /names another service as that one: https:\/\/membership-/);
});

test('--remake signing-key ends the old key, and says since when', async () => {
  const w = await membershipService();
  await w.apply();
  const old = signingKey(w).x;
  const result = await w.apply('--remake', 'signing-key');
  assert.equal(result.code, 0, result.err);
  assert.notEqual(signingKey(w).x, old);
  assert.ok(keyIsTaken(w));
  assert.equal(callers(w).length, 1);
  assert.match(result.out, /Took out the membership Action's old key\. The last revision that took it, r-1, stopped getting requests at 2026-12-27T10:11:12Z/);

  w.google.faults.hidesWhenStopped = true;
  const unknown = await w.apply('--remake', 'signing-key');
  assert.equal(unknown.code, 5);
  assert.match(unknown.err, /Google doesn't say when the revision r-2 stopped getting requests/);
  assert.ok(keyIsTaken(w));
  assert.equal((await w.apply()).code, 0);

  const other = await makeWorld();
  assert.equal((await other.apply('--remake', 'signing-key')).code, 2);
});

test('a run that ends between the revision and the Action’s key leaves the next one to make a new pair', async () => {
  const w = await membershipService();
  await w.apply();
  const old = signingKey(w).x;
  w.onRevision = () => { w.auth0.faults.writeFails = 'PATCH actions/'; };
  const cut = await w.apply('--remake', 'signing-key');
  assert.notEqual(cut.code, 0);
  assert.equal(signingKey(w).x, old);
  assert.ok(!keyIsTaken(w));
  w.onRevision = () => {};
  w.auth0.faults.writeFails = '';
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /Gave the membership Action a new key/);
  assert.ok(keyIsTaken(w));

  // One that ends before a revision has the new half leaves the pair that works.
  const works = signingKey(w).x;
  w.revisionFails = true;
  const failed = await w.apply('--remake', 'signing-key');
  assert.equal(failed.code, 4);
  assert.match(failed.err, /ended before it could take out the membership Action's old key/);
  assert.equal(signingKey(w).x, works);
  assert.ok(keyIsTaken(w));
});

test('a public half that no revision has any more is code 5, and changes nothing', async () => {
  const w = await membershipService();
  await w.apply();
  delete w.service()!.revisions[0]!.settings['FIXED_CALLERS'];
  const before = w.snapshot();
  const lost = await w.apply();
  assert.equal(lost.code, 5);
  assert.match(lost.err, /its public half is lost\. Run apply with --remake signing-key\. Nothing was changed/);
  assert.equal(w.snapshot(), before);
  assert.equal((await w.apply('--remake', 'signing-key')).code, 0);
  assert.ok(keyIsTaken(w));
});

test('the Action is put right when somebody changed it, and what stays wrong fails the run', async () => {
  const w = await makeWorld();
  await w.apply();
  const action = w.auth0.action!;
  const right = action['code'];
  action['code'] = right.replace('onExecutePostLogin', 'somethingElse');
  action['runtime'] = 'node18';
  const put = await w.apply();
  assert.equal(put.code, 0, put.err);
  assert.match(put.out, /Changed the membership Action: its code, or/);
  assert.equal(action['code'], right);
  assert.equal(action['deployed_version'].code, right);
  // A change that was saved and never deployed counts too.
  action['all_changes_deployed'] = false;
  assert.match((await w.apply()).out, /Changed the membership Action/);

  action['secrets'].push({ name: 'EXTRA' });
  const extra = await w.apply();
  assert.equal(extra.code, 5);
  assert.match(extra.err, /other secrets than MEMBERSHIP_SIGNING_KEY/);
  action['secrets'].pop();
  w.auth0.faults.formsChange = true;
  const form = await w.apply();
  assert.equal(form.code, 5);
  assert.match(form.err, /form isn't as the setup writes it/);
  w.auth0.faults.formsChange = false;

  w.auth0.bindings['credentials-exchange']!.push({ id: 'b2', action: { id: action['id'], name: ACTION_NAME } });
  const bound = await w.apply();
  assert.equal(bound.code, 5);
  assert.match(bound.err, /bound to credentials-exchange 1 times and not 0/);
  w.auth0.bindings['credentials-exchange'] = [];
  w.auth0.bindings['post-login'] = [];
  const unbound = await w.apply();
  assert.equal(unbound.code, 0, unbound.err);
  assert.match(unbound.out, /Bound the membership Action to post-login/);
});

test('what another run changes in the Action at the same time is seen, and never undone', async () => {
  const w = await makeWorld();
  const other = { ...structuredClone({ name: 'Other', audience: 'https://other.example/mcp', claimNamespace: 'https://other.example/', roles: ['CHAT'], adminScope: 'o:admin', adminPagesClientId: 'x', scriptsAddress: 'y' }) };
  w.auth0.onWrite = (what) => {
    if (!what.endsWith('/deploy')) return;
    w.auth0.onWrite = () => {};
    w.auth0.changeSettings((settings) => ({ ...settings, services: [...settings.services, other as never] }));
  };
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /isn't this service's changed meanwhile: the membership Action's entry for https:\/\/other\.example\/mcp/);
  assert.equal(w.auth0.actionSettings.services.length, 2);
  assert.equal(w.service(), undefined);
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  assert.deepEqual(w.auth0.actionSettings.services.map((entry) => entry.audience).sort(), ['https://other.example/mcp', w.audience()].sort());
});

test('settings that are saved and don’t run end the run, and the next one deploys them', async () => {
  const w = await makeWorld();
  // Another run saves its change right after this one's deploy, and never deploys it.
  let deploys = 0;
  w.auth0.onWrite = (what) => {
    if (!what.endsWith('/deploy') || ++deploys > 1) return;
    queueMicrotask(() => { w.auth0.action!['code'] += '\n'; });
  };
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /doesn't run the settings it was given/);
  assert.equal(w.service(), undefined);
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  assert.equal(w.auth0.action!['deployed_version'].code, w.auth0.action!['code']);
});

test('--adopt lists an entry that only the Action that runs still has', async () => {
  const w = await makeWorld();
  assert.equal((await w.apply()).code, 0);
  const action = w.auth0.action!;
  action['code'] = withSettings(action['code'], { ...w.auth0.actionSettings, services: [] });
  action['all_changes_deployed'] = false;
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['no'];
  assert.match((await w.apply('--adopt')).err, /the service's own entry in the settings of membership-action/);
});

test('an Action that Auth0 can’t build ends the run', async () => {
  const w = await membershipService();
  w.auth0.faults.buildFails = true;
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /Auth0 didn't build the membership Action/);
  assert.equal(w.service(), undefined);
});

test('settings that can’t be read refuse every run but the membership service’s --adopt', async () => {
  const w = await membershipService();
  await w.apply();
  const other = await makeWorld(w);
  await other.apply();
  const spoil = (): void => { w.auth0.action!['code'] = w.auth0.action!['code'].replace(/const SETTINGS = ".*";/, 'const SETTINGS = "{";'); };
  spoil();
  for (const one of [w, other]) {
    const refused = await one.apply();
    assert.equal(refused.code, 3);
    assert.match(refused.err, /The settings of the membership Action can't be read/);
  }
  assert.equal((await other.apply('--adopt')).code, 3);
  w.answers = ['yes'];
  const afresh = await w.apply('--adopt');
  assert.equal(afresh.code, 0, afresh.err);
  assert.match(afresh.err, /written afresh with this service's part alone. Every other service then refuses/);
  assert.deepEqual(w.auth0.actionSettings.services, []);
  assert.ok(keyIsTaken(w));
  const back = await other.apply();
  assert.equal(back.code, 0, back.err);
  assert.equal(w.auth0.actionSettings.services.length, 1);
});

test('the membership service’s --adopt takes everything back with a new key', async () => {
  const w = await membershipService();
  await w.apply();
  const old = signingKey(w).x;
  const action = w.auth0.action!['id'];
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  const result = await w.apply('--adopt');
  assert.equal(result.code, 0, result.err);
  assert.match(result.err, /address and the membership Action's key are made again/);
  assert.equal(w.auth0.action!['id'], action);
  assert.notEqual(signingKey(w).x, old);
  assert.ok(keyIsTaken(w));
});

test('what the membership service needs of its description is code 2, and so are claims that are too large', async () => {
  const w = await membershipService();
  const before = w.snapshot();
  for (const [description, expected] of [
    [{}, /the membership service's admin UI is off/], [{ ...ADMIN_ON, roles: [{ name: 'CHAT' }] }, /doesn't declare the role SCRIPT/],
    [{ ...ADMIN_ON, settings: ADMIN_ON.settings.filter((s) => s.setting !== 'fixedCallerIssuers') }, /lacks the setting fixedCallerIssuers/],
    [{ ...ADMIN_ON, roles: [...ADMIN_ON.roles, ...Array.from({ length: 61 }, (_, i) => ({ name: `R${'x'.repeat(60)}${i}` }))] }, /and 4096 are allowed/],
  ] as const) {
    w.describe(description);
    const result = await w.apply();
    assert.equal(result.code, 2, String(expected));
    assert.match(result.err, expected);
  }
  assert.equal(w.snapshot(), before);
});

test('five Actions and forms are all the free plan has', async () => {
  const w = await membershipService();
  for (let i = 0; i < 4; i++) w.auth0.actions.push({ id: `act_x${i}`, name: `x${i}`, code: '' });
  const result = await w.apply();
  assert.equal(result.code, 3);
  assert.match(result.err, /would have 5 Actions and 1 forms, and its free plan has 5 of both together/);
});

test('a token in the Action’s name that another key signed closes the service when it is let in', async () => {
  const w = await membershipService();
  await w.apply();
  w.misbehave = (token) => {
    const payload = token === undefined ? undefined : JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
    return payload?.iss === 'https://auth0-membership-action.invalid/' ? new Response(null, { status: 404 }) : undefined;
  };
  assert.equal(w.service()!.ingress, OPEN);
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /a token in the name of the membership Action, signed with another key, is refused: FAILED, a stranger gets in/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('--remove-return-address works on the membership service’s run too, which adds no address', async () => {
  const m = await membershipService();
  assert.equal((await m.apply()).code, 0);
  const gone = 'https://gone.example.com/cb';
  // With no chat app yet there is nothing to take it off.
  assert.equal((await m.apply('--remove-return-address', gone)).code, 0);
  const other = await makeWorld(m);
  other.configure({ returns: ['https://chat.example.com/callback', gone] });
  const made = await other.apply();
  assert.equal(made.code, 0, made.err);
  const callbacks = (): string[] => m.auth0.client(CHAT_APP.name)!['callbacks'];
  const before = callbacks();
  assert.ok(before.includes(gone));
  const removed = await m.apply('--remove-return-address', gone);
  assert.equal(removed.code, 0, removed.err);
  assert.match(removed.out, /Took the return address https:\/\/gone\.example\.com\/cb off the chat and script app, for every service/);
  assert.deepEqual(callbacks(), before.filter((address) => address !== gone));
});

test('the Action’s settings hold no logo, whatever the sign-in page shows', async () => {
  const m = await membershipService({ page: { 'logo-address': 'https://pictures.example.com/caf\u00e9.png' } });
  const made = await m.apply();
  assert.equal(made.code, 0, made.err);
  assert.ok(!('logoAddress' in m.auth0.actionSettings.membershipService!));
  assert.equal(m.auth0.branding['logo_url'], 'https://pictures.example.com/caf\u00e9.png');
});
