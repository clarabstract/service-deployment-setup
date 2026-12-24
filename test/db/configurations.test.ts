// The configurations under `infra`, planned by the real OpenTofu with the real
// providers and the variables the setup gives them. No vendor is reached.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Change, RootName } from '../../src/infrastructure/infrastructure.ts';
import { OpenTofu } from '../../src/infrastructure/open-tofu.ts';
import { Secrets } from '../../src/secrets.ts';
import { PACKAGE_ROOT } from '../support/cluster.ts';
import { tempRoot } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const TOOLS = path.join(PACKAGE_ROOT, '.data', 'tofu');
const own = path.join(TOOLS, 'bin', process.platform === 'win32' ? 'tofu.exe' : 'tofu');
const program = existsSync(own) ? own : 'tofu';
const missing = spawnSync(program, ['version'], { windowsHide: true }).status === 0 ? false : 'OpenTofu is not in .data/tofu/bin or on the PATH';
const WRAPPER = fileURLToPath(new URL('../support/tofu-without-vendors.mjs', import.meta.url));
const SCRIPT_SECRET = 'script-secret-that-no-plan-may-hold';

const makeWorld = worlds('configurations');
const folder = tempRoot('configurations');
after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

function make() {
  const work = mkdtempSync(path.join(folder, 'run-'));
  const log = path.join(work, 'plans');
  const tofu = new OpenTofu({
    // The providers are kept in .data, and not in the user's own cache.
    environment: { ...process.env, LOCALAPPDATA: TOOLS, XDG_CACHE_HOME: TOOLS },
    secrets: new Secrets(),
    command: [process.execPath, WRAPPER, program, log],
    credentials: {
      auth0: { AUTH0_DOMAIN: 'tenant.example.auth0.com', AUTH0_API_TOKEN: 'fake' }, neon: { NEON_API_KEY: 'fake' },
      google: { GOOGLE_OAUTH_ACCESS_TOKEN: 'fake' }, 'cloud-run': { GOOGLE_OAUTH_ACCESS_TOKEN: 'fake' },
    },
  });
  const extra = (root: RootName) => ({ root, state: path.join(work, `${root}.tfstate`), ...(root === 'auth0' ? { secrets: { script_secret: SCRIPT_SECRET } } : {}) });
  return { tofu, extra, plans: () => readFileSync(log, 'utf8') };
}

for (const adminUi of [false, true]) test(`OpenTofu plans every configuration for a first run, ${adminUi ? 'with' : 'without'} the admin UI, and no plan holds the script's secret`, { skip: missing }, async () => {
  const w = await makeWorld();
  if (adminUi) w.describe(ADMIN_ON);
  assert.equal((await w.apply()).code, 0);
  const { tofu, extra, plans } = make();
  await tofu.check();
  const made: Partial<Record<RootName, Change[]>> = {};
  // One after another: OpenTofu's provider cache can't be filled by two at once.
  const first = w.tofu.runs.find((r) => r.root === 'auth0')!;
  assert.equal(first.variables['admin_told'], false);
  // As in the run that also tells the stub of the app.
  for (const { root, variables } of [w.tofu.runs.findLast((r) => r.root === 'auth0')!, ...w.tofu.runs]) made[root] ??= await tofu.apply({ ...extra(root), variables });
  assert.deepEqual(Object.keys(made).sort(), ['auth0', 'cloud-run', 'google', 'neon']);
  for (const changes of Object.values(made)) assert.ok(changes.every((change) => change.action === 'made'));
  const count = (root: RootName, type: string): number => made[root]!.filter((change) => change.address.startsWith(`${type}.`)).length;
  assert.equal(made['cloud-run']!.length, 1);
  assert.equal(made.neon!.length, 1);
  assert.equal(count('auth0', 'auth0_client'), adminUi ? 3 : 2);
  assert.equal(count('auth0', 'auth0_client_grant'), adminUi ? 3 : 2);
  assert.equal(/"name":"ADMIN_UI_CLIENT_ID"/.test(plans()), adminUi);
  assert.equal(count('auth0', 'auth0_action'), 2);
  assert.equal(count('google', 'google_secret_manager_secret'), 3);
  assert.equal(count('google', 'google_secret_manager_secret_iam_member'), 2);
  assert.ok(!plans().includes(SCRIPT_SECRET));
});

test('OpenTofu accepts what --adopt imports, as far as asking the vendor for it', { skip: missing }, async () => {
  const w = await makeWorld();
  assert.equal((await w.apply()).code, 0);
  rmSync(w.stateDir, { recursive: true });
  const from = w.tofu.runs.length;
  w.answers = ['yes'];
  assert.equal((await w.apply('--adopt')).code, 0);
  const { tofu, extra } = make();
  const tried = new Set<RootName>();
  for (const { root, variables, imports } of w.tofu.runs.slice(from)) {
    if (imports === undefined || imports.length === 0 || tried.has(root)) continue;
    tried.add(root);
    await assert.rejects(tofu.apply({ ...extra(root), variables, imports }), (error: Error) => {
      // Each error is the vendor out of reach, and none is about an address or an ID.
      const errors = error.message.replace(/\s+/g, ' ').split(' Error: ').slice(1);
      return errors.length > 0 && errors.every((text) => text.includes('127.0.0.1:9'));
    });
  }
  assert.deepEqual([...tried].sort(), ['auth0', 'cloud-run', 'google', 'neon']);
});
