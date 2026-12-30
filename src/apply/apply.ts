import { generateKeyPairSync } from 'node:crypto';
import { workOutAddress, type Address } from '../address.ts';
import { CHAT_APP, adminPage } from '../auth0/apps.ts';
import { ACTION_ISSUER, KEY_SECRET, LARGEST_CLAIMS, ownerClaimsSize, readActionPackage, waysOf, type ActionPackage } from '../auth0/membership-action.ts';
import { NEON_REGION, REGIONS, SIGN_IN_CALLBACK, googleUserId, pointOf, readConfig, scriptKeyProblems, type Config, type Region, type ScriptPublicKey } from '../config.ts';
import { readMigrationFiles, type MigrationFile } from '../database/migration-files.ts';
import { VendorError } from '../http.ts';
import { checkOwnImage, parseImage, type Image } from '../image.ts';
import { InfrastructureError, type ImportTarget, type Infrastructure, type RootName } from '../infrastructure/infrastructure.ts';
import { readSavedState } from '../infrastructure/saved-state.ts';
import { DATABASE, OWNER_ROLE, namesFor, type Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Secrets } from '../secrets.ts';
import { describeService, serviceName, type ServiceDescription } from '../service-code/describe.ts';
import { RUNTIME_SCHEMA } from '../service-code/runtime-schemas.ts';
import { ServiceTokenCheck, scriptKeyCallers, tokenCheckValues, type FixedCaller } from '../service-code/token-check.ts';
import { findNeededPackages } from '../service-image/needed-packages.ts';
import { checkSkills } from '../service-image/skills.ts';
import { checkStateDir, packService, type ServiceImage } from '../service-image/pack-service.ts';
import { EXIT, SetupError, badInput, checkFailed, refused, type ExitCode } from '../setup-error.ts';
import { StateDir } from '../state-dir.ts';
import type { Auth0Management, Auth0SignIn } from '../vendors/auth0.ts';
import { CLOSED, NEEDED_APIS, type GoogleCloud, type Revision, type SecretVersion } from '../vendors/google.ts';
import type { Neon } from '../vendors/neon.ts';
import type { World } from '../world.ts';
import { Auth0Step, type Auth0Result } from './auth0-step.ts';
import { DatabaseStep } from './database-step.ts';
import { signInSubject, type LastApply } from './last-apply.ts';
import { MOST_WITHOUT_ASKING, isFromThisVersion, cloudRunState, costLines, identityOf, look, type Look } from './look.ts';
import { OutsideCheck } from './outside-check.ts';
import { PublicAccess } from './public-access.ts';
import { ServiceImages } from './service-images.ts';
import {
  auth0Management, auth0SignIn, fixedCallersSetting, googleCloud, neonApi, readCredentials, signInAppSetting, trustedIssuersSetting, withCredential, type Credentials,
} from './vendors.ts';
import { WayIn } from './way-in.ts';

export type Remade = 'database' | 'signing-key';

export interface ApplyOptions {
  readonly config: string;
  readonly image: string | undefined;
  readonly newApi: boolean;
  readonly adopt: boolean;
  readonly remake: ReadonlySet<Remade>;
  /** The addresses of the named clients whose description of today the owner takes. */
  readonly acceptClients: ReadonlySet<string>;
  readonly checkOtherApi: boolean;
  /** Return addresses that the owner says no service uses any more. */
  readonly removeReturnAddresses: ReadonlySet<string>;
}

const STOPPED = 'Stopped. What was made stays, and the next apply carries on from there.';
/** In the billing account's currency, for every service in the project together. */
const SPEND_CAP = 5;
const DOMAIN_WAIT_MS = 15 * 60_000;
const SERVICE = 'google_cloud_run_v2_service.service';

/**
 * `apply`: puts the service online, or brings it in line with its config and code.
 *
 * @spec(framework-runtime:requirements.deploy.one-run-from-code)
 */
export async function apply(options: ApplyOptions, world: World, report: Report, secrets: Secrets): Promise<ExitCode> {
  // Step 1. Everything that is wrong with what the owner gave ends the run here.
  if (options.adopt && options.newApi) throw badInput("--adopt can't be given with --new-api.");
  const config = readConfig(options.config);
  for (const client of options.acceptClients) {
    if (!config.service.namedClients.includes(client)) throw badInput(`--accept-client ${client}: service.named-clients doesn't name it.`);
  }
  for (const address of options.removeReturnAddresses) {
    if (address === SIGN_IN_CALLBACK) throw badInput(`--remove-return-address ${address}: that is the scripts' own address.`);
    if (config.auth0.chatReturnAddresses.includes(address)) throw badInput(`--remove-return-address ${address}: auth0.chat-return-addresses still lists it.`);
  }
  const { isMembershipService, scriptKeys } = config.service;
  if (options.remake.has('signing-key') && !isMembershipService) throw badInput('--remake signing-key is for the membership service alone.');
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
    describeService(config.service.folder, world.environment, { setsFixedCallers: isMembershipService || scriptKeys.length > 0 }), readMigrationFiles(config.service.folder),
  ]);
  const name = serviceName(config, description);
  checkAgainstDescription(config, description, world.now());
  if (given !== undefined) checkOwnImage(given, config.google.project, name);
  const needed = findNeededPackages(config.service.folder);
  checkStateDir(config.stateDir, needed);
  if (given === undefined) report.doing("Putting the service's image together.");
  if (given === undefined) await checkSkills({ folder: config.service.folder, ...description }, world.environment);
  const packed = given === undefined ? await packService(needed, options.config, world.baseImage(), description.skills) : undefined;

  // Step 2.
  const google = googleCloud(world, secrets, config.google.project, credentials.googleToken);
  const projectNumber = await withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', () => google.projectNumber());
  const address = workOutAddress(config, name, projectNumber);
  if (isMembershipService) {
    const size = ownerClaimsSize(address.namespace, config.owner.householdId!, config.owner.userId!, description.roles);
    if (size > LARGEST_CLAIMS) {
      throw badInput(`The owner's claims with every role the service declares would take ${size} bytes, and ${LARGEST_CLAIMS} are allowed. Declare fewer or shorter roles.`);
    }
  }
  const scriptCallers = scriptKeyCallers(scriptKeys, description.scopes);
  await new ServiceTokenCheck(config.service.folder, tokenCheckValues(address, scriptCallers), world.environment).prepare();
  const names = namesFor(name, config.google.project);
  const images = new ServiceImages({
    world, report, google, googleToken: credentials.googleToken, project: config.google.project, names,
  });
  const givenSize = given === undefined ? undefined : await images.sizeOfGiven(given);
  const { management: auth0, token } = await auth0Management(world, secrets, config, credentials);

  const unlock = state.lock();
  try {
    const run = new ApplyRun({
      options, world, report, secrets, config, given, givenSize, packed, images, state, description, files, address, projectNumber, scriptCallers, auth0, google, credentials,
      names, action: readActionPackage(), infrastructure: tofu(token),
      signIn: auth0SignIn(world, secrets, config.auth0.domain), neon: neonApi(world, secrets, credentials.neonKey),
    });
    return await run.go();
  } finally {
    unlock();
  }
}

/** What the config asks for that the service's own description has to allow. */
function checkAgainstDescription({ service, auth0 }: Config, { adminUi, roles }: ServiceDescription, now: number): void {
  const problems: string[] = [];
  if (adminUi && !auth0.allFirstPartyAppsAreMine) {
    problems.push("the service's admin UI is on, so auth0.all-first-party-apps-are-mine has to be true: the page renews its sign-in with no page of Auth0's to ask on");
  }
  if (service.isMembershipService) {
    if (!adminUi) problems.push("the membership service's admin UI is off, and the owner reaches that service through nothing else");
    if (!roles.includes('SCRIPT')) problems.push("the membership service doesn't declare the role SCRIPT, which the membership Action calls it with");
  }
  problems.push(...scriptKeyProblems(service.scriptKeys, roles, now));
  if (problems.length > 0) throw badInput(`The config and the service don't fit:\n${problems.map((p) => `- ${p}`).join('\n')}`);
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
  readonly credentials: Credentials;
  readonly state: StateDir;
  readonly description: ServiceDescription;
  readonly files: readonly MigrationFile[];
  readonly address: Address;
  readonly projectNumber: string;
  readonly action: ActionPackage;
  /** What each script key in the config counts as. */
  readonly scriptCallers: readonly FixedCaller[];
  readonly infrastructure: Infrastructure;
  readonly auth0: Auth0Management;
  readonly signIn: Auth0SignIn;
  readonly google: GoogleCloud;
  readonly neon: Neon;
}

const ROOT_TITLE: Readonly<Record<RootName, string>> = {
  auth0: 'Auth0', neon: 'Neon', google: 'Google Cloud', 'cloud-run': 'Cloud Run',
};

/** The keys the service is to take, and the new pair when the membership Action gets one. */
interface ServiceKeys {
  readonly callers: readonly FixedCaller[];
  /** The private half, only ever in memory. */
  readonly newPrivateKey: string | undefined;
}

/** A key that a revision which serves takes, and that this run takes out. */
interface KeyToGo {
  readonly region: Region;
  readonly revision: string;
  readonly issuer: string;
}

const isForAction = (issuer: string): boolean => issuer === ACTION_ISSUER;
const keyTitle = (issuer: string): string => (isForAction(issuer) ? "the membership Action's old key" : `the script key ${issuer}`);

type Serving = 'this version' | 'an earlier one' | 'none' | 'unknown';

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
  /** Whose revision serves. Undefined before it is read, and from asking for a new one until that serves. */
  #whoServes: Serving | undefined;
  /** The revision this run got to serve in its region. */
  #tookOver: string | undefined;
  #keysToGo: readonly KeyToGo[] = [];
  /** The pooled address an earlier version stored, while it is there. */
  #pooled: { readonly secret: string; readonly readBy: string | undefined } | undefined;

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
      this.#whoServes = await this.#whoseServes();
      const { sleep, now } = this.#p.world;
      const seen = await look({
        ...this.#p, newApi: options.newApi, adopt: options.adopt, acceptClients: options.acceptClients, signInSecrets: this.#p.credentials.signInSecrets,
        checksOtherApi: this.#otherApi === 'try', sleep, now, onServing: (serving) => {
          this.#keysToGo = this.#findKeysToGo(serving);
        },
      });
      if (seen.pooledAddress !== undefined) this.#pooled = { secret: seen.pooledAddress, readBy: this.#readerOf(seen.serving, seen.pooledAddress) };
      // Before all that can fail. With --adopt, nothing changes until the owner has typed yes.
      if (this.#mustClose && !options.adopt) await this.#close(access);
      if (seen.neonProjectId !== undefined) {
        this.#database = await this.#openDatabase(seen.neonProjectId);
        // Refuses here, before anything changes, when the record and the folder disagree.
        await this.#database.pending();
      }
      const keys = await this.#decideKeys(seen);
      const imports = await this.#settle(seen);
      if (this.#mustClose && options.adopt) await this.#close(access);
      if (options.adopt) this.#noteWhatAdoptingLost(seen);
      const closedAtTheStart = this.#mustClose || seen.service === undefined || seen.service.ingress === CLOSED;
      return await this.#setUp(seen, imports, keys, access, closedAtTheStart);
    } catch (thrown) {
      let error = thrown;
      if (error instanceof WayIn) {
        state.removeLastApply();
        await this.#closeOnce(access);
      }
      error = await this.#putKeyTableBack(error);
      const more: string[] = [];
      const stillTaken = this.#keysToGo.filter(({ region, revision }) => region !== config.google.region || this.#tookOver === undefined || revision === this.#tookOver);
      if (stillTaken.length > 0) {
        more.push(
          `This run ended before it could take out ${stillTaken.map(({ issuer, region }) => `${keyTitle(issuer)} (${region})`).join(', ')}. The service still takes what is signed with it. ` +
            "Closing the service in Google Cloud's console ends that at once: Cloud Run, the service, Networking, Ingress, Internal.",
        );
      }
      if (this.#stillOpen !== undefined) more.push(this.#stillOpen);
      else if (this.#mustClose && !this.#closed) {
        more.push(`This run ended before it could close ${names.service}, which an earlier run found has to be closed. If it is open, close it in Google Cloud's console.`);
      }
      if (more.length === 0) throw error;
      const code = this.#stillOpen !== undefined ? EXIT.checkFailed : error instanceof SetupError ? error.code : EXIT.other;
      throw new SetupError(code, [message(error), ...more].join('\n'));
    } finally {
      if (this.#pooled !== undefined) report.line(this.#pooledText(this.#pooled));
      await this.#database?.close();
    }
  }

  /** Whose revision serves, in any region the service is in. One of this version's outweighs the others, which are on their way out. */
  async #whoseServes(): Promise<Serving> {
    const { state, google, config, names } = this.#p;
    let found: 'an earlier one' | 'none' | 'unknown' = 'none';
    for (const region of [config.google.region, ...readOldRegions(this.#p)]) {
      const revision = await google.service(region, names.service).then(
        async (service) => {
          // One that the state records and Google doesn't show may be in another project than the config names now.
          if (service === undefined) return readSavedState(state.stateFile(cloudRunState(region))).has(SERVICE) ? 'unknown' : 'none';
          return service.latestReadyRevision === undefined ? 'none' : ((await google.revision(region, names.service, service.latestReadyRevision)) ?? 'unknown');
        },
      ).catch(() => 'unknown' as const);
      if (typeof revision === 'object' && isFromThisVersion(revision)) return 'this version';
      if (revision === 'unknown') found = 'unknown';
      else if (revision !== 'none' && found === 'none') found = 'an earlier one';
    }
    return found;
  }

  /** So that an earlier version's revision that still serves finds its key table where it looks for it, also when an earlier run was killed. */
  async #putKeyTableBack(error: unknown): Promise<unknown> {
    const { state, report } = this.#p;
    const code = error instanceof SetupError ? error.code : EXIT.other;
    try {
      const projectId = readSavedState(state.stateFile('neon')).attributes('neon_project.service')?.['id'] as string | undefined;
      if (this.#database === undefined && projectId === undefined) return error;
      const whose = this.#whoServes ?? (await this.#whoseServes());
      if (whose === 'this version' || (whose === 'none' && this.#database === undefined)) return error;
      this.#database ??= await this.#openDatabase(projectId!);
      if (whose !== 'unknown') {
        await this.#database.moveKeyTableBack();
        return error;
      }
      const from = await this.#database.keyTableMovedFrom();
      if (from === undefined) return error;
      return new SetupError(
        code,
        `${message(error)}\nA run moved the key table from ${from} to ${RUNTIME_SCHEMA}, and which revision serves couldn't be read, so the table stays there. ` +
          "If an earlier version's revision serves, it fails each call with an idempotency key until an apply gets further.",
      );
    } catch (failure) {
      if (this.#database === undefined) {
        report.doing(`The database couldn't be read to see whether an earlier run left it half changed: ${message(failure)}`);
        return error;
      }
      return new SetupError(code, `${message(error)}\nThe key table couldn't be moved back either, so the revision that serves fails each call with an idempotency key: ${message(failure)}. The next apply moves it.`);
    }
  }

  /** What the check from outside knows of a token for another API before this run. */
  get #otherApi(): 'try' | { readonly lastPassed: string } {
    const { options, packed, state } = this.#p;
    if (options.checkOtherApi || packed === undefined) return 'try';
    const last = state.otherApi();
    const now = this.#otherApiSubject(packed);
    const isSame = last !== undefined && (Object.keys(now) as (keyof typeof now)[]).every((key) => last.passedFor?.[key] === now[key]);
    return isSame ? { lastPassed: last.date } : 'try';
  }
  #otherApiSubject({ tokenCheckHash }: ServiceImage) {
    const { address } = this.#p;
    return { issuer: address.issuer, audience: address.audience, tokenCheckHash };
  }

  readonly #readerOf = (serving: Look['serving'], secret: string): string | undefined => serving.find(({ secrets }) => secrets.includes(secret))?.name;

  #pooledText({ secret, readBy }: { readonly secret: string; readonly readBy: string | undefined }): string {
    return `The pooled address of the login, which an earlier version of the setup made, is still stored in the secret ${secret}. ${
      readBy === undefined ? 'No revision that serves reads it' : `The revision ${readBy} reads it`}, and an apply that gets a new revision to serve deletes it.`;
  }

  #findKeysToGo(serving: Look['serving']): KeyToGo[] {
    const { description, options, state, scriptCallers } = this.#p;
    const wanted = new Set(scriptCallers.map(({ issuer, publicKey }) => `${issuer} ${pointOf(publicKey)}`));
    const replacesKey = options.remake.has('signing-key') || options.adopt || state.replacingKey;
    return serving.flatMap((revision) =>
      callersIn(revision, description.variables.fixedCallerIssuers)
        .filter(({ issuer, publicKey }) => (isForAction(issuer) ? replacesKey : !wanted.has(`${issuer} ${pointOf(publicKey)}`)))
        .map(({ issuer }) => ({ region: revision.region, revision: revision.name, issuer })));
  }

  /** The keys the service is to take. The public half of the Action's is had from the revision that serves, which is the one place it is kept. */
  async #decideKeys(seen: Look): Promise<ServiceKeys> {
    const { config, description, options, state, scriptCallers, secrets, address, world } = this.#p;
    if (!config.service.isMembershipService) return { callers: scriptCallers, newPrivateKey: undefined };
    let publicKey: ScriptPublicKey;
    let newPrivateKey: string | undefined;
    if (!seen.actionHasKey || state.replacingKey || options.adopt || options.remake.has('signing-key')) {
      const { kty, crv, x, y, d } = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
      publicKey = { kty, crv, x, y } as ScriptPublicKey;
      secrets.add(d!);
      newPrivateKey = secrets.add(JSON.stringify({ ...publicKey, d }));
    } else {
      const known = seen.serving.flatMap((revision) => callersIn(revision, description.variables.fixedCallerIssuers)).find(({ issuer }) => isForAction(issuer));
      if (known === undefined) {
        throw checkFailed(`The membership Action has its key in ${KEY_SECRET}, and no revision that serves takes it, so its public half is lost. Run apply with --remake signing-key. Nothing was changed.`);
      }
      publicKey = known.publicKey;
    }
    const { scopes } = description;
    const action: FixedCaller = {
      issuer: ACTION_ISSUER, publicKey,
      caller: { userId: config.membershipAction.userId!, tenantId: config.owner.householdId!, roles: ['SCRIPT'], scopes: [scopes.write, scopes.admin] },
    };
    const callers = [action, ...scriptCallers];
    await new ServiceTokenCheck(config.service.folder, tokenCheckValues(address, callers), world.environment).prepare();
    return { callers, newPrivateKey };
  }

  /** The end of step 3: every question to the owner, and the one setting that a preview can need. Whatever refuses the run here undoes that one. */
  async #settle(seen: Look): Promise<Map<RootName, ImportTarget[]>> {
    const { options, world, secrets } = this.#p;
    const { clients } = seen;
    try {
      if (clients.needsSettingForPreview) await clients.previewWithSettingOn();
      const imports = options.adopt ? await this.#agreeToAdopt(seen) : new Map<RootName, ImportTarget[]>();
      await clients.askToAccept((text) => world.stderr(secrets.clean(text)), world.ask);
      if (seen.cost.added > MOST_WITHOUT_ASKING) {
        world.stderr(`${costText(seen)}\n`);
        if ((await world.ask('Type yes to go on: ').catch(() => '')).trim() !== 'yes') throw refused('Nothing was changed, because of the cost.');
      }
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
    seen: Look, imports: ReadonlyMap<RootName, ImportTarget[]>, keys: ServiceKeys, access: PublicAccess, closedAtTheStart: boolean,
  ): Promise<ExitCode> {
    const { config, state, names, address, description, google, report, world, action, credentials, options } = this.#p;
    // What stdout begins with is known now, so all of it can be read while the run goes on.
    seen.clients.recordBeforeChanges();
    const expected = {
      address, scopes: description.scopes, roles: description.roles, actionHash: action.hash,
      ownerAuth0UserId: config.service.isMembershipService ? googleUserId(config.owner.googleAccountId!) : (seen.tenant.settings?.membershipService?.owner?.auth0UserId ?? ''),
    };
    const isMembership = config.service.isMembershipService;
    // An app that isn't there is made, and then the sign-in has to be tried again with it.
    const isProven = !seen.isMoving && (isMembership || seen.tenant.chatApp !== undefined) && (!description.adminUi || seen.tenant.adminApp !== undefined) &&
      state.isProvenFor(signInSubject({
        ...expected, chatClientId: isMembership ? null : seen.tenant.chatApp!.client_id, adminClientId: description.adminUi ? seen.tenant.adminApp!.client_id : null,
      }));
    report.afterFirst(seen.clients.mustBeAcceptedAfterThis);
    report.signIn(isProven);
    report.line(costText(seen));
    // Step 3 refused the run otherwise.
    const offersPassword = config.service.signInWays.includes('password');
    if (config.auth0.mail !== undefined && (offersPassword || isMembership)) {
      report.line(`Check: the Auth0 tenant's mail provider is the server the config gives, and sends as ${config.auth0.mail.fromAddress}: passed`);
    }
    if (offersPassword) report.line('Check: Auth0 blocks guessed passwords and suspicious addresses, sign-ups included, and sends no verification mail of its own: passed');

    // Step 4.
    const step = new Auth0Step({
      config, address, names, description, action, auth0: this.#p.auth0, report, sleep: world.sleep, found: seen.tenant, clients: seen.clients,
      audiences: [address.audience, ...seen.oldAudiences], removeReturnAddresses: options.removeReturnAddresses, isMoving: seen.isMoving,
      givesKey: keys.newPrivateKey !== undefined, goOn: () => this.#goOn(),
      deleteScriptCredential: async () => {
        if (seen.scriptCredential === undefined) return;
        await google.deleteSecret(seen.scriptCredential);
        report.line(`Deleted the secret ${seen.scriptCredential}, with the script's credential in it.`);
      },
      makeApis: () => this.#makeApis(imports, [address.audience, ...seen.oldAudiences]),
    });
    if (seen.isMoving) state.moving = true;
    else if (await this.#closeEarlierOnesFirst(access, seen.serving, step)) closedAtTheStart = true;
    let auth0: Auth0Result;
    try {
      auth0 = await step.setUp();
    } catch (error) {
      for (const line of seen.clients.mustBeAccepted) report.line(line);
      throw error;
    }
    await step.readBack();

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
    await this.#database.tellHowFull();

    // Step 6. All that can refuse the run comes before the login's old password ends.
    await this.#setUpGoogle(imports);
    await this.#whileApisStart(() => this.#p.images.setUpRepository());
    await this.#checkGoogleRoles();
    const image = await this.#storeImage(seen);
    await this.#setSpendCap();
    const databaseUrl = await this.#storeCredentials(toRemake);
    // So that a run that ends before the Action has the private half leaves the next one to make a new pair.
    if (keys.newPrivateKey !== undefined) state.replacingKey = true;
    const revision = await this.#startRevision(imports, databaseUrl, auth0, image, keys.callers);
    this.#mustGoOn = false;
    this.#checkRevision(revision, keys.callers);
    if (keys.newPrivateKey !== undefined) {
      await step.giveKey(keys.newPrivateKey);
      state.replacingKey = false;
    }
    if (seen.isMoving) {
      try {
        await this.#closeEarlierOnes(access, seen.oldRegions);
      } catch (error) {
        throw checkFailed(`${message(error)} So the service's entry isn't in the membership Action yet, and nobody can sign in. Run apply again.`);
      }
      await step.finishMove();
    }
    if (seen.isMoving || keys.newPrivateKey !== undefined) await step.readBack(false);
    await this.#tellWhenKeysStopped(revision, config.google.region);
    await this.#deletePooled([revision, ...seen.serving.filter(({ region }) => region !== config.google.region)]);

    // Step 7.
    this.#tellWhatThereIs(auth0, keys.callers, step);
    if (state.moving) {
      this.#tellNextStepsOfMove();
      state.moving = false;
    }
    const { packed } = this.#p;
    const outside = new OutsideCheck({
      address, names, isMembershipService: isMembership, waysToSignIn: config.service.signInWays, auth0: this.#p.auth0, signIn: this.#p.signIn,
      managementApp: { clientId: credentials.auth0ClientId, clientSecret: credentials.auth0ClientSecret },
      keys: keys.callers.map(({ issuer }) => ({ issuer, who: isForAction(issuer) ? 'the membership Action' : `the script key ${issuer}` })),
      otherApi: this.#otherApi,
      // What is in an image the owner named can't be seen, so a pass with it says nothing of later ones.
      onOtherApiRefused: () => {
        if (packed !== undefined) state.writeOtherApi(new Date(world.now()).toISOString(), this.#otherApiSubject(packed));
      },
      fetch: world.fetch, sleep: (ms) => this.#unlessStopped(world.sleep(ms)), now: world.now, secrets: this.#p.secrets, report,
    });
    try {
      report.doing('Checking the tokens Auth0 gives.');
      await outside.checkTokens();
      this.#stopOnFailures(outside);
      const last: LastApply = {
        ...expected, ownerAuth0UserId: auth0.ownerAuth0UserId, config, serviceName: names.service,
        chatClientId: auth0.chatClientId, adminClientId: auth0.adminClientId, regions: [config.google.region, ...seen.oldRegions],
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
      outside.tellCallers(state, isProven);
    }
    state.openedForChecks = false;
    this.#mustClose = false;
    this.#stillOpen = undefined;
    await this.#p.images.passed(image);
    await this.#deleteWhatIsOld(seen, step, databaseUrl, image, revision);
    report.line('Every check passed. The service is online.');
    return EXIT.ok;
  }

  /**
   * An earlier version's revision counts every role whatever the scopes are, so none may take a token that the entry gives.
   *
   * @spec(framework-runtime:requirements.deploy.only-intended-callers)
   */
  async #closeEarlierOnes(access: PublicAccess, regions: readonly Region[]): Promise<Region[]> {
    const { google, names } = this.#p;
    const closed: Region[] = [];
    for (const region of regions) {
      try {
        const service = await google.service(region, names.service);
        if (service === undefined || service.ingress === CLOSED) continue;
        const revision = service.latestReadyRevision === undefined ? undefined : await google.revision(region, names.service, service.latestReadyRevision);
        if (revision !== undefined && isFromThisVersion(revision)) continue;
        await access.closeIn(region);
        closed.push(region);
      } catch (error) {
        throw new Error(`The service in ${region} runs an earlier version's revision and couldn't be closed: ${message(error)}.`);
      }
    }
    return closed;
  }

  /** For a run that isn't a move, as a revision of this version serves already: the entry may be in. Says whether the service this run sets up was closed. */
  async #closeEarlierOnesFirst(access: PublicAccess, serving: Look['serving'], step: Auth0Step): Promise<boolean> {
    const regions = serving.filter((revision) => !isFromThisVersion(revision)).map(({ region }) => region);
    try {
      return (await this.#closeEarlierOnes(access, regions)).includes(this.#p.config.google.region);
    } catch (error) {
      const taken = await step.takeEntryOut().then(
        () => "The service's entry isn't in the membership Action now, so nobody can sign in. Run apply again.",
        (failure: unknown) =>
          `Its entry couldn't be taken out of the membership Action either: ${message(failure)}. So whoever can sign in to the service may get in there, whatever their roles. ` +
          "Close it in Google Cloud's console: Cloud Run, the service, Networking, Ingress, Internal. Then run apply again.",
      );
      throw checkFailed(`${message(error)} ${taken}`);
    }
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
    if (seen.found.length + adoption.length === 0 && !seen.settingsAreLost) return imports;
    const notFound = [...seen.notFound, ...notRegistered];
    const lines = [
      'Found, and would take back as made by an earlier run:',
      ...seen.found.map((f) => `- ${f.account}: ${f.kind} ${f.name}, ID ${f.id}, ${f.madeAt === undefined ? 'no date of making recorded' : `made ${f.madeAt}`}`),
      ...(adoption.length === 0 ? [] : ['MCP clients in Auth0 with no record here:', ...adoption.map((text) => `- ${text}`)]),
      notFound.length === 0 ? 'Nothing is missing.' : 'Not found, and would be made new:',
      ...notFound.map((text) => `- ${text}`),
      ...(seen.settingsAreLost
        ? ["The membership Action's settings can't be read, and are written afresh with this service's part alone. Every other service then refuses its callers until its own next apply has added it again."]
        : []),
      `Every setting on these is written again, and the login's address${this.#p.config.service.isMembershipService ? " and the membership Action's key are" : ' is'} made again.`,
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

  /** This service's APIs in Auth0. What earlier versions kept in the same state is let go of first: the setup deletes it by itself. */
  #makeApis(imports: ReadonlyMap<RootName, ImportTarget[]>, audiences: readonly string[], mayDelete?: (address: string) => boolean): Promise<void> {
    const { config, names, description, state } = this.#p;
    const ours = /^(terraform_data\.identity|auth0_resource_server(_scopes)?\.service)(\[|$)/;
    const forget = readSavedState(state.stateFile('auth0')).addresses.filter((address) => !ours.test(address));
    return this.#root('auth0', 'auth0', imports, {
      identity: identityOf(config, names), name: names.service, audiences, scopes: description.scopes, skip_consent: config.auth0.allFirstPartyAppsAreMine,
      client_access: config.service.isMembershipService ? 'deny_all' : 'require_client_grant',
    }, { forget, ...(mayDelete === undefined ? {} : { mayDelete }) });
  }

  /** Puts this run's image where Cloud Run can get it, and gives the reference to run it by. */
  async #storeImage(seen: Look): Promise<string> {
    const { given, givenSize, packed, images, report, description } = this.#p;
    this.#goOn();
    if (packed === undefined) {
      report.line(`Image: ${given!.ref}, ${(givenSize! / 1e6).toFixed(1)} MB`);
      if (description.skills.length > 0) report.line('No skill was checked: chats get the skills that this image holds.');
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

  /** An API that was just turned on, or an account just made, can take minutes to work everywhere. */
  async #whileApisStart(work: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await work();
      } catch (error) {
        const early = (error instanceof InfrastructureError || error instanceof VendorError) && /SERVICE_DISABLED|has not been used in project|does not exist/i.test(error.message);
        if (!early || attempt === 6) throw error;
        await this.#p.world.sleep(30_000);
      }
    }
  }

  async #setUpGoogle(imports: ReadonlyMap<RootName, ImportTarget[]>): Promise<void> {
    const { config, names, state } = this.#p;
    // What earlier versions kept here, which the setup deletes by itself once nothing reads it.
    const forget = readSavedState(state.stateFile('google')).addresses.filter((address) =>
      address.startsWith('google_artifact_registry_repository.') || (address.startsWith('google_secret_manager_secret') && !address.endsWith('["direct_database_url"]')));
    await this.#whileApisStart(() => this.#root('google', 'google', imports, {
      project: config.google.project, name: names.service, account_id: names.accountId, log_exclusion: names.logExclusion, apis: NEEDED_APIS,
      database_secret: names.secrets.databaseUrl,
    }, { forget }));
  }

  /** Who can read the credential, or act as the service's account. OpenTofu only adds its own bindings, so one it didn't make would stay unseen. */
  async #checkGoogleRoles(): Promise<void> {
    const { names, google, report } = this.#p;
    const account = `serviceAccount:${names.accountEmail}`;
    const problems = (await google.projectRoles(names.accountEmail)).map((role) => `the service's account ${names.accountEmail} has ${role} on the project`);
    const reader = `roles/secretmanager.secretAccessor for ${account}`;
    const own = [names.secrets.databaseUrl, names.earlier.pooledDatabaseUrl];
    for (const secret of (await google.activeSecretVersions()).keys()) {
      for (const role of await google.secretRoles(secret)) {
        const isOurs = own.includes(secret);
        const isWrong = isOurs ? role !== reader : [account, 'allUsers', 'allAuthenticatedUsers'].some((member) => role.toLowerCase().endsWith(` for ${member.toLowerCase()}`));
        if (isWrong) problems.push(`the secret ${secret} has ${role}`);
      }
    }
    for (const way of await google.waysToActAs(names.accountEmail)) problems.push(`the service's account ${names.accountEmail} has ${way}`);
    if (problems.length > 0) throw checkFailed(`Google Cloud isn't as it has to be. Take these away:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    report.line("Check: the service's account has no role on the project, and reads no other secret: passed");
    report.line("Check: only the service reads the login's address, and nobody was given its account: passed");
  }

  async #storeCredentials(toRemake: boolean): Promise<SecretVersion> {
    const { names, google, report } = this.#p;
    const secret = names.secrets.databaseUrl;
    this.#goOn();
    this.#mustGoOn = toRemake;
    let version: SecretVersion;
    if (toRemake) {
      version = await google.replaceSecret(secret, await this.#database!.remakeAddress());
      report.line(`Stored a new version of the secret ${secret}.`);
    } else {
      const [newest, ...older] = [...(await google.secretVersions(secret))].sort((a, b) => Number(b.version) - Number(a.version));
      if (newest === undefined) throw new SetupError(EXIT.other, `The secret ${secret} lost its version during the run. Run apply again.`);
      for (const old of older) await google.destroySecretVersion(old);
      version = newest;
    }
    await this.#database!.checkStoredAddress();
    return version;
  }

  async #setSpendCap(): Promise<void> {
    const { config, google, projectNumber, report, world } = this.#p;
    let caps = await google.spendCaps(projectNumber);
    for (let i = 0; caps === 'unknown' && i < 10; i++) {
      await this.#unlessStopped(world.sleep(30_000));
      caps = await google.spendCaps(projectNumber);
    }
    if (caps === 'unknown') throw new SetupError(EXIT.other, "Google's Budget API isn't on yet. Run apply again in some minutes.");
    const amount = `${SPEND_CAP} a month, in the billing account's currency`;
    if (caps.length === 0) {
      await google.makeSpendCap(SPEND_CAP);
      return report.line(`Set a spend cap on Cloud Run in ${config.google.project}, for every service in it: ${amount}.`);
    }
    const raised = new Set<string>();
    for (const cap of caps.filter((one) => one.amount < SPEND_CAP)) {
      if (await google.raiseSpendCap(cap.name, SPEND_CAP)) raised.add(cap.name);
      report.line(
        raised.has(cap.name)
          ? `Raised the spend cap on Cloud Run in ${config.google.project} from ${cap.amount} to ${amount}.` +
            // Google changes a lifted cap only by turning it on again.
            (cap.lifted ? ' It had been lifted until next month, and is on again now.' : '')
          : `The spend cap on Cloud Run in ${config.google.project} stays at ${cap.amount} ${cap.currency}: Google lets nobody change it, because it has been reached and is stopping every service in the project. ` +
            'The first run in a later month raises it.',
      );
    }
    if (caps.every((cap) => cap.amount > SPEND_CAP)) {
      report.line(`The spend cap on Cloud Run in ${config.google.project} is ${Math.min(...caps.map((cap) => cap.amount))} ${caps[0]!.currency} a month, as you set it. The setup's own would be ${SPEND_CAP}.`);
    }
    if (caps.some((cap) => cap.lifted && !raised.has(cap.name))) report.line('NOTE: a spend cap on Cloud Run has been lifted until next month, so nothing stops the cost until then.');
  }

  async #startRevision(
    imports: ReadonlyMap<RootName, ImportTarget[]>, databaseUrl: SecretVersion, auth0: Auth0Result, image: string, callers: readonly FixedCaller[],
  ): Promise<Revision> {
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
          ...(callers.length === 0 ? {} : { [variables.fixedCallerIssuers!]: fixedCallersSetting(callers) }),
          ...(variables.signInApp === undefined ? {} : { [variables.signInApp]: signInAppSetting(address, auth0.adminClientId!) }),
        },
        secret_settings: { [variables.databaseUrl]: databaseUrl },
        revision_marker: marker,
      });
    this.#whoServes = undefined;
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
    let serving: string;
    for (let i = 0; ; i++) {
      const now = await google.service(region, names.service);
      if (now?.settled === true && now.latestReadyRevision !== undefined && now.latestReadyRevision === now.latestCreatedRevision) {
        if (now.latestReadyRevision !== before?.latestReadyRevision) report.line(`Started the revision ${now.latestReadyRevision}.`);
        serving = now.latestReadyRevision;
        // It looks for the key table in its new place, whatever happens next.
        this.#whoServes = 'this version';
        this.#tookOver = serving;
        break;
      }
      if (now?.failure !== undefined || i === 60) throw await this.#revisionFailed(now?.latestCreatedRevision ?? 'unknown', now?.failure ?? 'it took too long');
      await world.sleep(5000);
    }
    // The mark goes only now: a run that stopped before this starts another revision next time.
    await this.#database!.clearMark();

    const domain = config.service.customDomain;
    if (domain !== undefined && (await google.domainMapping(region, domain)) === undefined) {
      const elsewhere = readOldRegions(this.#p).length > 0;
      await google.mapDomain(region, names.service, domain, elsewhere);
      report.line(`Mapped the domain ${domain} to the service.`);
    }
    const revision = await google.revision(region, names.service, serving);
    if (revision === undefined) throw checkFailed(`The revision ${serving} couldn't be read back.`);
    return revision;
  }

  async #revisionFailed(revision: string, why: string): Promise<SetupError> {
    const table = (await this.#p.google.revisionBlamesRuntimeTables(revision))
      ? ` Its log names one of the runtime's tables in ${RUNTIME_SCHEMA} or the record history, which doesn't fit the service's version of the runtime. The setup never changes a table that is there.`
      : '';
    return new SetupError(
      EXIT.databaseOrRevision,
      `The new revision ${revision} didn't start, and the one before it, if any, keeps serving.${table} Its log in Google Cloud's console says why. ${why}`.trim(),
    );
  }

  /**
   * What the revision that serves runs as, and whose tokens it takes.
   *
   * @spec(framework-runtime:requirements.deploy.script-keys)
   * @spec(framework-runtime:requirements.deploy.only-intended-callers)
   */
  #checkRevision(revision: Revision, callers: readonly FixedCaller[]): void {
    const { names, address, description: { variables }, report } = this.#p;
    if (revision.serviceAccount !== names.accountEmail) {
      throw checkFailed(`The revision ${revision.name} runs as ${revision.serviceAccount || 'the Compute Engine default account'} and not as ${names.accountEmail}.`);
    }
    const strangers: string[] = [];
    const differences: string[] = [];
    const wantedIssuers = trustedIssuersSetting(address);
    const issuers = listIn(revision.settings[variables.trustedIssuers]);
    const [wantedIssuer] = JSON.parse(wantedIssuers) as [Record<string, unknown>];
    if (issuers === undefined) differences.push("the issuers it trusts can't be read");
    else {
      strangers.push(...issuers.filter((one) => !isSame(one, wantedIssuer)).map((one) => `the issuer ${shownIssuer(one)} with the keys at ${String(one['keysUrl'])}`));
      if (!issuers.some((one) => isSame(one, wantedIssuer))) differences.push("it doesn't trust the Auth0 tenant as it should");
    }
    const setting = variables.fixedCallerIssuers === undefined ? undefined : revision.settings[variables.fixedCallerIssuers];
    const found = setting === undefined ? [] : listIn(setting);
    if (found === undefined) differences.push("the script keys it takes can't be read");
    else {
      const keyOf = (one: Setting): string => {
        const { x, y } = (one['publicKey'] ?? {}) as Setting;
        return `${String(one['issuer'])} ${pointOf({ x: String(x), y: String(y) })}`;
      };
      const wanted = new Map(callers.map((caller) => [keyOf(caller as unknown as Record<string, unknown>), caller]));
      for (const one of found) {
        const right = wanted.get(keyOf(one));
        if (right === undefined) strangers.push(`the key of ${shownIssuer(one)}`);
        else if (!isSame(one, right)) differences.push(`the key of ${shownIssuer(one)} counts for something else than the config says`);
        wanted.delete(keyOf(one));
      }
      for (const caller of wanted.values()) differences.push(`it doesn't take the key of ${caller.issuer}`);
    }
    if (strangers.length > 0) throw new WayIn(`The revision ${revision.name} trusts what this config doesn't name:\n${[...strangers, ...differences].map((p) => `- ${p}`).join('\n')}`);
    if (differences.length > 0) throw checkFailed(`The revision ${revision.name} doesn't take the keys it should:\n${differences.map((p) => `- ${p}`).join('\n')}`);
    report.line("Check: the service runs as its own account, and takes the keys it should and no others: passed");
  }

  /**
   * For each key this run took out, when the last revision that took it stopped getting requests.
   *
   * @spec(framework-runtime:requirements.deploy.script-keys)
   */
  async #tellWhenKeysStopped(serving: Revision, region: Region): Promise<void> {
    const { google, names, report } = this.#p;
    const here = this.#keysToGo.filter((key) => key.region === region);
    if (here.length === 0) return;
    const [{ revision }] = here as [KeyToGo];
    if (revision === serving.name) throw checkFailed(`The revision ${revision} still serves, and takes a key that was taken out.`);
    report.doing(`Waiting until the revision ${revision} gets no more requests.`);
    const at = await google.stoppedServingAt(region, names.service, revision);
    // Whatever Google says of the time, the new revision has all the traffic by now.
    this.#keysToGo = this.#keysToGo.filter((key) => key.region !== region);
    if (at === undefined) throw checkFailed(`Google doesn't say when the revision ${revision} stopped getting requests, so the setup can't say since when ${here.map(({ issuer }) => keyTitle(issuer)).join(' and ')} is refused.`);
    for (const { issuer } of here) {
      report.line(`Took out ${keyTitle(issuer)}. The last revision that took it, ${revision}, stopped getting requests at ${at}. A request that was running then may have gone on for 60 seconds at most.`);
    }
  }

  /** Deletes the pooled address that an earlier version stored, once no revision that serves reads it. */
  async #deletePooled(serving: readonly Revision[]): Promise<void> {
    const { google, report } = this.#p;
    if (this.#pooled === undefined) return;
    const { secret } = this.#pooled;
    const readBy = serving.find(({ secrets }) => secrets.includes(secret))?.name;
    this.#pooled = { secret, readBy };
    if (readBy !== undefined) return;
    await google.deleteSecret(secret);
    this.#pooled = undefined;
    report.line(
      `Deleted the secret ${secret}, the pooled address of the login. No earlier revision can start any more, nor any image made before the service had one address, with --image either. ` +
        'There is no way back until a later run with another image has passed every check.',
    );
  }

  #tellWhatThereIs(auth0: Auth0Result, callers: readonly FixedCaller[], step: Auth0Step): void {
    const { config, address, description, report } = this.#p;
    const { scopes } = description;
    report.line(`Address: ${address.origin}\nAudience: ${address.audience}\nThe audience is also the MCP address to give a client.`);
    if (auth0.adminClientId !== null) report.line(`Admin page: ${adminPage(address)}`);
    if (auth0.chatClientId !== null) {
      report.line(`The client ID to paste into a chat client: ${auth0.chatClientId}, ${CHAT_APP.who}'s, for every service.`);
      report.line(
        `For a script that a person starts:\n- client ID: ${auth0.chatClientId}\n- return address: ${SIGN_IN_CALLBACK}\n- issuer: ${address.issuer}\n- audience: ${address.audience}\n` +
          `- scopes: ${[scopes.read, scopes.write, scopes.admin].join(' ')}`,
      );
    }
    for (const { issuer, caller, lastDay } of callers.filter((one) => !isForAction(one.issuer))) {
      const key = config.service.scriptKeys.find((one) => issuer.endsWith(`/${one.name}`))!;
      report.line(
        `The script key ${key.name}, as the service takes it:\n- issuer: ${issuer}\n- audience: ${address.audience}\n- roles: ${caller.roles.join(', ')}\n- access: ${key.access}\n` +
          `- tenant: ${caller.tenantId}\n- last day: ${lastDay ?? 'none'}${key.hasOwnTenant ? '' : `\n- That tenant is somebody else's: whoever holds the key can ${key.access === 'read' ? 'read' : 'read and change'} its data, as far as the roles allow.`}`,
      );
    }
    const offering = (way: string): string => step.entries.filter((entry) => waysOf(entry).includes(way)).map(({ name }) => name).join(', ');
    report.line(
      `Ways of signing in, and which services offer each. No service's safety depends on that:\n${(['google', 'discord', 'password'] as const)
        .map((way) => `- ${way}: ${offering(way) || (way === 'google' ? 'on for every service' : 'none')}`).join('\n')}`,
    );
    for (const url of config.auth0.chatReturnAddresses) {
      report.line(
        `WARNING: ${url} is in auth0.chat-return-addresses. Whoever controls it is trusted, for every service but the membership service and for every person let in, with what that person may do through chat, ` +
          "and with giving a sign-in only to the person who started it. The second isn't documented for Claude." +
          (url.startsWith('http://') ? ' A program on that machine that listens on its port could receive a sign-in code.' : '') +
          (new URL(url).hostname === 'localhost'
            ? ' localhost is both 127.0.0.1 and [::1], so a program listening on that port at either one could, and a browser that looks the name up goes wherever that machine says localhost is.'
            : ''),
      );
    }
  }

  #tellNextStepsOfMove(): void {
    const { config, names, report } = this.#p;
    report.line([
      `${names.service} has moved to the membership Action. Nobody gets in yet, and its data is as it was. Next, in this order:`,
      '1. Try to sign in to the service. It is refused, and that makes the service known to the membership service.',
      '2. On the admin page of the membership service, let your own address in to this service, as its admin.',
      '3. Sign in to the service, which makes your account.',
      `4. In the membership service, give that account and its tenancy group the IDs in owner.user-id and owner.household-id${
        config.owner.userId === undefined ? ', which this config lacks: they are the ones its data is kept under' : ''}, and sign in again, before you add anything.`,
      '5. Run confirm-sign-in.',
      "6. Give each chat client the new client ID, unless it is a named client.",
      '7. Move each script to a sign-in of a person, or to a key of its own (add-script-key).',
    ].join('\n'));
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

  /** Last of all, once every check has passed: the old API with its grants, old domains, the service in an old region and old image repositories. */
  async #deleteWhatIsOld(seen: Look, step: Auth0Step, databaseUrl: SecretVersion, image: string, revision: Revision): Promise<void> {
    const { config, names, address, google, state, infrastructure, report, images, world } = this.#p;
    const { region, project } = config.google;
    if (seen.oldAudiences.length > 0) {
      await step.forgetAudiences(seen.oldAudiences);
      const old = new Set(seen.oldAudiences.map((audience) => `auth0_resource_server.service[${JSON.stringify(audience)}]`));
      await this.#makeApis(new Map(), [address.audience], (resource) => old.has(resource));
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
          secret_settings: { DATABASE_URL: databaseUrl }, revision_marker: 'old',
        },
      });
      state.removeState(cloudRunState(old));
      report.line(`Deleted the old service in ${old}.`);
      for (const { issuer } of this.#keysToGo.filter((key) => key.region === old)) report.line(`Took out ${keyTitle(issuer)}: the last service that took it was deleted at ${new Date(world.now()).toISOString()}.`);
      this.#keysToGo = this.#keysToGo.filter((key) => key.region !== old);
    }
    await this.#deletePooled([revision]);
    await images.deleteEarlier(image);
  }
}

const costText = ({ cost }: Look): string => costLines(cost, `${SPEND_CAP} a month in the billing account's currency, or what you set it to if that is higher`);

type Setting = Record<string, unknown>;

/** A list of objects in a setting of a revision, or undefined when it isn't one. */
function listIn(text: string | undefined): Setting[] | undefined {
  try {
    const list: unknown = JSON.parse(text ?? '');
    return Array.isArray(list) && list.every((one) => typeof one === 'object' && one !== null) ? (list as Setting[]) : undefined;
  } catch {
    return undefined;
  }
}
const isSame = (found: unknown, wanted: unknown): boolean => JSON.stringify(found) === JSON.stringify(wanted);
const shownIssuer = (one: Setting): string => String(one['issuer']).slice(0, 200);

/** The keys that a revision takes besides the tenant's own, as far as they can be read. */
const callersIn = (revision: Revision, variable: string | undefined): FixedCaller[] =>
  ((variable === undefined ? undefined : listIn(revision.settings[variable])) ?? [])
    .filter((one) => typeof one['issuer'] === 'string' && typeof (one['publicKey'] as Setting | undefined)?.['x'] === 'string' && typeof (one['publicKey'] as Setting)['y'] === 'string') as unknown as FixedCaller[];

const readOldRegions = ({ state, config }: Parts): Region[] =>
  REGIONS.filter((region) => region !== config.google.region && readSavedState(state.stateFile(cloudRunState(region))).has(SERVICE));

const message = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');
