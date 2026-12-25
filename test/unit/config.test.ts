import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workOutAddress } from '../../src/address.ts';
import { ownerAuth0UserId, parseConfig, redirectUrlProblem, serviceNameProblem } from '../../src/config.ts';
import { SetupError } from '../../src/setup-error.ts';
import { isWireId, newWireId } from '../../src/wire-id.ts';

const A = '01jdq8m2k4t9v6x3c5b7n0p2r4';
const B = '01jdq8m2k4t9v6x3c5b7n0p2r5';
const C = '01jdq8m2k4t9v6x3c5b7n0p2r6';
const yaml = (extra = '', script = C): string => `
service: { folder: ./svc }
state-dir: ./state
google: { project: my-project }
neon: { organization: org-abc-123 }
auth0: { domain: example.eu.auth0.com, google-client-id: 1-a.apps.googleusercontent.com }
owner:
  google-account-id: "100200300"
  user-id: ${A}
  household-id: ${B}
  redirect-urls: [https://claude.ai/api/mcp/auth_callback]
script: { user-id: ${script} }
${extra}`;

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
  assert.equal(config.google.spendCap, 1);
  assert.equal(config.auth0.allFirstPartyAppsAreMine, false);
  assert.deepEqual(config.auth0.knownItems, []);
  assert.equal(config.script.access, 'read');
  assert.equal(config.service.name, undefined);
});

test('an unknown key, a missing key and a shared user ID are each refused', () => {
  assert.match(refusal(yaml('colour: red')), /colour: isn't a key/);
  assert.match(refusal(yaml('__proto__: { x: 1 }')), /isn't a key/);
  assert.match(refusal(yaml().replace('state-dir: ./state', '')), /state-dir: is required/);
  assert.match(refusal(yaml('', A)), /must differ/);
});

test('the Google account is a number in quotes, and the client an ID of Google’s', () => {
  for (const wrong of ['me@example.org', '"google-oauth2|100200300"', '100200300']) {
    assert.match(refusal(yaml().replace('"100200300"', wrong)), /google-account-id/, wrong);
  }
  assert.match(refusal(yaml().replace('1-a.apps.googleusercontent.com', 'GOCSPX-abc')), /google-client-id/);
  const config = parseConfig(yaml(), '/base');
  assert.equal(ownerAuth0UserId(config), 'google-oauth2|100200300');
  assert.deepEqual(config.auth0.otherGoogleApps, []);
  for (const old of ['auth0-user-id: auth0|abc', 'connection: x']) assert.match(refusal(yaml().replace('owner:\n', `owner:\n  ${old}\n`)), /isn't a key/);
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
  const service = (more: string): string => yaml().replace('folder: ./svc', `folder: ./svc, ${more}`);
  const named = (...clients: string[]): string => service(`named-clients: ${JSON.stringify(clients)}, is-membership-service: false`);
  const good = ['https://claude.ai/oauth/client', `https://a.example/${'x'.repeat(102)}`, 'https://a.example:8443/x/'];
  assert.deepEqual(parseConfig(named(...good), '/base').service.namedClients, good);
  for (const bad of [
    'https://claude.ai', 'https://claude.ai/', 'http://a.example/x', 'HTTPS://a.example/x', 'https://a.example/x?y', 'https://a.example/x?', 'https://a.example/x#f', 'https://a.example/x#',
    'https://u@a.example/x', 'https://@a.example/x', 'https://*.example/x', 'https://a.example:0/x', `https://a.example/${'x'.repeat(103)}`, 'https:///x y', 'a', '',
  ]) {
    assert.match(refusal(named(bad)), /named-clients/, bad);
  }
  assert.deepEqual(parseConfig(yaml(), '/base').service.namedClients, []);
  assert.equal(parseConfig(service('is-membership-service: true'), '/base').service.isMembershipService, true);
  assert.match(refusal(service('named-clients: ["https://a.example/x"], is-membership-service: true')), /must be empty for the membership service/);
  assert.match(refusal(service('named-clients: ["https://a.example/x"]')), /is-membership-service: is required/);
  assert.match(refusal(service('is-membership-service: "no"')), /true or false/);
});
