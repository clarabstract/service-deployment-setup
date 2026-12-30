import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { satisfies } from 'semver';
import { badInput } from '../setup-error.ts';
import type { BaseImage, Descriptor } from './base-image.ts';
import { makeLayer, sha256, type Layer, type LayerEntry } from './layer.ts';
import { findNeededPackages, type InstalledPackage, type Manifest, type NeededPackages } from './needed-packages.ts';
import { isInside, packageFiles, type PackageFiles } from './package-files.ts';

/** An image put together in memory, not uploaded yet. */
export interface ServiceImage {
  readonly base: BaseImage;
  /** Without the base image's. */
  readonly layers: readonly Layer[];
  readonly config: { readonly descriptor: Descriptor; readonly content: Buffer };
  readonly manifest: Buffer;
  /** The same for the same files, whatever compressed them. The image is found again by this. */
  readonly contentId: string;
  /** Compressed, the base image's layers counted. */
  readonly size: number;
  /** What went in, a line for each package that wasn't downloaded and one for the others. */
  readonly contents: readonly string[];
  readonly leftOut: readonly string[];
  /** SHA-256 over what decides which tokens the service takes: npm's records, and the packages that check tokens. */
  readonly tokenCheckHash: string;
}

/** Every folder in the image is under this one. */
const TOP = 'app';

/** The packages that check a token, whose every file counts in the token-check hash. */
const TOKEN_CHECK = ['jwt-tenant-auth', 'service-surfaces-host'];

const allows = (list: string | readonly string[] | undefined, value: string): boolean => {
  const entries = list === undefined ? [] : typeof list === 'string' ? [list] : list;
  if (entries.includes(`!${value}`)) return false;
  const wanted = entries.filter((entry) => !entry.startsWith('!'));
  return wanted.length === 0 || wanted.includes(value) || wanted.includes('any');
};

const platformProblem = ({ name, manifest: { os, cpu } }: InstalledPackage): string | undefined =>
  allows(os, 'linux') && allows(cpu, 'x64') ? undefined : `${name} doesn't run on 64-bit Intel Linux, by the os or cpu in its package.json`;

/** The file the service's `start` script runs, relative to its folder. */
function startFile(manifest: Manifest, files: PackageFiles, problems: string[]): string {
  const script = manifest.scripts?.['start'];
  const file = typeof script === 'string' ? /^\s*node\s+([^\s"'-][^\s"']*)\s*$/.exec(script)?.[1] : undefined;
  if (file === undefined) {
    problems.push('the start script in the service\'s package.json has to be "node <file>", and nothing more');
    return '';
  }
  const normal = path.posix.normalize(file);
  if (!files.files.some((f) => f.path === normal)) problems.push(`the start script runs ${file}, which doesn't go into the image`);
  return normal;
}

/** The nearest folder that holds all of them, or undefined when they are on two drives. */
function commonFolder(folders: readonly string[]): string | undefined {
  let common = folders[0]!;
  for (const folder of folders) {
    while (!isInside(common, folder)) {
      if (path.dirname(common) === common) return undefined;
      common = path.dirname(common);
    }
  }
  return common;
}

function describeContents({ name }: InstalledPackage, { files }: PackageFiles): string {
  const top = new Map<string, number>();
  for (const { path: file } of files) {
    const [first, ...rest] = file.split('/') as [string, ...string[]];
    const entry = rest.length === 0 ? first : `${first}/`;
    top.set(entry, (top.get(entry) ?? 0) + 1);
  }
  return `${name}: ${[...top].map(([entry, count]) => (entry.endsWith('/') ? `${entry} (${count} file${count === 1 ? '' : 's'})` : entry)).join(', ')}`;
}

/** Refuses a state folder that is, or would be, inside the service or a package that wasn't downloaded. */
export function checkStateDir(stateDir: string, needed: NeededPackages): void {
  let there = path.resolve(stateDir);
  const missing: string[] = [];
  while (!existsSync(there) && path.dirname(there) !== there) {
    missing.unshift(path.basename(there));
    there = path.dirname(there);
  }
  const real = path.join(realpathSync.native(there), ...missing);
  for (const { folder, isLocal, name } of [needed.service, ...needed.others]) {
    if (isLocal && isInside(folder, real)) throw badInput(`state-dir: ${stateDir} is inside the folder of ${name}. Put it somewhere else.`);
  }
}

/** Puts the service's image together from what is on this computer. Reads files, and changes and sends nothing. `skills` are the packages that `checkSkills` passed. */
export async function packService(needed: NeededPackages, configFile: string, base: BaseImage, skills: readonly string[] = []): Promise<ServiceImage> {
  const { service, others, links } = needed;
  const problems = [...needed.problems];
  const all = [service, ...others];
  problems.push(...all.map(platformProblem).filter((problem) => problem !== undefined));

  const nodeVersion = base.config.config.Env?.find((entry) => entry.startsWith('NODE_VERSION='))?.slice('NODE_VERSION='.length) ?? '';
  const engines = service.manifest.engines?.['node'];
  if (typeof engines === 'string' && !satisfies(nodeVersion, engines)) {
    problems.push(`the service's engines.node is ${engines}, and the image has Node ${nodeVersion}`);
  }

  const realConfig = realpathSync.native(configFile);
  const packed = new Map<InstalledPackage, PackageFiles>();
  for (const installed of all) {
    const files = await packageFiles(installed, realConfig);
    packed.set(installed, files);
    problems.push(...files.problems);
  }
  const skillLines = skills.map((name) => {
    // The service's own dependencies come first, so this is the one it finds itself.
    const installed = others.find((p) => p.name === name);
    if (installed?.commit === undefined) {
      problems.push(`the skill ${name}: npm has no record that it was installed from a git repository at one commit, as a skill has to be to go online. Install it from its repository, and not as a link or from a folder`);
      return '';
    }
    const goingIn = new Map(packed.get(installed)!.files.map((file) => [file.path, file.content]));
    const lines = (installed.manifest.files as string[]).map((file) => {
      const content = goingIn.get(file);
      // It is there, or the check would have found it. npm leaves some files out of a package even when they are named, such as a lock file.
      if (content === undefined) problems.push(`the skill ${name}: ${file} wouldn't go into the image`);
      return `\n  ${file} ${content === undefined ? '' : sha256(content)}`;
    });
    return `Chats get the skill ${name}, installed from commit ${installed.commit}, with these files:${lines.join('')}`;
  });
  const start = startFile(service.manifest, packed.get(service)!, problems);
  // A link's own place counts too: it can be in a node_modules above all the packages' real folders.
  const top = commonFolder([...all.map((p) => p.folder), ...links.map((link) => path.dirname(link.at))]);
  if (top === undefined) problems.push('a package the service needs is on another drive than the service');
  // Its path would be in the image, or all of the drive would count as the service's surroundings.
  else if (path.dirname(top) === top || isInside(top, realpathSync.native(homedir()))) {
    problems.push(`the nearest folder that holds the service and all its packages is ${top}. Put them together in a folder of their own`);
  }
  if (problems.length > 0 || top === undefined) {
    throw badInput(`The service's image can't be put together:\n${[...new Set(problems)].map((p) => `- ${p}`).join('\n')}`);
  }

  const inImage = (file: string): string => path.posix.join(TOP, path.relative(top, file).replaceAll('\\', '/'));
  const linkEntry = (at: string, to: string): LayerEntry => ({ path: inImage(at), linkTo: path.posix.relative(path.posix.dirname(inImage(at)), inImage(to)) });
  const entriesOf = (installed: InstalledPackage): LayerEntry[] => {
    const { files, links: inside } = packed.get(installed)!;
    return [
      ...files.map((file) => ({ path: path.posix.join(inImage(installed.folder), file.path), content: file.content })),
      ...inside.map((link) => linkEntry(path.join(installed.folder, link.path), link.to)),
    ];
  };
  // Downloaded packages change less often, so an upload after a change to the service is small.
  const [local, downloaded] = [all.filter((p) => p.isLocal), all.filter((p) => !p.isLocal)];
  const layers = await Promise.all([
    makeLayer(downloaded.flatMap(entriesOf)),
    makeLayer([...local.flatMap(entriesOf), ...links.map((link) => linkEntry(link.at, link.to))]),
  ]);

  const { config: baseConfig, manifest: baseManifest } = base;
  const config = Buffer.from(JSON.stringify({
    architecture: baseConfig.architecture,
    os: baseConfig.os,
    created: baseConfig.created,
    config: {
      User: 'node',
      Env: [...(baseConfig.config.Env ?? []), 'NODE_ENV=production'],
      Entrypoint: ['node'],
      Cmd: [start],
      WorkingDir: `/${inImage(service.folder)}`,
    },
    rootfs: { type: 'layers', diff_ids: [...baseConfig.rootfs.diff_ids, ...layers.map((layer) => layer.diffId)] },
    history: [...(baseConfig.history ?? []), ...['packages', 'service'].map((what) => ({ created: baseConfig.created, created_by: `service-deployment-setup: ${what}` }))],
  }));
  const descriptor: Descriptor = { mediaType: 'application/vnd.oci.image.config.v1+json', digest: sha256(config), size: config.length };
  const layerList = [...baseManifest.layers, ...layers].map(({ mediaType, digest, size }) => ({ mediaType, digest, size }));
  const manifest = Buffer.from(JSON.stringify({
    schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json', config: descriptor, layers: layerList,
  }));
  const checked = [
    ...needed.records.map((file) => ({ path: inImage(file), content: readFileSync(file) })),
    ...all.filter(({ name, manifest: { name: ownName } }) => TOKEN_CHECK.includes(name) || TOKEN_CHECK.includes(String(ownName))).flatMap(entriesOf)
      .map((entry) => ({ path: entry.path, content: 'linkTo' in entry ? Buffer.from(String(entry.linkTo)) : Buffer.from(entry.content!) })),
  ].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return {
    base, layers, manifest, tokenCheckHash: sha256(Buffer.from(JSON.stringify(checked.map((file) => [file.path, sha256(file.content)])))), leftOut: needed.leftOut,
    config: { descriptor, content: config },
    contentId: descriptor.digest.slice('sha256:'.length),
    size: layerList.reduce((sum, layer) => sum + layer.size, descriptor.size),
    contents: [
      ...local.map((installed) => describeContents(installed, packed.get(installed)!)),
      `Downloaded packages: ${downloaded.length}`,
      ...skillLines,
    ],
  };
}
