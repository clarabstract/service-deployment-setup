import { type Api, VendorError } from '../http.ts';
import type { DatabaseTarget } from '../database/connection.ts';

export interface NeonProject {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string | undefined;
}

export interface NeonEndpoint {
  readonly id: string;
  readonly directHost: string;
  readonly pooledHost: string;
}

/** The one branch, database, owning role and endpoint of a service's project. */
export interface NeonDatabase {
  readonly projectId: string;
  readonly branchId: string;
  readonly database: string;
  readonly ownerRole: string;
  readonly endpoint: NeonEndpoint;
}

const HOST = /^[a-z0-9.-]+$/;

export class Neon {
  readonly #api: Api;
  readonly #sleep: (ms: number) => Promise<void>;
  constructor(api: Api, sleep: (ms: number) => Promise<void>) {
    this.#api = api;
    this.#sleep = sleep;
  }

  /** The organisation's plan, as Neon names it. */
  async plan(organization: string): Promise<string> {
    const found = await this.#api.get(`/organizations/${encodeURIComponent(organization)}`);
    return String(found['plan'] ?? '');
  }

  async projectsNamed(organization: string, name: string): Promise<NeonProject[]> {
    const found: NeonProject[] = [];
    let cursor: string | undefined;
    for (;;) {
      const query = new URLSearchParams({ org_id: organization, search: name, limit: '100', ...(cursor === undefined ? {} : { cursor }) });
      const page = await this.#api.get(`/projects?${query}`);
      const projects = (page['projects'] ?? []) as { id: string; name: string; created_at?: string }[];
      for (const project of projects) {
        if (project.name === name) found.push({ id: project.id, name: project.name, createdAt: project.created_at });
      }
      const next = page['pagination']?.cursor as string | undefined;
      if (projects.length < 100 || !next || next === cursor) return found;
      cursor = next;
    }
  }

  async projectExists(projectId: string): Promise<boolean> {
    return (await this.#api.find(`/projects/${encodeURIComponent(projectId)}`)) !== undefined;
  }

  /** What the project stores, in bytes, or undefined when Neon doesn't say. */
  async storedBytes(projectId: string): Promise<number | undefined> {
    try {
      const size: unknown = (await this.#api.get(`/projects/${encodeURIComponent(projectId)}`))['project']?.synthetic_storage_size;
      return typeof size === 'number' && size >= 0 ? size : undefined;
    } catch (error) {
      if (error instanceof VendorError) return undefined;
      throw error;
    }
  }

  /** Finds the database, its owner and its endpoint on the default branch. */
  async database(projectId: string, name: string): Promise<NeonDatabase> {
    const project = `/projects/${encodeURIComponent(projectId)}`;
    const branches = (await this.#api.get(`${project}/branches`))['branches'] as { id: string; default?: boolean; primary?: boolean }[];
    const branch = branches.find((b) => b.default === true) ?? branches.find((b) => b.primary === true);
    if (branch === undefined) throw new Error("Neon's project has no default branch.");
    const databases = (await this.#api.get(`${project}/branches/${branch.id}/databases`))['databases'] as { name: string; owner_name: string }[];
    const database = databases.find((d) => d.name === name);
    if (database === undefined) throw new Error(`Neon's project has no database ${name}.`);
    const endpoints = ((await this.#api.get(`${project}/endpoints`))['endpoints'] as any[]).filter(
      (e) => e.branch_id === branch.id && e.type === 'read_write',
    );
    if (endpoints.length !== 1) throw new Error("Neon's project doesn't have exactly one read-write endpoint.");
    const endpoint = endpoints[0];
    const directHost = String(endpoint.hosts?.read_write_host ?? endpoint.host);
    const pooledHost = String(endpoint.hosts?.read_write_pooled_host ?? directHost.replace(/^([^.]+)/, '$1-pooler'));
    if (!HOST.test(directHost) || !HOST.test(pooledHost)) throw new Error("Neon's endpoint has no usable host name.");
    return {
      projectId, branchId: branch.id, database: name, ownerRole: database.owner_name,
      endpoint: { id: String(endpoint.id), directHost, pooledHost },
    };
  }

  /** The password of the role that owns the tables. For this run only. */
  async ownerPassword(database: NeonDatabase): Promise<string> {
    const found = await this.#api.get(
      `/projects/${encodeURIComponent(database.projectId)}/branches/${database.branchId}/roles/${encodeURIComponent(database.ownerRole)}/reveal_password`,
    );
    if (typeof found['password'] !== 'string' || found['password'] === '') throw new Error("Neon gave no password for the tables' owner.");
    return found['password'];
  }

  /** Restarts the endpoint, which ends every session, and waits until it is done. */
  async restart(database: NeonDatabase): Promise<void> {
    const project = `/projects/${encodeURIComponent(database.projectId)}`;
    const answer = await this.#api.request('POST', `${project}/endpoints/${encodeURIComponent(database.endpoint.id)}/restart`);
    for (const operation of (answer['operations'] ?? []) as { id: string }[]) {
      for (let i = 0; ; i++) {
        const { operation: now } = await this.#api.get(`${project}/operations/${encodeURIComponent(operation.id)}`);
        if (now.status === 'finished' || now.status === 'skipped') break;
        if (['failed', 'error', 'cancelled'].includes(now.status) || i > 120) {
          throw new VendorError('Neon, restarting the endpoint', 0, String(now.status), '');
        }
        await this.#sleep(1000);
      }
    }
  }
}

export const ownerTarget = (database: NeonDatabase, password: string): DatabaseTarget => ({
  host: database.endpoint.directHost, port: 5432, database: database.database, user: database.ownerRole, password,
});

/** Neon's name for the plan that costs nothing. Its documentation gives no list, so versions of it are taken too. */
export const isFreePlan = (plan: string): boolean => /^free(?:_v\d+)?$/.test(plan);
