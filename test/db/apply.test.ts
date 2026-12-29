import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { CHAT_APP } from '../../src/auth0/apps.ts';
import { IMAGE, OTHER_IMAGE } from '../support/fake-world.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('apply');
const CALLBACK = 'http://127.0.0.1:8976/callback';
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

test('a first run puts the service online, and a second changes nothing', async () => {
  const w = await makeWorld();
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /^Sign-in: UNPROVEN/);
  assert.ok(first.out.includes(w.audience()));
  assert.ok(!first.out.includes('FAILED') && !first.out.includes("couldn't"), first.out);

  const service = w.service()!;
  assert.equal(service.ingress, OPEN);
  assert.equal(service.image, IMAGE);
  assert.deepEqual(Object.keys(service.settings).sort(), ['PUBLIC_ADDRESS', 'TRUSTED_ISSUERS']);
  assert.deepEqual(JSON.parse(service.settings['TRUSTED_ISSUERS']!), [{
    issuer: 'https://tenant.example.auth0.com/', keysUrl: 'https://tenant.example.auth0.com/.well-known/jwks.json',
    claims: { provider: 'auth0', namespace: `${service.settings['PUBLIC_ADDRESS']}/` },
  }]);
  assert.deepEqual(Object.keys(service.secretSettings), ['DATABASE_URL']);
  assert.equal(w.google.secrets.size, 1);
  assert.match(w.secret('direct-database-url'), new RegExp(`^postgresql://${w.name}-login:[^@]+@ep\\.neon\\.test/service\\?sslmode=verify-full$`));
  assert.equal(w.google.budgets.length, 1);
  assert.equal(w.auth0.settings['resource_parameter_profile'], 'compatibility');
  assert.ok(w.auth0.machineTokens <= 4);

  // The configurations declare exactly what the setup gives them.
  for (const { root, variables } of w.tofu.runs) {
    const text = readFileSync(new URL(`../../infra/${root}/main.tf`, import.meta.url), 'utf8');
    const declared = [...text.matchAll(/^variable "(\w+)"/gm)].map((m) => m[1]!);
    assert.deepEqual(Object.keys(variables as object).sort(), declared.sort(), root);
  }

  const before = w.snapshot();
  w.auth0.machineTokens = 0;
  const second = await w.apply();
  assert.equal(second.code, 0, second.err);
  assert.equal(w.snapshot(), before);
  assert.ok(!/OpenTofu|Database:|Stored|Started|Opened|Closed/.test(second.out), second.out);
  assert.ok(w.auth0.machineTokens <= 4, `${w.auth0.machineTokens} machine tokens`);
});

test('a new image starts a revision, and a changed right starts one with the same image', async () => {
  const w = await makeWorld();
  await w.apply();
  const other = await w.run('apply', `${w.folder}/config.yaml`, '--image', OTHER_IMAGE);
  assert.equal(other.code, 0, other.err);
  assert.equal(w.service()!.created, 2);
  await w.database.asSuperuser(`GRANT TRUNCATE ON app.item TO "${w.name}-login"`);
  assert.equal((await w.run('apply', `${w.folder}/config.yaml`, '--image', OTHER_IMAGE)).code, 0);
  assert.equal(w.service()!.created, 3);
});

test('what already exists refuses the run, and nothing is changed', async () => {
  const w = await makeWorld();
  assert.equal((await w.apply()).code, 0);
  const before = w.snapshot();
  const check = async (expected: RegExp, ...more: string[]): Promise<void> => {
    const result = await w.apply(...more);
    assert.equal(result.code, 3, result.err);
    assert.match(result.err, expected);
  };
  w.configure({ region: 'us-east1' });
  await check(/audience would change/);
  w.configure({ org: 'org-2' });
  await check(/neon\.organization is org-2, and the first run had org-1/);
  w.configure();
  w.neon.plan = 'scale';
  await check(/plan "scale"/);
  w.neon.plan = 'free';
  w.auth0.settings['default_audience'] = 'x';
  await check(/default audience/);
  delete w.auth0.settings['default_audience'];
  w.auth0.settings['flags'].enable_dynamic_client_registration = true;
  await check(/Dynamic client registration/);
  w.auth0.settings['flags'].enable_dynamic_client_registration = false;
  // Auth0's own hidden app counts too.
  const extra = Array.from({ length: 6 }, (_, i) => ({ client_id: `x${i}`, name: `app ${i}` }));
  w.auth0.clients.push(...extra);
  await check(/would have 11 apps/);
  w.auth0.clients = w.auth0.clients.filter((c) => !String(c['client_id']).startsWith('x'));
  const project = w.neon.projects.pop()!;
  await check(/No run puts an empty database in its place/);
  w.neon.projects.push(project);
  assert.equal(w.snapshot(), before);
});

test('wrong credentials and scopes end with code 2 before anything is made', async () => {
  const w = await makeWorld();
  const before = w.snapshot();
  w.auth0.scopes.push('read:client_keys');
  assert.match((await w.apply()).err, /shouldn't have read:client_keys/);
  w.auth0.scopes = w.auth0.scopes.filter((s) => s !== 'read:client_keys' && s !== 'read:hooks');
  const lacking = await w.apply();
  assert.equal(lacking.code, 2);
  assert.match(lacking.err, /lacks read:hooks/);
  w.auth0.scopes.push('read:hooks');
  w.environment['NEON_API_KEY'] = undefined;
  assert.match((await w.apply()).err, /lacks NEON_API_KEY/);
  assert.equal(w.snapshot(), before);
});

test('remaking a credential ends the old one at once and starts a revision', async () => {
  const w = await makeWorld();
  await w.apply();
  const url = w.secret('direct-database-url');
  const held = w.database.connect(`${w.name}-login`, { password: new URL(url).password, max: 1 });
  await held`select 1`;
  const result = await w.apply('--remake', 'database');
  assert.equal(result.code, 0, result.err);
  assert.notEqual(w.secret('direct-database-url'), url);
  assert.equal(w.service()!.created, 2);
  const again = w.database.connect(`${w.name}-login`, { password: new URL(url).password, max: 1 });
  await assert.rejects(again`select 1`, { code: '28P01' });
  for (const versions of w.google.secrets.values()) assert.equal(versions.filter((v) => v.state !== 'DESTROYED').length, 1);
  assert.equal(w.neon.restarts, 1);
});

test('a credential is made again when it no longer works, and not when a vendor fails', async () => {
  const w = await makeWorld();
  await w.apply();
  const url = w.secret('direct-database-url');
  w.auth0.faults.tokenStatus = 503;
  const down = await w.apply();
  assert.equal(down.code, 5, down.err);
  w.auth0.faults.tokenStatus = 0;
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.secret('direct-database-url'), url);
  await w.database.asSuperuser(`ALTER ROLE "${w.name}-login" PASSWORD 'changed-by-hand-0123456789'`);
  assert.equal((await w.apply()).code, 0);
  assert.notEqual(w.secret('direct-database-url'), url);
  // One that isn't the endpoint's direct address is made again too, though it works.
  const now = w.google.secrets.get(`${w.name}-direct-database-url`)!.at(-1)!;
  now.value = now.value.replace('@ep.', '@ep-pooler.');
  assert.equal((await w.apply()).code, 0);
  assert.match(w.secret('direct-database-url'), /@ep\.neon\.test/);
});

test('a revision that doesn’t start is code 4, and the next run starts another', async () => {
  const w = await makeWorld();
  w.revisionFails = true;
  w.google.logs = [{ jsonPayload: { code: 'key_table_unusable' } }];
  const result = await w.apply();
  assert.equal(result.code, 4);
  assert.match(result.err, /one of the runtime's tables in service_runtime/);
  assert.equal(w.service()!.ingress, CLOSED);
  w.revisionFails = false;
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.ready, 2);
});

test('an internal error of Cloud Run is tried again, three times at most', async () => {
  const w = await makeWorld();
  w.internalErrors = 4;
  const result = await w.apply();
  assert.equal(result.code, 4);
  assert.match(result.err, /Trying again in 30 seconds, 3 of 3/);
  assert.equal(w.internalErrors, 0);
  w.internalErrors = 2;
  assert.equal((await w.apply()).code, 0);
});

test('a role on the project for the service’s account is code 5', async () => {
  const w = await makeWorld();
  await w.apply();
  w.google.bindings.push({ role: 'roles/viewer', members: [`serviceAccount:${[...w.google.accounts][0]}`] });
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /roles\/viewer/);
});

test('a role on a secret, or a key of the service’s account, is code 5', async () => {
  const w = await makeWorld();
  await w.apply();
  const secret = `${w.name}-direct-database-url`;
  const right = w.google.roles.get(secret)!;
  w.google.roles.set(secret, [...right, { role: 'roles/secretmanager.secretAccessor', members: ['allAuthenticatedUsers'] }]);
  const read = await w.apply();
  assert.equal(read.code, 5);
  assert.match(read.err, /direct-database-url has roles\/secretmanager\.secretAccessor for allAuthenticatedUsers/);
  w.google.roles.set(secret, right);
  // Another service's secret, which the service's account was let into.
  w.google.secrets.set('other', [{ version: 1, value: 'other-secret', state: 'ENABLED' }]);
  w.google.roles.set('other', structuredClone(right));
  assert.match((await w.apply()).err, /the secret other has roles\/secretmanager/);
  w.google.roles.set('other', [{ role: 'roles/secretmanager.secretAccessor', members: ['user:someone@example.com'] }]);
  assert.equal((await w.apply()).code, 0);
  w.google.accountKeys = ['abc'];
  const key = await w.apply();
  assert.equal(key.code, 5);
  assert.match(key.err, /the key abc/);
});

test('a run that fails before the end leaves the running service its password', async () => {
  const w = await makeWorld();
  await w.apply();
  const url = w.secret('direct-database-url');
  await w.database.asSuperuser('CREATE TABLE public.open (id int); GRANT SELECT ON public.open TO PUBLIC');
  const result = await w.apply('--remake', 'database');
  assert.equal(result.code, 5);
  assert.match(result.err, /SELECT on public\.open through PUBLIC/);
  assert.equal(w.secret('direct-database-url'), url);
  const service = w.database.connect(`${w.name}-login`, { password: new URL(url).password, max: 1 });
  await service`select 1`;
  await w.database.asSuperuser('DROP TABLE public.open');
  assert.equal((await w.apply('--remake', 'database')).code, 0);
  assert.notEqual(w.secret('direct-database-url'), url);
});

test('a new API replaces the old one last, and a run that fails leaves it', async () => {
  const w = await makeWorld();
  await w.apply();
  const old = w.audience();
  w.configure({ region: 'us-east1' });
  w.misbehave = () => new Response('busy', { status: 503 });
  assert.equal((await w.apply('--new-api')).code, 5);
  assert.ok(w.auth0.apis.some((a) => a['identifier'] === old));
  assert.ok(w.service('us-west1') !== undefined);
  w.misbehave = undefined;
  assert.match((await w.apply()).err, /--new-api/);
  const done = await w.apply('--new-api');
  assert.equal(done.code, 0, done.err);
  assert.deepEqual(w.auth0.apis.slice(2).map((a) => a['identifier']), [w.audience('us-east1')]);
  assert.equal(w.auth0.grants.length, 2);
  assert.deepEqual(w.auth0.actionSettings.services.map((entry) => entry.audience), [w.audience('us-east1')]);
  assert.equal(w.service('us-west1'), undefined);
  assert.equal((await w.apply()).code, 0);
});

test('a custom domain that doesn’t answer yet is code 6, and the domain is used once it does', async () => {
  const w = await makeWorld();
  w.configure({ domain: 'wish.example.com' });
  const waiting = await w.apply();
  assert.equal(waiting.code, 6, waiting.err);
  assert.match(waiting.out, /CNAME svc ghs\.googlehosted\.com\./);
  assert.equal(w.service()!.ingress, OPEN);
  w.domainAnswers = true;
  w.calls.length = 0;
  const done = await w.apply();
  assert.equal(done.code, 0, done.err);
  assert.deepEqual([...new Set(w.calls)], ['https://wish.example.com']);
  assert.ok(done.out.includes('Audience: https://wish.example.com/mcp'));
});

test('chat clients may return to what the config lists, until an address is taken off by name', async () => {
  const w = await makeWorld();
  const listed = ['http://127.0.0.1:4000/cb', 'http://localhost:4001/callback'];
  w.configure({ returns: listed });
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /WARNING: http:\/\/127\.0\.0\.1:4000\/cb .* listens on its port could receive a sign-in code\.\n/);
  assert.match(result.out, /WARNING: http:\/\/localhost:4001\/callback .*at either one could, .*wherever that machine says localhost is\.\n/);
  const returns = (): string[] => w.auth0.client(CHAT_APP.name)!['callbacks'];
  assert.deepEqual(returns(), [CALLBACK, ...listed]);

  // Another service may need one that this config stopped listing.
  w.configure({ returns: [listed[0]!] });
  const shorter = await w.apply();
  assert.match(shorter.out, /- http:\/\/localhost:4001\/callback, which this config doesn't list/);
  assert.equal(returns().length, 3);
  const before = w.snapshot();
  for (const [address, expected] of [[CALLBACK, /the scripts' own address/], [listed[0]!, /still lists it/]] as const) {
    const refused = await w.apply('--remove-return-address', address);
    assert.equal(refused.code, 2);
    assert.match(refused.err, expected);
  }
  assert.equal(w.snapshot(), before);
  const removed = await w.apply('--remove-return-address', listed[1]!);
  assert.equal(removed.code, 0, removed.err);
  assert.match(removed.out, /Took the return address http:\/\/localhost:4001\/callback off .* for every service/);
  assert.deepEqual(returns(), [CALLBACK, listed[0]]);

  // One that no config could list lets strangers in.
  returns().push('http://elsewhere.example/cb');
  const wayIn = await w.apply();
  assert.equal(wayIn.code, 5);
  assert.match(wayIn.err, /may return to http:\/\/elsewhere\.example\/cb, which no config could list/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('the spend cap is made, raised, and left where the owner set it higher or it has been reached', async () => {
  const w = await makeWorld();
  assert.match((await w.apply()).out, /Set a spend cap on Cloud Run in my-project, for every service in it: 5 a month/);
  const amount = w.google.budgets[0]!['amount'].specifiedAmount;
  amount.units = '1';
  w.google.faults.capIsTripped = true;
  const reached = await w.apply();
  assert.equal(reached.code, 0, reached.err);
  assert.match(reached.out, /stays at 1 CAD: Google lets nobody change it/);
  w.google.faults.capIsTripped = false;
  assert.match((await w.apply()).out, /Raised the spend cap on Cloud Run in my-project from 1 to 5/);
  assert.equal(amount.units, '5');
  amount.units = '20';
  assert.match((await w.apply()).out, /is 20 CAD a month, as you set it/);
  assert.equal(amount.units, '20');
  // One the owner lifted until next month: raising it turns it on again, and a high one is left alone.
  const lift = () => (w.google.budgets[0]!['spendCap'] = { inputState: 'AWAITING_NEXT_PERIOD', outputState: 'AWAITING_NEXT_PERIOD' });
  lift();
  assert.match((await w.apply()).out, /NOTE: a spend cap on Cloud Run has been lifted until next month/);
  amount.units = '1';
  const again = await w.apply();
  assert.match(again.out, /from 1 to 5 a month.* and is on again now\./);
  assert.doesNotMatch(again.out, /NOTE: a spend cap/);
  assert.equal(w.google.budgets.length, 1);
});

test('a run that adds over $5 a month asks first, and changes nothing without a yes', async () => {
  const w = await makeWorld();
  const [layer] = w.base.manifest.layers;
  w.base = { ...w.base, manifest: { layers: [{ ...layer!, size: 60_000_000_000 }] } };
  const before = w.snapshot();
  w.answers = ['y'];
  const refused = await w.deploy();
  assert.equal(refused.code, 3);
  assert.match(refused.err, /adds \$5\.95 to the monthly bill at Google/);
  assert.match(refused.err, /because of the cost/);
  assert.equal(w.snapshot(), before);
  // Exactly the free half gigabyte is free, and what is under the limit isn't asked about.
  w.base = { ...w.base, manifest: { layers: [{ ...layer!, size: 50_000_000_000 }] } };
  w.questions = [];
  assert.match((await w.deploy()).out, /adds \$4\.95 to/);
  assert.deepEqual(w.questions, []);
});

test('how full the database is stands in the output, with a warning from 700 MB on', async () => {
  const w = await makeWorld();
  assert.match((await w.apply()).out, /\nThe database stores 50 MB of the 1 GB/);
  w.neon.storedBytes = 700_000_000;
  const full = await w.apply();
  assert.equal(full.code, 0);
  assert.match(full.out, /WARNING: The database stores 700 MB of the 1 GB.*only ever added to/);
  w.neon.storedBytes = undefined;
  const silent = await w.apply();
  assert.equal(silent.code, 0);
  assert.match(silent.out, /didn't say how full/);
});

test('a token for another API is tried again only when something it depends on changed, or when asked for', async () => {
  const w = await makeWorld();
  assert.match((await w.deploy()).out, /Check: a token for another API is refused: passed/);
  w.auth0.machineTokens = 0;
  const second = await w.deploy();
  assert.equal(second.code, 0, second.err);
  assert.match(second.out, /a token for another API is refused: not tried in this run\. It last passed on 20\d\d-/);
  assert.match(second.out, /another app in the Auth0 tenant: .*wasn't tried in this run/);
  const spared = w.auth0.machineTokens;
  assert.match((await w.deploy('--check-other-api')).out, /another API is refused: passed/);
  assert.equal(w.auth0.machineTokens, spared * 2 + 1);

  // New code that leaves the token check alone needs no other try, and a new token check does.
  writeFileSync(`${w.folder}/service/index.js`, 'export const service = {}; // new');
  assert.match((await w.deploy()).out, /not tried in this run/);
  appendFileSync(`${w.folder}/service/node_modules/service-surfaces-host/index.js`, '\n// new');
  assert.match((await w.deploy()).out, /another API is refused: passed/);
  // What is in an image the owner names can't be seen.
  assert.match((await w.apply()).out, /another API is refused: passed/);
});

test('a revision that runs as another account, or trusts what the config doesn’t name, isn’t accepted', async () => {
  const w = await makeWorld();
  await w.apply();
  w.google.faults.revisionRunsAs = 'someone@developer.gserviceaccount.com';
  const account = await w.apply();
  assert.equal(account.code, 5);
  assert.match(account.err, /runs as someone@developer/);
  assert.equal(w.service()!.ingress, OPEN);
  w.google.faults.revisionRunsAs = '';
  const { settings } = w.service()!.revisions[0]!;
  const right = settings['TRUSTED_ISSUERS']!;
  settings['TRUSTED_ISSUERS'] = 'nothing readable';
  const lost = await w.apply();
  assert.equal(lost.code, 5);
  assert.match(lost.err, /the issuers it trusts can't be read/);
  assert.equal(w.service()!.ingress, OPEN);
  settings['TRUSTED_ISSUERS'] = JSON.stringify([...JSON.parse(right), { issuer: 'https://elsewhere.example/', keysUrl: 'https://elsewhere.example/keys' }]);
  const stranger = await w.apply();
  assert.equal(stranger.code, 5);
  assert.match(stranger.err, /the issuer https:\/\/elsewhere\.example\//);
  assert.equal(w.service()!.ingress, CLOSED);
});
