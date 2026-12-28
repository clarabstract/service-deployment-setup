import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { addScriptKey, type AddScriptKeyOptions } from '../../src/add-script-key.ts';
import { workOutAddress } from '../../src/address.ts';
import { googleUserId, parseConfig, redirectUrlProblem, scriptKeyProblems, serviceNameProblem } from '../../src/config.ts';
import { SetupError } from '../../src/setup-error.ts';
import { isWireId, newWireId } from '../../src/wire-id.ts';
import type { World } from '../../src/world.ts';
import { makeService } from '../support/fixture-service.ts';

const A = '01jdq8m2k4t9v6x3c5b7n0p2r4';
const B = '01jdq8m2k4t9v6x3c5b7n0p2r5';
const C = '01jdq8m2k4t9v6x3c5b7n0p2r6';
const yaml = (extra = ''): string => `
service: { folder: ./svc, is-membership-service: false }
state-dir: ./state
google: { project: my-project }
neon: { organization: org-abc-123 }
auth0: { domain: example.eu.auth0.com, google-client-id: 1-a.apps.googleusercontent.com }
${extra}`;
const membership = (extra = ''): string => `${yaml().replace('service: false', 'service: true')}
owner: { google-account-id: "100200300", user-id: ${A}, household-id: ${B} }
membership-action: { user-id: ${C} }
${extra}`;
const inService = (more: string): string => yaml().replace('folder: ./svc', `folder: ./svc, ${more}`);
const inAuth0 = (more: string): string => yaml().replace('auth0: { ', `auth0: { ${more}, `);

const refusal = (source: string): string => {
  try {
    parseConfig(source, '/base');
  } catch (error) {
    assert.ok(error instanceof SetupError);
    assert.equal(error.code, 2);
    return error.message;
  }
  return assert.fail('accepted');
};

test('defaults are the contract’s', () => {
  const config = parseConfig(yaml(), '/base');
  assert.equal(config.google.region, 'us-west1');
  assert.equal(config.auth0.allFirstPartyAppsAreMine, false);
  assert.deepEqual(config.auth0.knownItems, []);
  assert.deepEqual([config.service.signInWays, config.service.scriptKeys, config.auth0.chatReturnAddresses, config.auth0.mail], [['google'], [], [], undefined]);
  assert.equal(config.service.name, undefined);
});

test('an unknown key, a missing key and a key of an earlier version are each refused', () => {
  assert.match(refusal(yaml('colour: red')), /colour: isn't a key/);
  assert.match(refusal(yaml('__proto__: { x: 1 }')), /isn't a key/);
  assert.match(refusal(yaml().replace('state-dir: ./state', '')), /state-dir: is required/);
  assert.match(refusal(yaml().replace(', is-membership-service: false', '')), /is-membership-service: is required/);
  assert.match(refusal(yaml().replace('my-project', 'my-project, spend-cap: 1')), /spend-cap: only earlier versions had it\. The spend cap is fixed at 5/);
  assert.match(refusal(yaml('owner: { redirect-urls: [] }')), /auth0\.chat-return-addresses took its place/);
  assert.match(refusal(yaml(`script: { user-id: ${A}, access: read }`)), /script\.user-id: only[^]*add-script-key[^]*script\.access: only/);
});

test('the membership service has an owner and an Action’s user, and nothing that lets others in', () => {
  const config = parseConfig(membership(), '/base');
  assert.equal(googleUserId(config.owner.googleAccountId!), 'google-oauth2|100200300');
  assert.equal(config.membershipAction.userId, C);
  for (const wrong of ['me@example.org', '"google-oauth2|100200300"', '100200300']) assert.match(refusal(membership().replace('"100200300"', wrong)), /google-account-id/, wrong);
  assert.match(refusal(membership().replace(`membership-action: { user-id: ${C} }`, '')), /membership-action\.user-id: is required for the membership service/);
  assert.match(refusal(membership().replace(`user-id: ${C}`, `user-id: ${A}`)), /must differ from owner\.user-id/);
  const with_ = (more: string): string => membership().replace('folder: ./svc', `folder: ./svc, ${more}`);
  assert.match(refusal(with_('named-clients: ["https://a.example/x"]')), /must be empty for the membership service/);
  assert.match(refusal(with_('sign-in-ways: [google]')), /Google alone/);
  assert.match(refusal(membership().replace('auth0: { ', 'auth0: { chat-return-addresses: ["https://a.example/cb"], ')), /chat-return-addresses: must be empty/);
  assert.match(refusal(membership().replace('auth0: { ', 'auth0: { sign-in-page: { logo-address: "https://a.example/\u00e9.png" }, ')), /can't go in the sign-in form's message/);
  assert.match(refusal(yaml(`membership-action: { user-id: ${C} }`)), /for the membership service alone/);
  assert.match(refusal(yaml('owner: { google-account-id: "1" }')), /reads it from the membership Action/);
  assert.equal(parseConfig(yaml(`owner: { user-id: ${A}, household-id: ${B} }`), '/base').owner.userId, A);
  assert.match(refusal(yaml().replace('1-a.apps.googleusercontent.com', 'GOCSPX-abc')), /google-client-id/);
});

test('ways of signing in, with what each needs', () => {
  assert.deepEqual(parseConfig(inService('sign-in-ways: [google]'), '/base').service.signInWays, ['google']);
  assert.match(refusal(inService('sign-in-ways: [github]')), /must be one of google, discord, password/);
  assert.match(refusal(inService('sign-in-ways: []')), /at least 1/);
  assert.match(refusal(inService('sign-in-ways: [google, discord]')), /discord-client-id: is required/);
  assert.match(refusal(inAuth0('discord-client-id: 123')), /digits only and in quotes/);
  assert.match(refusal(inService('sign-in-ways: [google, password]')), /auth0\.mail: is required while/);
  const mail = (arrived: boolean): string => inService('sign-in-ways: [google, password]')
    .replace('auth0: { ', `auth0: { mail: { host: smtp.example.com, from-address: a@example.com, real-message-arrived: ${arrived} }, `);
  assert.match(refusal(mail(false)), /real-message-arrived: must be true before/);
  assert.equal(parseConfig(mail(true), '/base').auth0.mail?.fromAddress, 'a@example.com');
  assert.match(refusal(inAuth0('mail: { host: smtp.example.com }')), /or none of them/);
  assert.match(refusal(inAuth0('mail: { host: smtp.example.com, from-address: "Me <a@example.com>", real-message-arrived: true }')), /bare address/);
});

test('the sign-in page and the shown name', () => {
  const page = parseConfig(inAuth0('sign-in-page: { name: Home, logo-address: "https://a.example/l.png", main-colour: "#0a0B0c" }'), '/base').auth0.signInPage;
  assert.deepEqual([page.name, page.logoAddress, page.mainColour, page.backgroundColour], ['Home', 'https://a.example/l.png', '#0a0B0c', undefined]);
  for (const bad of ['main-colour: "#fff"', 'main-colour: red', 'logo-address: "http://a.example/l.png"', 'logo-address: "https://u:p@a.example/l.png"']) assert.match(refusal(inAuth0(`sign-in-page: { ${bad} }`)), /sign-in-page/, bad);
  assert.equal(parseConfig(inService('shown-name: My list'), '/base').service.shownName, 'My list');
  for (const bad of ['""', '" a"', '"a\\nb"', `"${'x'.repeat(65)}"`]) assert.match(refusal(inService(`shown-name: ${bad}`)), /shown-name/, bad);
});

const newKey = (): Record<string, unknown> => ({ ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) });
const entry = (more: object = {}): Record<string, unknown> => ({ name: 'nightly', 'public-key': newKey(), 'user-id': newWireId(), 'own-tenant-id': newWireId(), roles: ['SCRIPT'], ...more });
const withKeys = (...keys: unknown[]): string => inService(`script-keys: ${JSON.stringify(keys)}`);

test('script keys are held to the contract, and no message repeats a key', () => {
  const good = parseConfig(withKeys(entry({ 'last-day': '2027-01-31', access: 'read-and-write' }), entry({ name: 'other' })), '/base').service.scriptKeys;
  assert.deepEqual(good.map((key) => [key.name, key.access, key.hasOwnTenant, key.lastDay]), [['nightly', 'read-and-write', true, '2027-01-31'], ['other', 'read', true, undefined]]);
  const secret = 'x'.repeat(43);
  const one = entry();
  for (const [keys, expected] of [
    [[entry({ 'public-key': { ...newKey(), d: secret } })], /nightly: public-key holds a private key/], [[entry({ d: secret })], /nightly holds a private key/],
    [[entry({ 'public-key': { ...newKey(), y: secret } })], /isn't a point on the curve/], [[entry({ 'public-key': { ...newKey(), kid: 'a' } })], /nothing else/],
    [[entry({ name: 'Nightly' })], /entry 1: name/], [[entry({ colour: 'red' })], /colour isn't a key of an entry/], [[entry({ roles: [] })], /roles/], [[entry({ access: 'write' })], /access/],
    [[entry({ 'last-day': '2027-02-30' })], /last-day must be a day/], [[entry({ 'person-tenant-id': A })], /exactly one of/], [[entry({ 'own-tenant-id': undefined })], /exactly one of/],
    [[one, { ...entry(), 'user-id': one['user-id'] }], /the same name[^]*the same user-id/], [[one, entry({ name: 'b', 'public-key': one['public-key'] })], /nightly and b have the same key/],
    [[one, entry({ name: 'b', 'own-tenant-id': one['own-tenant-id'] })], /the same own-tenant-id/], [Array.from({ length: 9 }, (_, i) => entry({ name: `k${i}` })), /9 entries, and 8/], [['text'], /entry 1 must be a group/],
  ] as [unknown[], RegExp][]) {
    const message = refusal(withKeys(...keys));
    assert.match(message, expected);
    assert.ok(!message.includes(secret));
  }
  // Two that work in one person's tenant are fine.
  parseConfig(withKeys(entry({ 'own-tenant-id': undefined, 'person-tenant-id': B }), entry({ name: 'b', 'own-tenant-id': undefined, 'person-tenant-id': B })), '/base');
  const owner = `owner: { user-id: ${A}, household-id: ${B} }`;
  assert.match(refusal(`${withKeys(entry({ 'user-id': A }))}${owner}`), /must differ from owner\.user-id/);
  assert.match(refusal(`${withKeys(entry({ 'own-tenant-id': B }))}${owner}`), /is owner\.household-id/);
  const [key] = good;
  const day = (text: string): number => Date.parse(`${text}T12:00:00Z`);
  assert.deepEqual(scriptKeyProblems([key!], ['SCRIPT'], day('2027-01-31')), []);
  assert.match(scriptKeyProblems([key!], ['CHAT'], day('2027-02-01')).join(), /declares no role SCRIPT.*2027-01-31, has passed/);
});

test('add-script-key puts a public half in the file, and leaves the rest of it as it was', async () => {
  const folder = mkdtempSync(path.join(tmpdir(), 'setup-keys-'));
  try {
    makeService(path.join(folder, 'svc'), path.join(folder, 'keys.json'));
    const file = path.join(folder, 'c.yaml');
    const first = `# mine\n${yaml().replace('service: { folder: ./svc, is-membership-service: false }', 'service:\n  folder: ./svc # here\n  is-membership-service: false')}`;
    writeFileSync(file, first);
    let input = '';
    const world = { environment: process.env, readInput: async () => input, now: () => Date.parse('2027-01-01T00:00:00Z') } as unknown as World;
    const add = (more: Partial<AddScriptKeyOptions> = {}) => addScriptKey({ config: file, replace: false, roles: ['SCRIPT'], write: false, ...more }, world);
    const made = (name = 'nightly'): string => (input = `${JSON.stringify({ name, publicKey: newKey() })}\n`);
    made();
    assert.match(await add({ write: true, lastDay: '2027-06-30' }), /Added the key nightly/);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.startsWith('# mine\n') && text.includes('folder: ./svc # here'));
    const [key] = parseConfig(text, folder).service.scriptKeys;
    assert.deepEqual([key!.name, key!.roles, key!.access, key!.lastDay, key!.publicKey, key!.hasOwnTenant], ['nightly', ['SCRIPT'], 'read-and-write', '2027-06-30', JSON.parse(input).publicKey, true]);

    // With another key only the key changes.
    await assert.rejects(add(), { code: 2, message: /Give --replace/ });
    made();
    assert.match(await add({ replace: true, roles: [] }), /The old key works until an apply/);
    const [replaced] = parseConfig(readFileSync(file, 'utf8'), folder).service.scriptKeys;
    assert.deepEqual({ ...replaced, publicKey: key!.publicKey }, key);
    assert.deepEqual(replaced!.publicKey, JSON.parse(input).publicKey);

    const before = readFileSync(file, 'utf8');
    const refused = async (given: string, expected: RegExp, more: Partial<AddScriptKeyOptions> = {}): Promise<void> => {
      input = given;
      await assert.rejects(add(more), (error: SetupError) => error.code === 2 && expected.test(error.message) && !error.message.includes('secret-part'));
      assert.equal(readFileSync(file, 'utf8'), before);
    };
    await refused(JSON.stringify({ name: 'b', publicKey: { ...newKey(), d: 'secret-part' } }), /holds a private key/);
    await refused(JSON.stringify({ name: 'b', publicKey: newKey(), d: 'secret-part' }), /holds a private key/);
    await refused('-----BEGIN PRIVATE KEY----- secret-part', /holds a private key/);
    for (const other of ['', 'secret-part', '[]', JSON.stringify({ publicKey: newKey() }), JSON.stringify({ name: 'b', publicKey: newKey(), more: 1 })]) await refused(other, /the one line that make-script-key prints/);
    await refused(made('other'), /no entry with the name/, { replace: true, roles: [] });
    await refused(made('other'), /declares no role WRONG/, { roles: ['WRONG'] });
    await refused(made('other'), /has passed/, { lastDay: '2026-12-31' });
  } finally {
    rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('redirect addresses', () => {
  for (const good of ['https://a.example/cb', 'http://127.0.0.1:7777/cb', 'http://[::1]:80/cb', 'https://a.example:444/x?y=1', 'http://localhost:7777/callback']) {
    assert.equal(redirectUrlProblem(good), undefined, good);
  }
  for (const bad of [
    'http://127.0.0.1:8976/callback', 'http://127.1:8976/callback', 'http://127.0.0.1/cb',
    'http://localhost:8976/callback', 'http://localhost/callback', 'http://localhost:0/cb', 'http://localhost:*/cb', 'http://LOCALHOST:7777/cb', 'http://localhost.:7777/cb',
    'http://a.localhost:7777/cb', 'http://localhost.example:7777/cb', 'http://localhost@a.example:7777/cb', 'http://localhos%74:7777/cb',
    'http://a.example/cb', 'https://*.example/cb', 'https://a.example/cb#f', 'https://u:p@a.example/', 'myapp://cb', '/cb',
  ]) {
    assert.notEqual(redirectUrlProblem(bad), undefined, bad);
  }
});

test('service names', () => {
  assert.equal(serviceNameProblem('media-wishlist'), undefined);
  for (const bad of ['', '1a', 'a-', 'A', 'a_b', 'a'.repeat(50)]) assert.notEqual(serviceNameProblem(bad), undefined, bad);
});

test('the address is worked out once, with and without a custom domain', () => {
  const plain = workOutAddress(parseConfig(yaml(), '/base'), 'wish', '123');
  assert.equal(plain.audience, 'https://wish-123.us-west1.run.app/mcp');
  assert.equal(plain.namespace, 'https://wish-123.us-west1.run.app/');
  const own = workOutAddress(parseConfig(yaml().replace('folder: ./svc', 'folder: ./svc, custom-domain: w.example.org'), '/base'), 'wish', '123');
  assert.equal(own.audience, 'https://w.example.org/mcp');
  assert.equal(own.runAppOrigin, 'https://wish-123.us-west1.run.app');
  assert.throws(() => workOutAddress(parseConfig(yaml(), '/base'), 'a'.repeat(49), '1'.repeat(14)), { code: 2 });
});

test('new IDs are in wire form', () => {
  for (let i = 0; i < 200; i++) assert.ok(isWireId(newWireId()));
});

test('named clients are exact addresses, and never the membership service’s', () => {
  const named = (...clients: string[]): string => inService(`named-clients: ${JSON.stringify(clients)}`);
  const good = ['https://claude.ai/oauth/client', `https://a.example/${'x'.repeat(102)}`, 'https://a.example:8443/x/'];
  assert.deepEqual(parseConfig(named(...good), '/base').service.namedClients, good);
  for (const bad of [
    'https://claude.ai', 'https://claude.ai/', 'http://a.example/x', 'HTTPS://a.example/x', 'https://a.example/x?y', 'https://a.example/x?', 'https://a.example/x#f', 'https://a.example/x#',
    'https://u@a.example/x', 'https://@a.example/x', 'https://*.example/x', 'https://a.example:0/x', `https://a.example/${'x'.repeat(103)}`, 'https:///x y', 'a', '',
  ]) {
    assert.match(refusal(named(bad)), /named-clients/, bad);
  }
  assert.deepEqual(parseConfig(yaml(), '/base').service.namedClients, []);
  assert.match(refusal(yaml().replace('service: false', 'service: "no"')), /true or false/);
});
