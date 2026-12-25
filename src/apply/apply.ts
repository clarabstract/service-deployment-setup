import { workOutAddress, type Address } from '../address.ts';
import { adminApp, adminPage, appProblems, ownerApp, scriptApp } from '../auth0/apps.ts';
import { GOOGLE_SIGN_IN, googleOptions, placeApps, readConnections } from '../auth0/connections.ts';
import { readAuth0Back } from '../auth0/read-back.ts';
import { LARGEST_CLAIMS, STUB_RUNTIME, ownerClaimsSize, readStub, type Stub } from '../auth0/stub.ts';
import { NEON_REGION, REGIONS, httpRedirectUrls, ownerAuth0UserId, readConfig, type Config, type Region } from '../config.ts';
import { readMigrationFiles, type MigrationFile } from '../database/migration-files.ts';
import { KEY_TABLE } from '../database/login-rights.ts';
import { parseImage, type Image } from '../image.ts';
import { InfrastructureError, type ImportTarget, type Infrastructure, type RootName } from '../infrastructure/infrastructure.ts';
import { readSavedState } from '../infrastructure/saved-state.ts';
import { DATABASE, OWNER_ROLE, namesFor, type Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Secrets } from '../secrets.ts';
import { describeService, serviceName, type ServiceDescription } from '../service-code/describe.ts';
import { ServiceTokenCheck, tokenCheckValues } from '../service-code/token-check.ts';
import { findNeededPackages } from '../service-image/needed-packages.ts';
import { checkStateDir, packService, type ServiceImage } from '../service-image/pack-service.ts';
import { EXIT, SetupError, badInput, checkFailed, refused, type ExitCode } from '../setup-error.ts';
import { StateDir } from '../state-dir.ts';
import type { Auth0Management, Auth0SignIn } from '../vendors/auth0.ts';
import { CLOSED, NEEDED_APIS, type GoogleCloud, type SecretVersion } from '../vendors/google.ts';
import type { Neon } from '../vendors/neon.ts';
import type { World } from '../world.ts';
import { DatabaseStep, newestSecret } from './database-step.ts';
import { signInSubject, type LastApply } from './last-apply.ts';
import { ADMIN_APP, IMAGES, cloudRunState, identityOf, look, spendCapProblem, type Look } from './look.ts';
import { OutsideCheck, type ScriptCredential } from './outside-check.ts';
import { newClientSecret } from './passwords.ts';
import { PublicAccess } from './public-access.ts';
import { ServiceImages } from './service-images.ts';
import { auth0Management, auth0SignIn, googleCloud, neonApi, readCredentials, signInAppSetting, trustedIssuersSetting, withCredential } from './vendors.ts';
import { redirectUrls, scriptScopes } from './wanted.ts';
import { WayIn } from './way-in.ts';

export interface ApplyOptions {
  readonly config: string;
  readonly image: string | undefined;
  readonly newApi: boolean;
  readonly adopt: boolean;
  readonly remake: ReadonlySet<'database' | 'script'>;
  /** The addresses of the named clients whose description of today the owner takes. */
  readonly acceptClients: ReadonlySet<string>;
}

const STOPPED = 'Stopped. What was made stays, and the next apply carries on from there.';
const DOMAIN_WAIT_MS = 15 * 60_000;
const SERVICE = 'google_cloud_run_v2_service.service';

export async function apply(options: ApplyOptions, world: World, report: Report, secrets: Secrets): Promise<ExitCode> {
  // Step 1. Everything that is wrong with what the owner gave ends the run here.
  if (options.adopt && options.newApi) throw badInput("--adopt can't be given with --new-api.");
  const config = readConfig(options.config);
  for (const client of options.acceptClients) {
    if (!config.service.namedClients.includes(client)) throw badInput(`--accept-client ${client}: service.named-clients doesn't name it.`);
  }
  const given = options.image === undefined ? undefined : parseImage(options.image, config.google);
  const credentials = readCredentials(world.environment, secrets);
  const state = new StateDir(config.stateDir);
  const tofu = (auth0Token: string): Infrastructure =>
    world.infrastructure({
      environment: world.environment,
      secrets,
      progress: (text) => report.doing(text),
      credentials: {
        auth0: { AUTH0_DOMAIN: config.auth0.domain, AUTH0_API_TOKEN: auth0Token },
        neon: { NEON_API_KEY: credentials.neonKey },
        google: { GOOGLE_OAUTH_ACCESS_TOKEN: credentials.googleToken },
        'cloud-run': { GOOGLE_OAUTH_ACCESS_TOKEN: credentials.googleToken },
      },
    });
  await tofu('').check();
  const [description, files] = await Promise.all([
    describeService(config.service.folder, world.environment), readMigrationFiles(config.service.folder),
  ]);
  const name = serviceName(config, description);
  const needed = findNeededPackages(config.service.folder);
  checkStateDir(config.stateDir, needed);
  if (given === undefined) report.doing("Putting the service's image together.");
  const packed = given === undefined ? await packService(needed, options.config, world.baseImage()) : undefined;

  // Step 2.
  const google = googleCloud(world, secrets, config.google.project, credentials.googleToken);
  const projectNumber = await withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', () => google.projectNumber());
  const address = workOutAddress(config, name, projectNumber);
  if (description.adminUi) {
    const size = ownerClaimsSize(address.namespace, config.owner.householdId, config.owner.userId, description.roles);
    if (size > LARGEST_CLAIMS) {
      throw badInput(`The owner's claims with every role the service declares would take ${size} bytes, and the membership stub allows ${LARGEST_CLAIMS}. Declare fewer or shorter roles.`);
    }
  }
  const tokenCheck = new ServiceTokenCheck(config.service.folder, tokenCheckValues(address), world.environment);
  await tokenCheck.prepare();
  const names = namesFor(name, config.google.project);
  const images = new ServiceImages({
    world, report, google, googleToken: credentials.googleToken, project: config.google.project, region: config.google.region, names,
  });
  const givenSize = given === undefined ? undefined : await images.sizeOfGiven(given);
  const { management: auth0, token } = await auth0Management(world, secrets, config, credentials);

  const unlock = state.lock();
  try {
    const run = new ApplyRun({
      options, world, report, secrets, config, given, givenSize, packed, images, state, description, files, address, projectNumber, tokenCheck, auth0, google,
      names, googleSignInSecret: credentials.googleSignInSecret, stub: readStub(), infrastructure: tofu(token),
      signIn: auth0SignIn(world, secrets, config.auth0.domain), neon: neonApi(world, secrets, credentials.neonKey),
    });
    return await run.go();
  } finally {
    unlock();
  }
}

interface Parts {
  readonly options: ApplyOptions;
  readonly world: World;
  readonly report: Report;
  readonly secrets: Secrets;
  readonly config: Config;
  /** The image the owner named, and its size. */
  readonly given: Image | undefined;
  readonly givenSize: number | undefined;
  /** Or else the one this run put together. */
  readonly packed: ServiceImage | undefined;
  readonly images: ServiceImages;
  readonly names: Names;
  readonly googleSignInSecret: string | undefined;
  readonly state: StateDir;
  readonly description: ServiceDescription;
  readonly files: readonly MigrationFile[];
  readonly address: Address;
  readonly projectNumber: string;
  readonly stub: Stub;
  readonly tokenCheck: ServiceTokenCheck;
  readonly infrastructure: Infrastructure;
  readonly auth0: Auth0Management;
  readonly signIn: Auth0SignIn;
  readonly google: GoogleCloud;
  readonly neon: Neon;
}

const ROOT_TITLE: Readonly<Record<RootName, string>> = {
  auth0: 'Auth0', neon: 'Neon', google: 'Google Cloud', 'cloud-run': 'Cloud Run',
};

interface Auth0Result {
  readonly ownerClientId: string;
  readonly script: ScriptCredential;
  /** Undefined while the service has its admin UI off. */
  readonly adminClientId: string | undefined;
  readonly scriptWasRemade: boolean;
  readonly proven: boolean;
}

/** What changes between two runs of OpenTofu for Auth0. */
interface Auth0Stage {
  readonly audiences: readonly string[];
  readonly proven: boolean;
  readonly secretVersion: number;
  /** Whether the admin page's app is there, and whether the stub is told of it. */
  readonly admin: 'none' | 'there' | 'told';
}

/** Steps 3 to 7 of one `apply`, with the lock held. */
class ApplyRun {
  readonly #p: Parts;
  #database: DatabaseStep | undefined;
  /** What the owner has to do when the service should be closed and couldn't be. */
  #stillOpen: string | undefined;
  /** Whether an earlier run left the service to be closed by this one. */
  #mustClose = false;
  #closed = false;
  /** From the login's old password ending until a revision has the new one, when stopping would leave the service down. */
  #mustGoOn = false;

  constructor(parts: Parts) {
    this.#p = parts;
  }

  async go(): Promise<ExitCode> {
    const { config, state, names, google, report, options } = this.#p;
    // Known before anything is read: a stranger got in, or a run was cut short with the service open for its checks.
    this.#mustClose = state.standingFailure() !== undefined || state.openedForChecks;
    const access = new PublicAccess(google, names.service, [config.google.region, ...readOldRegions(this.#p)], report);
    try {
      report.doing('Reading what is in the three accounts now.');
      const { sleep, now } = this.#p.world;
      const seen = await look({ ...this.#p, newApi: options.newApi, adopt: options.adopt, acceptClients: options.acceptClients, sleep, now });
      // Before all that can fail. With --adopt, nothing changes until the owner has typed yes.
      if (this.#mustClose && !options.adopt) await this.#close(access);
      if (seen.neonProjectId !== undefined) {
        this.#database = await this.#openDatabase(seen.neonProjectId);
        // Refuses here, before anything changes, when the record and the folder disagree.
        await this.#database.pending();
      }
      const imports = await this.#settleClients(seen);
      if (this.#mustClose && options.adopt) await this.#close(access);
      const credential = await this.#scriptCredential(seen);
      if (options.adopt) this.#noteWhatAdoptingLost(seen);
      const closedAtTheStart = this.#mustClose || seen.service === undefined || seen.service.ingress === CLOSED;
      return await this.#setUp(seen, imports, credential, access, closedAtTheStart);
    } catch (error) {
      if (error instanceof WayIn) {
        state.removeLastApply();
        await this.#closeOnce(access);
      }
      if (this.#stillOpen !== undefined) throw new SetupError(EXIT.checkFailed, `${message(error)}\n${this.#stillOpen}`);
      if (this.#mustClose && !this.#closed) {
        const warning = `This run ended before it could close ${names.service}, which an earlier run found has to be closed. If it is open, close it in Google Cloud's console.`;
        throw new SetupError(error instanceof SetupError ? error.code : EXIT.other, `${message(error)}\n${warning}`);
      }
      throw error;
    } finally {
      await this.#database?.close();
    }
  }

  /** The end of step 3: every question to the owner, and the one setting that a preview can need. */
  async #settleClients(seen: Look): Promise<Map<RootName, ImportTarget[]>> {
    const { options, world, secrets } = this.#p;
    const { clients } = seen;
    try {
      if (clients.needsSettingForPreview) await clients.previewWithSettingOn();
      const imports = options.adopt ? await this.#agreeToAdopt(seen) : new Map<RootName, ImportTarget[]>();
      await clients.askToAccept((text) => world.stderr(secrets.clean(text)), world.ask);
      if (options.adopt) {
        clients.recordAdoption();
        for (const item of imports.size === 0 ? [] : seen.found) this.#p.report.line(`Took back ${item.kind} ${item.name}, ${item.id}.`);
      }
      return imports;
    } catch (error) {
      if (!(error instanceof SetupError) || (error.code !== EXIT.badInput && error.code !== EXIT.refused)) throw error;
      let said: string | undefined;
      try {
        said = await clients.undoPreview();
      } catch (failure) {
        throw checkFailed(
          `${error.message}\nFor a preview, this run had turned on the Auth0 tenant's setting client_id_metadata_document_supported, and it couldn't be turned off again: ` +
            `${message(failure)}. Turn it off in Auth0, under Settings, Advanced.`,
        );
      }
      throw said === undefined ? error : new SetupError(error.code, `${error.message}\n${said}`);
    }
  }

  async #close(access: PublicAccess): Promise<void> {
    this.#stillOpen = await access.close();
    this.#closed = this.#stillOpen === undefined;
    if (this.#closed) this.#p.state.openedForChecks = false;
  }
  async #closeOnce(access: PublicAccess): Promise<void> {
    if (!this.#closed) await this.#close(access);
  }

  /** Ctrl+C ends the run between two steps, and at once while the service is open for the checks. */
  #goOn(): void {
    if (this.#p.world.stop.aborted && !this.#mustGoOn) throw new SetupError(EXIT.other, STOPPED);
  }
  async #unlessStopped<T>(work: Promise<T>): Promise<T> {
    const { stop } = this.#p.world;
    let stopped = (): void => {};
    const stopping = new Promise<never>((_, reject) => {
      stopped = () => reject(new SetupError(EXIT.other, STOPPED));
      if (stop.aborted) stopped();
      else stop.addEventListener('abort', stopped);
    });
    try {
      return await Promise.race([stopping, work]);
    } finally {
      stop.removeEventListener('abort', stopped);
    }
  }

  async #setUp(
    seen: Look, imports: ReadonlyMap<RootName, ImportTarget[]>, credential: ScriptCredential | undefined,
    access: PublicAccess, closedAtTheStart: boolean,
  ): Promise<ExitCode> {
    const { config, state, names, address, description, google, report, stub, world } = this.#p;
    // Step 4.
    const auth0 = await this.#setUpAuth0(seen, imports, credential);

    // Step 5.
    await this.#root('neon', 'neon', imports, {
      name: names.service, organization: config.neon.organization, region: NEON_REGION[config.google.region],
      database: DATABASE, owner_role: OWNER_ROLE,
    });
    const projectId = readSavedState(state.stateFile('neon')).attributes('neon_project.service')?.['id'] as string;
    this.#database ??= await this.#openDatabase(projectId);
    const remake = this.#p.options.remake.has('database') || this.#p.options.adopt;
    report.doing('Database: setting up its roles, tables and login.');
    const toRemake = await this.#database.setUp(remake);

    // Step 6. All that can refuse the run comes before the login's old password ends.
    const imageRegions = [config.google.region, ...seen.oldImageRegions];
    await this.#setUpGoogle(imports, imageRegions);
    await this.#checkGoogleRoles();
    const image = await this.#storeImage(seen);
    await this.#setSpendCap();
    const versions = await this.#storeCredentials(toRemake, auth0);
    await this.#startRevision(imports, versions, auth0, image);
    this.#mustGoOn = false;

    // Step 7.
    this.#tellWhatThereIs(auth0);
    const outside = new OutsideCheck({
      config, address, names, scopes: description.scopes, script: auth0.script, auth0: this.#p.auth0, signIn: this.#p.signIn,
      tokenCheck: this.#p.tokenCheck, fetch: world.fetch, sleep: (ms) => this.#unlessStopped(world.sleep(ms)), now: world.now, secrets: this.#p.secrets, report,
    });
    try {
      report.doing('Checking the tokens Auth0 gives.');
      await outside.checkTokens();
      this.#stopOnFailures(outside);
      const last: LastApply = {
        config, serviceName: names.service, address, scopes: description.scopes, ownerClientId: auth0.ownerClientId,
        adminClientId: auth0.adminClientId ?? null, roles: description.roles,
        stubHash: stub.hash, signInAddressIsRegistered: !auth0.proven, regions: [config.google.region, ...seen.oldRegions],
      };
      state.writeLastApply(last);

      const failure = state.standingFailure();
      if (failure !== undefined) {
        throw checkFailed(
          `The service stays closed to the internet, and wasn't called, because of the sign-in check of ${failure.date}: ${failure.found}. ` +
            `Find out why and put it right, then run confirm-sign-in. ${failure.serviceWasOpen ? 'The service is open again once that passes.' : 'Once that passes, apply opens the service.'}`,
        );
      }
      if (closedAtTheStart) {
        this.#goOn();
        state.openedForChecks = true;
        this.#closed = false;
        await access.open(config.google.region);
      }
      report.doing('Calling the service from outside.');
      const ready = await this.#unlessStopped(this.#callTheService(outside));
      if (!ready) {
        await this.#p.images.passed(image);
        return EXIT.domainNotReady;
      }
    } catch (thrown) {
      let error = thrown;
      if (outside.strangerGotIn) {
        // Whatever ended the checks, such as Ctrl+C, what they had found counts.
        try {
          this.#stopOnFailures(outside);
        } catch (wayIn) {
          error = wayIn;
        }
      }
      if (error instanceof WayIn) state.removeLastApply();
      // Before the clean-up, which can take a while.
      if (error instanceof WayIn || state.openedForChecks) await this.#closeOnce(access);
      throw error;
    } finally {
      const left = await outside.cleanUp();
      if (left.length > 0) report.line(`Couldn't delete ${left.join(' and ')} in Auth0. The next apply does, or delete them yourself.`);
      outside.tellCallers(state, auth0.proven);
    }
    state.openedForChecks = false;
    this.#mustClose = false;
    this.#stillOpen = undefined;
    await this.#p.images.passed(image);
    await this.#deleteWhatIsOld(seen, auth0, versions, image);
    report.line('Every check passed. The service is online.');
    return EXIT.ok;
  }

  #openDatabase(projectId: string): Promise<DatabaseStep> {
    const { config, names, description, files, neon, google, world, secrets, report } = this.#p;
    return DatabaseStep.open(
      { config, names, description, files, neon, google, connect: world.connect, sleep: world.sleep, secrets, report }, projectId, DATABASE,
    );
  }

  /** Lists what was found, and goes on only when the owner types `yes`. */
  async #agreeToAdopt(seen: Look): Promise<Map<RootName, ImportTarget[]>> {
    const { world } = this.#p;
    const imports = new Map<RootName, ImportTarget[]>();
    const { adoption, notRegistered } = seen.clients;
    if (seen.found.length + adoption.length === 0) return imports;
    const notFound = [...seen.notFound, ...notRegistered];
    const lines = [
      'Found, and would take back as made by an earlier run:',
      ...seen.found.map((f) => `- ${f.account}: ${f.kind} ${f.name}, ID ${f.id}, ${f.madeAt === undefined ? 'no date of making recorded' : `made ${f.madeAt}`}`),
      ...(adoption.length === 0 ? [] : ['MCP clients in Auth0 with no record here:', ...adoption.map((text) => `- ${text}`)]),
      notFound.length === 0 ? 'Nothing is missing.' : 'Not found, and would be made new:',
      ...notFound.map((text) => `- ${text}`),
      'Every setting on these is written again, and all three credentials are made again.',
    ];
    // Shown at once, not in the report, whose first line has to wait: the owner decides on this.
    world.stderr(`${this.#p.secrets.clean(lines.join('\n'))}\n`);
    if ((await world.ask('Type yes to take these back: ')).trim() !== 'yes') throw refused('Nothing was taken back, and nothing was changed.');
    for (const item of seen.found) imports.set(item.root, [...(imports.get(item.root) ?? []), ...item.imports]);
    return imports;
  }

  #noteWhatAdoptingLost(seen: Look): void {
    const { state, report, world } = this.#p;
    if (seen.service === undefined) return;
    if (seen.service.ingress === CLOSED) {
      state.writeFailedSignIn({
        date: new Date(world.now()).toISOString(),
        found: '--adopt found the service closed to the internet, and a failed sign-in check whose record was lost may be why',
        serviceWasOpen: false,
      });
    } else if (state.signIn() === undefined) {
      report.line(
        `WARNING: there is no sign-in record in ${state.folder}. If an earlier sign-in check failed, that was lost with the folder, and a stranger ` +
          'may still get in until confirm-sign-in passes. Run confirm-sign-in now.',
      );
    }
  }

  /** The script's credential if it still works, and undefined when it has to be made again. */
  async #scriptCredential(seen: Look): Promise<ScriptCredential | undefined> {
    const { google, names, secrets, signIn, address, options } = this.#p;
    if (options.adopt || options.remake.has('script')) return undefined;
    const clientId = seen.saved.auth0.attributes('auth0_client.script')?.['id'] as string | undefined;
    const version = seen.saved.auth0.attributes('auth0_client_credentials.script')?.['client_secret_wo_version'];
    const text = await newestSecret(google, names.secrets.scriptCredential);
    if (clientId === undefined || typeof version !== 'number' || text === undefined) return undefined;
    let stored: { client_id?: unknown; client_secret?: unknown };
    try {
      stored = JSON.parse(text) as typeof stored;
    } catch {
      return undefined;
    }
    if (stored?.client_id !== clientId || typeof stored.client_secret !== 'string') return undefined;
    secrets.add(stored.client_secret);
    // An audience Auth0 has an API for, so that only the secret can be what is refused.
    const audience = seen.oldAudiences[0] ?? address.audience;
    const answer = await signIn.clientCredentials(clientId, stored.client_secret, audience);
    if (answer.status === 401) return undefined;
    if (answer.accessToken === undefined && answer.status !== 403) {
      throw new SetupError(EXIT.other, `The script's credential couldn't be tried (HTTP ${answer.status} ${answer.error}), so nothing was made again.`);
    }
    return { clientId, clientSecret: stored.client_secret };
  }

  async #root(
    root: RootName, state: string, imports: ReadonlyMap<RootName, ImportTarget[]>, variables: Record<string, unknown>,
    more: { secrets?: Record<string, string>; mayDelete?: (address: string) => boolean; forget?: readonly string[] } = {},
  ): Promise<void> {
    this.#goOn();
    this.#p.report.doing(`${ROOT_TITLE[root]}: working out what to change.`);
    const file = this.#p.state.stateFile(state);
    // OpenTofu refuses an import of what the configuration no longer has, so what an earlier run took in isn't named again.
    const saved = readSavedState(file);
    const toTakeIn = (imports.get(root) ?? []).filter(({ address }) => !saved.has(address));
    const changes = await this.#p.infrastructure.apply({
      root, state: file, variables, imports: toTakeIn, ...more,
    });
    for (const { address, action } of changes) this.#p.report.line(`OpenTofu ${action} ${address}.`);
  }

  #auth0Variables({ audiences, proven, secretVersion, admin }: Auth0Stage): Record<string, unknown> {
    const { config, names, address, description, stub } = this.#p;
    return {
      identity: identityOf(config, names), name: names.service, audience: address.audience, audiences,
      scopes: description.scopes, script_scopes: scriptScopes(config, description.scopes),
      skip_consent: config.auth0.allFirstPartyAppsAreMine, callbacks: redirectUrls(config, proven),
      admin_ui: admin !== 'none', admin_told: admin === 'told', admin_page: adminPage(address), roles: description.roles.join(' '),
      household_id: config.owner.householdId, namespace: address.namespace, owner_auth0_user_id: ownerAuth0UserId(config),
      owner_user_id: config.owner.userId, script_user_id: config.script.userId, stub_code: stub.code, stub_runtime: STUB_RUNTIME,
      script_secret_version: secretVersion,
    };
  }

  /**
   * The tenant's Google sign-in, by the setup's own calls: Auth0 may give the client's secret back, and OpenTofu would keep it in its state.
   */
  async #setUpGoogleSignIn(seen: Look): Promise<void> {
    const { config, auth0, report } = this.#p;
    const { id, write } = seen.googleSignIn;
    if (write === undefined) return;
    this.#goOn();
    const options = googleOptions(config.auth0.googleClientId, write.clientSecret);
    if (id === undefined) await auth0.createConnection({ name: GOOGLE_SIGN_IN, strategy: GOOGLE_SIGN_IN, is_domain_connection: false, options });
    else await auth0.writeConnectionOptions(id, options);
    const what = id === undefined ? 'Made the Auth0 tenant\'s Google sign-in' : write.newKeys ? "Gave the Auth0 tenant's Google sign-in new keys" : "Put the settings of the Auth0 tenant's Google sign-in right";
    report.line(`${what}, with the Google client ${config.auth0.googleClientId}. It is for every service in the tenant.`);
  }

  async #setUpAuth0(
    seen: Look, imports: ReadonlyMap<RootName, ImportTarget[]>, credential: ScriptCredential | undefined,
  ): Promise<Auth0Result> {
    const { config, state, names, address, auth0, report, stub, secrets, world, description } = this.#p;
    const { clients } = seen;
    report.afterStub(clients.mustBeAccepted);
    // Whatever has to lose its access loses it before anything else is done.
    await clients.clear();
    if (!seen.profileIsOn) {
      await auth0.turnOnResourceParameter();
      report.line("Turned on the Auth0 tenant's resource parameter compatibility profile. It is for the whole tenant, and the setup never turns it off.");
    }
    await this.#setUpGoogleSignIn(seen);
    const recorded = (of: string): string | undefined =>
      (seen.saved.auth0.attributes(of)?.['id'] as string | undefined) ?? imports.get('auth0')?.find((target) => target.address === of)?.id;
    const adminUi = description.adminUi;
    const isProven = (ownerClientId: string | undefined, adminClientId: string | undefined): boolean =>
      ownerClientId !== undefined && (!adminUi || adminClientId !== undefined) &&
      state.isProvenFor(signInSubject(config, address, { ownerClientId, adminClientId: adminUi ? adminClientId! : null }, description.roles, stub.hash));
    const adminProblems = async (clientId: string) => appProblems(adminApp(clientId, address), await auth0.clients(), await readConnections(auth0));
    const audiences = [address.audience, ...seen.oldAudiences];
    const oldVersion = seen.saved.auth0.attributes('auth0_client_credentials.script')?.['client_secret_wo_version'] as number | undefined;
    const secretVersion = credential === undefined ? Math.max(Math.floor(world.now() / 1000), (oldVersion ?? 0) + 1) : oldVersion!;
    // OpenTofu sends the secret only with a new version. What it gets otherwise is never used.
    const clientSecret = secrets.add(credential?.clientSecret ?? newClientSecret());
    const oldAdmin = recorded(ADMIN_APP);
    const adminIsThere = oldAdmin !== undefined && (await auth0.clients()).some((client) => client.client_id === oldAdmin);
    let proven = isProven(recorded('auth0_client.owner'), oldAdmin);
    // The stub hears of the admin page's app only while that app is known to be as it has to be. So one that isn't is taken from the stub first.
    let admin: Auth0Stage['admin'] = 'none';
    if (adminUi && adminIsThere) {
      const { differences, waysIn } = await adminProblems(oldAdmin);
      admin = differences.length + waysIn.length === 0 ? 'told' : 'there';
    } else if (adminUi || adminIsThere) admin = 'there';
    const run = (more: { mayDelete?: (address: string) => boolean; forget?: readonly string[] } = {}): Promise<void> =>
      this.#root('auth0', 'auth0', imports, this.#auth0Variables({ audiences, proven, secretVersion, admin }), {
        secrets: { script_secret: credential === undefined ? clientSecret : newClientSecret() }, ...more,
      });
    // Gone from Auth0 already, the app may still be in the state.
    const mayDeleteAdmin = adminUi ? {} : { mayDelete: (resource: string) => resource === ADMIN_APP };
    await run(admin === 'none' ? mayDeleteAdmin : {});
    const saved = readSavedState(state.stateFile('auth0'));
    const id = (of: string): string => {
      const found = saved.attributes(of)?.['id'] as unknown;
      if (typeof found !== 'string') throw new SetupError(EXIT.other, `OpenTofu's state has no ID for ${of}.`);
      return found;
    };
    const ownerClientId = id('auth0_client.owner');
    const scriptClientId = id('auth0_client.script');
    const adminClientId = adminUi ? id(ADMIN_APP) : undefined;
    for (const line of await placeApps(auth0, [ownerClientId, ...(adminClientId === undefined ? [] : [adminClientId])], [scriptClientId])) report.line(line);

    // An app that was gone has been made again, so the sign-in has to be proven for the new one.
    const stillProven = proven && isProven(ownerClientId, adminClientId);
    if (adminClientId === undefined) {
      if (admin === 'there') {
        // The stub no longer knows the app, so it goes now, its grant before it.
        admin = 'none';
        proven = stillProven;
        // To delete an app's credentials the provider needs a permission the setup doesn't have. They go with the app.
        await run({ ...mayDeleteAdmin, forget: ['auth0_client_credentials.admin[0]'] });
        report.line("The admin UI is off, so its app in Auth0 was deleted.");
      }
    } else if (admin === 'there') {
      const { differences, waysIn } = await adminProblems(adminClientId);
      const problems = [...waysIn, ...differences];
      if (problems.length > 0) {
        report.stub(false);
        const text = `The admin page's app isn't as it has to be, so the membership stub wasn't told of it:\n${problems.map((p) => `- ${p}`).join('\n')}`;
        throw waysIn.length > 0 ? new WayIn(text) : checkFailed(text);
      }
      admin = 'told';
      proven = stillProven;
      await run();
    }
    if (proven !== stillProven) {
      proven = stillProven;
      await run();
    }
    this.#goOn();
    await clients.connect();
    report.afterStub(clients.mustBeAccepted);
    report.stub(proven);
    if (credential === undefined) report.line("Made the script's secret.");

    const back = await readAuth0Back(auth0, {
      config, address, names, scopes: description.scopes, stub, audiences,
      apps: {
        owner: ownerApp(ownerClientId, config, proven), script: scriptApp(scriptClientId),
        admin: adminClientId === undefined ? undefined : adminApp(adminClientId, address),
      },
      actionIds: { 'post-login': id('auth0_action.post_login'), 'credentials-exchange': id('auth0_action.credentials_exchange') },
      clients: clients.expected,
    });
    report.line(`First-party apps in the Auth0 tenant:${back.firstPartyApps.map((app) => `\n- ${app}`).join('')}`);
    if (back.thirdPartyApps.length > 0) report.line(`Third-party apps in the Auth0 tenant that this config doesn't name:${back.thirdPartyApps.map((app) => `\n- ${app}`).join('')}`);
    if (back.appCount !== undefined) report.line(`The Auth0 tenant has ${back.appCount} of the ten apps of its free plan.`);
    clients.tell();
    if (back.openToThirdParties.length > 0) {
      report.line(`Open to every third-party app in the Auth0 tenant:${back.openToThirdParties.map((c) => `\n- ${c}`).join('')}`);
    }
    if (back.knownItems.length > 0) report.line(`Left running on your word, from auth0.known-items:${back.knownItems.map((item) => `\n- ${item}`).join('')}`);
    if (back.appsOnGoogle.length > 0) report.line(`Google sign-in in the Auth0 tenant is open to:${back.appsOnGoogle.map((app) => `\n- ${app}`).join('')}`);
    if (back.otherGoogleConnections.length > 0) {
      report.line(`Other Google connections in the Auth0 tenant, which the setup leaves alone:${back.otherGoogleConnections.map((c) => `\n- ${c}`).join('')}`);
    }
    if (!back.hooksAllowed) report.line("Auth0 says this tenant can't have Hooks, so there are none to check.");
    const problems = [
      ...back.strangers.map((item) => `${item} is neither the setup's nor in auth0.known-items`),
      ...back.waysIn,
      ...back.differences,
      ...back.unread.map((item) => `couldn't read ${item}`),
    ];
    if (problems.length > 0) {
      report.line('Check: Auth0, read back, is as the setup installs it: FAILED');
      const text = `Auth0 isn't as it has to be:\n${problems.map((p) => `- ${p}`).join('\n')}`;
      throw back.strangers.length + back.waysIn.length > 0 ? new WayIn(text) : checkFailed(text);
    }
    report.line('Check: Auth0, read back, is as the setup installs it: passed');
    return { ownerClientId, adminClientId, script: { clientId: scriptClientId, clientSecret }, scriptWasRemade: credential === undefined, proven };
  }

  /** Puts this run's image where Cloud Run can get it, and gives the reference to run it by. */
  async #storeImage(seen: Look): Promise<string> {
    const { given, givenSize, packed, images, report } = this.#p;
    this.#goOn();
    if (packed === undefined) {
      report.line(`Image: ${given!.ref}, ${(givenSize! / 1e6).toFixed(1)} MB`);
      return given!.ref;
    }
    const ref = await images.upload(packed, seen.runningImage);
    report.line(
      `Image: ${ref}, ${(packed.size / 1e6).toFixed(1)} MB. Its base, ${packed.base.image}, was made on ${packed.base.config.created?.slice(0, 10) ?? 'an unknown date'}. ` +
        `What went into it:${packed.contents.map((line) => `\n- ${line}`).join('')}`,
    );
    if (packed.leftOut.length > 0) report.line(`Optional packages that aren't installed, so not in the image: ${packed.leftOut.join(', ')}`);
    return ref;
  }

  async #setUpGoogle(
    imports: ReadonlyMap<RootName, ImportTarget[]>, imageRegions: readonly string[], mayDelete?: (address: string) => boolean,
  ): Promise<void> {
    const { config, names, world } = this.#p;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#root('google', 'google', imports, {
          project: config.google.project, name: names.service, account_id: names.accountId, log_exclusion: names.logExclusion, apis: NEEDED_APIS,
          image_repository: names.imageRepository, image_regions: imageRegions,
          secrets: {
            database_url: names.secrets.databaseUrl, direct_database_url: names.secrets.directDatabaseUrl,
            script_credential: names.secrets.scriptCredential,
          },
        }, mayDelete === undefined ? {} : { mayDelete });
        break;
      } catch (error) {
        // An API that was just turned on, or an account just made, can take minutes to work everywhere.
        const early = error instanceof InfrastructureError && /SERVICE_DISABLED|has not been used in project|does not exist/i.test(error.message);
        if (!early || attempt === 6) throw error;
        await world.sleep(30_000);
      }
    }
  }

  /** Who can read the credentials, or act as the service's account. OpenTofu only adds its own bindings, so one it didn't make would stay unseen. */
  async #checkGoogleRoles(): Promise<void> {
    const { names, google, report } = this.#p;
    const problems = (await google.projectRoles(names.accountEmail)).map((role) => `the service's account ${names.accountEmail} has ${role} on the project`);
    const reader = `roles/secretmanager.secretAccessor for serviceAccount:${names.accountEmail}`;
    const { databaseUrl, directDatabaseUrl, scriptCredential } = names.secrets;
    for (const [secret, wanted] of [[databaseUrl, [reader]], [directDatabaseUrl, [reader]], [scriptCredential, []]] as const) {
      for (const role of await google.secretRoles(secret)) {
        if (!(wanted as readonly string[]).includes(role)) problems.push(`the secret ${secret} has ${role}`);
      }
    }
    for (const way of await google.waysToActAs(names.accountEmail)) problems.push(`the service's account ${names.accountEmail} has ${way}`);
    if (problems.length > 0) throw checkFailed(`Google Cloud isn't as it has to be. Take these away:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    report.line("Check: the service's account has no role on the project: passed");
    report.line('Check: only the service reads its database addresses, and nobody was given its account: passed');
  }

  async #storeCredentials(toRemake: boolean, auth0: Auth0Result): Promise<{ databaseUrl: SecretVersion; directDatabaseUrl: SecretVersion }> {
    const { names, google, secrets, report } = this.#p;
    const store = async (secret: string, value: string | undefined): Promise<SecretVersion> => {
      if (value !== undefined) {
        const made = await google.replaceSecret(secret, value);
        report.line(`Stored a new version of the secret ${secret}.`);
        return made;
      }
      const [newest, ...older] = [...(await google.secretVersions(secret))].sort((a, b) => Number(b.version) - Number(a.version));
      if (newest === undefined) throw new SetupError(EXIT.other, `The secret ${secret} lost its version during the run. Run apply again.`);
      for (const version of older) await google.destroySecretVersion(version);
      return newest;
    };
    const script = secrets.add(JSON.stringify({ client_id: auth0.script.clientId, client_secret: auth0.script.clientSecret }));
    await store(names.secrets.scriptCredential, auth0.scriptWasRemade ? script : undefined);
    this.#goOn();
    this.#mustGoOn = toRemake;
    const addresses = toRemake ? await this.#database!.remakeAddresses() : undefined;
    return {
      databaseUrl: await store(names.secrets.databaseUrl, addresses?.pooled),
      directDatabaseUrl: await store(names.secrets.directDatabaseUrl, addresses?.direct),
    };
  }

  async #setSpendCap(): Promise<void> {
    const { config, google, projectNumber, report, world } = this.#p;
    const wanted = config.google.spendCap;
    let caps = await google.spendCaps(projectNumber);
    for (let i = 0; caps === 'unknown' && i < 10; i++) {
      await this.#unlessStopped(world.sleep(30_000));
      caps = await google.spendCaps(projectNumber);
    }
    if (caps === 'unknown') throw new SetupError(EXIT.other, "Google's Budget API isn't on yet. Run apply again in some minutes.");
    // Only possible when the API was off until this run turned it on, so it isn't a refusal that changed nothing.
    const problem = spendCapProblem(caps, wanted);
    if (problem !== undefined) throw new SetupError(EXIT.other, problem);
    if (caps.length === 0) {
      await google.makeSpendCap(wanted);
      report.line(`Set a spend cap on Cloud Run in ${config.google.project}: ${wanted} a month, in the billing account's currency.`);
      return;
    }
    if (caps.some((cap) => cap.lifted)) report.line('NOTE: a spend cap on Cloud Run has been lifted until next month, so nothing stops the cost until then.');
  }

  async #startRevision(
    imports: ReadonlyMap<RootName, ImportTarget[]>, versions: { databaseUrl: SecretVersion; directDatabaseUrl: SecretVersion }, auth0: Auth0Result,
    image: string,
  ): Promise<void> {
    const { config, names, address, description, google, state, report, world } = this.#p;
    const { region, project } = config.google;
    const saved = readSavedState(state.stateFile(cloudRunState(region)));
    const oldMarker = saved.attributes(SERVICE)?.['template']?.[0]?.labels?.['service-deployment-setup'] as string | undefined;
    const before = await google.service(region, names.service);
    const changed = await this.#database!.isMarkedChanged();
    const lastOneFailed = before !== undefined && before.latestCreatedRevision !== before.latestReadyRevision;
    let marker = !changed && !lastOneFailed && oldMarker !== undefined ? oldMarker : `r${world.now().toString(36)}`;
    const variables = description.variables;
    const start = (): Promise<void> =>
      this.#root('cloud-run', cloudRunState(region), imports, {
        project, region, name: names.service, image, service_account: names.accountEmail, ingress: before?.ingress ?? CLOSED,
        settings: {
          [variables.publicAddress]: address.origin, [variables.trustedIssuers]: trustedIssuersSetting(address),
          ...(variables.signInApp === undefined ? {} : { [variables.signInApp]: signInAppSetting(address, auth0.adminClientId!) }),
        },
        secret_settings: { [variables.databaseUrl]: versions.databaseUrl, [variables.directDatabaseUrl]: versions.directDatabaseUrl },
        revision_marker: marker,
      });
    for (let attempt = 1; ; attempt++) {
      try {
        await start();
        break;
      } catch (error) {
        if (!(error instanceof InfrastructureError)) throw error;
        // Google's own failure, seen when Cloud Run had been turned on a minute before. The service's failures read otherwise.
        if (attempt < 4 && /The service has encountered an internal error/i.test(error.message)) {
          report.doing(`Google had an internal error while starting the service. Trying again in 30 seconds, ${attempt} of 3.`);
          await world.sleep(30_000);
          marker = `r${world.now().toString(36)}`;
          continue;
        }
        const now = await google.service(region, names.service).catch(() => undefined);
        const failed = now !== undefined && now.latestCreatedRevision !== undefined && now.latestCreatedRevision !== now.latestReadyRevision;
        if (failed) throw await this.#revisionFailed(now.latestCreatedRevision!, `${now.failure ?? ''}\n${error.message}`);
        throw error;
      }
    }
    for (let i = 0; ; i++) {
      const now = await google.service(region, names.service);
      if (now?.settled === true && now.latestReadyRevision !== undefined && now.latestReadyRevision === now.latestCreatedRevision) {
        if (now.latestReadyRevision !== before?.latestReadyRevision) report.line(`Started the revision ${now.latestReadyRevision}.`);
        break;
      }
      if (now?.failure !== undefined || i === 60) throw await this.#revisionFailed(now?.latestCreatedRevision ?? 'unknown', now?.failure ?? 'it took too long');
      await world.sleep(5000);
    }
    // The mark goes only now: a run that stopped before this starts another revision next time.
    await this.#database!.clearMark();
    if (auth0.scriptWasRemade) report.line(`The script's credential is new. Fetch it from the secret ${names.secrets.scriptCredential}.`);

    const domain = config.service.customDomain;
    if (domain !== undefined && (await google.domainMapping(region, domain)) === undefined) {
      const elsewhere = readOldRegions(this.#p).length > 0;
      await google.mapDomain(region, names.service, domain, elsewhere);
      report.line(`Mapped the domain ${domain} to the service.`);
    }
  }

  async #revisionFailed(revision: string, why: string): Promise<SetupError> {
    const table = (await this.#p.google.revisionBlamesKeyTable(revision))
      ? ` Its log names the table ${this.#p.description.schemas[0]}.${KEY_TABLE}, which doesn't fit the service's version of graphql-command-runner. The setup never changes a table that is there.`
      : '';
    return new SetupError(
      EXIT.databaseOrRevision,
      `The new revision ${revision} didn't start, and the one before it, if any, keeps serving.${table} Its log in Google Cloud's console says why. ${why}`.trim(),
    );
  }

  #tellWhatThereIs(auth0: Auth0Result): void {
    const { config, address, names, description, report } = this.#p;
    report.line(`Address: ${address.origin}\nAudience: ${address.audience}\nThe audience is also the MCP address to give a client.`);
    if (auth0.adminClientId !== undefined) report.line(`Admin page: ${adminPage(address)}`);
    report.line(`The owner's app's client ID: ${auth0.ownerClientId}`);
    report.line(
      `The script's credential: the secret ${names.secrets.scriptCredential} in Secret Manager, project ${config.google.project}, as JSON with client_id and ` +
        `client_secret. Its scopes: ${scriptScopes(config, description.scopes).join(' ')}`,
    );
    for (const url of httpRedirectUrls(config)) {
      report.line(
        `WARNING: ${url} is in owner.redirect-urls. Any program on that machine that can listen on its port, also one run by another user, ` +
          'could receive a sign-in code without a prompt.' +
          (new URL(url).hostname === 'localhost'
            ? ' localhost is both 127.0.0.1 and [::1], so a program listening on that port at either one could receive it, ' +
              'and a browser that looks the name up goes wherever that machine says localhost is.'
            : ''),
      );
    }
  }

  #stopOnFailures(outside: OutsideCheck): void {
    if (outside.failures.length === 0) return;
    const { config } = this.#p;
    const text = `The check from outside failed:\n${outside.failures.map((f) => `- ${f}`).join('\n')}`;
    if (outside.strangerGotIn) throw new WayIn(text);
    const silent = outside.failures.some((f) => f.includes("couldn't run"))
      ? `\nWhen the service doesn't answer, the spend cap on Cloud Run may have been reached: see Billing, Budgets & alerts, in Google Cloud's console for ${config.google.project}.`
      : '';
    throw checkFailed(text + silent);
  }

  /** Runs the checks that call the service. Gives false when a custom domain still doesn't answer. */
  async #callTheService(outside: OutsideCheck): Promise<boolean> {
    const { config, address, google, report, world } = this.#p;
    const domain = config.service.customDomain;
    if (domain === undefined || (await outside.answersAt(address.origin))) {
      await outside.checkCalls(address.origin);
      this.#stopOnFailures(outside);
      return true;
    }
    await outside.checkCalls(address.runAppOrigin);
    this.#stopOnFailures(outside);

    // No check, so not having them neither fails the run nor closes the service.
    const read = async () => (await google.domainMapping(config.google.region, domain).catch(() => undefined))?.records ?? [];
    let records = await read();
    for (let i = 0; i < 12 && records.length === 0; i++) {
      await this.#unlessStopped(world.sleep(5000));
      records = await read();
    }
    report.line(
      records.length === 0
        ? `Google hasn't given the DNS records for ${domain} yet. See Cloud Run, Domain mappings, in Google Cloud's console.`
        : `Add these DNS records for ${domain}, if they aren't there:${records.map((r) => `\n- ${r.type} ${r.name === '' ? domain : r.name} ${r.value}`).join('')}`,
    );
    report.line('Waiting up to 15 minutes for the domain to answer.');
    const until = world.now() + DOMAIN_WAIT_MS;
    while (!(await outside.answersAt(address.origin))) {
      if (world.now() >= until) {
        // Every check passed, so the service stays open at its run.app address.
        this.#p.state.openedForChecks = false;
        world.stderr(
          `${domain} doesn't answer yet. Google may take a day to give it a certificate. Nothing is wrong: once the DNS records are in place, ` +
            `run apply again${this.#p.options.newApi ? ', with --new-api' : ''}.\n`,
        );
        return false;
      }
      await this.#unlessStopped(world.sleep(20_000));
    }
    await outside.checkCalls(address.origin);
    this.#stopOnFailures(outside);
    return true;
  }

  /** Last of all, once every check has passed: the old API with its grants, old domains and the service in an old region. */
  async #deleteWhatIsOld(
    seen: Look, auth0: Auth0Result, versions: { databaseUrl: SecretVersion; directDatabaseUrl: SecretVersion }, image: string,
  ): Promise<void> {
    const { config, names, address, google, state, infrastructure, report, images } = this.#p;
    const { region, project } = config.google;
    if (seen.oldAudiences.length > 0) {
      const version = readSavedState(state.stateFile('auth0')).attributes('auth0_client_credentials.script')!['client_secret_wo_version'] as number;
      const admin = auth0.adminClientId === undefined ? 'none' : 'told';
      const old = new Set(seen.oldAudiences.map((audience) => `auth0_resource_server.service[${JSON.stringify(audience)}]`));
      await this.#root('auth0', 'auth0', new Map(), this.#auth0Variables({ audiences: [address.audience], proven: auth0.proven, secretVersion: version, admin }), {
        secrets: { script_secret: newClientSecret() }, mayDelete: (resource) => old.has(resource),
      });
    }
    for (const domain of await google.domainsOf(region, names.service)) {
      if (domain === config.service.customDomain) continue;
      await google.unmapDomain(region, domain);
      report.line(`Took the old domain ${domain} off the service.`);
    }
    for (const old of seen.oldRegions) {
      for (const domain of await google.domainsOf(old, names.service)) await google.unmapDomain(old, domain);
      await infrastructure.destroy({
        root: 'cloud-run', state: state.stateFile(cloudRunState(old)),
        variables: {
          project, region: old, name: names.service, image, service_account: names.accountEmail, ingress: CLOSED, settings: {},
          secret_settings: { DATABASE_URL: versions.databaseUrl }, revision_marker: 'old',
        },
      });
      state.removeState(cloudRunState(old));
      report.line(`Deleted the old service in ${old}.`);
    }
    const kept: string[] = [];
    for (const old of seen.oldImageRegions) if ((await images.stored(old)).hasOthers) kept.push(old);
    if (kept.length > 0) report.line(`Kept the old image repository ${names.imageRepository} in ${kept.join(' and ')}: it holds an image that isn't the setup's.`);
    if (kept.length < seen.oldImageRegions.length) {
      const old = new Set(seen.oldImageRegions.filter((r) => !kept.includes(r)).map((r) => `${IMAGES}[${JSON.stringify(r)}]`));
      await this.#setUpGoogle(new Map(), [region, ...kept], (resource) => old.has(resource));
    }
  }
}

const readOldRegions = ({ state, config }: Parts): Region[] =>
  REGIONS.filter((region) => region !== config.google.region && readSavedState(state.stateFile(cloudRunState(region))).has(SERVICE));

const message = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');
