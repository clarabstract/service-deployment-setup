import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Registry } from '../../src/vendors/registry.ts';
import { sha256 } from '../support/fake-registry.ts';

const HOST = 'us-west1-docker.pkg.dev';
const LOGIN = { user: 'oauth2accesstoken', password: 'the-google-token' };

/** A registry that answers by `answer`, with every call's URL and authorization noted. */
function make(answer: (url: URL, method: string, authorization: string | null) => Response) {
  const calls: [string, string | null][] = [];
  const registry = new Registry({
    host: HOST, title: 'Artifact Registry', name: 'p/r/service', login: LOGIN, sleep: async () => {},
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const authorization = new Headers(init?.headers).get('authorization');
      calls.push([url.href, authorization]);
      return answer(url, init?.method ?? 'GET', authorization);
    },
  });
  return { registry, calls };
}
const challenge = (realm: string): Response => new Response('', { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="s",scope="x"` } });

test("the login goes to the registry's own host, and only over https", async () => {
  for (const [realm, isSent] of [[`https://${HOST}/v2/token`, true], ['https://elsewhere.example.com/token', false], [`http://${HOST}/v2/token`, false]] as const) {
    const { registry, calls } = make((url) => (url.pathname.endsWith('/token') ? Response.json({}) : challenge(realm)));
    await registry.manifest('latest');
    const basic = calls.filter(([, authorization]) => authorization?.startsWith('Basic ') === true);
    assert.equal(basic.length > 0, isSent, realm);
    if (realm.startsWith('http:')) assert.ok(calls.every(([url]) => url.startsWith('https:')));
  }
});

test('an upload that is sent to another host is refused, and the token stays here', async () => {
  for (const location of ['https://elsewhere.example.com/upload', `http://${HOST}/upload`]) {
    const { registry, calls } = make(() => new Response(null, { status: 202, headers: { location } }));
    await assert.rejects(registry.putBlob(sha256('x'), Buffer.from('x')), /sends the upload to another host/);
    assert.equal(calls.length, 1);
  }
});

test('content that differs from its digest is refused', async () => {
  const { registry } = make(() => new Response('{"config":{},"layers":[]}'));
  await assert.rejects(registry.manifest(sha256('something else')), /isn't that/);
  await assert.rejects(registry.blob(sha256('something else')), /isn't that/);
});
