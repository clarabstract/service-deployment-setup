import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RootRun } from '../../src/infrastructure/infrastructure.ts';
import { OpenTofu } from '../../src/infrastructure/open-tofu.ts';
import { Secrets } from '../../src/secrets.ts';

const folder = mkdtempSync(path.join(os.tmpdir(), 'tofu-test-'));
after(() => rmSync(folder, { recursive: true, force: true }));
const PROGRAM = fileURLToPath(new URL('../support/fake-tofu-program.mjs', import.meta.url));
const SECRET = 'script-secret-0123456789';
const TOKEN = 'management-token-0123456789';
let n = 0;

function make(scenario: string) {
  const log = path.join(folder, `log-${++n}`);
  const secrets = new Secrets();
  secrets.add(SECRET);
  secrets.add(TOKEN);
  const told: string[] = [];
  const tofu = new OpenTofu({
    progress: (text) => told.push(text),
    environment: {
      ...process.env, LOCALAPPDATA: folder, TF_LOG: 'TRACE', TF_LOG_PROVIDER: 'TRACE', AUTH0_DEBUG: '1', AUTH0_CLIENT_SECRET: 'x', NEON_API_KEY: 'y',
      GOOGLE_OAUTH_ACCESS_TOKEN: 'z', TF_CLI_ARGS: '-lock=false',
    },
    secrets, command: [process.execPath, PROGRAM, log, scenario],
    credentials: { auth0: { AUTH0_API_TOKEN: TOKEN }, neon: {}, google: {}, 'cloud-run': {} },
  });
  return { tofu, told, calls: () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) };
}
const run: RootRun = {
  root: 'auth0', state: path.join(folder, 'auth0.tfstate'), variables: { name: 'x' }, secrets: { script_secret: SECRET },
  imports: [{ address: 'auth0_client.owner', id: 'a"${x}' }],
};

test('a run plans, applies that plan, and leaves nothing behind', async () => {
  const { tofu, told, calls } = make('changes');
  assert.deepEqual(await tofu.apply(run), [{ address: 'a.made', action: 'made' }, { address: 'a.changed', action: 'changed' }]);
  assert.deepEqual(told, ['a.made: Creating...', 'a.made: Creation complete after 1s [id=1]']);
  const made = calls();
  assert.deepEqual(made.map((c) => c.args[0]), ['init', 'plan', 'show', 'apply']);
  assert.ok(made[0].args.includes(`-backend-config=path=${run.state}`));
  assert.equal(made[3].args.at(-1), 'plan');
  assert.match(made[0].imports, /to = auth0_client\.owner\n {2}id = "a\\"\$\$\{x\}"/);
  for (const call of made) {
    assert.ok(!existsSync(call.cwd));
    assert.equal(call.env.TF_VAR_script_secret, SECRET);
    assert.equal(call.env.AUTH0_API_TOKEN, TOKEN);
    for (const name of ['TF_LOG', 'TF_LOG_PROVIDER', 'AUTH0_DEBUG', 'AUTH0_CLIENT_SECRET', 'NEON_API_KEY', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'TF_CLI_ARGS']) {
      assert.equal(call.env[name], undefined, name);
    }
    assert.ok(!JSON.stringify([call.args, call.variables, call.imports]).includes(SECRET));
  }
});

test("an app's credentials that were made halfway are updated, not deleted", async () => {
  const { tofu, calls } = make('same');
  const state = path.join(folder, 'halfway.tfstate');
  const resource = (type: string, name: string, status?: string) => ({ mode: 'managed', type, name, instances: [{ attributes: { id: 'x' }, status }] });
  writeFileSync(state, JSON.stringify({ version: 4, resources: [
    resource('auth0_client_credentials', 'owner'), resource('auth0_client_credentials', 'script', 'tainted'), resource('auth0_action', 'post_login', 'tainted'),
  ] }));
  await tofu.apply({ ...run, state });
  assert.deepEqual(calls().map((c) => c.args), [calls()[0].args, ['untaint', '-no-color', 'auth0_client_credentials.script'], calls()[2].args]);
  assert.equal(calls()[2].args[0], 'plan');
});

test('what a run forgets is taken out of the state before the plan, if it is there', async () => {
  const { tofu, calls } = make('same');
  const state = path.join(folder, 'forget.tfstate');
  writeFileSync(state, JSON.stringify({ version: 4, resources: [
    { mode: 'managed', type: 'auth0_client_credentials', name: 'admin', instances: [{ index_key: 0, attributes: { id: 'x' } }] },
  ] }));
  await tofu.apply({ ...run, state, forget: ['auth0_client_credentials.admin[0]', 'auth0_client_credentials.other[0]'] });
  assert.deepEqual(calls().map((c) => c.args.slice(0, 2).join(' ')).slice(1, 3), ['state rm', 'plan -no-color']);
  assert.equal(calls()[1].args.at(-1), 'auth0_client_credentials.admin[0]');
});

test('nothing to change applies nothing', async () => {
  const { tofu, calls } = make('same');
  assert.deepEqual(await tofu.apply(run), []);
  assert.deepEqual(calls().map((c) => c.args[0]), ['init', 'plan']);
});

test('a plan that deletes the database is never applied', async () => {
  const { tofu, calls } = make('deletes');
  await assert.rejects(tofu.apply({ ...run, root: 'neon' }), /would delete neon_project\.service/);
  assert.ok(!calls().some((c) => c.args[0] === 'apply'));
});

test('an error from OpenTofu holds no credential', async () => {
  const { tofu } = make('fails');
  await assert.rejects(tofu.apply(run), (error: Error) => /it printed \[removed\] and \[removed\]/.test(error.message));
});

test('a missing or old OpenTofu is code 2', async () => {
  await assert.rejects(make('old').tofu.check(), { code: 2, message: /1\.10\.9 is too old/ });
  await make('changes').tofu.check();
  const gone = new OpenTofu({
    environment: {}, secrets: new Secrets(), command: [path.join(folder, 'no-such-program')], credentials: { auth0: {}, neon: {}, google: {}, 'cloud-run': {} },
  });
  await assert.rejects(gone.check(), { code: 2 });
});
