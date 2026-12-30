// A service on disk, as the setup finds one: a package with a main entry, its
// own copies of the host and the token check, and its migrations.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DESCRIPTION = {
  name: 'wish-service',
  audiencePath: '/mcp',
  scopes: { read: 'wish-service:read', write: 'wish-service:write', admin: 'wish-service:admin' },
  roles: [{ name: 'CHAT' }, { name: 'SCRIPT' }],
  schemas: ['app'],
  runtimeSchema: 'service_runtime',
  sharedTables: [] as object[],
  maxDatabaseConnections: 5,
  surfaces: ['mcp'],
  adminUi: null,
  settings: [
    { setting: 'databaseUrl', variable: 'DATABASE_URL', required: true },
    { setting: 'publicAddress', variable: 'PUBLIC_ADDRESS', required: true },
    { setting: 'trustedIssuers', variable: 'TRUSTED_ISSUERS', required: true },
    { setting: 'fixedCallerIssuers', variable: 'FIXED_CALLERS', required: false },
    { setting: 'port', variable: 'PORT', required: false },
  ],
};

/** What changes in the description of a service that has its admin UI on. */
export const ADMIN_ON = {
  roles: [{ name: 'CHAT' }, { name: 'SCRIPT' }, { name: 'ADMIN' }],
  adminUi: { signInReturnPath: '/admin/' },
  settings: [...DESCRIPTION.settings, { setting: 'signInApp', variable: 'SIGN_IN_APP', required: true }],
};

const write = (file: string, text: string): void => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
};

/** What changes in the description of a service that names a skill, which a test installs. */
export const WITH_SKILL = { skills: ['shelf-help'] };

/** `keysFile` is where the fake tenant publishes its keys. */
export function makeService(folder: string, keysFile: string, description: unknown = DESCRIPTION): void {
  const realCheck = import.meta.resolve('jwt-tenant-auth');
  const modules = path.join(folder, 'node_modules');
  write(path.join(folder, 'package.json'), JSON.stringify({
    name: 'wish-service', type: 'module', exports: { '.': './index.js' }, files: ['index.js', 'migrations'], scripts: { start: 'node index.js' },
    dependencies: { 'service-surfaces-host': '1.0.0' },
  }));
  // As a bad dependency might: whatever of the setup's credentials it can see would end up in the description.
  write(
    path.join(folder, 'index.js'),
    `if (Object.keys(process.env).some((n) => /AUTH0|GOOGLE|NEON|TF_/.test(n))) throw new Error('a credential is in sight');
     console.log('noise'); export const service = {};`,
  );
  write(path.join(modules, 'service-surfaces-host', 'package.json'), JSON.stringify({ name: 'service-surfaces-host', version: '1.0.0', type: 'module', exports: './index.js' }));
  write(path.join(modules, 'service-surfaces-host', 'index.js'), `export const describeDeployment = () => (${JSON.stringify(description)});
     // As the real one, as far as the setup's tests go: a stand-in that says what it was given.
     export { checkSkills } from './skills.js';`);
  write(path.join(modules, 'service-surfaces-host', 'skills.js'), `import { existsSync } from 'node:fs';
     export async function checkSkills(service) {
       if (Object.keys(process.env).some((n) => /AUTH0|GOOGLE|NEON|TF_/.test(n))) throw new Error('a credential is in sight');
       const missing = ${JSON.stringify((description as { skills?: string[] }).skills ?? [])}.filter((name) => !existsSync('node_modules/' + name + '/SKILL.md'));
       if (missing.length > 0) throw new Error(missing.map((name) => '- ' + name + ': SKILL.md is missing').join('\\n'));
     }`);
  write(path.join(modules, '.package-lock.json'), JSON.stringify({
    packages: { 'node_modules/service-surfaces-host': { version: '1.0.0', resolved: 'https://registry.example.com/host.tgz' } },
  }));
  write(path.join(modules, 'jwt-tenant-auth', 'package.json'), JSON.stringify({ name: 'jwt-tenant-auth', type: 'module', exports: './index.js' }));
  write(
    path.join(modules, 'jwt-tenant-auth', 'index.js'),
    `import { readFileSync } from 'node:fs';
     export { createTokenCheck } from ${JSON.stringify(realCheck)};
     globalThis.fetch = async () => new Response(readFileSync(${JSON.stringify(keysFile)}), { headers: { 'content-type': 'application/json' } });`,
  );
  write(path.join(folder, 'migrations', '0001_start.sql'), 'CREATE SCHEMA app; CREATE TABLE app.item (tenant_id uuid NOT NULL, id uuid, PRIMARY KEY (tenant_id, id));');
}

export const here = (relative: string): string => fileURLToPath(new URL(relative, import.meta.url));
