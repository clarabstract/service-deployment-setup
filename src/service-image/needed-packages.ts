import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** A package as it is installed: the service itself, or one it needs outside development. */
export interface InstalledPackage {
  readonly name: string;
  /** The real folder, with every link followed. */
  readonly folder: string;
  readonly manifest: Manifest;
  /** The service, or a package that wasn't downloaded: a link, a copy of a folder, a `file:` tarball or a git dependency. */
  readonly isLocal: boolean;
  /** The commit npm installed it from, when npm's record says it came from a git repository. */
  readonly commit?: string;
}

export interface Manifest {
  readonly files?: unknown;
  readonly scripts?: Readonly<Record<string, unknown>>;
  readonly engines?: Readonly<Record<string, unknown>>;
  readonly os?: string | readonly string[];
  readonly cpu?: string | readonly string[];
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly [key: string]: unknown;
}

/** A link in a `node_modules` folder, and the real folder it leads to. */
export interface PackageLink {
  readonly at: string;
  readonly to: string;
}

export interface NeededPackages {
  readonly service: InstalledPackage;
  readonly others: readonly InstalledPackage[];
  readonly links: readonly PackageLink[];
  /** Optional packages that aren't installed. */
  readonly leftOut: readonly string[];
  readonly problems: readonly string[];
  /** npm's records of what it installed, as files. */
  readonly records: readonly string[];
}

const readManifest = (folder: string): Manifest => JSON.parse(readFileSync(path.join(folder, 'package.json'), 'utf8')) as Manifest;

interface RecordedPackage {
  readonly version?: string;
  readonly resolved?: string;
  readonly inBundle?: boolean;
}

const recordIn = (folder: string): string => path.join(folder, 'node_modules', '.package-lock.json');

/** npm's own records of what it installed, one in each `node_modules` it filled: `.package-lock.json`. */
class InstallRecords {
  readonly #service: string;
  readonly #read = new Map<string, Readonly<Record<string, RecordedPackage>>>();
  constructor(service: string) {
    this.#service = service;
  }

  #in(folder: string): Readonly<Record<string, RecordedPackage>> {
    let packages = this.#read.get(folder);
    if (packages === undefined) {
      const file = recordIn(folder);
      packages = existsSync(file) ? ((JSON.parse(readFileSync(file, 'utf8')) as { packages?: typeof packages }).packages ?? {}) : {};
      this.#read.set(folder, packages);
    }
    return packages;
  }

  /** Every record that was looked at and is there. */
  get files(): string[] {
    return [...this.#read.keys()].map(recordIn).filter((file) => existsSync(file));
  }

  /** Where each record that knows the package at `at` says it came from, or undefined when none does or one is of another version. */
  #sources(at: string, version: unknown): readonly (string | undefined)[] | undefined {
    const folders = new Set([this.#service]);
    for (let folder = path.dirname(at); ; folder = path.dirname(folder)) {
      if (path.basename(folder) !== 'node_modules') folders.add(folder);
      if (path.dirname(folder) === folder) break;
    }
    const sources: (string | undefined)[] = [];
    for (const folder of folders) {
      const packages = this.#in(folder);
      let place = path.relative(folder, at).replaceAll('\\', '/');
      let entry = packages[place];
      if (entry === undefined) continue;
      if (entry.version !== version) return undefined;
      // One bundled in another package came with it.
      while (entry?.inBundle === true && entry.resolved === undefined && place.includes('/node_modules/')) {
        place = place.slice(0, place.lastIndexOf('/node_modules/'));
        entry = packages[place];
      }
      sources.push(entry?.resolved);
    }
    return sources.length === 0 ? undefined : sources;
  }

  /** Whether the package at `at` was downloaded, or undefined when no record says where it came from. */
  isDownloaded(at: string, version: unknown): boolean | undefined {
    const sources = this.#sources(at, version);
    if (sources === undefined || sources.includes(undefined)) return undefined;
    return sources.every((source) => source!.startsWith('https://'));
  }

  /** The commit the package at `at` was installed from. npm records a whole one, also when a tag or a branch was asked for. */
  commitOf(at: string, version: unknown): string | undefined {
    const commits = new Set((this.#sources(at, version) ?? [undefined]).map((source) => /^git\+[^#]*#([0-9a-f]{40}|[0-9a-f]{64})$/.exec(source ?? '')?.[1]));
    return commits.size === 1 ? [...commits][0] : undefined;
  }
}

/** Where Node finds `name` from a real folder: the nearest `node_modules` that has it. */
function find(name: string, from: string): string | undefined {
  for (let folder = from; ; folder = path.dirname(folder)) {
    if (path.basename(folder) !== 'node_modules') {
      const candidate = path.join(folder, 'node_modules', name);
      if (existsSync(path.join(candidate, 'package.json'))) return candidate;
    }
    if (path.dirname(folder) === folder) return undefined;
  }
}

/** The service and all it needs outside development, each found the way Node finds it. */
export function findNeededPackages(serviceFolder: string): NeededPackages {
  const root = realpathSync.native(serviceFolder);
  const problems: string[] = [];
  const leftOut = new Set<string>();
  const links = new Map<string, PackageLink>();
  const found = new Map<string, { name: string; folder: string; manifest: Manifest; isLocal: boolean; commit?: string }>();
  const records = new InstallRecords(root);
  const manifest = readManifest(root);
  const service = { name: String(manifest['name']), folder: root, manifest, isLocal: true };
  found.set(root, service);

  // The map grows while it is walked, so this reaches everything.
  for (const { name: neededBy, folder, manifest: { dependencies, optionalDependencies, peerDependencies, peerDependenciesMeta } } of found.values()) {
    for (const name of new Set([dependencies, optionalDependencies, peerDependencies].flatMap((list) => Object.keys(list ?? {})))) {
      const isOptional =
        optionalDependencies?.[name] !== undefined || (dependencies?.[name] === undefined && peerDependenciesMeta?.[name]?.optional === true);
      const candidate = find(name, folder);
      if (candidate === undefined) {
        if (isOptional) leftOut.add(name);
        else problems.push(`${neededBy} needs ${name}, which isn't installed`);
        continue;
      }
      // The folder that holds it can itself be reached by a link, such as a linked scope.
      const at = path.join(realpathSync.native(path.dirname(candidate)), path.basename(candidate));
      const real = realpathSync.native(candidate);
      const isLink = path.relative(at, real) !== '';
      if (path.relative(path.dirname(candidate), path.dirname(at)) !== '') {
        problems.push(`${path.dirname(candidate)} is a link, and only a package itself may be one`);
      }
      if (isLink) links.set(at, { at, to: real });
      const known = found.get(real);
      const itsManifest = known?.manifest ?? readManifest(real);
      const isDownloaded = isLink ? false : records.isDownloaded(at, itsManifest['version']);
      if (isDownloaded === undefined) problems.push(`npm has no record that fits ${name} in ${path.dirname(at)}, so where it came from isn't known. Install again with npm`);
      const isLocal = isDownloaded !== true;
      const commit = isLink ? undefined : records.commitOf(at, itsManifest['version']);
      if (known === undefined) found.set(real, { name, folder: real, manifest: itsManifest, isLocal, ...(commit === undefined ? {} : { commit }) });
      else known.isLocal ||= isLocal;
    }
  }
  return { service, others: [...found.values()].filter((p) => p !== service), links: [...links.values()], leftOut: [...leftOut].sort(), problems, records: records.files };
}
