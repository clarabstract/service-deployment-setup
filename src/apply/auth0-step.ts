import type { Address } from '../address.ts';
import { ADMIN_APP, CHAT_APP, adminPage, isUnfinished, makeSharedApp, settingsToRight, takeOffEveryConnection, type SharedApp } from '../auth0/apps.ts';
import { CONNECTION_OF, WRITTEN_WAYS, isConnectionOf, readConnections, setOpen, type WrittenWay } from '../auth0/connections.ts';
import {
  ACTION_NAME, ACTION_RUNTIME, ACTION_TRIGGER, KEY_SECRET, entryFor, foreignChanges, formWith, isAsSent, flowIdsIn, readSettings, waysOf, withSettings,
  type ActionPackage, type ActionSettings, type MembershipPart, type ServiceEntry,
} from '../auth0/membership-action.ts';
import { readAuth0Back, type ReadBack } from '../auth0/read-back.ts';
import { SIGN_IN_CALLBACK, googleUserId, type Config, type SignInWay } from '../config.ts';
import type { Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import { checkFailed } from '../setup-error.ts';
import type { Auth0Action, Auth0Client, Auth0Management } from '../vendors/auth0.ts';
import type { NamedClients } from './named-clients.ts';
import { WayIn } from './way-in.ts';

/** What step 3 found of what every service in the tenant shares, and of what an earlier version left. */
export interface TenantParts {
  readonly profileIsOn: boolean;
  readonly chatApp: Auth0Client | undefined;
  readonly adminApp: Auth0Client | undefined;
  readonly action: Auth0Action | undefined;
  /** Undefined when there is no Action, or with --adopt when its settings can't be read. */
  readonly settings: ActionSettings | undefined;
  /** The connections this run writes: their ID if they are there, and the secret to write with, if any of it has to be. */
  readonly connections: Partial<Record<WrittenWay, WrittenConnection>>;
  /** What an earlier version of the setup made for this service. */
  readonly stub: { readonly actionIds: readonly string[]; readonly appIds: readonly string[] };
}

export interface WrittenConnection {
  readonly id: string | undefined;
  readonly write: { readonly clientSecret: string; readonly newKeys: boolean } | undefined;
}

export interface Auth0StepOptions {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly description: ServiceDescription;
  readonly action: ActionPackage;
  readonly auth0: Auth0Management;
  readonly report: Report;
  readonly sleep: (ms: number) => Promise<void>;
  readonly found: TenantParts;
  readonly clients: NamedClients;
  /** The audience, and with --new-api the ones that go last. */
  readonly audiences: readonly string[];
  readonly removeReturnAddresses: ReadonlySet<string>;
  /** Whether the revision that serves is an earlier version's, which counts every role whatever the scopes are. */
  readonly isMoving: boolean;
  /** Whether this run is to give the Action its key. */
  readonly givesKey: boolean;
  /** Deletes the script's credential that an earlier version stored, if it is there. */
  readonly deleteScriptCredential: () => Promise<void>;
  /** Makes this service's APIs, or puts them right. */
  readonly makeApis: () => Promise<void>;
  /** Ends the run between two changes when the owner has stopped it. */
  readonly goOn: () => void;
}

export interface Auth0Result {
  readonly chatClientId: string | null;
  /** Null while the service has its admin UI off. */
  readonly adminClientId: string | null;
  readonly ownerAuth0UserId: string;
}

const TRIGGER = ACTION_TRIGGER.id;
const atStart = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * Step 4 of `apply`, and what of Auth0 has to wait for the new revision. Writes this service's part alone of what services share.
 *
 * @spec(framework-runtime:requirements.memberships.one-sign-in)
 * @spec(framework-runtime:requirements.deploy.only-intended-callers)
 */
export class Auth0Step {
  readonly #o: Auth0StepOptions;
  #chat: string | undefined;
  #admin: string | undefined;
  /** Shared apps that a run left unfinished and this service doesn't use, so they go on no connection. */
  readonly #unfinished = new Set<string>();
  #actionId: string | undefined;
  #flowIds: Record<string, string> = {};
  #formId = '';
  /** The settings as this run last wrote or read them. */
  #settings: ActionSettings;
  #lacksKey: boolean;

  constructor(options: Auth0StepOptions) {
    this.#o = options;
    this.#settings = options.found.settings ?? { membershipAudience: '', membershipService: undefined, services: [] };
    this.#lacksKey = options.givesKey;
  }

  /** What each service offers, by the Action's settings as this run left them. An entry that goes last, with its old API, counts no more. */
  get entries(): readonly ServiceEntry[] {
    const { address, audiences } = this.#o;
    return this.#settings.services.filter(({ audience }) => audience === address.audience || !audiences.includes(audience));
  }

  get #isMembership(): boolean {
    return this.#o.config.service.isMembershipService;
  }

  async setUp(): Promise<Auth0Result> {
    const { config, description, auth0, report, found, clients, address, goOn } = this.#o;
    // Whatever has to lose its access loses it before anything else is done.
    await clients.clear();
    if (!found.profileIsOn) {
      await auth0.turnOnResourceParameter();
      report.line("Turned on the Auth0 tenant's resource parameter compatibility profile. It is for the whole tenant, and the setup never turns it off.");
    }
    goOn();
    await this.#removeStub();
    for (const way of ['google', 'discord'] as const) await this.#writeConnection(way);
    goOn();
    await this.#o.makeApis();

    this.#chat = await (this.#isMembership ? this.#unusedApp(CHAT_APP, found.chatApp) : this.#sharedApp(CHAT_APP, found.chatApp));
    this.#admin = await (description.adminUi ? this.#sharedApp(ADMIN_APP, found.adminApp) : this.#unusedApp(ADMIN_APP, found.adminApp));
    // The grant, then the page's address, and then the Action's entry.
    if (description.adminUi) {
      await this.#grant(this.#admin!, ADMIN_APP);
      await this.#mayReturnToPage(true);
    }
    if (this.#chat !== undefined) await this.#chatReturns();
    if (!this.#isMembership) {
      await this.#grant(this.#chat!, CHAT_APP);
    }
    await this.#signInPage();
    goOn();
    await this.#install();
    if (!description.adminUi) await this.#closeAdminPage();
    // What a moving service offers besides Google waits until its entry is in.
    await this.#openWays(this.#o.isMoving ? ['google'] : this.#ways);
    goOn();
    await clients.connect();
    return {
      chatClientId: this.#isMembership ? null : this.#chat!, adminClientId: description.adminUi ? this.#admin! : null,
      ownerAuth0UserId: this.#isMembership ? googleUserId(config.owner.googleAccountId!) : (this.#settings.membershipService?.owner?.auth0UserId ?? ''),
    };
  }

  /** The two stub Actions first, so that no token gets a membership from them, then this service's own three apps with their grants. */
  async #removeStub(): Promise<void> {
    const { auth0, found, report } = this.#o;
    const { actionIds, appIds } = found.stub;
    if (actionIds.length > 0) {
      for (const trigger of ['post-login', 'credentials-exchange'] as const) {
        const bound = await auth0.bindings(trigger);
        const others = bound.filter(({ action }) => !actionIds.includes(action.id));
        if (others.length < bound.length) await auth0.writeBindings(trigger, others.map(keep));
      }
      for (const id of actionIds) await auth0.deleteAction(id);
      const left = (await auth0.actions()).filter(({ id }) => actionIds.includes(id)).map(({ name }) => `the Action ${name}`);
      for (const trigger of ['post-login', 'credentials-exchange'] as const) {
        for (const { action } of await auth0.bindings(trigger)) if (actionIds.includes(action.id)) left.push(`the binding of ${action.name ?? action.id} to ${trigger}`);
      }
      if (left.length > 0) throw checkFailed(`Some of the service's membership stub is still in Auth0: ${left.join(', ')}. Run apply again.`);
      report.line("Deleted the service's own membership stub in Auth0. A token it wrote works for up to an hour more.");
    }
    for (const id of appIds) {
      for (const grant of await auth0.grantsOf(id)) await auth0.deleteGrant(grant.id);
      await auth0.deleteClient(id);
      report.line(`Deleted the app ${id}, which was this service's alone, with its grants.`);
    }
    await this.#o.deleteScriptCredential();
  }

  /** The tenant's Google or Discord sign-in, by the setup's own call: Auth0 may give the client's secret back, and OpenTofu would keep it in its state. */
  async #writeConnection(way: WrittenWay): Promise<void> {
    const { config, auth0, report, found } = this.#o;
    const { id, write } = found.connections[way] ?? {};
    if (write === undefined) return;
    const { title, options: optionsFor, clientId } = WRITTEN_WAYS[way];
    const { name, strategy } = CONNECTION_OF[way];
    const options = optionsFor(clientId(config), write.clientSecret);
    if (id === undefined) await auth0.createConnection({ name, strategy, is_domain_connection: false, options });
    else await auth0.writeConnectionOptions(id, options);
    const what = id === undefined ? `Made the Auth0 tenant's ${title}` : write.newKeys ? `Gave the Auth0 tenant's ${title} new keys` : `Put the settings of the Auth0 tenant's ${title} right`;
    report.line(`${what}, with the client ${clientId(config)}. It is for every service in the tenant.`);
  }

  async #sharedApp(app: SharedApp, client: Auth0Client | undefined): Promise<string> {
    const { auth0, report } = this.#o;
    if (client === undefined) {
      const made = await makeSharedApp(auth0, app);
      report.line(`Made ${app.who} in Auth0, ${made}. It is for every service in the tenant.`);
      return made;
    }
    await this.#leavesConnections(app, client);
    const change = settingsToRight(app, client);
    if (Object.keys(change).length > 0) {
      await auth0.changeClient(client.client_id, change);
      report.line(`Put ${Object.keys(change).join(', ')} of ${app.who} right.`);
    }
    return client.client_id;
  }

  async #unusedApp(app: SharedApp, client: Auth0Client | undefined): Promise<string | undefined> {
    if (client !== undefined && (await this.#leavesConnections(app, client))) this.#unfinished.add(client.client_id);
    return client?.client_id;
  }

  /** Takes an app that a run left unfinished off every connection, and says whether it was one. */
  async #leavesConnections(app: SharedApp, client: Auth0Client): Promise<boolean> {
    const { auth0, report } = this.#o;
    if (!(await isUnfinished(auth0, client))) return false;
    for (const line of await takeOffEveryConnection(auth0, app.who, client.client_id)) report.line(line);
    return true;
  }

  /** The app's one grant on this service's API: for people, with the three scopes by name. */
  async #grant(clientId: string, app: SharedApp): Promise<void> {
    const { auth0, report, address: { audience }, description: { scopes } } = this.#o;
    const scope = [scopes.read, scopes.write, scopes.admin];
    const its = (await auth0.grants(audience)).filter((grant) => grant.client_id === clientId && grant.subject_type === 'user' && !grant.default_for);
    const [grant] = its;
    if (grant !== undefined && grant.allow_all_scopes !== true) {
      if ([...(grant.scope ?? [])].sort().join('\n') === [...scope].sort().join('\n')) return;
      await auth0.setGrantScopes(grant.id, scope);
      report.line(`Put the scopes of ${app.who} on this service's API right.`);
      return;
    }
    if (grant !== undefined) await auth0.deleteGrant(grant.id);
    await auth0.createGrant({ client_id: clientId, audience, subject_type: 'user', scope });
    report.line(`Gave ${app.who} its grant on this service's API.`);
  }

  async #mayReturnToPage(may: boolean, page = adminPage(this.#o.address)): Promise<void> {
    const { auth0, report } = this.#o;
    const client = await auth0.client(this.#admin!);
    if (client === undefined) return;
    const lists = { callbacks: client.callbacks ?? [], allowed_logout_urls: client.allowed_logout_urls ?? [] };
    const change = Object.fromEntries(
      Object.entries(lists).filter(([, list]) => list.includes(page) !== may).map(([name, list]) => [name, may ? [...list, page] : list.filter((one) => one !== page)]),
    );
    if (Object.keys(change).length === 0) return;
    await auth0.changeClient(client.client_id, change);
    report.line(may ? `${atStart(ADMIN_APP.who)} may return to ${page} now.` : `Took ${page} off ${ADMIN_APP.who}.`);
  }

  async #chatReturns(): Promise<void> {
    const { config, auth0, report, removeReturnAddresses } = this.#o;
    const found = (await auth0.client(this.#chat!))?.callbacks ?? [];
    // The membership service adds none of its own, and still takes off what the owner names.
    const added = this.#isMembership ? [] : [SIGN_IN_CALLBACK, ...config.auth0.chatReturnAddresses];
    const wanted = [...new Set([...found, ...added])].filter((address) => !removeReturnAddresses.has(address));
    if (wanted.length === found.length && wanted.every((address) => found.includes(address))) return;
    await auth0.changeClient(this.#chat!, { callbacks: wanted });
    for (const address of wanted) if (!found.includes(address)) report.line(`${atStart(CHAT_APP.who)} may return to ${address} now.`);
    for (const address of found) if (!wanted.includes(address)) report.line(`Took the return address ${address} off ${CHAT_APP.who}, for every service.`);
  }

  /** Once the Action's entry has no address of the page: the grant, then the page's address, and the app itself if no API is left that uses it. */
  async #closeAdminPage(): Promise<void> {
    const { auth0, report, audiences } = this.#o;
    if (this.#admin === undefined) return;
    const its = (await auth0.grantsOf(this.#admin)).filter(({ audience }) => audiences.includes(audience));
    for (const grant of its) await auth0.deleteGrant(grant.id);
    if (its.length > 0) report.line(`The admin UI is off, so ${ADMIN_APP.who} lost its grant on this service's API.`);
    for (const audience of audiences) await this.#mayReturnToPage(false, `${audience.slice(0, -'mcp'.length)}admin/`);
    if (its.length > 0) await this.#deleteIfUnused(this.#admin, ADMIN_APP);
  }

  async #deleteIfUnused(clientId: string, app: SharedApp): Promise<void> {
    const { auth0, report } = this.#o;
    if ((await auth0.grantsOf(clientId)).length > 0) return;
    await auth0.deleteClient(clientId);
    report.line(`Deleted ${app.who}: no service in the tenant uses it any more.`);
  }

  async #signInPage(): Promise<void> {
    const { config, auth0, report } = this.#o;
    const { name, logoAddress, mainColour, backgroundColour } = config.auth0.signInPage;
    const changed: string[] = [];
    if (name !== undefined && (await auth0.settings()).friendly_name !== name) {
      await auth0.nameTenant(name);
      changed.push('name');
    }
    if (logoAddress !== undefined || mainColour !== undefined || backgroundColour !== undefined) {
      const { logo_url, colors } = await auth0.branding();
      const newLogo = logoAddress !== undefined && logo_url !== logoAddress;
      const newColours = (mainColour !== undefined && colors?.primary !== mainColour) || (backgroundColour !== undefined && colors?.page_background !== backgroundColour);
      if (newLogo || newColours) {
        await auth0.changeBranding({
          ...(newLogo ? { logo_url: logoAddress } : {}),
          // Both, since Auth0 doesn't say whether one alone keeps the other.
          ...(newColours ? { colors: { ...colors, ...(mainColour === undefined ? {} : { primary: mainColour }), ...(backgroundColour === undefined ? {} : { page_background: backgroundColour }) } } : {}),
        });
        changed.push(...(newLogo ? ['logo'] : []), ...(newColours ? ['colours'] : []));
      }
    }
    if (changed.length > 0) report.line(`Changed the ${changed.join(' and ')} of the tenant's sign-in page, for every service.`);
  }

  /** This service's entry in the Action. The membership service has none: its own part stands beside them. */
  #entry(): ServiceEntry {
    const { config, description, address } = this.#o;
    return {
      name: config.service.shownName ?? description.name, audience: address.audience, claimNamespace: address.namespace, roles: description.roles,
      adminScope: description.scopes.admin, adminPagesClientId: this.#admin ?? this.#settings.membershipService?.adminPagesClientId ?? '',
      ...(description.adminUi ? { adminPageAddress: adminPage(address) } : {}),
      scriptsAddress: SIGN_IN_CALLBACK, waysToSignIn: config.service.signInWays,
    };
  }

  #membershipPart(): MembershipPart {
    const { config, description, address } = this.#o;
    return {
      claimNamespace: address.namespace, roles: description.roles, adminPagesClientId: this.#admin!, adminPageAddress: adminPage(address),
      owner: { auth0UserId: googleUserId(config.owner.googleAccountId!), userId: config.owner.userId!, tenantId: config.owner.householdId! },
      tokenIssuer: address.issuer, address: address.origin, signInFormId: this.#formId, sendsMessages: config.auth0.mail?.realMessageArrived === true,
    };
  }

  /** The settings with this service's own part as it has to be. `hasEntry` is false while a revision serves that must get no token from the Action. */
  #wanted(before: ActionSettings, hasEntry: boolean): ActionSettings {
    const { audience } = this.#o.address;
    if (this.#isMembership) return { membershipAudience: audience, membershipService: this.#membershipPart(), services: before.services };
    const others = before.services.filter((entry) => entry.audience !== audience);
    if (!hasEntry) return { ...before, services: others };
    const entry = this.#entry();
    // In its old place, so that a run with nothing changed writes nothing.
    return { ...before, services: entryFor(before, audience) === undefined ? [...others, entry] : before.services.map((one) => (one.audience === audience ? entry : one)) };
  }

  /** Brings the form, its flows, the code and this service's part of the settings to what this version installs, and binds the Action once. */
  async #install(): Promise<void> {
    const { auth0, report, found, isMoving } = this.#o;
    await this.#installForm();
    await this.#closeWays([this.#o.address.audience]);
    if (found.action === undefined) {
      this.#settings = this.#wanted(this.#settings, !isMoving);
      const made = await auth0.createAction({
        name: ACTION_NAME, code: withSettings(this.#o.action.code, this.#settings), runtime: ACTION_RUNTIME, supported_triggers: [ACTION_TRIGGER], dependencies: [], secrets: [],
      });
      this.#actionId = made.id;
      await this.#deploy();
      report.line(`Made the membership Action in Auth0, ${made.id}. It is for every service in the tenant.`);
    } else {
      this.#actionId = found.action.id;
      await this.#writeSettings((before) => this.#wanted(before, !isMoving));
    }
    const bound = await auth0.bindings(TRIGGER);
    if (!bound.some(({ action }) => action.id === this.#actionId)) {
      await auth0.writeBindings(TRIGGER, [...bound.map(keep), { ref: { type: 'action_id', value: this.#actionId }, display_name: ACTION_NAME }]);
      report.line(`Bound the membership Action to ${TRIGGER}, after what was bound already.`);
    }
  }

  async #installForm(): Promise<void> {
    const { auth0, report, action: { form, flows } } = this.#o;
    const markers = Object.keys(flows);
    const forms = await auth0.documents('forms');
    const recorded = this.#settings.membershipService?.signInFormId;
    const id = forms.find((one) => one.id === recorded)?.id ?? forms.find(({ name }) => name === form['name'])?.id;
    if (id === undefined && !this.#isMembership) throw checkFailed("The membership Action's sign-in form isn't in Auth0. Run the membership service's apply, which makes it again.");
    const installed = id === undefined ? undefined : await auth0.document('forms', id);
    const known = flowIdsIn(installed, form, markers);
    const existing = await auth0.documents('flows');
    let changed = false;
    for (const [marker, flow] of Object.entries(flows)) {
      const flowId = existing.find((one) => one.id === known[marker])?.id ?? existing.find(({ name }) => name === flow.name)?.id;
      if (flowId === undefined) this.#flowIds[marker] = (await auth0.createDocument('flows', flow)).id;
      else {
        this.#flowIds[marker] = flowId;
        if (isAsSent(await auth0.document('flows', flowId), flow)) continue;
        await auth0.changeDocument('flows', flowId, flow);
      }
      changed = true;
    }
    const body = formWith(form, this.#flowIds);
    if (id === undefined) this.#formId = (await auth0.createDocument('forms', body)).id;
    else {
      this.#formId = id;
      if (!isAsSent(installed, body)) await auth0.changeDocument('forms', id, body);
      else if (!changed) return;
    }
    report.line("Put the membership Action's sign-in form and its flows in Auth0 as this version has them.");
  }

  /** Changes the installed settings and code from what is there now, and sees that nothing but this service's part changed. Never sends the secret. */
  async #writeSettings(change: (before: ActionSettings) => ActionSettings, ownAudiences: readonly string[] = [this.#o.address.audience]): Promise<void> {
    const { auth0, report, action: { code }, found } = this.#o;
    const now = await auth0.action(this.#actionId!);
    if (now === undefined) throw checkFailed("The membership Action is gone from Auth0. Run the membership service's apply.");
    const before = readSettings(now.code) ?? (found.settings === undefined ? this.#settings : undefined);
    if (before === undefined) throw checkFailed("The membership Action's settings can't be read any more.");
    const wanted = change(before);
    const body = { code: withSettings(code, wanted), runtime: ACTION_RUNTIME, supported_triggers: [ACTION_TRIGGER], dependencies: [] };
    if (now.code !== body.code || now.runtime !== ACTION_RUNTIME || now.all_changes_deployed !== true || now.deployed_version?.code !== body.code) {
      await auth0.changeAction(this.#actionId!, body);
      await this.#deploy();
      report.line("Changed the membership Action: its code, or this service's part of its settings.");
    }
    const back = await auth0.action(this.#actionId!);
    const after = readSettings(back?.code);
    if (after === undefined) throw checkFailed("The membership Action's settings, read back, can't be read.");
    const foreign = foreignChanges(before, after, ownAudiences, this.#isMembership);
    if (foreign.length > 0) throw checkFailed(`Something that isn't this service's changed meanwhile: ${foreign.join('; ')}. Run that service's apply, and then this one again.`);
    // What is saved counts for nothing until it runs.
    if (back?.deployed_version?.code !== back?.code) throw checkFailed("The membership Action, read back, doesn't run the settings it was given. Run apply again.");
    this.#settings = wanted;
  }

  /** Auth0 builds what it is sent before it can deploy it. */
  async #deploy(): Promise<void> {
    const { auth0, sleep } = this.#o;
    const until = async (isDone: (action: Auth0Action) => boolean, what: string): Promise<void> => {
      for (let i = 0; ; i++) {
        const action = await auth0.action(this.#actionId!);
        if (action !== undefined && isDone(action)) return;
        if (action?.status === 'failed' || i === 60) throw checkFailed(`Auth0 didn't ${what} the membership Action.`);
        await sleep(2000);
      }
    };
    await until(({ status }) => status === undefined || status === 'built', 'build');
    await auth0.deployAction(this.#actionId!);
    await until(({ all_changes_deployed }) => all_changes_deployed === true, 'deploy');
  }

  get #apps(): string[] {
    return [this.#chat, this.#admin].filter((id) => id !== undefined && !this.#unfinished.has(id)) as string[];
  }
  /** What this run turns on. Google is on whatever the service offers: the owner's own sign-ins go through it. */
  get #ways(): readonly SignInWay[] {
    return this.#isMembership ? ['google'] : [...new Set<SignInWay>(['google', ...this.#o.config.service.signInWays])];
  }

  /**
   * Takes the shared apps off a connection that only these entries of this
   * service offered, and that it offers no more. Before the entries change: a
   * run that stops in between then finds them still there and goes on.
   */
  async #closeWays(leaving: readonly string[]): Promise<void> {
    const { auth0, report, audiences } = this.#o;
    const { services } = this.#settings;
    const offers = (way: SignInWay) => (entry: ServiceEntry): boolean => waysOf(entry).includes(way);
    const dropped = (['discord', 'password'] as const).filter((way) => !this.#ways.includes(way) && services.some((entry) => leaving.includes(entry.audience) && offers(way)(entry)));
    if (dropped.length === 0) return;
    const connections = await readConnections(auth0);
    for (const way of dropped) {
      const still = services.filter((entry) => !leaving.includes(entry.audience) && offers(way)(entry));
      const others = still.filter(({ audience }) => !audiences.includes(audience));
      // Its own old entry still offers it, and closes it when it goes.
      if (others.length === 0 && still.length > 0) continue;
      if (others.length > 0) {
        report.line(`This service offers ${way} no more. It stays on, because these still offer it: ${others.map(({ name }) => name).join(', ')}.`);
        continue;
      }
      for (const connection of connections.filter((one) => isConnectionOf(way, one))) for (const line of await setOpen(auth0, connection, this.#apps, false)) report.line(line);
    }
  }

  /**
   * Turns on what this service offers. Only once its entry says so, or another service's run would find a way that nobody offers.
   *
   * @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
   */
  async #openWays(ways: readonly SignInWay[]): Promise<void> {
    const { auth0, report } = this.#o;
    if (ways.includes('password') && !(await auth0.connections()).some((one) => isConnectionOf('password', one))) {
      await auth0.createConnection(CONNECTION_OF.password);
      report.line("Made the Auth0 tenant's own database connection, for signing in with a password.");
    }
    for (const connection of await readConnections(auth0)) {
      if (!ways.some((way) => isConnectionOf(way, connection))) continue;
      for (const line of await setOpen(auth0, connection, this.#apps, true)) report.line(line);
    }
  }

  /** Once the revision that trusts its public half serves: gives the Action the key it signs its calls with. */
  async giveKey(privateKey: string): Promise<void> {
    const { auth0, report } = this.#o;
    await auth0.changeAction(this.#actionId!, { secrets: [{ name: KEY_SECRET, value: privateKey }] });
    await this.#deploy();
    const action = await auth0.action(this.#actionId!);
    if (action?.secrets?.length !== 1 || action.secrets[0]!.name !== KEY_SECRET) throw checkFailed(`The membership Action, read back, doesn't have the secret ${KEY_SECRET} alone.`);
    this.#lacksKey = false;
    report.line(`Gave the membership Action a new key, in its secret ${KEY_SECRET}.`);
  }

  /** The end of a move, once the new revision serves: the Action's entry, and then the ways besides Google. */
  async finishMove(): Promise<void> {
    await this.#writeSettings((before) => this.#wanted(before, true));
    await this.#openWays(this.#ways);
    this.#o.report.line(`Added the service to the membership Action's settings.`);
  }

  /**
   * So that no new token works at a revision of an earlier version that couldn't be closed.
   *
   * @spec(framework-runtime:requirements.deploy.only-intended-callers)
   */
  async takeEntryOut(): Promise<void> {
    const { auth0, found, audiences, report } = this.#o;
    if (found.action === undefined) return;
    this.#actionId = found.action.id;
    // Not decided by the saved settings: those of a run whose deploy failed lack the entry, and the Action that runs may have it.
    await this.#writeSettings((before) => ({ ...before, services: before.services.filter(({ audience }) => !audiences.includes(audience)) }), audiences);
    const after = readSettings((await auth0.action(this.#actionId))?.deployed_version?.code);
    if (after === undefined || after.services.some(({ audience }) => audiences.includes(audience))) throw checkFailed("The membership Action, read back, still has the service's entry.");
    report.line("The service's entry is out of the membership Action, so nobody can sign in to it.");
  }

  /** Last of all, with --new-api, and right before the old APIs go: what else names them. */
  async forgetAudiences(old: readonly string[]): Promise<void> {
    await this.#closeWays(old);
    if (!this.#isMembership) await this.#writeSettings((before) => ({ ...before, services: before.services.filter(({ audience }) => !old.includes(audience)) }), [this.#o.address.audience, ...old]);
    if (this.#admin !== undefined) for (const audience of old) await this.#mayReturnToPage(false, `${audience.slice(0, -'mcp'.length)}admin/`);
  }

  /** Reads all of it back, and ends the run if it isn't as it has to be. */
  async readBack(isMoving = this.#o.isMoving): Promise<void> {
    const { config, address, names, description, audiences, auth0, report, clients, action } = this.#o;
    const back = await readAuth0Back(auth0, {
      config, address, names, description, audiences, action, actionId: this.#actionId!, formId: this.#formId, flowIds: this.#flowIds, settings: this.#settings,
      mayLackTheKey: this.#lacksKey, ways: isMoving ? ['google'] : this.#ways, clients: clients.expected,
    });
    this.#tell(back);
    const problems = [
      ...back.strangers.map((item) => `${item} is neither the setup's nor in auth0.known-items`),
      ...back.waysIn, ...back.differences, ...back.unread.map((item) => `couldn't read ${item}`),
    ];
    if (problems.length > 0) {
      report.line('Check: Auth0, read back, is as the setup installs it: FAILED');
      const text = `Auth0 isn't as it has to be:\n${problems.map((p) => `- ${p}`).join('\n')}`;
      throw back.strangers.length + back.waysIn.length > 0 ? new WayIn(text) : checkFailed(text);
    }
    report.line('Check: Auth0, read back, is as the setup installs it: passed');
  }

  #isTold = false;
  #tell(back: ReadBack): void {
    if (this.#isTold) return;
    this.#isTold = true;
    const { report, clients } = this.#o;
    const list = (title: string, items: readonly string[]): void => {
      if (items.length > 0) report.line(`${title}${items.map((item) => `\n- ${item}`).join('')}`);
    };
    list('First-party apps in the Auth0 tenant:', back.firstPartyApps);
    list("Third-party apps in the Auth0 tenant that this config doesn't name:", back.thirdPartyApps);
    if (back.appCount !== undefined) report.line(`The Auth0 tenant has ${back.appCount} of the ten apps of its free plan.`);
    clients.tell();
    list('The chat and script app may return to:', back.chatReturnAddresses);
    list("Ways of signing in that are on. No service's safety depends on which:", back.waysOn);
    list('Open to every third-party app in the Auth0 tenant:', back.openToThirdParties);
    list('Left running on your word, from auth0.known-items:', back.knownItems);
    list('Google sign-in in the Auth0 tenant is open to:', back.appsOnGoogle);
    list('Other Google connections in the Auth0 tenant, which the setup leaves alone:', back.otherGoogleConnections);
    if (!back.hooksAllowed) report.line("Auth0 says this tenant can't have Hooks, so there are none to check.");
  }
}

/** A binding that is there, as Auth0 takes it again. */
const keep = ({ id, display_name }: { readonly id: string; readonly display_name?: string }) =>
  ({ ref: { type: 'binding_id', value: id }, ...(display_name === undefined ? {} : { display_name }) }) as const;
