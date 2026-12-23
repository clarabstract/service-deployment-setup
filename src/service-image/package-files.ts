import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import path from 'node:path';
import packlist from 'npm-packlist';
import type { InstalledPackage } from './needed-packages.ts';

export interface PackedFile {
  /** Relative to the package's folder, with `/`. */
  readonly path: string;
  readonly content: Buffer;
}

export interface PackedLink {
  readonly path: string;
  /** The real file or folder it leads to, inside the package. */
  readonly to: string;
}

export interface PackageFiles {
  readonly files: readonly PackedFile[];
  readonly links: readonly PackedLink[];
  readonly problems: readonly string[];
}

const inOrder = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const isInside = (folder: string, file: string): boolean => {
  const relative = path.relative(folder, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

/** Where a link leads, or undefined when that is outside `folder` or nowhere. */
function insideTarget(folder: string, link: string): string | undefined {
  try {
    const target = realpathSync.native(link);
    return isInside(folder, target) ? target : undefined;
  } catch {
    return undefined;
  }
}

/** npm's own rule for what is published, which also notes the links npm would pass over without a word. */
class PublishedFiles extends packlist.Walker {
  links: string[] = [];

  override onstat(found: Parameters<InstanceType<typeof packlist.Walker>['onstat']>[0], then: () => void): void {
    if (found.st.isSymbolicLink() && (found.file || found.dir)) this.links.push(path.join(this.path, found.entry));
    super.onstat(found, then);
  }

  override walker(entry: string, options: object, then: () => void): void {
    const child = new PublishedFiles(this.tree, this.walkerOpt(entry, options));
    child.links = this.links;
    child.on('done', then).start();
  }
}

const WILD = /[*?[\]{}()\\!]/;

/** `value` when it is the plain name of a file in the package. npm would take a wildcard or a folder here for all that it covers. */
function fileNamed(folder: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || WILD.test(value)) return undefined;
  const file = path.join(folder, value);
  return isInside(folder, file) && lstatSync(file, { throwIfNoEntry: false })?.isFile() === true ? path.relative(folder, file).replaceAll('\\', '/') : undefined;
}

/** The links on the way to what `files` names. npm passes over one without a word. */
function linksNamed(folder: string, files: readonly string[]): string[] {
  const links: string[] = [];
  for (const entry of files) {
    if (entry.startsWith('!')) continue;
    let at = folder;
    for (const part of entry.split('/')) {
      if (WILD.test(part)) break;
      at = path.join(at, part);
      const found = lstatSync(at, { throwIfNoEntry: false });
      if (found?.isSymbolicLink() === true) links.push(at);
      if (found?.isDirectory() !== true) break;
    }
  }
  return links;
}

function published({ folder, manifest }: InstalledPackage): Promise<{ files: string[]; links: string[] }> {
  // Bundled packages are left to the rule for the packages the service needs.
  const { bundleDependencies: _, bundledDependencies: __, ...rest } = manifest;
  const named = typeof rest['bin'] === 'object' && rest['bin'] !== null ? Object.entries(rest['bin']) : [['bin', rest['bin']] as const];
  const bin = Object.fromEntries(named.map(([name, file]) => [name, fileNamed(folder, file)] as const).filter(([, file]) => file !== undefined));
  const [main, browser] = [fileNamed(folder, rest['main']), fileNamed(folder, rest['browser'])];
  const tree = { path: folder, package: { ...rest, main, browser, bin }, isProjectRoot: true, edgesOut: new Map<string, never>() };
  return new Promise((resolve, reject) => {
    const walker = new PublishedFiles(tree, { isPackage: true });
    walker.on('error', reject).on('done', (files) => resolve({ files, links: [...walker.links, ...linksNamed(folder, manifest.files as string[])] })).start();
  });
}

/** Everything in the folder, apart from any `node_modules`. */
function everything(folder: string): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  const walk = (inside: string): void => {
    for (const entry of readdirSync(path.join(folder, inside), { withFileTypes: true })) {
      const relative = inside === '' ? entry.name : `${inside}/${entry.name}`;
      if (entry.name === 'node_modules') continue;
      if (entry.isSymbolicLink()) links.push(path.join(folder, relative));
      else if (entry.isDirectory()) walk(relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  walk('');
  return { files, links };
}

/** What is wrong with a `files` list as the owner's word on what goes in, or undefined. */
export function filesListProblem(files: unknown): string | undefined {
  if (!Array.isArray(files)) return 'its package.json has no files list, which has to say what goes into the image';
  for (const entry of files as unknown[]) {
    if (typeof entry !== 'string') return 'its files list holds something that is no text';
    if (/\.\.|[\r\n]|^!!/.test(entry)) return `the entry ${JSON.stringify(entry)} in its files list holds .. or a line break, or starts with !!`;
    if (entry.startsWith('!')) continue;
    const first = entry.replace(/^\.?\//, '').split('/')[0]!;
    if (first === '' || first === '.' || first === '..' || /[*?[\]{}()\\]/.test(first)) {
      return `the entry ${JSON.stringify(entry)} in its files list doesn't begin with the name of a file or folder`;
    }
  }
  return undefined;
}

const SECRET_NAME = /\.(?:pem|key|p12|pfx|tfvars)$|\.tfstate/i;
// The BEGIN line with key data after it, before any END line. Between them may be headers, or the escapes of a JSON string.
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----(?:(?!-----END)[\s\S]){0,400}?[A-Za-z0-9+/]{40}/;

/** Why a file looks like it holds a secret, or undefined. */
export function secretProblem(file: PackedFile): string | undefined {
  if (file.path.split('/').some((part) => part.startsWith('.'))) return 'its name, or that of a folder it is in, starts with a dot';
  if (SECRET_NAME.test(path.posix.basename(file.path))) return 'its name is one that keys and saved state have';
  const text = file.content.toString('latin1');
  if (PRIVATE_KEY.test(text) || (text.includes('\0') && PRIVATE_KEY.test(text.replaceAll('\0', '')))) return 'it holds a private key';
  return undefined;
}

/** What goes into the image of one package. `configFile` is the setup's own config, by its real path. */
export async function packageFiles(installed: InstalledPackage, configFile: string): Promise<PackageFiles> {
  const { folder, name, isLocal, manifest } = installed;
  const problems: string[] = [];
  if (isLocal) {
    const problem = filesListProblem(manifest.files);
    if (problem !== undefined) return { files: [], links: [], problems: [`${name}: ${problem}`] };
  }
  const found = isLocal ? await published(installed) : everything(folder);
  const links: PackedLink[] = [];
  for (const link of [...new Set(found.links.map((l) => path.normalize(l)))].sort(inOrder)) {
    const relative = path.relative(folder, link).replaceAll('\\', '/');
    if (relative.split('/').includes('node_modules')) continue;
    const to = insideTarget(folder, link);
    if (to === undefined) problems.push(`${name}: ${relative} is a link to ${readlinkSync(link)}, outside the package`);
    // npm publishes no links, so of a local package none go in.
    else if (!isLocal) links.push({ path: relative, to });
  }
  const files = found.files
    .filter((file) => !file.split('/').includes('node_modules'))
    .sort(inOrder)
    .map((file) => ({ path: file, content: readFileSync(path.join(folder, file)) }));
  for (const file of files) {
    if (file.path.endsWith('.node')) problems.push(`${name}: ${file.path} is a compiled Node add-on, which may not run on Linux`);
    if (!isLocal) continue;
    const isConfig = path.relative(realpathSync.native(path.join(folder, file.path)), configFile) === '';
    const problem = isConfig ? "it is the setup's config" : secretProblem(file);
    if (problem !== undefined) problems.push(`${name}: ${file.path} can't go into the image: ${problem}`);
  }
  return { files, links, problems };
}
