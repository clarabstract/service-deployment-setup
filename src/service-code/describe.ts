import { readFileSync } from 'node:fs';
import path from 'node:path';
import { serviceNameProblem, type Config } from '../config.ts';
import { SETUP_SCHEMA } from '../database/login-rights.ts';
import { badInput } from '../setup-error.ts';
import { runChild } from './child.ts';

const NEEDED_SETTINGS = ['databaseUrl', 'directDatabaseUrl', 'publicAddress', 'trustedIssuers'] as const;
export type NeededSetting = (typeof NEEDED_SETTINGS)[number];
/** Needed too while the service has its admin UI on. */
const ADMIN_SETTING = 'signInApp';
type GivenSetting = NeededSetting | typeof ADMIN_SETTING;

/** What the setup takes from a service's `DeploymentDescription`, checked. */
export interface ServiceDescription {
  readonly name: string;
  readonly scopes: { readonly read: string; readonly write: string };
  readonly schemas: readonly string[];
  /** The names of every role the service declares. */
  readonly roles: readonly string[];
  /** Whether the service has its admin UI on. */
  readonly adminUi: boolean;
  /** The environment variable each setting is read from. `signInApp` is there exactly while the admin UI is on. */
  readonly variables: Readonly<Record<NeededSetting, string>> & { readonly signInApp?: string };
}

const script = (packageName: string): string => `
const send = (message) => new Promise((resolve) => process.send(message, resolve));
const step = async (what, work) => {
  try { return await work(); }
  catch (error) { await send({ failed: what, why: String(error?.message ?? error).slice(0, 2000) }); process.exit(0); }
};
const main = await step('import', () => import(${JSON.stringify(packageName)}));
if (main.service === undefined) { await send({ failed: 'export', why: '' }); process.exit(0); }
const host = await step('host', () => import('service-surfaces-host'));
await send({ description: await step('describe', async () => JSON.parse(JSON.stringify(await host.describeDeployment(main.service)))) });
`;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '' && !/[\0-\x1f\x7f]/.test(value);

/** Holds a description to what the contract's Reads asks of it. Nothing in it is trusted to be right. */
export function checkDescription(value: unknown): ServiceDescription {
  const problems: string[] = [];
  const description = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const { name, audiencePath, schemas } = description;
  if (!isText(name)) problems.push('it has no name');
  const scopes = (description['scopes'] ?? {}) as Record<string, unknown>;
  // RFC 6749's characters for a scope.
  const isScope = (scope: unknown): boolean => typeof scope === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope);
  if (!isScope(scopes['read']) || !isScope(scopes['write']) || scopes['read'] === scopes['write']) {
    problems.push('it has no two scopes');
  }
  if (audiencePath !== '/mcp') problems.push("its audiencePath isn't /mcp");
  if (!Array.isArray(description['surfaces'])) problems.push('it has no surfaces');

  const roles = Array.isArray(description['roles']) ? (description['roles'] as { name?: unknown }[]).map((role) => role?.name) : undefined;
  if (roles === undefined) problems.push('it has no roles');
  else {
    for (const role of ['CHAT', 'SCRIPT']) if (!roles.includes(role)) problems.push(`the service doesn't declare the role ${role}`);
    // The membership stub would refuse every login over either.
    if (!roles.every((role) => typeof role === 'string' && /^[_A-Za-z][_0-9A-Za-z]*$/.test(role))) problems.push("a role's name isn't a GraphQL name");
    if (new Set(roles).size !== roles.length) problems.push('it names a role twice');
  }

  const admin = description['adminUi'] as { signInReturnPath?: unknown } | null | undefined;
  const adminUi = admin !== null;
  if (adminUi && admin?.signInReturnPath !== '/admin/') problems.push("its adminUi is neither null nor gives the signInReturnPath /admin/");

  if (!Array.isArray(schemas) || schemas.length === 0 || !schemas.every(isText)) problems.push('it has no schemas');
  else {
    if (new Set(schemas).size !== schemas.length) problems.push('it names a schema twice');
    for (const schema of schemas as string[]) {
      if (schema === SETUP_SCHEMA) problems.push(`it names the schema ${SETUP_SCHEMA}, which is the setup's own`);
      if (schema.startsWith('pg_') || schema === 'information_schema') problems.push(`it names Postgres's own schema ${schema}`);
    }
  }

  const needed: readonly GivenSetting[] = adminUi ? [...NEEDED_SETTINGS, ADMIN_SETTING] : NEEDED_SETTINGS;
  const variables: Partial<Record<GivenSetting, string>> = {};
  if (!Array.isArray(description['settings'])) problems.push('it has no settings');
  else {
    for (const entry of description['settings'] as Record<string, unknown>[]) {
      const setting = entry?.['setting'];
      if (needed.includes(setting as GivenSetting)) {
        const variable = entry['variable'];
        if (typeof variable !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) continue;
        // https://docs.cloud.google.com/run/docs/configuring/services/environment-variables
        if (/^(PORT$|K_|X_GOOGLE_|CLOUD_RUN_)/.test(variable)) problems.push(`the setting ${String(setting)} is in ${variable}, which Cloud Run keeps for itself`);
        variables[setting as GivenSetting] = variable;
      } else if (entry?.['required'] === true) {
        problems.push(`the service requires the setting ${String(setting)}, which the setup can't give`);
      }
    }
    for (const setting of needed) if (variables[setting] === undefined) problems.push(`it lacks the setting ${setting}`);
    if (new Set(Object.values(variables)).size !== Object.values(variables).length) problems.push('two settings share a variable');
  }
  if (problems.length > 0) {
    throw badInput(`The service's description can't be used:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }
  return {
    name: name as string,
    scopes: { read: scopes['read'] as string, write: scopes['write'] as string },
    schemas: schemas as string[],
    roles: roles as string[],
    adminUi,
    variables: variables as ServiceDescription['variables'],
  };
}

const FAILURES: Readonly<Record<string, string>> = {
  import: "The service's main entry can't be imported",
  export: "The service's main entry has no export named service",
  host: "The service's copy of service-surfaces-host can't be imported",
  describe: 'The service could not be described',
};

/** Describes the service in `folder`, in a process that has none of the setup's credentials. */
export async function describeService(folder: string, environment: NodeJS.ProcessEnv): Promise<ServiceDescription> {
  let packageName: unknown;
  try {
    packageName = (JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8')) as { name?: unknown }).name;
  } catch {
    throw badInput(`service.folder: ${folder} has no package.json that can be read.`);
  }
  if (typeof packageName !== 'string') throw badInput(`service.folder: the package in ${folder} has no name.`);
  let answer: { failed?: string; why?: string; description?: unknown };
  try {
    answer = (await runChild({ script: script(packageName), folder, environment })) as typeof answer;
  } catch (error) {
    throw badInput(`The service couldn't be described: ${(error as Error).message}.`);
  }
  if (answer.failed !== undefined) {
    throw badInput(`${FAILURES[answer.failed] ?? 'The service could not be described'}${answer.why ? `: ${answer.why}` : '.'}`);
  }
  return checkDescription(answer.description);
}

/** The Cloud Run service's name: the config's, or else the description's if it can be one. */
export function serviceName(config: Config, description: ServiceDescription): string {
  if (config.service.name !== undefined) return config.service.name;
  const problem = serviceNameProblem(description.name);
  if (problem !== undefined) throw badInput(`The service's own name, ${description.name}, ${problem}. Give another as service.name.`);
  return description.name;
}
