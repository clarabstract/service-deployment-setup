import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { SetupError, badInput, refused } from './setup-error.ts';

/** What `confirm-sign-in` passed for. Sign-in is proven only while all of it is still the same. */
export interface SignInSubject {
  readonly ownerAuth0UserId: string;
  /** The two apps that all services share, each null when this service doesn't use it. */
  readonly chatClientId: string | null;
  readonly adminClientId: string | null;
  readonly adminUi: boolean;
  /** Every role the service declares, in one text. */
  readonly roles: string;
  readonly adminScope: string;
  readonly namespace: string;
  readonly audience: string;
  /** SHA-256 of the membership Action's code outside its settings. */
  readonly actionHash: string;
}

export interface SignInRecord {
  readonly date: string;
  readonly passedFor: SignInSubject;
  /** Whom the owner's token was for. Null for the membership service, whose token the check never sees. */
  readonly member: { readonly userId: string; readonly tenantId: string } | null;
}

/** What the call with a token for another API passed for. */
export interface OtherApiSubject {
  readonly issuer: string;
  readonly audience: string;
  /** SHA-256 over the code that checks tokens, as it goes into the image. */
  readonly tokenCheckHash: string;
}

export interface FailedSignInRecord {
  readonly date: string;
  readonly found: string;
  /** Whether the service was open then. If not, something else may have closed it, and only `apply` leaves it open again. */
  readonly serviceWasOpen: boolean;
}

/** What counts of the description a client publishes at its address. */
export interface ClientDescription {
  readonly name: string;
  readonly callbacks: readonly string[];
  readonly appType: string;
  readonly grantTypes: readonly string[];
  readonly authMethod: string;
}

export type ClientSetting = 'client_id_metadata_document_supported' | 'is_domain_connection';

/** What the setup knows of one MCP client that this service names, or is still removing. */
export interface ClientRecord {
  readonly address: string;
  readonly date: string;
  /** Auth0's ID for it, once there is one. */
  readonly clientId: string | null;
  /** Only an unproven or a proven one holds a description, and that is the one the owner accepted. */
  readonly state: 'started' | 'unproven' | 'proven' | 'being removed';
  readonly description: ClientDescription | null;
  /** Why only --accept-client gives it access again. Null when it needn't be accepted. No change of state clears it. */
  readonly mustBeAccepted: string | null;
  /** Why it is being removed, when that isn't only that the config stopped naming it. */
  readonly reason?: string;
  /** The tenant's settings the setup was about to turn on for it. */
  readonly settings: readonly ClientSetting[];
}

const RECORDS = {
  lastApply: 'last-apply.json',
  lastNamedClients: 'last-named-clients.json',
  signIn: 'sign-in.json',
  failedSignIn: 'failed-sign-in.json',
  openedForChecks: 'opened-for-checks.json',
  clients: 'clients.json',
  otherApi: 'other-api-refused.json',
  replacingKey: 'replacing-signing-key.json',
  moving: 'moving-from-an-earlier-version.json',
} as const;
const LOCK = 'lock';

function insideGitTree(folder: string): boolean {
  for (let at = folder; ; at = path.dirname(at)) {
    if (existsSync(path.join(at, '.git'))) return true;
    if (path.dirname(at) === at) return false;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The setup's saved state for one service. Nothing written here holds a credential. */
export class StateDir {
  readonly folder: string;
  #locked = false;

  constructor(folder: string) {
    this.folder = folder;
    if (insideGitTree(folder)) {
      throw badInput(`state-dir: ${folder} is inside a git working tree. Give a folder outside one.`);
    }
  }

  /** Whether an earlier run left any state here. */
  get isEmpty(): boolean {
    return !existsSync(this.folder) || readdirSync(this.folder).every((name) => name === LOCK);
  }

  stateFile(name: string): string {
    return path.join(this.folder, `${name}.tfstate`);
  }

  /** The names of the OpenTofu states here that start with `prefix`. */
  stateNames(prefix: string): string[] {
    if (!existsSync(this.folder)) return [];
    return readdirSync(this.folder)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.tfstate'))
      .map((name) => name.slice(0, -'.tfstate'.length))
      .sort();
  }

  removeState(name: string): void {
    rmSync(this.stateFile(name), { force: true });
    rmSync(`${this.stateFile(name)}.backup`, { force: true });
  }

  /** Keeps other runs out until the function it gives is called. */
  lock(): () => void {
    mkdirSync(this.folder, { recursive: true });
    const file = path.join(this.folder, LOCK);
    for (let attempt = 0; ; attempt++) {
      try {
        const handle = openSync(file, 'wx');
        writeSync(handle, String(process.pid));
        closeSync(handle);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw new SetupError(1, `${this.folder} can't be written to (${(error as NodeJS.ErrnoException).code}).`);
        }
        const inUse = refused(`Another run is using ${this.folder}. If none is, delete ${file}.`);
        const pid = readFileSync(file, 'utf8');
        if (attempt > 0 || !/^[1-9]\d*$/.test(pid) || isRunning(Number(pid))) throw inUse;
        // The run that made it is gone. Moved before it is deleted, so that a lock another run has just put in its place is noticed.
        const old = `${file}.${process.pid}`;
        try {
          renameSync(file, old);
        } catch {
          throw inUse;
        }
        if (readFileSync(old, 'utf8') !== pid) {
          renameSync(old, file);
          throw inUse;
        }
        rmSync(old, { force: true });
      }
    }
    this.#locked = true;
    return () => {
      if (this.#locked) rmSync(file, { force: true });
      this.#locked = false;
    };
  }

  /**
   * Whether a run opened the service for its checks and neither passed them
   * nor closed it. In a file of its own, so that it outlives a run that is
   * killed, and a lock that somebody deletes.
   */
  get openedForChecks(): boolean {
    return existsSync(path.join(this.folder, RECORDS.openedForChecks));
  }
  set openedForChecks(value: boolean) {
    if (value) this.#write('openedForChecks', { date: new Date().toISOString() });
    else rmSync(path.join(this.folder, RECORDS.openedForChecks), { force: true });
  }

  /** Whether a run stopped between making the membership Action a new key and giving it to the Action. Holds no key. */
  get replacingKey(): boolean {
    return existsSync(path.join(this.folder, RECORDS.replacingKey));
  }
  set replacingKey(value: boolean) {
    if (value) this.#write('replacingKey', { date: new Date().toISOString() });
    else rmSync(path.join(this.folder, RECORDS.replacingKey), { force: true });
  }

  /** Whether a move from an earlier version has begun and its next steps haven't been printed yet, by whichever run finishes it. */
  get moving(): boolean {
    return existsSync(path.join(this.folder, RECORDS.moving));
  }
  set moving(value: boolean) {
    if (value) this.#write('moving', { date: new Date().toISOString() });
    else rmSync(path.join(this.folder, RECORDS.moving), { force: true });
  }

  /** The last time a token for another API was refused, and for what. */
  otherApi(): { readonly date: string; readonly passedFor: OtherApiSubject } | undefined {
    return this.#read('otherApi');
  }
  writeOtherApi(date: string, passedFor: OtherApiSubject): void {
    this.#write('otherApi', { date, passedFor });
  }

  #read<T>(record: keyof typeof RECORDS): T | undefined {
    const file = path.join(this.folder, RECORDS[record]);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw refused(`${file} can't be read.`);
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw refused(`${file} isn't as the setup wrote it.`);
    }
  }

  #write(record: keyof typeof RECORDS, value: unknown): void {
    mkdirSync(this.folder, { recursive: true });
    const file = path.join(this.folder, RECORDS[record]);
    writeFileSync(`${file}.new`, `${JSON.stringify(value, null, 2)}\n`);
    renameSync(`${file}.new`, file);
  }

  /** The config of the last `apply` that passed every check it could make without calling the service. */
  lastApply<T>(): T | undefined {
    return this.#read<T>('lastApply');
  }
  writeLastApply(value: unknown): void {
    this.#write('lastApply', value);
    rmSync(path.join(this.folder, RECORDS.lastNamedClients), { force: true });
  }
  /**
   * After an `apply` found a way in, so that `confirm-sign-in` can't open the
   * service over it. The addresses of the clients it named stay, since they
   * can be all that shows that a client's record was lost.
   */
  removeLastApply(): void {
    try {
      const named = this.#namedByLastApply();
      if (named !== undefined) this.#write('lastNamedClients', named);
    } catch {
      // Closing the service comes next, and nothing here may stop that.
    }
    rmSync(path.join(this.folder, RECORDS.lastApply), { force: true });
  }
  #namedByLastApply(): readonly string[] | undefined {
    const last = this.#read<{ readonly config?: { readonly service?: { readonly namedClients?: readonly string[] } } }>('lastApply');
    return last === undefined ? undefined : (last.config?.service?.namedClients ?? []);
  }
  /** The clients the last `apply` named, for telling whether a client's record was lost, and for nothing else. */
  lastNamedClients(): readonly string[] {
    return this.#namedByLastApply() ?? this.#read<string[]>('lastNamedClients') ?? [];
  }

  /** The client records, one for each client's address. */
  clients(): ClientRecord[] {
    return this.#read<ClientRecord[]>('clients') ?? [];
  }
  client(address: string): ClientRecord | undefined {
    return this.clients().find((record) => record.address === address);
  }
  /** Replaces the client's record in one write. */
  writeClient(record: ClientRecord): void {
    this.#write('clients', [...this.clients().filter(({ address }) => address !== record.address), record]);
  }
  removeClient(address: string): void {
    const left = this.clients().filter((record) => record.address !== address);
    if (left.length > 0) this.#write('clients', left);
    else rmSync(path.join(this.folder, RECORDS.clients), { force: true });
  }

  signIn(): SignInRecord | undefined {
    return this.#read<SignInRecord>('signIn');
  }
  writeSignIn(record: SignInRecord): void {
    this.#write('signIn', record);
  }
  /** Afterwards sign-in is unproven. A failed sign-in that a later one had cleared goes first, or it would stand again and close the service. */
  removeSignIn(): void {
    if (this.standingFailure() === undefined) rmSync(path.join(this.folder, RECORDS.failedSignIn), { force: true });
    rmSync(path.join(this.folder, RECORDS.signIn), { force: true });
  }

  failedSignIn(): FailedSignInRecord | undefined {
    return this.#read<FailedSignInRecord>('failedSignIn');
  }
  writeFailedSignIn(record: FailedSignInRecord): void {
    // One that still stands knows why the service was closed first.
    this.#write('failedSignIn', { ...record, serviceWasOpen: this.standingFailure()?.serviceWasOpen ?? record.serviceWasOpen });
  }

  /** The failed sign-in that no passed one has followed. One of the same moment counts as newer. */
  standingFailure(): FailedSignInRecord | undefined {
    const failed = this.failedSignIn();
    if (failed === undefined) return undefined;
    const passed = this.signIn();
    return passed !== undefined && Date.parse(passed.date) > Date.parse(failed.date) ? undefined : failed;
  }

  /** Whether sign-in is proven for exactly `subject`. */
  isProvenFor(subject: SignInSubject): boolean {
    const record = this.signIn();
    if (record === undefined || this.standingFailure() !== undefined) return false;
    return (Object.keys(subject) as (keyof SignInSubject)[]).every((key) => record.passedFor?.[key] === subject[key]);
  }
}
