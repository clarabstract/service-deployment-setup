import { readFileSync } from 'node:fs';
import path from 'node:path';
import { serviceNameProblem, type Config } from '../config.ts';
import { SETUP_SCHEMA } from '../database/login-rights.ts';
import { badInput } from '../setup-error.ts';
import { runChild } from './child.ts';
import { HISTORY_SCHEMA, RUNTIME_SCHEMA, type SharedTable } from './runtime-schemas.ts';

const NEEDED_SETTINGS = ['databaseUrl', 'publicAddress', 'trustedIssuers'] as const;
export type NeededSetting = (typeof NEEDED_SETTINGS)[number];
/** Needed too while the service has its admin UI on. */
const ADMIN_SETTING = 'signInApp';
/** Needed while the run gives the service a fixed caller. */
const CALLERS_SETTING = 'fixedCallerIssuers';
type GivenSetting = NeededSetting | typeof ADMIN_SETTING | typeof CALLERS_SETTING;

export interface DescribeOptions {
  /** Whether this run gives the service callers with a fixed key. */
  readonly setsFixedCallers: boolean;
}

/** What the setup takes from a service's `DeploymentDescription`, checked. */
export interface ServiceDescription {
  readonly name: string;
  /** The name in its package.json. */
  readonly packageName: string;
  readonly scopes: { readonly read: string; readonly write: string; readonly admin: string };
  /** The service's own, never the runtime's. */
  readonly schemas: readonly string[];
  /** The names of every role the service declares. */
  readonly roles: readonly string[];
  readonly sharedTables: readonly SharedTable[];
  /** The most connections one instance holds. */
  readonly maxDatabaseConnections: number;
  /** Whether the service has its admin UI on. */
  readonly adminUi: boolean;
  /** The npm package of each skill it hands to chats. */
  readonly skills: readonly string[];
  /** The environment variable each setting is read from. `signInApp` is there exactly while the admin UI is on, and `fixedCallerIssuers` whenever the service has it. */
  readonly variables: Readonly<Record<NeededSetting, string>> & { readonly signInApp?: string; readonly fixedCallerIssuers?: string };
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

/** An npm package's name as the host's contract has it for a skill. */
const SKILL_PACKAGE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Holds a description to what the contract's Reads asks of it. Nothing in it is trusted to be right. */
export function checkDescription(value: unknown, { setsFixedCallers }: DescribeOptions): Omit<ServiceDescription, 'packageName'> {
  const problems: string[] = [];
  const description = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const { name, audiencePath, schemas } = description;
  if (!isText(name)) problems.push('it has no name');
  const scopes = (description['scopes'] ?? {}) as Record<string, unknown>;
  // RFC 6749's characters for a scope.
  const isScope = (scope: unknown): boolean => typeof scope === 'string' && /^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope);
  const three = [scopes['read'], scopes['write'], scopes['admin']];
  if (!three.every(isScope) || new Set(three).size !== 3) problems.push('it has no read, write and admin scope with three different names');
  if (audiencePath !== '/mcp') problems.push("its audiencePath isn't /mcp");
  if (!Array.isArray(description['surfaces'])) problems.push('it has no surfaces');

  const roles = Array.isArray(description['roles']) ? (description['roles'] as { name?: unknown }[]).map((role) => role?.name) : undefined;
  if (roles === undefined) problems.push('it has no roles');
  else {
    if (!roles.includes('CHAT')) problems.push("the service doesn't declare the role CHAT");
    // The membership Action would refuse every sign-in over any of these.
    if (roles.length > 64) problems.push('it has more than 64 roles');
    if (!roles.every((role) => typeof role === 'string' && /^[A-Za-z][0-9A-Za-z_]{0,63}$/.test(role))) problems.push("a role's name isn't 1 to 64 letters, digits or _ with a letter first");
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
      if (schema === RUNTIME_SCHEMA || schema === HISTORY_SCHEMA) problems.push(`it names the schema ${schema}, which is the runtime's own`);
      if (schema.startsWith('pg_') || schema === 'information_schema') problems.push(`it names Postgres's own schema ${schema}`);
    }
  }

  if (description['runtimeSchema'] !== RUNTIME_SCHEMA) problems.push(`its runtimeSchema isn't ${RUNTIME_SCHEMA}`);
  const connections = description['maxDatabaseConnections'];
  if (!Number.isInteger(connections) || (connections as number) < 1) problems.push("its maxDatabaseConnections isn't a whole number of at least 1");
  const sharedTables = description['sharedTables'];
  const isRoles = (list: unknown): boolean => Array.isArray(list) && list.every((role) => roles?.includes(role) === true);
  if (!Array.isArray(sharedTables)) problems.push('it has no sharedTables');
  else {
    for (const table of sharedTables as Record<string, unknown>[]) {
      if (!isText(table?.['name'])) problems.push('a shared table has no name');
      else if (!(table['insert'] === 'everyone' || isRoles(table['insert'])) || !isRoles(table['update']) || !isRoles(table['delete'])) {
        problems.push(`the shared table ${table['name']} doesn't say which of the service's roles may change it`);
      }
    }
    if (new Set(sharedTables.map((table) => table?.name)).size !== sharedTables.length) problems.push('it names a shared table twice');
  }

  // A host from before there were skills says nothing of them.
  const skills: unknown = description['skills'] ?? [];
  if (!Array.isArray(skills) || !skills.every((name) => typeof name === 'string' && SKILL_PACKAGE.test(name))) problems.push("its skills aren't a list of the names of npm packages");
  else if (new Set(skills).size !== skills.length) problems.push('it names a skill twice');

  const needed: readonly GivenSetting[] = [
    ...NEEDED_SETTINGS, ...(adminUi ? [ADMIN_SETTING] as const : []), ...(setsFixedCallers ? [CALLERS_SETTING] as const : []),
  ];
  const variables: Partial<Record<GivenSetting, string>> = {};
  if (!Array.isArray(description['settings'])) problems.push('it has no settings');
  else {
    for (const entry of description['settings'] as Record<string, unknown>[]) {
      const setting = entry?.['setting'];
      // Taken note of without a key to give too, since the revision that serves may still have one.
      if (needed.includes(setting as GivenSetting) || (setting === CALLERS_SETTING && entry['required'] !== true)) {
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
    skills: skills as string[],
    scopes: { read: scopes['read'] as string, write: scopes['write'] as string, admin: scopes['admin'] as string },
    schemas: schemas as string[],
    sharedTables: sharedTables as SharedTable[],
    maxDatabaseConnections: connections as number,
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
export async function describeService(folder: string, environment: NodeJS.ProcessEnv, options: DescribeOptions): Promise<ServiceDescription> {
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
  return { ...checkDescription(answer.description, options), packageName };
}

/** The Cloud Run service's name: the config's, or else the description's if it can be one. */
export function serviceName(config: Config, description: ServiceDescription): string {
  if (config.service.name !== undefined) return config.service.name;
  const problem = serviceNameProblem(description.name);
  if (problem !== undefined) throw badInput(`The service's own name, ${description.name}, ${problem}. Give another as service.name.`);
  return description.name;
}
