// One Google Cloud project in memory, by the REST calls the setup makes.
import { FakeRegistry } from './fake-registry.ts';

type Row = Record<string, any>;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
const missing = (): Response => json(404, { error: { status: 'NOT_FOUND', message: 'not found' } });

export interface FakeRevision {
  image: string;
  settings: Record<string, string>;
  secretSettings: Record<string, { secret: string; version: string }>;
  account: string;
  labels: Record<string, string>;
}
export interface FakeService {
  region: string;
  name: string;
  ingress: string;
  config: string;
  settings: Record<string, string>;
  secretSettings: Record<string, { secret: string; version: string }>;
  image: string;
  marker: string;
  /** Each revision, by its number less one. */
  revisions: FakeRevision[];
  created: number;
  ready: number;
}

export class FakeGoogle {
  readonly registry = new FakeRegistry('ya29.google-token-0123456789');
  readonly project = 'my-project';
  readonly number = '123456789012';
  token = 'ya29.google-token-0123456789';
  enabled = new Set(['serviceusage.googleapis.com']);
  services: FakeService[] = [];
  secrets = new Map<string, { version: number; value: string; state: string }[]>();
  accounts = new Set<string>();
  exclusions = new Set<string>();
  budgets: Row[] = [];
  bindings: Row[] = [{ role: 'roles/owner', members: ['user:owner@example.com'] }];
  mappings: { region: string; domain: string; service: string }[] = [];
  /** What other repositories in the project hold. */
  imageBytes = 0;
  logs: Row[] = [];
  /** Every change of ingress, in order. */
  readonly ingressChanges: string[] = [];
  /** Roles on one secret or account, by its name. */
  roles = new Map<string, Row[]>();
  accountKeys: string[] = [];
  faults = { ingressFails: false, ingressAnswerIsLost: false, hidesWhenStopped: false, capIsTripped: false, revisionRunsAs: '' };
  /** Every deletion of a secret or a repository, in order. */
  readonly deleted: string[] = [];

  service(region = 'us-west1', name = 'wish-service'): FakeService | undefined {
    return this.services.find((s) => s.region === region && s.name === name);
  }

  async fetch(url: URL, method: string, headers: Headers, body: Row): Promise<Response> {
    if (headers.get('authorization') !== `Bearer ${this.token}`) return json(401, { error: { status: 'UNAUTHENTICATED' } });
    const path = url.pathname;
    const api = url.host;
    if (api === 'serviceusage.googleapis.com') {
      return json(200, { name: `projects/${this.number}/services/run.googleapis.com`, parent: `projects/${this.number}`, state: 'DISABLED' });
    }
    if (!this.enabled.has(api)) {
      return json(403, { error: { status: 'PERMISSION_DENIED', message: 'off', details: [{ reason: 'SERVICE_DISABLED' }] } });
    }
    let m: RegExpExecArray | null;
    switch (api) {
      case 'run.googleapis.com': {
        if ((m = /^\/v2\/projects\/[^/]+\/locations\/([^/]+)\/services\/([^/]+)$/.exec(path))) {
          const service = this.service(m[1], m[2]);
          if (service === undefined) return missing();
          if (method === 'PATCH') {
            if (this.faults.ingressFails) return json(500, { error: { status: 'INTERNAL' } });
            service.ingress = body['ingress'];
            this.ingressChanges.push(`${service.region} ${service.ingress}`);
            if (this.faults.ingressAnswerIsLost) {
              this.faults.ingressAnswerIsLost = false;
              return json(500, { error: { status: 'INTERNAL' } });
            }
            return json(200, { name: 'operations/1', done: true });
          }
          const failed = service.created !== service.ready;
          return json(200, {
            ingress: service.ingress, createTime: '2026-01-02T03:04:05Z', latestCreatedRevision: `x/revisions/r-${service.created}`,
            ...(service.ready === 0 ? {} : { latestReadyRevision: `x/revisions/r-${service.ready}` }),
            terminalCondition: { state: failed ? 'CONDITION_FAILED' : 'CONDITION_SUCCEEDED', message: '' },
          });
        }
        if ((m = /^\/v2\/projects\/[^/]+\/locations\/([^/]+)\/services\/([^/]+)\/revisions\/r-(\d+)$/.exec(path))) {
          const service = this.service(m[1], m[2]);
          const revision = service?.revisions[Number(m[3]) - 1];
          if (revision === undefined) return missing();
          const isActive = Number(m[3]) === service!.ready;
          return json(200, {
            serviceAccount: this.faults.revisionRunsAs || revision.account, labels: revision.labels,
            conditions: this.faults.hidesWhenStopped ? [] : [{ type: 'Active', state: isActive ? 'CONDITION_SUCCEEDED' : 'CONDITION_FAILED', lastTransitionTime: '2026-12-27T10:11:12Z' }],
            containers: [{
              image: revision.image,
              env: [
                ...Object.entries(revision.settings).map(([name, value]) => ({ name, value })),
                ...Object.entries(revision.secretSettings).map(([name, { secret, version }]) => ({ name, valueSource: { secretKeyRef: { secret, version } } })),
              ],
            }],
          });
        }
        if ((m = /^\/v1\/projects\/[^/]+\/locations\/([^/]+)\/domainmappings(?:\/([^/]+))?$/.exec(path))) {
          const [, region, domain] = m;
          if (method === 'POST') {
            this.mappings.push({ region: region!, domain: body['metadata'].name, service: body['spec'].routeName });
            return json(200, {});
          }
          const shown = (x: { domain: string; service: string }): Row => ({
            metadata: { name: x.domain }, spec: { routeName: x.service }, status: { resourceRecords: [{ type: 'CNAME', name: 'svc', rrdata: 'ghs.googlehosted.com.' }] },
          });
          if (domain === undefined) return json(200, { items: this.mappings.filter((x) => x.region === region).map(shown) });
          const found = this.mappings.find((x) => x.region === region && x.domain === domain);
          if (found === undefined) return missing();
          if (method === 'DELETE') this.mappings = this.mappings.filter((x) => x !== found);
          return json(200, shown(found));
        }
        return missing();
      }
      case 'secretmanager.googleapis.com': {
        const rest = path.replace(/^\/v1\/projects\/[^/]+\/secrets/, '');
        if (rest === '') return json(200, { secrets: [...this.secrets.keys()].map((s) => ({ name: `projects/${this.number}/secrets/${s}` })) });
        if (rest.endsWith(':getIamPolicy')) return json(200, { bindings: this.roles.get(rest.slice(1, -':getIamPolicy'.length)) });
        m = /^\/([^/:]+)(?:(:addVersion)|\/versions(?:\/(\d+):(access|destroy))?)?$/.exec(rest);
        const versions = this.secrets.get(m?.[1] ?? '');
        if (m === null || versions === undefined) return missing();
        if (method === 'DELETE') {
          this.secrets.delete(m[1]!);
          this.deleted.push(m[1]!);
          return json(200, {});
        }
        if (m[2] !== undefined) {
          versions.push({ version: versions.length + 1, value: Buffer.from(body['payload'].data, 'base64').toString(), state: 'ENABLED' });
          return json(200, { name: `projects/1/secrets/${m[1]}/versions/${versions.length}` });
        }
        if (m[3] !== undefined) {
          const version = versions[Number(m[3]) - 1]!;
          if (m[4] === 'destroy') Object.assign(version, { state: 'DESTROYED', value: '' });
          else if (version.state !== 'ENABLED') return json(400, { error: { status: 'FAILED_PRECONDITION' } });
          return json(200, { payload: { data: Buffer.from(version.value).toString('base64') } });
        }
        if (rest.endsWith('/versions')) return json(200, { versions: versions.map((v) => ({ name: `a/b/${v.version}`, state: v.state })) });
        return json(200, { createTime: '2026-01-02T03:04:05Z' });
      }
      case 'iam.googleapis.com':
        if (path.endsWith(':getIamPolicy')) return json(200, { bindings: this.roles.get(path.slice(path.lastIndexOf('/') + 1, -':getIamPolicy'.length)) });
        if (path.endsWith('/keys')) return json(200, { keys: this.accountKeys.map((key) => ({ name: `a/keys/${key}` })) });
        return this.accounts.has(path.slice(path.lastIndexOf('/') + 1)) ? json(200, {}) : missing();
      case 'logging.googleapis.com':
        if (path === '/v2/entries:list') return json(200, { entries: this.logs });
        return this.exclusions.has(path.slice(path.lastIndexOf('/') + 1)) ? json(200, {}) : missing();
      case 'cloudresourcemanager.googleapis.com':
        return json(200, { bindings: this.bindings });
      case 'cloudbilling.googleapis.com':
        return json(200, { billingEnabled: true, billingAccountName: 'billingAccounts/ABC-123' });
      case 'billingbudgets.googleapis.com':
        if (method === 'PATCH') {
          // https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets
          if (!/(^|,)spendCap(\.inputState)?(,|$)/.test(url.searchParams.get('updateMask') ?? '') || body['spendCap']?.inputState !== 'CONFIGURED') {
            return json(400, { error: { status: 'INVALID_ARGUMENT', message: "Updating a spend cap budget requires 'spend_cap' or 'spend_cap.input_state' in the update mask." } });
          }
          if (this.faults.capIsTripped) return json(400, { error: { status: 'FAILED_PRECONDITION' } });
          const budget = this.budgets.find((b) => path === `/v1/${b['name']}`)!;
          Object.assign(budget['amount'].specifiedAmount, body['amount'].specifiedAmount);
          budget['spendCap'] = { inputState: 'CONFIGURED', outputState: 'CONFIGURED' };
          return json(200, budget);
        }
        if (method === 'POST') {
          const project = { ...body['budgetFilter'], projects: [`projects/${this.number}`] };
          const amount = { specifiedAmount: { currencyCode: 'CAD', ...body['amount'].specifiedAmount } };
          this.budgets.push({ ...body, name: `b/${this.budgets.length}`, budgetFilter: project, amount, spendCap: { ...body['spendCap'], outputState: 'CONFIGURED' } });
        }
        return json(200, { budgets: this.budgets });
      case 'artifactregistry.googleapis.com':
        if (path.endsWith('/locations')) return json(200, { locations: [{ locationId: 'us' }] });
        m = /\/locations\/([^/]+)\/repositories(?:\/(.+))?$/.exec(path)!;
        if (method === 'POST') return this.registry.make(`${m[1]}/${url.searchParams.get('repositoryId')}`, body);
        if (m[2] !== undefined) {
          if (method === 'DELETE' && !m[2].includes('/')) this.deleted.push(`${m[1]}/${m[2]}`);
          return this.registry.api(method, m[1]!, m[2], url.searchParams.get('view'), body);
        }
        return json(200, {
          repositories: [{ sizeBytes: String(this.imageBytes) }, ...[...this.registry.repositories.keys()].map((key) => ({ sizeBytes: this.registry.settings.get(key)?.['sizeBytes'] ?? String(this.registry.bytes(key)) }))],
        });
    }
    return missing();
  }
}
