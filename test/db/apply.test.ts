import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { IDS, IMAGE, OTHER_IMAGE } from '../support/fake-world.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('apply');
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

test('a first run puts the service online, and a second changes nothing', async () => {
  const w = await makeWorld();
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /^Membership stub: UNPROVEN/);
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
  assert.match(w.secret('database-url'), new RegExp(`^postgresql://${w.name}-login:[^@]+@ep-pooler\\.neon\\.test/service\\?sslmode=verify-full$`));
  assert.match(w.secret('direct-database-url'), /@ep\.neon\.test\/service\?sslmode=verify-full$/);
  assert.equal(w.google.budgets.length, 1);
  assert.equal(w.auth0.settings['resource_parameter_profile'], 'compatibility');
  assert.ok(w.auth0.machineTokens <= 4);

  // The configurations declare exactly what the setup gives them.
  for (const { root, variables } of w.tofu.runs) {
    const text = readFileSync(new URL(`../../infra/${root}/main.tf`, import.meta.url), 'utf8');
    const declared = [...text.matchAll(/^variable "(\w+)"/gm)].map((m) => m[1]!).filter((name) => name !== 'script_secret');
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
  w.configure({ cap: 0.5 });
  await check(/spend cap on Cloud Run is 1 CAD/);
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
  w.google.secrets.set('other', [1, 2, 3, 4].map((version) => ({ version, value: `other-secret-${version}`, state: 'ENABLED' })));
  await check(/7 active versions/);
  w.google.secrets.delete('other');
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
  const [url, script] = [w.secret('database-url'), w.secret('script-credential')];
  const held = w.database.connect(`${w.name}-login`, { password: new URL(url).password, max: 1 });
  await held`select 1`;
  const result = await w.apply('--remake', 'database', '--remake', 'script');
  assert.equal(result.code, 0, result.err);
  assert.notEqual(w.secret('database-url'), url);
  assert.notEqual(w.secret('script-credential'), script);
  assert.equal(w.service()!.created, 2);
  const again = w.database.connect(`${w.name}-login`, { password: new URL(url).password, max: 1 });
  await assert.rejects(again`select 1`, { code: '28P01' });
  for (const versions of w.google.secrets.values()) assert.equal(versions.filter((v) => v.state !== 'DESTROYED').length, 1);
  assert.equal(w.neon.restarts, 1);
});

test('a credential is made again when it no longer works, and not when a vendor fails', async () => {
  const w = await makeWorld();
  await w.apply();
  const script = w.secret('script-credential');
  w.auth0.faults.tokenStatus = 503;
  const down = await w.apply();
  assert.equal(down.code, 1, down.err);
  assert.equal(w.secret('script-credential'), script);
  w.auth0.faults.tokenStatus = 0;
  w.auth0.clients.find((c) => c['name'] === `${w.name}-script`)!['client_secret'] = 'changed-by-hand-0123456789';
  const url = w.secret('database-url');
  assert.equal((await w.apply()).code, 0);
  assert.notEqual(w.secret('script-credential'), script);
  assert.equal(w.secret('database-url'), url);
});

test('a revision that doesn’t start is code 4, and the next run starts another', async () => {
  const w = await makeWorld();
  w.revisionFails = true;
  w.google.logs = [{ jsonPayload: { code: 'key_table_unusable' } }];
  const result = await w.apply();
  assert.equal(result.code, 4);
  assert.match(result.err, /app\.idempotency_key/);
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
  const secret = `${w.name}-script-credential`;
  w.google.roles.set(secret, [{ role: 'roles/secretmanager.secretAccessor', members: ['allAuthenticatedUsers'] }]);
  const read = await w.apply();
  assert.equal(read.code, 5);
  assert.match(read.err, /script-credential has roles\/secretmanager\.secretAccessor for allAuthenticatedUsers/);
  w.google.roles.delete(secret);
  w.google.accountKeys = ['abc'];
  const key = await w.apply();
  assert.equal(key.code, 5);
  assert.match(key.err, /the key abc/);
});

test('a run that fails before the end leaves the running service its password', async () => {
  const w = await makeWorld();
  await w.apply();
  const url = w.secret('database-url');
  await w.database.asSuperuser('CREATE TABLE public.open (id int); GRANT SELECT ON public.open TO PUBLIC');
  const result = await w.apply('--remake', 'database');
  assert.equal(result.code, 5);
  assert.match(result.err, /SELECT on public\.open through PUBLIC/);
  assert.equal(w.secret('database-url'), url);
  const service = w.database.connect(`${w.name}-login`, { password: new URL(url).password, max: 1 });
  await service`select 1`;
  await w.database.asSuperuser('DROP TABLE public.open');
  assert.equal((await w.apply('--remake', 'database')).code, 0);
  assert.notEqual(w.secret('database-url'), url);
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
  assert.deepEqual(w.auth0.apis.slice(1).map((a) => a['identifier']), [w.audience('us-east1')]);
  assert.equal(w.auth0.grants.length, 2);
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

test('the script gets the write scope only when asked for', async () => {
  const w = await makeWorld();
  w.configure({ access: 'read-and-write', redirects: ['http://127.0.0.1:4000/cb', 'http://localhost:4001/callback'] });
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /Its scopes: wish-service:read wish-service:write/);
  assert.match(result.out, /WARNING: http:\/\/127\.0\.0\.1:4000\/cb .* without a prompt\.\n/);
  assert.match(result.out, /WARNING: http:\/\/localhost:4001\/callback .*either one could receive it, .*wherever that machine says localhost is\.\n/);
  assert.deepEqual(w.auth0.clients.find((c) => c['app_type'] !== 'non_interactive' && c['callbacks']?.length > 0)?.['callbacks'].slice(0, 2), ['http://127.0.0.1:4000/cb', 'http://localhost:4001/callback']);
  assert.ok(IDS.script);
});
