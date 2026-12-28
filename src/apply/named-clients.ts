import type { Address } from '../address.ts';
import { endAgreements, hasAgreements, takeAccessAway, type Waiting } from '../auth0/client-access.ts';
import { isGoogleSignIn, takeOffConnections } from '../auth0/connections.ts';
import {
  CONFIRMATION_IS_OFF, clientProblems, describeClient, descriptionChanges, descriptionLines, hasDescription, registeredByAdmin, registeredItself, returnsToLoopback, settingProblems,
  settingsToWrite, skipsConfirmation, unfixableProblems, type Described,
} from '../auth0/named-clients.ts';
import type { Config } from '../config.ts';
import { VendorError } from '../http.ts';
import type { Report } from '../report.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import { EXIT, SetupError, badInput, checkFailed, refused, type ExitCode } from '../setup-error.ts';
import type { ClientDescription, ClientRecord, ClientSetting, StateDir } from '../state-dir.ts';
import { shownReason, type Auth0Api, type Auth0Client, type Auth0Grant, type Auth0Management, type TenantSettings } from '../vendors/auth0.ts';
import { WayIn } from './way-in.ts';

export interface ClientsOptions {
  readonly config: Config;
  readonly address: Address;
  readonly scopes: ServiceDescription['scopes'];
  readonly state: StateDir;
  readonly auth0: Auth0Management;
  readonly report: Report;
  readonly adopt: boolean;
  /** The clients given with --accept-client. */
  readonly accept: ReadonlySet<string>;
  readonly waiting: Waiting;
}

/** What step 3 read of the tenant. */
export interface Tenant {
  readonly settings: TenantSettings;
  readonly clients: readonly Auth0Client[];
  readonly apis: readonly Auth0Api[];
  /** This service's APIs that are there: the one of this run, and with --new-api the ones before it. */
  readonly audiences: readonly string[];
  /** Every grant on those. */
  readonly grants: readonly Auth0Grant[];
}

interface Plan {
  readonly address: string;
  /**
   * connect: it has or gets its grant, and is registered if it isn't there.
   * accept: what --accept-client does. hold: it must be accepted, so it
   * gets nothing. cut off: something is wrong with it, so it loses its
   * access and the run fails. remove: the config no longer names it.
   */
  readonly action: 'connect' | 'accept' | 'hold' | 'cut off' | 'remove';
  /** The client in the tenant when the run started. */
  readonly client: Auth0Client | undefined;
  /** What the client is to be like. Undefined only where nothing hangs on it, or it isn't known yet. */
  readonly description?: ClientDescription;
  /** Why it loses its access. */
  readonly problems?: readonly string[];
  /** Why it must be accepted. */
  readonly held?: string;
  /** Whether what access it has goes before it gets any. */
  readonly clearFirst?: boolean;
  /** What is wrong with its grant here, when that alone is why its access is made afresh. */
  readonly oddGrant?: string;
  /** Whether it was named again while its removal hadn't finished. */
  readonly namedAgain?: boolean;
  /** Whether it is recorded, and Auth0 no longer had it. */
  readonly wasGone?: boolean;
  /** For accept: the client in Auth0 is as it has to be already. */
  readonly isUpToDate?: boolean;
  /** What --adopt makes of it, when there is no record. */
  readonly adopted?: 'taken on' | 'held' | 'removed' | 'new';
  /** Its grants on other services' APIs. Undefined when step 3 didn't look, or got no answer. */
  readonly elsewhere?: readonly string[];
  /** What stdout says of its description. */
  readonly notes?: readonly string[];
}

/** Access that should be gone and may not be. */
interface AccessLeft {
  /** Whether the run saw a grant or an agreement. */
  readonly isSeen: boolean;
  readonly text: string;
}

const SETTING_NAMES: Readonly<Record<ClientSetting, string>> = {
  client_id_metadata_document_supported: 'knowing a client by the address of its description (client_id_metadata_document_supported)',
  is_domain_connection: 'Google sign-in being open to every third-party app (domain level)',
};
export const TAKE_BACK =
  "User Management, Users, the person, Authorized Applications. A person has no page of their own for it.";

const isAccepted = (record: ClientRecord | undefined): record is ClientRecord & { description: ClientDescription } =>
  record !== undefined && (record.state === 'unproven' || record.state === 'proven') && record.description !== null;
const bullets = (lines: readonly string[]): string => lines.map((line) => `\n- ${line}`).join('');
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');

/** Whether a grant is exactly the one a named client gets. */
export const isClientGrant = (grant: Auth0Grant, clientId: string, scopes: ServiceDescription['scopes']): boolean =>
  grant.client_id === clientId && grant.subject_type === 'user' && !grant.default_for && grant.allow_all_scopes !== true &&
  JSON.stringify([...(grant.scope ?? [])].sort()) === JSON.stringify([scopes.read, scopes.write].sort());

/** What is wrong with a client's grants here, or undefined when each API it has one on has the right one, and there is one at all. */
function grantProblem(its: readonly Auth0Grant[], clientId: string, scopes: ServiceDescription['scopes']): string | undefined {
  if (its.length === 0) return 'had no grant here';
  const wrong = its.find((grant) => !isClientGrant(grant, clientId, scopes));
  if (wrong !== undefined) {
    const has = wrong.allow_all_scopes === true ? 'every scope of the API' : (wrong.scope ?? []).map(shownReason).join(', ') || 'no scope';
    return `had a grant here for ${wrong.subject_type === 'user' ? 'people' : 'itself'}, with ${has}, and not one for people with ${scopes.read}, ${scopes.write}`;
  }
  return new Set(its.map((grant) => grant.audience)).size < its.length ? 'had more than one grant on one API here' : undefined;
}

/**
 * The MCP clients the owner names by address, over one `apply`.
 *
 * @spec(framework-runtime:requirements.deploy.connects-by-address)
 */
export class NamedClients {
  readonly #o: ClientsOptions;
  #tenant: Tenant;
  #today = new Map<string, Described>();
  #plans: Plan[] = [];
  #input: string[] = [];
  #refusals: string[] = [];
  /** Clients whose description decides something, and that Auth0 doesn't read while its setting is off. */
  #unread = new Set<string>();
  #turnedOnForPreview = false;
  /** Clients the last `apply` named that had no record when this run started, though `apply` always leaves one. */
  readonly #lostRecord = new Set<string>();
  /** Those stdout has warned of. */
  readonly #warnedOf = new Set<string>();
  /** Clients, by ID, that step 3 saw an agreement to. */
  readonly #seenAgreements = new Set<string>();
  /** Clients, by ID, that this run deletes from the tenant. */
  #deleted: ReadonlySet<string> = new Set();
  /** Clients whose grant here had the admin scope, which no named client may have. */
  readonly #hadAdminScope = new Set<string>();
  /** What became of a client in this run that people should be told of before they agree. */
  readonly #news = new Map<string, 'registered' | 'taken on' | 'accepted'>();

  private constructor(options: ClientsOptions, tenant: Tenant) {
    this.#o = options;
    this.#tenant = tenant;
  }

  /** Step 3: reads the descriptions and works out what is to become of each client. Changes nothing. */
  static async look(options: ClientsOptions, tenant: Tenant): Promise<NamedClients> {
    const clients = new NamedClients(options, tenant);
    const { config, state } = options;
    const without = config.service.namedClients.filter((address) => state.client(address) === undefined);
    if (without.length > 0) for (const address of state.lastNamedClients()) if (without.includes(address)) clients.#lostRecord.add(address);
    await clients.#judge();
    return clients;
  }

  /** What ends the run with code 2, and with code 3. */
  get badInput(): readonly string[] {
    return this.#input;
  }
  /** Whether one that may return to a loopback address loses access it still has. That comes before a refusal over Auth0 asking for no confirmation. */
  get losesLoopbackAccess(): boolean {
    return this.#plans.some(({ action, client }) =>
      client !== undefined && (action === 'cut off' || action === 'hold' || action === 'remove') && returnsToLoopback(client.callbacks) && this.#hadAccessHere(client.client_id));
  }
  get refusals(): readonly string[] {
    return this.#refusals;
  }
  /** Apps this run makes, less the ones it deletes before. */
  get moreApps(): number {
    const made = this.#plans.filter((plan) => (plan.action === 'connect' || plan.action === 'accept') && plan.client === undefined).length;
    return made - this.#plans.filter(isDeleted).length;
  }

  async #describe(address: string, isNeeded: boolean): Promise<Described> {
    let today = this.#today.get(address);
    if (today === undefined) {
      try {
        today = await describeClient(this.#o.auth0, address, this.#tenant.settings.client_id_metadata_document_supported === true);
      } catch (error) {
        if (isNeeded || !(error instanceof VendorError)) throw error;
        return { kind: 'unreadable', why: error.message };
      }
      this.#today.set(address, today);
    }
    if (isNeeded && today.kind === 'setting is off') this.#unread.add(address);
    return today;
  }

  async #judge(): Promise<void> {
    const { config, state, adopt, auth0 } = this.#o;
    const { clients, grants } = this.#tenant;
    this.#plans = [];
    this.#input = [];
    this.#refusals = [];
    this.#unread.clear();
    const named = config.service.namedClients;
    for (const address of named) this.#plans.push(await this.#judgeNamed(address));

    const records = state.clients();
    for (const { address } of records) {
      if (!named.includes(address)) this.#plans.push(await this.#toRemove(address, clients.find((client) => client.external_client_id === address)));
    }
    if (adopt) {
      for (const client of clients) {
        const address = client.external_client_id;
        if (address === undefined || !registeredByAdmin(client) || named.includes(address) || records.some((record) => record.address === address)) continue;
        if (grants.some((grant) => grant.client_id === client.client_id)) this.#plans.push({ ...(await this.#toRemove(address, client)), adopted: 'removed' });
      }
    }

    const signsPeopleIn = (plan: Plan): boolean => plan.action === 'connect' || plan.action === 'accept' || (plan.action === 'cut off' && plan.namedAgain !== true);
    if (!this.#plans.some(signsPeopleIn)) return;
    const rules = await auth0.enabledRules();
    if (rules.length === 0) return;
    const text = `Auth0 refuses every sign-in through a third-party app, which a named client is, while a Rule is on: ${rules.map((rule) => `${rule.name}, ${rule.id}`).join('; ')}. ` +
      'That holds for one in auth0.known-items too. Turn it off, or stop naming the client.';
    // One named again still has access to lose, so that goes first and the run fails after it.
    this.#plans = this.#plans.map((plan) => (plan.action === 'connect' && plan.namedAgain === true ? { ...plan, action: 'cut off', problems: [text] } : plan));
    if (this.#plans.some(signsPeopleIn)) this.#refusals.push(text);
  }

  async #toRemove(address: string, client: Auth0Client | undefined): Promise<Plan> {
    if (client === undefined) return { address, action: 'remove', client, elsewhere: [] };
    try {
      return { address, action: 'remove', client, elsewhere: await this.#elsewhere(client) };
    } catch (error) {
      // Step 4 looks again, before it takes the access away, and says what it couldn't see.
      if (!(error instanceof VendorError)) throw error;
      return { address, action: 'remove', client };
    }
  }

  async #elsewhere(client: Auth0Client): Promise<string[]> {
    const { audiences } = this.#tenant;
    const found = (await this.#o.auth0.grantsOf(client.client_id)).map((grant) => grant.audience);
    return [...new Set(found)].filter((audience) => !audiences.includes(audience) && audience !== this.#o.address.audience);
  }
  #apiName(audience: string): string {
    const name = this.#tenant.apis.find((api) => api.identifier === audience)?.name;
    return name === undefined ? audience : `${shownReason(name)} (${audience})`;
  }

  async #judgeNamed(address: string): Promise<Plan> {
    const { state, adopt, accept } = this.#o;
    const { clients, grants, settings } = this.#tenant;
    const record = state.client(address);
    const client = clients.find((c) => c.external_client_id === address);
    const its = grants.filter((grant) => client !== undefined && grant.client_id === client.client_id);
    const isAdopting = adopt && (record === undefined || record.state === 'started');
    const isAccepting = accept.has(address);
    const unconfirmed = skipsConfirmation(settings);
    // One of another shape than the setup's goes, and the right one is made afresh.
    const oddGrant = client === undefined ? undefined : grantProblem(its, client.client_id, this.#o.scopes);
    if (its.some((grant) => grant.allow_all_scopes === true || grant.scope?.includes(this.#o.scopes.admin))) this.#hadAdminScope.add(address);
    const odd = oddGrant === undefined ? {} : { oddGrant, clearFirst: true };

    let held = record?.mustBeAccepted ?? undefined;
    let isHeldNow = false;
    if (held === undefined && isAdopting && client !== undefined) {
      held = await this.#whyAdoptHolds(address, client, its.length > 0, isAccepting);
      isHeldNow = held !== undefined;
    }
    if (!adopt && record === undefined && client !== undefined && its.length === 0 && this.#lostRecord.has(address)) {
      held = 'the last apply named it, it is in the Auth0 tenant without access here, and there is no record of it. A failed confirm-client whose record was lost may be why';
    }
    const adopted: Plan['adopted'] = isHeldNow ? 'held' : isAdopting && record?.mustBeAccepted == null ? (client === undefined ? 'new' : 'taken on') : undefined;
    const base = { address, client, ...(adopted === undefined ? {} : { adopted }), ...(held === undefined ? {} : { held }) } as const;
    if (isAccepting) return this.#judgeAccepting(base, record, its);
    if (held !== undefined) return { ...base, action: 'hold' };

    const refusals: string[] = [];
    const input: string[] = [];
    const loopback = (...descriptions: (readonly string[] | undefined)[]): boolean => unconfirmed && descriptions.some(returnsToLoopback);
    const unconfirmedText = `${CONFIRMATION_IS_OFF}, and ${address} may return to one. Turn the confirmation on again in Auth0. No longer naming the client takes its access away, but doesn't let a run go on.`;

    if (isAccepted(record)) {
      const { description } = record;
      if (client !== undefined && client.client_id === record.clientId) {
        const problems = clientProblems(client, address, description);
        const notes = this.#notesOnToday(address, description, await this.#describe(address, false));
        if (problems.length > 0) return { ...base, action: 'cut off', description, problems, notes };
        if (loopback(client.callbacks)) {
          if (its.length > 0) return { ...base, action: 'cut off', description, problems: [unconfirmedText], notes };
          this.#refusals.push(unconfirmedText);
        }
        return { ...base, action: 'connect', description, notes, ...odd };
      }
      // Gone from Auth0, or registered there again by somebody else.
      const today = await this.#describe(address, true);
      if (today.kind === 'usable') {
        const changes = descriptionChanges(description, today.description);
        if (changes.length > 0) {
          refusals.push(`${address} is gone from Auth0, and its description has changed since you accepted it:${changes.map((c) => `\n    ${c}`).join('')}\n  Give --accept-client ${address} to take the new one, or stop naming it.`);
        }
      } else if (today.kind !== 'setting is off') input.push(`${address} is gone from Auth0, and ${unusable(today)}.`);
      if (loopback(description.callbacks, client?.callbacks)) refusals.push(unconfirmedText);
      const wrong = client === undefined ? [] : clientProblems(client, address, description);
      if (wrong.length > 0) wrong.push(`it is in Auth0 as ${client!.client_id} and not as the recorded ${record.clientId}, so a run that stopped, or somebody else, registered it again`);
      const problems = [...input, ...refusals, ...wrong];
      if (client !== undefined && problems.length > 0 && (its.length > 0 || input.length + refusals.length === 0)) return { ...base, action: 'cut off', description, problems };
      this.#input.push(...input);
      this.#refusals.push(...refusals);
      return { ...base, action: 'connect', description, wasGone: true, clearFirst: its.length > 0 };
    }

    // Nothing of it has been accepted here yet, so naming it takes it as it is today.
    const today = await this.#describe(address, true);
    const description = today.kind === 'usable' ? today.description : undefined;
    if (adopted === 'taken on') {
      const rest = { ...base, ...(description === undefined ? {} : { description }) };
      if (loopback(client!.callbacks)) return { ...rest, action: 'cut off', problems: [unconfirmedText] };
      return { ...rest, action: 'connect', ...odd };
    }
    if (today.kind === 'unreadable' || today.kind === 'unusable') input.push(`The client ${address} can't be named: ${unusable(today)}.`);
    if (client !== undefined) {
      const unfixable = unfixableProblems(client);
      const problems = description === undefined ? settingProblems(client, address) : clientProblems(client, address, description);
      if (problems.length > 0) {
        refusals.push(
          `The client ${address} is in the Auth0 tenant already, as ${client.client_id}, and isn't as it has to be:${problems.map((p) => `\n    ${p}`).join('')}\n  ${record?.state === 'started' ? 'A run that stopped after registering it may be why. ' : ''}` +
            (unfixable.length > 0 ? unfixable.map(({ wayOut }) => wayOut).join(' ') : `--accept-client ${address} puts that right, for every service in the tenant.`),
        );
      }
    }
    if (loopback(client?.callbacks, description?.callbacks)) refusals.push(unconfirmedText);
    const namedAgain = record?.state === 'being removed' && client !== undefined && (its.length > 0 || (await this.#mayHaveAgreements(client.client_id)));
    const rest = { ...base, ...(description === undefined ? {} : { description }), namedAgain };
    // Not for a description alone that can't be read: that says nothing of the client.
    if ((namedAgain && input.length > 0) || ((namedAgain || its.length > 0) && refusals.length > 0)) return { ...rest, action: 'cut off', problems: [...input, ...refusals] };
    this.#input.push(...input);
    this.#refusals.push(...refusals);
    return { ...rest, action: 'connect', clearFirst: its.length > 0 || namedAgain };
  }

  /** Whether anybody's agreement to it is left here. No answer counts as a yes: step 4 looks again, and says what it couldn't see. */
  async #mayHaveAgreements(clientId: string): Promise<boolean> {
    try {
      const has = await hasAgreements(this.#o.auth0, clientId, this.#tenant.audiences);
      if (has) this.#seenAgreements.add(clientId);
      return has;
    } catch (error) {
      if (error instanceof VendorError) return true;
      throw error;
    }
  }

  /** Why --adopt doesn't give a client without a record its access, or undefined when it does. */
  async #whyAdoptHolds(address: string, client: Auth0Client, hasGrant: boolean, isAccepting: boolean): Promise<string | undefined> {
    if (!hasGrant) return 'it was in the Auth0 tenant without access here when --adopt found it, and a failed confirm-client whose record was lost with the folder may be why';
    const problems = settingProblems(client, address);
    if (problems.length > 0) return `--adopt found that it isn't as it has to be: ${problems.join('; ')}`;
    const today = await this.#describe(address, true);
    if (today.kind === 'unusable') return `--adopt found that ${unusable(today)}`;
    if (today.kind === 'usable') {
      const differences = clientProblems(client, address, today.description);
      return differences.length === 0 ? undefined : `--adopt found that it no longer equals its description of today: ${differences.join('; ')}`;
    }
    if (today.kind === 'unreadable' && !isAccepting) {
      this.#input.push(`${address} has access here, there is no record of it, and ${unusable(today)}. Run it again later, or stop naming the client, which takes its access away.`);
    }
    return undefined;
  }

  async #judgeAccepting(base: Pick<Plan, 'address' | 'client' | 'held' | 'adopted'>, record: ClientRecord | undefined, its: readonly Auth0Grant[]): Promise<Plan> {
    const { address, client, held } = base;
    if (client !== undefined) {
      for (const { problem, wayOut } of unfixableProblems(client)) this.#refusals.push(`--accept-client can't put ${address} right: ${problem}. ${wayOut}`);
    }
    const today = await this.#describe(address, true);
    if (today.kind === 'unreadable' || today.kind === 'unusable') this.#input.push(`--accept-client can't take ${address}: ${unusable(today)}.`);
    const description = today.kind === 'usable' ? today.description : undefined;
    if (skipsConfirmation(this.#tenant.settings) && [client?.callbacks, description?.callbacks].some(returnsToLoopback)) {
      this.#refusals.push(`--accept-client can't put ${address} right while ${CONFIRMATION_IS_OFF}: it may return to one. Turn the confirmation on again in Auth0.`);
    }
    if (description === undefined) return { ...base, action: 'accept' };
    const isUpToDate = client !== undefined && clientProblems(client, address, description).length === 0;
    if (
      held === undefined && isUpToDate && isAccepted(record) && record.clientId === client.client_id && descriptionChanges(record.description, description).length === 0 &&
      its.length > 0 && its.every((grant) => isClientGrant(grant, client.client_id, this.#o.scopes))
    ) {
      return { ...base, action: 'connect', description, notes: ['There is nothing to accept: it is as recorded, equals its description of today and has its access. So there was nothing to do for --accept-client.'] };
    }
    return { ...base, action: 'accept', description, isUpToDate, elsewhere: client === undefined ? [] : await this.#elsewhere(client) };
  }

  #notesOnToday(address: string, accepted: ClientDescription, today: Described): string[] {
    if (today.kind !== 'usable') return [`The setup couldn't see whether its description has changed: ${unusable(today)}.`];
    const changes = descriptionChanges(accepted, today.description);
    if (changes.length === 0) return [];
    return [`ITS DESCRIPTION HAS CHANGED, and the one you accepted stays in use until you run apply with --accept-client ${address}:${changes.map((c) => `\n    ${c}`).join('')}`];
  }

  /** The step 3 way out: whether Auth0 has to be told to read descriptions before this run can judge one. */
  get needsSettingForPreview(): boolean {
    return this.#unread.size > 0;
  }

  /** Turns that setting on, once every other reason to refuse is ruled out, and judges again. */
  async previewWithSettingOn(): Promise<void> {
    const { auth0, report, waiting, state } = this.#o;
    const setting: ClientSetting = 'client_id_metadata_document_supported';
    // The records written now are all that the next run sees, if this one is refused.
    this.#warnOfLostRecords(this.#unread);
    for (const address of this.#unread) this.#note(address, [setting], state.client(address)?.state === 'being removed');
    // Before the call, which can fail after Auth0 has done it.
    this.#turnedOnForPreview = true;
    report.doing(`Auth0 reads no client's description while its setting ${setting} is off, so it is turned on now.`);
    await auth0.setClientsByAddress(true);
    this.#tenant = { ...this.#tenant, settings: { ...this.#tenant.settings, client_id_metadata_document_supported: true } };
    for (let attempt = 1; ; attempt++) {
      for (const [address, today] of this.#today) if (today.kind === 'setting is off' || today.kind === 'unreadable') this.#today.delete(address);
      await this.#judge();
      // Auth0 may take a moment to go by it. A description that really can't be read is asked for a few times more for that.
      if (this.#input.length === 0 || attempt === 3) break;
      await waiting.sleep(3000);
    }
    if (this.#input.length > 0) throw badInput(`The named clients can't be used:${bullets([...this.#input, ...this.#refusals])}`);
    if (this.#refusals.length > 0) throw refused(`Refused:${bullets(this.#refusals)}`);
  }

  /** After a refusal: puts the setting back if this run turned it on. Gives what stderr has to say of it. */
  async undoPreview(): Promise<string | undefined> {
    if (!this.#turnedOnForPreview) return undefined;
    const { auth0 } = this.#o;
    const what = "For a preview, this run had turned on the Auth0 tenant's setting client_id_metadata_document_supported";
    if ((await auth0.clients()).some(isByAddress)) return `${what}. It stays on, because the tenant has a client registered by address.`;
    await auth0.setClientsByAddress(false);
    this.#turnedOnForPreview = false;
    return `${what}, and turned it off again.`;
  }

  /** Writes which settings are about to be turned on for a client, and loses nothing the owner accepted. */
  #note(address: string, settings: readonly ClientSetting[], keepState = false): void {
    const { state } = this.#o;
    const record = state.client(address);
    if (record !== undefined && (keepState || isAccepted(record))) return state.writeClient({ ...record, settings });
    const client = this.#tenant.clients.find((c) => c.external_client_id === address);
    state.writeClient({
      address, date: this.#date(), clientId: client?.client_id ?? null, state: 'started', description: null, settings,
      mustBeAccepted: record?.mustBeAccepted ?? this.#plans.find((plan) => plan.address === address)?.held ?? null,
    });
  }
  #date(): string {
    return new Date(this.#o.waiting.now()).toISOString();
  }

  /** What --adopt would do with the clients, for the owner to read before the `yes`. */
  get adoption(): readonly string[] {
    return this.#plans.flatMap((plan) => {
      const who = `the client ${plan.address}, ID ${plan.client?.client_id ?? 'none'},`;
      if (plan.adopted === 'taken on' && plan.action === 'cut off') {
        return [`${who} has access here, and there is no record of it. Its access and every person's agreement to it here will be taken away, and the run will end with code 5: ${plan.problems!.join(' ')}`];
      }
      if (plan.adopted === 'taken on') return [`${who} has access here, and there is no record of it. It would be taken on as unproven.`];
      if (plan.adopted === 'held') return [`${who} would have no access and must be accepted, because ${plan.held}.`];
      if (plan.adopted === 'removed') {
        return [`${who} has access here now, and the config doesn't name it. Its access will be taken away, and the client itself ${
          plan.elsewhere === undefined ? "will be deleted only if no other API has a grant for it, which Auth0 didn't answer just now"
          : isDeleted(plan) ? 'will be deleted' : "won't be deleted, because another service's API has a grant for it"
        }.`];
      }
      return [];
    });
  }

  /** Named, and not in the tenant. */
  get notRegistered(): readonly string[] {
    return this.#plans.filter((plan) => plan.adopted === 'new' && plan.action !== 'hold').map((plan) => `Auth0 ${this.#o.config.auth0.domain}: the client ${plan.address}`);
  }

  /** Right after the owner's `yes`, so that a run that stops can't lose any of it. */
  recordAdoption(): void {
    const { state } = this.#o;
    this.#warnOfLostRecords();
    for (const plan of this.#plans) {
      const { address, action, client, adopted, held, description } = plan;
      const common = { address, date: this.#date(), clientId: client?.client_id ?? null, settings: [] };
      if (adopted === 'held') state.writeClient({ ...common, state: 'started', description: null, mustBeAccepted: held! });
      if (adopted === 'removed') {
        state.writeClient({ ...common, state: 'being removed', description: null, mustBeAccepted: null, reason: "--adopt found it with access, and the config didn't name it" });
      }
      // The yes to one that is cut off was to its losing its access, so nothing of it counts as accepted.
      if (action === 'cut off') this.#markIfCutOff(plan);
      else if (adopted === 'taken on' && description !== undefined) state.writeClient({ ...common, state: 'unproven', description, mustBeAccepted: null });
    }
  }

  /** Shows each client given with --accept-client that has something to accept. Goes on only when the owner types `yes`. */
  async askToAccept(show: (text: string) => void, ask: (question: string) => Promise<string>): Promise<void> {
    for (const plan of this.#plans) {
      if (plan.action !== 'accept') continue;
      const { address, client, description, isUpToDate, elsewhere = [] } = plan;
      const record = this.#o.state.client(address);
      const indented = (lines: readonly string[]): string[] => lines.map((line) => `    ${line}`);
      const differences = client === undefined ? [] : clientProblems(client, address, description!);
      show([
        `Accepting the client ${address}`,
        record === undefined ? `  Its record: there is none.${plan.held === undefined ? '' : ` It must be accepted, because ${plan.held}.`}` : `  Its record: ${record.state}, of ${record.date}${record.mustBeAccepted === null ? '' : `. It must be accepted, because ${record.mustBeAccepted}`}`,
        ...(record?.description ? indented(descriptionLines(address, record.description)) : []),
        client === undefined ? "  In Auth0: it isn't there." : `  In Auth0: ${client.client_id}`,
        ...(client === undefined ? [] : indented(descriptionLines(address, descriptionInAuth0(client)))),
        '  Its description today:',
        ...indented(descriptionLines(address, description!)),
        ...(differences.length === 0 ? (client === undefined ? [] : ['  In Auth0 it is as it has to be.']) : ['  What differs in Auth0:', ...indented(differences)]),
        ...(isUpToDate || elsewhere.length === 0
          ? ['  No other API in the tenant is affected.']
          : ['  THIS CUTS THE CLIENT OFF from these other APIs, whose services then need --accept-client on their own apply:', ...indented(elsewhere.map((a) => this.#apiName(a)))]),
        ...(isUpToDate ? [] : ['  Auth0 can still refuse to register the new description after that. The client then has no access until an apply gives it back under the old one.']),
        '  Everyone who agreed to this client here is asked again, and confirm-client is needed again.',
      ].map((line) => `${line}\n`).join(''));
      if ((await ask(`Type yes to accept ${address} like this: `)).trim() !== 'yes') throw refused(`${address} wasn't accepted, and nothing was changed.`);
    }
  }

  /** What stdout has right after its first line. */
  get mustBeAccepted(): readonly string[] {
    return this.#mustBeAccepted(this.#plans);
  }
  /** The same without the ones that this run is about to accept. */
  get mustBeAcceptedAfterThis(): readonly string[] {
    return this.#mustBeAccepted(this.#plans.filter(({ action }) => action !== 'accept'));
  }
  #mustBeAccepted(plans: readonly Plan[]): readonly string[] {
    return plans.flatMap((plan) => {
      if (plan.action !== 'hold' && !this.#isMarked(plan) && (plan.action !== 'accept' || this.#news.has(plan.address))) return [];
      const why = plan.held ?? this.#o.state.client(plan.address)?.mustBeAccepted;
      if (why == null) return [];
      return [`The client ${plan.address} MUST BE ACCEPTED, and gets no access until then: ${why}. To give it access, run apply with --accept-client ${plan.address}.`];
    });
  }

  /** Whether this service has or is to have a client by address that people may sign in through. */
  get needsSettings(): boolean {
    return this.#live.length > 0;
  }
  get #live(): Plan[] {
    return this.#plans.filter((plan) => plan.action === 'connect' || plan.action === 'accept' || (plan.action === 'cut off' && !this.#isMarked(plan)));
  }
  /** Whether this run cuts it off, and has recorded that it must be accepted. */
  #isMarked({ action, address }: Plan): boolean {
    return action === 'cut off' && this.#o.state.client(address)?.mustBeAccepted != null;
  }

  /** Gives undefined once it is gone, and otherwise why it may not be. */
  async #takeAway(plan: Plan): Promise<AccessLeft | undefined> {
    const { auth0, waiting, report } = this.#o;
    const clientId = plan.client!.client_id;
    let had: boolean;
    let isSeen = this.#hadAccessHere(clientId);
    try {
      had = await takeAccessAway(auth0, clientId, this.#tenant.audiences, waiting, { onFound: () => (isSeen = true) });
    } catch (error) {
      const what = isSeen ? `The access of the client ${plan.address} couldn't be taken away` : `The setup couldn't see whether the client ${plan.address} still has access here`;
      return { isSeen, text: `${what}: ${reasonOf(error)}` };
    }
    if (had) report.line(`Took the access of the client ${plan.address} away: its grant and every person's agreement to it for this service. An access token it already has works until it ends, an hour at most.`);
    return undefined;
  }

  /**
   * Records that a client that is about to be cut off must be accepted, if
   * nothing of it has been accepted yet. `apply` writes an unproven record
   * before it makes a grant, so a grant without one shows that the record was
   * lost, or that somebody else made the grant.
   */
  #markIfCutOff({ address, action, client, problems = [] }: Plan): void {
    const { state } = this.#o;
    const record = state.client(address);
    if (action !== 'cut off' || (record !== undefined && (record.state !== 'started' || record.mustBeAccepted !== null))) return;
    const why = problems.some((problem) => problem.includes(CONFIRMATION_IS_OFF)) ? 'while Auth0 was set not to ask for the confirmation' : "because it wasn't as it has to be";
    state.writeClient({
      address, date: this.#date(), clientId: client?.client_id ?? null, state: 'started', description: null, settings: record?.settings ?? [],
      mustBeAccepted: `it had access here without a record that it was accepted, so a failed confirm-client may have been lost, and the setup cut it off ${why}`,
    });
  }

  /** Ends the run over access that may be left. The service is closed if any of it was seen: a check that couldn't run closes nothing. */
  #endOver(left: readonly AccessLeft[]): void {
    if (left.length === 0) return;
    const text = left.map((one) => one.text).join('\n');
    if (left.some(({ isSeen }) => isSeen)) throw new WayIn(text);
    throw checkFailed(`${text}\nThe service was left as it was. Run apply again.`);
  }

  /** Whether step 3 saw a grant of it here, or an agreement to it. */
  #hadAccessHere(clientId: string): boolean {
    return this.#seenAgreements.has(clientId) || this.#tenant.grants.some((grant) => grant.client_id === clientId);
  }

  /**
   * Says of clients the last `apply` named, or that --adopt takes on, that
   * they had no record. Before anything is recorded of them, and on stderr
   * at once too, since stdout waits for its first line.
   */
  #warnOfLostRecords(only?: ReadonlySet<string>): void {
    const { state, report } = this.#o;
    for (const { address, action, adopted, held } of this.#plans) {
      const isLost = this.#lostRecord.has(address);
      if (action === 'remove' || held !== undefined || !(isLost || adopted !== undefined)) continue;
      if (this.#warnedOf.has(address) || only?.has(address) === false) continue;
      this.#warnedOf.add(address);
      const text = `WARNING: there was no record of the client ${address} in ${state.folder}. If it had failed confirm-client, that was lost with the record.${action === 'cut off' ? '' : ' Run confirm-client for it now.'}`;
      report.doing(text);
      report.line(text);
    }
  }

  /** What step 4 records before it changes anything, so that a run that stops can't lose which clients must be accepted. */
  recordBeforeChanges(): void {
    const { state } = this.#o;
    this.#warnOfLostRecords();
    for (const plan of this.#plans) {
      const { address, action, held, client } = plan;
      this.#markIfCutOff(plan);
      if (state.client(address) !== undefined) continue;
      const common = { address, date: this.#date(), clientId: client?.client_id ?? null, state: 'started', description: null, settings: [] } as const;
      if (held !== undefined) state.writeClient({ ...common, mustBeAccepted: held });
      // Its old grant goes next. The next run mustn't take that for a sign of a failed check, if this one stops before the new grant.
      else if ((action === 'connect' || action === 'accept') && client !== undefined && this.#hadAccessHere(client.client_id)) state.writeClient({ ...common, mustBeAccepted: null });
    }
  }

  /** The first part of step 4: every access that has to go, and the clients nobody needs any more. */
  async clear(): Promise<void> {
    const { auth0, state, report } = this.#o;
    for (const { address, action } of this.#plans) {
      const record = state.client(address);
      if (action === 'remove' && record !== undefined && record.state !== 'being removed') state.writeClient({ ...record, state: 'being removed', description: null });
    }
    // Every one of them is tried, so that one Auth0 gives no answer for can't keep another's access in place.
    const left: AccessLeft[] = [];
    for (const plan of this.#plans) {
      if (plan.client === undefined || !(plan.action === 'remove' || plan.action === 'hold' || plan.action === 'cut off' || plan.clearFirst === true)) continue;
      const record = state.client(plan.address);
      if (record?.state === 'proven' && plan.action !== 'hold') state.writeClient({ ...record, state: 'unproven' });
      const still = await this.#takeAway(plan);
      if (still !== undefined) left.push(still);
      else if (plan.oddGrant !== undefined) {
        report.line(`The client ${plan.address} ${plan.oddGrant}. Its grant is made afresh, so everyone has to agree to the client again, and confirm-client is needed again.`);
      }
    }
    this.#endOver(left);
    const removed = this.#plans.filter((plan) => plan.action === 'remove');
    // Read again right before: another service's run may have given one a grant since.
    const deleted = new Set<string>();
    this.#deleted = deleted;
    for (const plan of removed) if (isDeleted(plan) && (await this.#elsewhere(plan.client!)).length === 0) deleted.add(plan.client!.client_id);
    if (!this.needsSettings && state.clients().length > 0) {
      if (!(await auth0.clients()).some((client) => isByAddress(client) && !deleted.has(client.client_id))) await this.#turnSettings(false);
    }
    for (const plan of removed) {
      const { address, client } = plan;
      if (client !== undefined && deleted.has(client.client_id)) {
        await auth0.deleteClient(client.client_id);
        report.line(`Deleted the client ${address} from the Auth0 tenant: the config doesn't name it, and no other API has a grant for it.`);
      }
      const failure = state.client(address)?.mustBeAccepted;
      state.removeClient(address);
      report.line(
        `Finished removing the client ${address}.${failure == null ? '' : ` That it had to be accepted, because ${failure}, is forgotten with its record. Once an apply has passed without its name, naming it again gives it access again.`}`,
      );
    }
  }

  async #googleSignInId(): Promise<string | undefined> {
    return (await this.#o.auth0.connections()).find(isGoogleSignIn)?.id;
  }
  /** The two settings, by whether each is on now. */
  async #settingsNow(): Promise<Record<ClientSetting, boolean>> {
    const { auth0 } = this.#o;
    return {
      client_id_metadata_document_supported: (await auth0.settings()).client_id_metadata_document_supported === true,
      is_domain_connection: (await auth0.domainConnections()).some(isGoogleSignIn),
    };
  }
  async #turnSettings(on: boolean): Promise<void> {
    const { auth0, report } = this.#o;
    const now = await this.#settingsNow();
    const tell = (setting: ClientSetting): void => report.line(`Turned ${on ? 'on' : 'off'} for the whole Auth0 tenant: ${SETTING_NAMES[setting]}.`);
    if (now.client_id_metadata_document_supported !== on) {
      await auth0.setClientsByAddress(on);
      tell('client_id_metadata_document_supported');
    } else if (on && this.#turnedOnForPreview) tell('client_id_metadata_document_supported');
    if (now.is_domain_connection !== on) {
      const google = await this.#googleSignInId();
      if (google === undefined) throw checkFailed("The tenant's Google sign-in isn't there.");
      await auth0.setDomainLevel(google, on);
      tell('is_domain_connection');
    }
  }

  /** The last part of step 4 that writes: registers, takes on and accepts, once the service's API is there. */
  async connect(): Promise<void> {
    const { auth0, state, report } = this.#o;
    const live = this.#live;
    if (live.length === 0) return;
    const now = await this.#settingsNow();
    const off = (Object.keys(now) as ClientSetting[]).filter((setting) => !now[setting]);
    for (const { address, action, client, isUpToDate } of live) {
      const registers = action !== 'cut off' && (client === undefined || (action === 'accept' && isUpToDate !== true));
      if (off.length > 0 || registers) this.#note(address, off, action === 'cut off' && state.client(address) !== undefined);
    }
    await this.#turnSettings(true);
    // One it registers now is taken off right after that.
    const there = live.flatMap(({ action, client }) => (action === 'cut off' || client === undefined ? [] : [client.client_id]));
    if (there.length > 0) for (const line of await takeOffConnections(auth0, there)) report.line(line);
    try {
      for (const plan of live) {
        if (plan.action === 'connect') await this.#connectOne(plan);
        if (plan.action === 'accept') await this.#acceptOne(plan);
      }
    } catch (error) {
      // The run ends here, and no later one has this to say of the clients that did get in.
      this.tell(({ address }) => this.#news.has(address));
      throw error;
    }
  }

  /** Registers the client, sets what its description doesn't, and reads it back. Ends with `code` if it stops half way. */
  async #register(address: string, description: ClientDescription, code: ExitCode): Promise<Auth0Client> {
    const { auth0, state, report } = this.#o;
    const { client_id: clientId } = await auth0.registerClient(address);
    report.line(`Registered the client ${address} in the Auth0 tenant, as ${clientId}.`);
    const record = state.client(address);
    if (record?.state === 'started') state.writeClient({ ...record, clientId });
    try {
      const made = await auth0.client(clientId);
      const settings = made === undefined ? {} : settingsToWrite(made, description);
      if (Object.keys(settings).length > 0) await auth0.changeClient(clientId, settings);
      // Auth0 can put a new app on connections by itself. A named client is on none by name.
      for (const line of await takeOffConnections(auth0, [clientId])) report.line(line);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw new SetupError(
        code,
        `The client ${address} was registered in Auth0 as ${clientId}, but setting it up didn't finish: ${reasonOf(error)}\n` +
          `It has no access here. If the next apply says that it isn't as it has to be, --accept-client ${address} finishes it.`,
      );
    }
    return this.#readBack(address, clientId, description);
  }
  async #readBack(address: string, clientId: string, description: ClientDescription): Promise<Auth0Client> {
    const client = await this.#o.auth0.client(clientId);
    const problems = client === undefined ? ["it isn't there"] : clientProblems(client, address, description);
    if (problems.length > 0) throw checkFailed(`The client ${address}, read back from Auth0, isn't as it has to be, so it got no access:${bullets(problems)}`);
    return client!;
  }

  /** The record first, then nobody's old agreement, then the grant. */
  async #give(address: string, clientId: string, description: ClientDescription): Promise<void> {
    const { auth0, state, report, scopes, waiting, address: { audience } } = this.#o;
    state.writeClient({ address, date: this.#date(), clientId, state: 'unproven', description, mustBeAccepted: null, settings: [] });
    try {
      await endAgreements(auth0, clientId, [audience], waiting);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw checkFailed(`The client ${address} got no access, because old agreements to it couldn't be deleted: ${reasonOf(error)}`);
    }
    await auth0.createGrant({ client_id: clientId, audience, subject_type: 'user', scope: [scopes.read, scopes.write] });
    report.line(`Gave the client ${address} its access here, for people who agree to it.`);
  }

  async #connectOne(plan: Plan): Promise<void> {
    const { auth0, state, report, scopes, address: { audience } } = this.#o;
    const { address, wasGone, adopted } = plan;
    const description = plan.description!;
    if (wasGone) {
      report.line(
        `The client ${address} was gone from the Auth0 tenant${plan.client === undefined ? '' : ', and somebody has registered it again'}. The config still names it, so it gets its access back. To end a client's access, remove its name from the config.`,
      );
    }
    const isNew = plan.client === undefined;
    const client = plan.client ?? (await this.#register(address, description, EXIT.other));
    const grants = (await auth0.grants(audience)).filter((grant) => grant.client_id === client.client_id);
    const record = state.client(address);
    const isRecorded = isAccepted(record) && record.clientId === client.client_id;
    if (!(isRecorded && grants.some((grant) => isClientGrant(grant, client.client_id, scopes)))) {
      if (!isNew) await this.#readBack(address, client.client_id, description);
      await this.#give(address, client.client_id, description);
    }
    if (isNew) this.#news.set(address, 'registered');
    else if (!isRecorded || adopted === 'taken on') this.#news.set(address, 'taken on');
  }

  async #acceptOne(plan: Plan): Promise<void> {
    const { state, report } = this.#o;
    const { address, isUpToDate } = plan;
    const description = plan.description!;
    const record = state.client(address);
    if (record?.state === 'proven') state.writeClient({ ...record, state: 'unproven' });
    let { client } = plan;
    if (client !== undefined && isUpToDate) {
      const left = await this.#takeAway(plan);
      if (left !== undefined) this.#endOver([left]);
      client = await this.#readBack(address, client.client_id, description);
    } else {
      if (client !== undefined) await this.#cutOffEverywhere(address, client.client_id);
      try {
        client = await this.#register(address, description, EXIT.checkFailed);
      } catch (error) {
        if (error instanceof SetupError) throw error;
        throw checkFailed(await this.#whyNotAccepted(address, description, reasonOf(error), plan.client));
      }
    }
    await this.#give(address, client.client_id, description);
    this.#news.set(address, 'accepted');
    report.line(`Accepted the client ${address} with its description of today. Everyone is asked again whether they agree to it.`);
  }

  /** When the registering itself failed. Auth0 can have done it all the same, if only its answer got lost. */
  async #whyNotAccepted(address: string, description: ClientDescription, reason: string, before: Auth0Client | undefined): Promise<string> {
    const again = `It has no access here until apply is run again with --accept-client ${address}.`;
    let found: Auth0Client | undefined;
    try {
      found = (await this.#o.auth0.clients()).find((client) => client.external_client_id === address);
    } catch {
      return `Registering the new description of ${address} failed, and Auth0 couldn't be asked whether it has it: ${reason}\n${again}`;
    }
    if (found !== undefined && hasDescription(found, description, before)) {
      return `Auth0 has today's description of ${address}, but the run failed before the client was as it has to be: ${reason}\n${again}`;
    }
    return (
      `Auth0 didn't register the new description of ${address}: ${reason}\nIts access was taken away before that, and what you had accepted stays recorded. ` +
      "If the client in Auth0 is still as recorded and needn't be accepted, an apply without --accept-client gives it its access back."
    );
  }

  async #cutOffEverywhere(address: string, clientId: string): Promise<void> {
    const { auth0, report, waiting } = this.#o;
    const { audiences } = this.#tenant;
    const cut = new Set<string>();
    let isSeenHere = this.#hadAccessHere(clientId);
    const tell = (): void => {
      if (cut.size > 0) report.line(`The client ${address} was cut off from these APIs:${bullets([...cut].map((audience) => this.#apiName(audience)))}`);
      const others = [...cut].filter((audience) => !audiences.includes(audience));
      if (others.length > 0) report.line(`The services of ${others.map((audience) => this.#apiName(audience)).join(' and ')} each need --accept-client ${address} on their own apply.`);
    };
    try {
      await takeAccessAway(auth0, clientId, 'all', waiting, {
        first: audiences, cutOff: (audience) => cut.add(audience), onFound: (audience) => (isSeenHere ||= audiences.includes(audience)),
      });
    } catch (error) {
      tell();
      const text = `The access of the client ${address} couldn't be taken away everywhere, so its new description wasn't registered: ${reasonOf(error)}`;
      let isLeftHere: boolean | undefined;
      try {
        isLeftHere = (await auth0.grantsOf(clientId)).some((grant) => audiences.includes(grant.audience)) || (await hasAgreements(auth0, clientId, audiences));
      } catch {
        // Couldn't be read back, so what the run has seen counts.
      }
      if (isLeftHere ?? isSeenHere) throw new WayIn(text);
      throw checkFailed(isLeftHere === undefined ? `${text}\nThe setup couldn't see whether it still has access here. The service was left as it was.` : text);
    }
    tell();
  }

  /** What the read-back of Auth0 has to find. */
  get expected(): ExpectedClients {
    const { state } = this.#o;
    const connected: ExpectedClients['connected'][number][] = [];
    const without: ExpectedClients['without'][number][] = [];
    const problems: string[] = [];
    for (const plan of this.#plans) {
      const record = state.client(plan.address);
      if ((plan.action === 'connect' || plan.action === 'accept') && isAccepted(record)) {
        if (this.#hadAdminScope.has(plan.address)) problems.push(`the client ${plan.address} had a grant here with the admin scope. It was put right, but find out who gave it that`);
        connected.push({ address: plan.address, clientId: record.clientId!, description: record.description });
      } else if (plan.client !== undefined && !this.#deleted.has(plan.client.client_id)) without.push({ address: plan.address, clientId: plan.client.client_id });
      if (plan.action === 'cut off') {
        problems.push(...plan.problems!.map((problem) => `the client ${plan.address}, which has no access here: ${problem}`));
        const way = plan.namedAgain ? undefined : `Run apply with --accept-client ${plan.address}, or stop naming it.`;
        if (way !== undefined && !plan.problems!.some((problem) => problem.includes(CONFIRMATION_IS_OFF))) problems.push(`the client ${plan.address}: ${way}`);
      }
    }
    return { connected, without, problems, needsSettings: this.needsSettings };
  }

  /** What stdout says of each named client. */
  tell(isMeant: (plan: Plan) => boolean = () => true): void {
    const { config, state, report } = this.#o;
    for (const plan of this.#plans) {
      const { address, client, action, notes = [] } = plan;
      if (action === 'remove' || !isMeant(plan)) continue;
      const record = state.client(address);
      const isHeld = record?.mustBeAccepted != null || action === 'hold';
      // One held back by --adopt has no accepted description, so what Auth0 has is shown.
      const description = record?.description ?? plan.description ?? (client === undefined ? undefined : descriptionInAuth0(client));
      const lines = [
        isHeld
          ? `MUST BE ACCEPTED, and has no access: ${record?.mustBeAccepted ?? plan.held}. --accept-client ${address} is the way back.`
          : action === 'cut off'
            ? 'WITHOUT ACCESS: what is wrong is under the check of Auth0.'
            : record?.state === 'proven' ? 'proven by confirm-client' : `UNPROVEN. Next, run confirm-client <config> ${address}`,
        ...(description === undefined ? ["It isn't in the Auth0 tenant, and no description of it is on record."] : descriptionLines(address, description)),
        ...notes,
      ];
      report.line(`The client ${address}${bullets(lines)}`);
      if (returnsToLoopback(description?.callbacks)) {
        report.line(
          `WARNING: the client ${address} may return to a loopback address. On the computer of whoever connects it, any program that can listen on a port the client may use ` +
            "could receive a sign-in code, if that person confirms a sign-in they didn't start.",
        );
      }
      const news = this.#news.get(address);
      if (news !== undefined) {
        report.line(
          `The client ${address} was ${news}. A person should agree only to a sign-in they started themself, after checking the client's name and the host it returns to on Auth0's page. ` +
            `To take an agreement back, in Auth0's dashboard for ${config.auth0.domain}: ${TAKE_BACK}`,
        );
      }
    }
  }
}

export interface ExpectedClients {
  /** Each has exactly one grant, and is as recorded. */
  readonly connected: readonly { readonly address: string; readonly clientId: string; readonly description: ClientDescription }[];
  /** Each is in the tenant and may have neither a grant nor anybody's agreement here. */
  readonly without: readonly { readonly address: string; readonly clientId: string }[];
  /** What is wrong with the ones that lost their access for it. */
  readonly problems: readonly string[];
  readonly needsSettings: boolean;
}

export const isByAddress = (client: Auth0Client): boolean => client.external_metadata_type === 'cimd';

const descriptionInAuth0 = (client: Auth0Client): ClientDescription => ({
  name: client.name, callbacks: client.callbacks ?? [], appType: client.app_type ?? 'none', grantTypes: client.grant_types ?? [],
  authMethod: client.token_endpoint_auth_method ?? 'none given',
});

/** A client nobody names here any more goes from the tenant too, unless another service's API has a grant for it. */
const isDeleted = (plan: Plan): boolean =>
  plan.action === 'remove' && plan.client !== undefined && registeredByAdmin(plan.client) && !registeredItself(plan.client) && (plan.elsewhere ?? []).length === 0;

const unusable = (today: Described): string =>
  today.kind === 'unreadable' ? `Auth0 couldn't read its description (${today.why})`
    : today.kind === 'unusable' ? `its description can't be used: ${today.why}`
      : today.kind === 'setting is off' ? `Auth0 reads no description while its setting client_id_metadata_document_supported is off (${today.why})` : 'its description is fine';
