import { type Api, VendorError } from '../http.ts';

export type Ingress = 'INGRESS_TRAFFIC_ALL' | 'INGRESS_TRAFFIC_INTERNAL_ONLY';
export const OPEN: Ingress = 'INGRESS_TRAFFIC_ALL';
export const CLOSED: Ingress = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

/** Cloud Run, as the Billing Catalog names it. */
const CLOUD_RUN = 'services/152E-C115-5142';

export const NEEDED_APIS = [
  'serviceusage.googleapis.com',
  'cloudresourcemanager.googleapis.com',
  'iam.googleapis.com',
  'secretmanager.googleapis.com',
  'run.googleapis.com',
  'logging.googleapis.com',
  'cloudbilling.googleapis.com',
  'billingbudgets.googleapis.com',
  'artifactregistry.googleapis.com',
] as const;

export interface CloudRunService {
  readonly ingress: string;
  readonly latestReadyRevision: string | undefined;
  readonly latestCreatedRevision: string | undefined;
  readonly settled: boolean;
  readonly failure: string | undefined;
  readonly createdAt: string | undefined;
}

/** One stored image, which Artifact Registry calls a version of a package. */
export interface ImageVersion {
  readonly image: string;
  readonly digest: string;
  readonly tags: readonly string[];
}

/** What a running revision was given, and whether it still gets requests. */
export interface Revision {
  readonly name: string;
  readonly image: string | undefined;
  readonly serviceAccount: string | undefined;
  readonly labels: Readonly<Record<string, string>>;
  /** The plain settings, by variable. */
  readonly settings: Readonly<Record<string, string>>;
  /** The names of the secrets it reads. */
  readonly secrets: readonly string[];
}

export interface SecretVersion {
  readonly secret: string;
  readonly version: string;
}

export interface DomainMapping {
  readonly service: string;
  readonly records: readonly { readonly type: string; readonly name: string; readonly value: string }[];
}

export interface SpendCap {
  readonly name: string;
  readonly amount: number;
  readonly currency: string;
  /** Lifted by the owner until next month. */
  readonly lifted: boolean;
}

export interface GoogleApis {
  readonly run: Api;
  readonly secretManager: Api;
  readonly iam: Api;
  readonly resourceManager: Api;
  readonly serviceUsage: Api;
  readonly billing: Api;
  readonly budgets: Api;
  readonly artifactRegistry: Api;
  readonly logging: Api;
}

export const GOOGLE_BASES: Readonly<Record<keyof GoogleApis, string>> = {
  run: 'https://run.googleapis.com',
  secretManager: 'https://secretmanager.googleapis.com/v1',
  iam: 'https://iam.googleapis.com/v1',
  resourceManager: 'https://cloudresourcemanager.googleapis.com/v3',
  serviceUsage: 'https://serviceusage.googleapis.com/v1',
  billing: 'https://cloudbilling.googleapis.com/v1',
  budgets: 'https://billingbudgets.googleapis.com/v1',
  artifactRegistry: 'https://artifactregistry.googleapis.com/v1',
  logging: 'https://logging.googleapis.com/v2',
};

const last = (name: string): string => name.slice(name.lastIndexOf('/') + 1);

const apiIsOff = (error: unknown): boolean => error instanceof VendorError && error.code === 'SERVICE_DISABLED';

const amountOf = (money: { units?: string; nanos?: number } | undefined): number => Number(money?.units ?? 0) + (money?.nanos ?? 0) / 1e9;

export class GoogleCloud {
  readonly #apis: GoogleApis;
  readonly #project: string;
  readonly #sleep: (ms: number) => Promise<void>;
  constructor(apis: GoogleApis, project: string, sleep: (ms: number) => Promise<void>) {
    this.#apis = apis;
    this.#project = project;
    this.#sleep = sleep;
  }

  async #pages<T>(api: Api, path: string, key: string): Promise<T[]> {
    const found: T[] = [];
    let token = '';
    do {
      const joint = path.includes('?') ? '&' : '?';
      const page = await api.get(`${path}${token === '' ? '' : `${joint}pageToken=${encodeURIComponent(token)}`}`);
      found.push(...((page[key] ?? []) as T[]));
      token = String(page['nextPageToken'] ?? '');
    } while (token !== '');
    return found;
  }

  /** What `read` gives, or `otherwise` when the project hasn't turned that API on, so that nothing can be there. */
  async #ifOn<T>(otherwise: T, read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (apiIsOff(error)) return otherwise;
      throw error;
    }
  }

  /** The project's number. Service Usage gives it even while every other API is off. */
  async projectNumber(): Promise<string> {
    const found = await this.#apis.serviceUsage.get(`/projects/${this.#project}/services/run.googleapis.com`);
    const number = /^projects\/(\d+)$/.exec(String(found['parent']))?.[1] ?? /^projects\/(\d+)\//.exec(String(found['name']))?.[1];
    if (number === undefined) throw new Error("Google didn't give the project's number.");
    return number;
  }

  #servicePath(region: string, name: string): string {
    return `/v2/projects/${this.#project}/locations/${region}/services/${name}`;
  }

  async service(region: string, name: string): Promise<CloudRunService | undefined> {
    const found = await this.#ifOn(undefined, () => this.#apis.run.find(this.#servicePath(region, name)));
    if (found === undefined) return undefined;
    const terminal = found['terminalCondition'] as { state?: string; message?: string; reason?: string; revisionReason?: string } | undefined;
    const failed = terminal?.state === 'CONDITION_FAILED';
    return {
      ingress: String(found['ingress']),
      latestReadyRevision: found['latestReadyRevision'] === undefined ? undefined : last(String(found['latestReadyRevision'])),
      latestCreatedRevision: found['latestCreatedRevision'] === undefined ? undefined : last(String(found['latestCreatedRevision'])),
      settled: found['reconciling'] !== true,
      failure: failed ? (terminal?.revisionReason ?? terminal?.reason ?? 'unknown reason') : undefined,
      createdAt: found['createTime'] as string | undefined,
    };
  }

  /** Lets the internet reach the service, or stops it. Returns once Google says it's done. */
  async setIngress(region: string, name: string, ingress: Ingress): Promise<void> {
    const started = await this.#apis.run.request('PATCH', `${this.#servicePath(region, name)}?updateMask=ingress`, { ingress });
    let operation = started;
    for (let i = 0; operation['done'] !== true; i++) {
      if (i > 150) throw new VendorError("Google Cloud, changing the service's ingress", 0, '', 'it took too long');
      await this.#sleep(2000);
      operation = await this.#apis.run.get(`/v2/${String(started['name'])}`);
    }
    if (operation['error'] !== undefined) {
      throw new VendorError("Google Cloud, changing the service's ingress", 0, String(operation['error'].code ?? ''), '');
    }
    if ((await this.service(region, name))?.ingress !== ingress) {
      throw new VendorError("Google Cloud, changing the service's ingress", 0, '', "the service doesn't show the change");
    }
  }

  /** Whether a revision's own log names the idempotency table, which is how its startup check refuses one. */
  async revisionBlamesRuntimeTables(revision: string): Promise<boolean> {
    try {
      const found = await this.#apis.logging.request('POST', '/entries:list', {
        resourceNames: [`projects/${this.#project}`],
        filter: `resource.type="cloud_run_revision" AND resource.labels.revision_name="${revision}"`,
        orderBy: 'timestamp desc',
        pageSize: 100,
      });
      return /key_table_unusable|idempotency_key|operation_run|record_history/.test(JSON.stringify(found['entries'] ?? []));
    } catch {
      return false;
    }
  }

  async domainMapping(region: string, domain: string): Promise<DomainMapping | undefined> {
    const path = `/v1/projects/${this.#project}/locations/${region}/domainmappings/${domain}`;
    const found = await this.#ifOn<Record<string, any> | undefined>(undefined, () => this.#apis.run.find(path));
    if (found === undefined) return undefined;
    const records = (found['status']?.resourceRecords ?? []) as { type?: string; name?: string; rrdata?: string }[];
    return {
      service: String(found['spec']?.routeName),
      records: records.map((r) => ({ type: String(r.type), name: r.name ?? '', value: String(r.rrdata) })),
    };
  }

  /** The domains mapped to the service in one region. */
  async domainsOf(region: string, service: string): Promise<string[]> {
    const path = `/v1/projects/${this.#project}/locations/${region}/domainmappings`;
    const found = await this.#ifOn<Record<string, any>>({}, () => this.#apis.run.get(path));
    return ((found['items'] ?? []) as { metadata?: { name?: string }; spec?: { routeName?: string } }[])
      .filter((mapping) => mapping.spec?.routeName === service)
      .map((mapping) => String(mapping.metadata?.name));
  }

  /** Maps the domain to the service. With `takeOver`, also while it is mapped to one in another region. */
  async mapDomain(region: string, service: string, domain: string, takeOver: boolean): Promise<void> {
    await this.#apis.run.request('POST', `/v1/projects/${this.#project}/locations/${region}/domainmappings`, {
      apiVersion: 'domains.cloudrun.com/v1',
      kind: 'DomainMapping',
      metadata: { name: domain, namespace: this.#project },
      spec: { routeName: service, certificateMode: 'AUTOMATIC', forceOverride: takeOver },
    });
  }

  async unmapDomain(region: string, domain: string): Promise<void> {
    await this.#apis.run.request('DELETE', `/v1/projects/${this.#project}/locations/${region}/domainmappings/${domain}`);
  }

  /** The names of every secret in the project, with their versions that aren't destroyed. */
  async activeSecretVersions(): Promise<Map<string, SecretVersion[]>> {
    return this.#ifOn(new Map<string, SecretVersion[]>(), async () => {
      const secrets = await this.#pages<{ name: string }>(this.#apis.secretManager, `/projects/${this.#project}/secrets?pageSize=100`, 'secrets');
      const found = new Map<string, SecretVersion[]>();
      for (const { name } of secrets) {
        const secret = last(name);
        found.set(secret, await this.secretVersions(secret));
      }
      return found;
    });
  }

  async secretVersions(secret: string): Promise<SecretVersion[]> {
    const versions = await this.#pages<{ name: string; state: string }>(
      this.#apis.secretManager, `/projects/${this.#project}/secrets/${secret}/versions?pageSize=100`, 'versions',
    );
    return versions.filter((v) => v.state !== 'DESTROYED').map((v) => ({ secret, version: last(v.name) }));
  }

  async secretCreatedAt(secret: string): Promise<string | undefined> {
    return (await this.#apis.secretManager.find(`/projects/${this.#project}/secrets/${secret}`))?.['createTime'] as string | undefined;
  }

  /** A credential's text, for this run's memory only. Undefined when that version can't be read as enabled. */
  async readSecret(version: SecretVersion): Promise<string | undefined> {
    const path = `/projects/${this.#project}/secrets/${version.secret}/versions/${version.version}:access`;
    try {
      const found = await this.#apis.secretManager.get(path);
      return Buffer.from(String(found['payload']?.data ?? ''), 'base64').toString('utf8');
    } catch (error) {
      if (error instanceof VendorError && (error.status === 404 || error.code === 'FAILED_PRECONDITION')) return undefined;
      throw error;
    }
  }

  /** Destroys what the secret holds, then adds `value`, so that it never has two active versions. */
  async replaceSecret(secret: string, value: string): Promise<SecretVersion> {
    await this.destroySecretVersions(secret);
    const added = await this.#apis.secretManager.request('POST', `/projects/${this.#project}/secrets/${secret}:addVersion`, {
      payload: { data: Buffer.from(value).toString('base64') },
    });
    return { secret, version: last(String(added['name'])) };
  }

  /** Deletes a secret with all it holds. One that is gone already is fine. */
  async deleteSecret(secret: string): Promise<void> {
    try {
      await this.#apis.secretManager.request('DELETE', `/projects/${this.#project}/secrets/${secret}`);
    } catch (error) {
      if (!(error instanceof VendorError && error.status === 404)) throw error;
    }
  }

  async destroySecretVersions(secret: string): Promise<void> {
    for (const version of await this.secretVersions(secret)) await this.destroySecretVersion(version);
  }

  async destroySecretVersion({ secret, version }: SecretVersion): Promise<void> {
    await this.#apis.secretManager.request('POST', `/projects/${this.#project}/secrets/${secret}/versions/${version}:destroy`, {});
  }

  async serviceAccountExists(email: string): Promise<boolean> {
    return (await this.#ifOn(undefined, () => this.#apis.iam.find(`/projects/${this.#project}/serviceAccounts/${email}`))) !== undefined;
  }

  /** The roles an account has on the project, those given to everyone counted. */
  async projectRoles(email: string): Promise<string[]> {
    const policy = await this.#apis.resourceManager.request('POST', `/projects/${this.#project}:getIamPolicy`, {
      options: { requestedPolicyVersion: 3 },
    });
    const members = new Set([`serviceaccount:${email}`.toLowerCase(), 'allusers', 'allauthenticatedusers']);
    return ((policy['bindings'] ?? []) as { role: string; members?: string[] }[])
      .filter((binding) => (binding.members ?? []).some((member) => members.has(member.toLowerCase())))
      .map((binding) => binding.role);
  }

  /** Who has a role on a secret itself, as `<role> for <member>`. */
  async secretRoles(secret: string): Promise<string[]> {
    return rolesIn(await this.#apis.secretManager.get(`/projects/${this.#project}/secrets/${secret}:getIamPolicy?options.requestedPolicyVersion=3`));
  }

  /** Every way to act as an account that is given on the account itself: roles, and keys someone made. */
  async waysToActAs(email: string): Promise<string[]> {
    const account = `/projects/${this.#project}/serviceAccounts/${email}`;
    const [policy, keys] = await Promise.all([
      this.#apis.iam.request('POST', `${account}:getIamPolicy?options.requestedPolicyVersion=3`),
      this.#apis.iam.get(`${account}/keys?keyTypes=USER_MANAGED`),
    ]);
    return [...rolesIn(policy), ...((keys['keys'] ?? []) as { name: string }[]).map((key) => `the key ${last(key.name)}`)];
  }

  async logExclusionExists(name: string): Promise<boolean> {
    return (await this.#ifOn(undefined, () => this.#apis.logging.find(`/projects/${this.#project}/exclusions/${name}`))) !== undefined;
  }

  async revision(region: string, service: string, name: string): Promise<Revision | undefined> {
    const found = await this.#apis.run.find(`${this.#servicePath(region, service)}/revisions/${name}`);
    if (found === undefined) return undefined;
    const container = found['containers']?.[0];
    const variables = (container?.env ?? []) as { name: string; value?: string; valueSource?: { secretKeyRef?: { secret?: string } } }[];
    return {
      name, image: container?.image, serviceAccount: found['serviceAccount'], labels: found['labels'] ?? {},
      settings: Object.fromEntries(variables.filter((v) => v.valueSource === undefined).map((v) => [v.name, v.value ?? ''])),
      secrets: variables.flatMap((v) => (v.valueSource?.secretKeyRef?.secret === undefined ? [] : [last(v.valueSource.secretKeyRef.secret)])),
    };
  }

  /**
   * When a revision stopped getting requests: since when its condition
   * `Active` doesn't hold. Waits some minutes for that. Undefined when
   * Google doesn't say.
   */
  async stoppedServingAt(region: string, service: string, name: string): Promise<string | undefined> {
    for (let i = 0; i < 60; i++) {
      const found = await this.#apis.run.find(`${this.#servicePath(region, service)}/revisions/${name}`);
      const active = ((found?.['conditions'] ?? []) as { type?: string; state?: string; lastTransitionTime?: string }[]).find(({ type }) => type === 'Active');
      if (active === undefined) return undefined;
      if (active.state !== 'CONDITION_SUCCEEDED') return active.lastTransitionTime;
      await this.#sleep(5000);
    }
    return undefined;
  }

  #repositoryPath(region: string, repository: string): string {
    return `/projects/${this.#project}/locations/${region}/repositories/${repository}`;
  }

  /** When a repository was made, an empty text when Google doesn't say, or undefined when there is none. */
  async imageRepositoryCreatedAt(region: string, repository: string): Promise<string | undefined> {
    const found = await this.#ifOn(undefined, () => this.#apis.artifactRegistry.find(this.#repositoryPath(region, repository)));
    return found === undefined ? undefined : String(found['createTime'] ?? '');
  }

  /** Every image in a repository, and none when there is no such repository. */
  async imageVersions(region: string, repository: string): Promise<ImageVersion[]> {
    if ((await this.imageRepositoryCreatedAt(region, repository)) === undefined) return [];
    const path = `${this.#repositoryPath(region, repository)}/packages`;
    const packages = await this.#pages<{ name: string }>(this.#apis.artifactRegistry, `${path}?pageSize=100`, 'packages');
    const versions = await Promise.all(packages.map(async ({ name }) => {
      const image = last(name);
      const found = await this.#pages<{ name: string; relatedTags?: { name: string }[] }>(
        this.#apis.artifactRegistry, `${path}/${image}/versions?pageSize=100&view=FULL`, 'versions',
      );
      // A slash in an image's own name comes as %2F, so a name is one part of the path.
      return found.map((v) => ({ image: decodeURIComponent(image), digest: last(v.name), tags: (v.relatedTags ?? []).map((tag) => last(tag.name)) }));
    }));
    return versions.flat();
  }

  /** Waits for a change Artifact Registry works on. */
  async #registryDone(what: string, started: Record<string, any>): Promise<void> {
    let operation = started;
    for (let i = 0; operation['done'] !== true; i++) {
      if (i > 60) throw new VendorError(`Google Cloud, ${what}`, 0, '', 'it took too long');
      await this.#sleep(2000);
      operation = await this.#apis.artifactRegistry.get(`/${String(started['name'])}`);
    }
    if (operation['error'] !== undefined) throw new VendorError(`Google Cloud, ${what}`, 0, String(operation['error'].code ?? ''), '');
  }

  /** Makes the image repository if there is none, and writes its settings if they differ. Says what it did. */
  async setUpImageRepository(region: string, repository: string): Promise<'made' | 'changed' | undefined> {
    // Scanning costs money for every image.
    const settings = { vulnerabilityScanningConfig: { enablementConfig: 'DISABLED' }, description: 'Images uploaded by service-deployment-setup, for every service in the project' };
    const path = this.#repositoryPath(region, repository);
    const found = await this.#apis.artifactRegistry.find(path);
    if (found === undefined) {
      const at = `${path.slice(0, path.lastIndexOf('/'))}?repositoryId=${repository}`;
      await this.#registryDone('making the image repository', await this.#apis.artifactRegistry.request('POST', at, { format: 'DOCKER', ...settings }));
      return 'made';
    }
    if (found['format'] !== 'DOCKER') throw new VendorError('Google Cloud, the image repository', 0, '', `${repository} isn't for Docker images`);
    if (found['vulnerabilityScanningConfig']?.enablementConfig === 'DISABLED' && found['description'] === settings.description) return undefined;
    await this.#apis.artifactRegistry.request('PATCH', `${path}?updateMask=vulnerabilityScanningConfig,description`, settings);
    return 'changed';
  }

  /** Who was given a role on the image repository itself. */
  async imageRepositoryRoles(region: string, repository: string): Promise<string[]> {
    return rolesIn(await this.#apis.artifactRegistry.get(`${this.#repositoryPath(region, repository)}:getIamPolicy?options.requestedPolicyVersion=3`));
  }

  /** Deletes a repository with every image in it. */
  async deleteImageRepository(region: string, repository: string): Promise<void> {
    await this.#registryDone('deleting an old image repository', await this.#apis.artifactRegistry.request('DELETE', this.#repositoryPath(region, repository)));
  }

  async imageRepositoryBytes(region: string, repository: string): Promise<number> {
    return Number((await this.#ifOn(undefined, () => this.#apis.artifactRegistry.find(this.#repositoryPath(region, repository))))?.['sizeBytes'] ?? 0);
  }

  /** Deletes one image with its tags, and returns once Google says it's done. */
  async deleteImageVersion(region: string, repository: string, image: string, digest: string): Promise<void> {
    const path = `${this.#repositoryPath(region, repository)}/packages/${encodeURIComponent(image)}/versions/${digest}`;
    await this.#registryDone('deleting an old image', await this.#apis.artifactRegistry.request('DELETE', `${path}?force=true`));
  }

  /** What Artifact Registry holds for the project, everywhere, in bytes. */
  async storedImageBytes(): Promise<number> {
    return this.#ifOn(0, async () => {
      const locations = await this.#pages<{ locationId: string }>(this.#apis.artifactRegistry, `/projects/${this.#project}/locations?pageSize=100`, 'locations');
      const sizes = await Promise.all(
        locations.map(async ({ locationId }) => {
          const repositories = await this.#pages<{ sizeBytes?: string }>(
            this.#apis.artifactRegistry, `/projects/${this.#project}/locations/${locationId}/repositories?pageSize=100`, 'repositories',
          );
          return repositories.reduce((sum, repository) => sum + Number(repository.sizeBytes ?? 0), 0);
        }),
      );
      return sizes.reduce((sum, size) => sum + size, 0);
    });
  }

  async #billingAccount(): Promise<string> {
    const info = await this.#apis.billing.get(`/projects/${this.#project}/billingInfo`);
    if (info['billingEnabled'] !== true || !/^billingAccounts\/[A-Z0-9-]+$/.test(String(info['billingAccountName']))) {
      throw new VendorError('Google Cloud', 0, 'BILLING_DISABLED', 'the project has no billing account');
    }
    return String(info['billingAccountName']);
  }

  /** The caps on this project's Cloud Run use, or `unknown` while the APIs that tell are off. */
  async spendCaps(projectNumber: string): Promise<SpendCap[] | 'unknown'> {
    return this.#ifOn<SpendCap[] | 'unknown'>('unknown', async () => {
      const account = await this.#billingAccount();
      const budgets = await this.#pages<any>(this.#apis.budgets, `/${account}/budgets?pageSize=100&scope=${encodeURIComponent(`projects/${projectNumber}`)}`, 'budgets');
      const projects = [`projects/${projectNumber}`, `projects/${this.#project}`];
      return budgets
        .filter((b) => capState(b) !== undefined)
        .filter((b) => (b.budgetFilter?.projects ?? []).some((p: string) => projects.includes(p)))
        .filter((b) => (b.budgetFilter?.services ?? []).includes(CLOUD_RUN))
        .map((b) => ({
          name: String(b.name),
          amount: amountOf(b.amount?.specifiedAmount),
          currency: String(b.amount?.specifiedAmount?.currencyCode ?? ''),
          lifted: capState(b) === 'AWAITING_NEXT_PERIOD',
        }));
    });
  }

  /** Changes a cap's amount. Gives false when Google refuses because the cap is stopping use now. */
  async raiseSpendCap(name: string, amount: number): Promise<boolean> {
    try {
      // Google takes no change to a spend cap whose mask doesn't name its state too.
      await this.#apis.budgets.request('PATCH', `/${name}?updateMask=amount,spendCap.inputState`, {
        amount: { specifiedAmount: { units: String(amount) } }, spendCap: { inputState: 'CONFIGURED' },
      });
      return true;
    } catch (error) {
      if (error instanceof VendorError && (error.code === 'FAILED_PRECONDITION' || error.status === 409)) return false;
      throw error;
    }
  }

  async makeSpendCap(amount: number): Promise<void> {
    const units = Math.floor(amount);
    await this.#apis.budgets.request('POST', `/${await this.#billingAccount()}/budgets`, {
      displayName: `Cloud Run in ${this.#project}`.slice(0, 60),
      budgetFilter: {
        projects: [`projects/${this.#project}`],
        services: [CLOUD_RUN],
        creditTypesTreatment: 'EXCLUDE_ALL_CREDITS',
        calendarPeriod: 'MONTH',
      },
      amount: { specifiedAmount: { units: String(units), nanos: Math.round((amount - units) * 1e9) } },
      thresholdRules: [{ thresholdPercent: 0.5 }, { thresholdPercent: 0.8 }, { thresholdPercent: 1.0 }],
      notificationsRule: { enableProjectLevelRecipients: true },
      spendCap: { inputState: 'CONFIGURED' },
    });
  }
}

const CAP_STATES = ['CONFIGURED', 'ENFORCED', 'AWAITING_NEXT_PERIOD'];
/** A budget's cap as it stands, or undefined when it has none that counts. */
const capState = (budget: any): string | undefined =>
  [budget.spendCap?.outputState, budget.spendCap?.inputState].find((state) => CAP_STATES.includes(state));

const rolesIn = (policy: any): string[] =>
  ((policy['bindings'] ?? []) as { role: string; members?: string[] }[]).flatMap(({ role, members }) => (members ?? []).map((member) => `${role} for ${member}`));
