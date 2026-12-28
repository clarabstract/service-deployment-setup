import { REGIONS, type Region } from '../config.ts';
import { VendorError } from '../http.ts';
import type { Image } from '../image.ts';
import { IMAGE_LOCATION, IMAGE_REPOSITORY, type Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Descriptor } from '../service-image/base-image.ts';
import type { ServiceImage } from '../service-image/pack-service.ts';
import { EXIT, SetupError, badInput, checkFailed } from '../setup-error.ts';
import { sha256 } from '../service-image/layer.ts';
import type { GoogleCloud } from '../vendors/google.ts';
import { Registry } from '../vendors/registry.ts';
import type { World } from '../world.ts';

/** The image's name in the repository that earlier versions made for one service. */
const EARLIER_IMAGE_NAME = 'service';
/** The tag that marks an image as the setup's own, with what the image is made of. */
const MARK = 'setup-';
/** The image of the last run that passed every check, and the last one before it that was another. */
const PASSED = 'passed';
const PASSED_BEFORE = 'passed-before';

interface StoredImage {
  readonly digest: string;
  readonly tags: readonly string[];
  readonly parts: readonly Descriptor[];
}

/** The images under this service's name in the shared repository, as a run finds them. */
export interface StoredImages {
  readonly images: readonly StoredImage[];
}

/** A repository an earlier version of the setup made for this service alone. */
export interface EarlierRepository {
  readonly region: Region;
  readonly bytes: number;
  /** Whether something in it isn't the setup's. */
  readonly hasOthers: boolean;
}

export interface ServiceImagesParts {
  readonly world: World;
  readonly report: Report;
  readonly google: GoogleCloud;
  readonly googleToken: string;
  readonly project: string;
  readonly names: Names;
}

const isOurs = (image: StoredImage): boolean => image.tags.some((tag) => tag.startsWith(MARK));
const megabytes = (bytes: number): string => `${Math.ceil(bytes / 1e6)} MB`;
export const sizeOf = (parts: readonly Descriptor[]): number =>
  [...new Map(parts.map((part) => [part.digest, part.size])).values()].reduce((sum, size) => sum + size, 0);

/** The service's images in Artifact Registry: which are there, putting one there, and deleting the setup's old ones. */
export class ServiceImages {
  readonly #p: ServiceImagesParts;
  readonly #registry: Registry;
  /** The service's image by name, without a digest. */
  readonly #ref: string;
  /** What this run uploaded. */
  #uploaded: string | undefined;

  constructor(parts: ServiceImagesParts) {
    this.#p = parts;
    const host = `${IMAGE_LOCATION}-docker.pkg.dev`;
    const name = `${parts.project}/${IMAGE_REPOSITORY}/${parts.names.service}`;
    this.#ref = `${host}/${name}`;
    this.#registry = this.#registryFor(host, name);
  }

  #registryFor(host: string, name: string): Registry {
    const { world, googleToken } = this.#p;
    const common = { name, fetch: world.fetch, sleep: world.sleep };
    if (host === 'docker.io') return new Registry({ ...common, host: 'registry-1.docker.io', title: 'Docker Hub' });
    if (host === 'ghcr.io') return new Registry({ ...common, host, title: "GitHub's registry" });
    return new Registry({ ...common, host, title: 'Artifact Registry', login: { user: 'oauth2accesstoken', password: googleToken } });
  }

  /** Makes sure that an image the owner named is there, and gives its size. */
  async sizeOfGiven(image: Image): Promise<number> {
    const [, host, name, digest] = /^([^/]+)\/(.+)@(sha256:.+)$/.exec(image.ref)!;
    const found = await this.#registryFor(host!, name!).manifest(digest!);
    if (found === undefined) throw badInput(`--image: ${image.ref} isn't there, or isn't public, or isn't for 64-bit Intel Linux.`);
    return sizeOf([found.manifest.config, ...found.manifest.layers]);
  }

  async stored(): Promise<StoredImages> {
    const { google, names } = this.#p;
    const versions = await google.imageVersions(IMAGE_LOCATION, IMAGE_REPOSITORY);
    const images = await Promise.all(versions.filter((v) => v.image === names.service).map(async ({ digest, tags }): Promise<StoredImage> => {
      const found = await this.#registry.manifest(digest);
      return { digest, tags, parts: found === undefined ? [] : [found.manifest.config, ...found.manifest.layers] };
    }));
    return { images };
  }

  /** Makes the shared repository if there is none, writes its settings, and refuses to use one that somebody was given access to. */
  async setUpRepository(): Promise<void> {
    const { google, report, project } = this.#p;
    const did = await google.setUpImageRepository(IMAGE_LOCATION, IMAGE_REPOSITORY);
    if (did !== undefined) report.line(did === 'made' ? `Made the image repository ${IMAGE_REPOSITORY}, for every service in ${project}.` : `Put the settings of the image repository ${IMAGE_REPOSITORY} right.`);
    const roles = await google.imageRepositoryRoles(IMAGE_LOCATION, IMAGE_REPOSITORY);
    if (roles.length > 0) {
      throw checkFailed(`Somebody was given access to the image repository ${IMAGE_REPOSITORY}, so nothing is uploaded and no revision is started. Take these away:
${roles.map((role) => `- ${role}`).join('\n')}`);
    }
    report.line(`Check: nobody was given access to the image repository ${IMAGE_REPOSITORY}: passed`);
  }

  /** The repositories that earlier versions made for this service, in any region. */
  async earlier(): Promise<EarlierRepository[]> {
    const { google, names } = this.#p;
    const found = await Promise.all(REGIONS.map(async (region) => {
      if ((await google.imageRepositoryCreatedAt(region, names.earlier.imageRepository)) === undefined) return [];
      const [versions, bytes] = await Promise.all([
        google.imageVersions(region, names.earlier.imageRepository), google.imageRepositoryBytes(region, names.earlier.imageRepository),
      ]);
      return [{ region, bytes, hasOthers: versions.some((v) => v.image !== EARLIER_IMAGE_NAME || !v.tags.some((tag) => tag.startsWith(MARK))) }];
    }));
    return found.flat();
  }

  /** Whether one of those stays: it holds an image that isn't the setup's, or the one the service runs. */
  #whyKept({ region, hasOthers }: EarlierRepository, running: string | undefined): string | undefined {
    const { project, names } = this.#p;
    if (running?.startsWith(`${region}-docker.pkg.dev/${project}/${names.earlier.imageRepository}/`) === true) return 'it holds the image the service runs now';
    return hasOthers ? "it holds an image that isn't the setup's" : undefined;
  }

  /** Last of all: deletes what earlier versions made for this service's images. */
  async deleteEarlier(running: string): Promise<void> {
    const { google, names, report } = this.#p;
    for (const repository of await this.earlier()) {
      const kept = this.#whyKept(repository, running);
      if (kept === undefined) await google.deleteImageRepository(repository.region, names.earlier.imageRepository);
      report.line(
        kept === undefined ? `Deleted the old image repository ${names.earlier.imageRepository} in ${repository.region}. No image in it can be run again.`
        : `Kept the old image repository ${names.earlier.imageRepository} in ${repository.region}: ${kept}.`,
      );
    }
  }

  /** The digest in `ref` when it names an image in the service's own repository. */
  #digestIn(ref: string | undefined): string | undefined {
    return ref?.startsWith(`${this.#ref}@`) === true ? ref.slice(this.#ref.length + 1) : undefined;
  }

  /** The setup's images that are neither running, nor the last other one that passed. */
  #old({ images }: StoredImages, running: string | undefined): StoredImage[] {
    const now = this.#digestIn(running);
    const tagged = (tag: string): string | undefined => images.find((image) => image.tags.includes(tag))?.digest;
    const passed = tagged(PASSED);
    const kept = [now, passed !== now ? passed : tagged(PASSED_BEFORE)];
    return images.filter((image) => isOurs(image) && !kept.includes(image.digest));
  }

  #existing({ images }: StoredImages, wanted: ServiceImage): StoredImage | undefined {
    return images.find((image) => image.tags.includes(`${MARK}${wanted.contentId}`));
  }

  /** How many bytes the images here take more, or less, once the run has ended. `runs` is the image the service will run, when the owner named it. */
  bytesAdded(stored: StoredImages, earlier: readonly EarlierRepository[], running: string | undefined, wanted: ServiceImage | undefined, runs: string | undefined): number {
    const leaves = earlier.filter((repository) => this.#whyKept(repository, runs) === undefined).reduce((sum, { bytes }) => sum + bytes, 0);
    const existing = wanted === undefined ? undefined : this.#existing(stored, wanted);
    const uploads = wanted !== undefined && existing === undefined;
    // An image that is there and passes is kept with the last one that passed, just as an upload is.
    const goes = this.#old(stored, uploads ? running : (existing === undefined ? runs : `${this.#ref}@${existing.digest}`));
    const stays = stored.images.filter((image) => !goes.includes(image)).flatMap((image) => image.parts);
    const has = new Set(stays.map((part) => part.digest));
    const freed = sizeOf(goes.flatMap((image) => image.parts).filter((part) => !has.has(part.digest)));
    const added = uploads
      ? sizeOf([wanted.config.descriptor, ...wanted.base.manifest.layers, ...wanted.layers].filter((part) => !has.has(part.digest)))
      : 0;
    return added - freed - leaves;
  }

  /** Stores the image unless it is there, and gives the reference to run it by. Old ones go first, so that they never add up. */
  async upload(wanted: ServiceImage, running: string | undefined): Promise<string> {
    const { report, world } = this.#p;
    for (let attempt = 1; ; attempt++) {
      try {
        const stored = await this.stored();
        const existing = this.#existing(stored, wanted);
        if (existing !== undefined) return `${this.#ref}@${existing.digest}`;
        await this.#delete(this.#old(stored, running));
        const digest = await this.#put(wanted);
        report.line(`Uploaded the image ${this.#ref}@${digest}.`);
        return `${this.#ref}@${digest}`;
      } catch (error) {
        // A repository made a moment ago, or an API just turned on, isn't known everywhere yet.
        if (!(error instanceof VendorError) || ![401, 403, 404].includes(error.status) || attempt === 6) throw error;
        report.doing(`Artifact Registry doesn't take the image yet. Trying again in 20 seconds, ${attempt} of 5.`);
        await world.sleep(20_000);
      }
    }
  }

  async #put(wanted: ServiceImage): Promise<string> {
    const { report } = this.#p;
    const missing = [];
    for (const part of wanted.base.manifest.layers) if (!(await this.#registry.hasBlob(part.digest))) missing.push(part);
    if (missing.length > 0) {
      report.doing(`Copying the base image from Docker Hub to Artifact Registry, ${megabytes(sizeOf(missing))}.`);
      const [, host, name] = /^([^/]+)\/(.+):[^:]+$/.exec(wanted.base.image)!;
      const hub = this.#registryFor(host!, name!);
      for (const { digest } of missing) {
        const content = await hub.blob(digest).catch((error: Error) => {
          throw new SetupError(EXIT.other, `The base image couldn't be read from Docker Hub (${error.message}). Run apply again later.`);
        });
        await this.#registry.putBlob(digest, content);
      }
    }
    report.doing(`Uploading the service's image, ${megabytes(sizeOf(wanted.layers))} without the base image.`);
    for (const { digest, content } of [...wanted.layers, { digest: wanted.config.descriptor.digest, content: wanted.config.content }]) {
      if (!(await this.#registry.hasBlob(digest))) await this.#registry.putBlob(digest, content);
    }
    await this.#registry.putManifest(`${MARK}${wanted.contentId}`, wanted.manifest);
    this.#uploaded = sha256(wanted.manifest);
    return this.#uploaded;
  }

  async #delete(images: readonly StoredImage[]): Promise<void> {
    const { google, names, report } = this.#p;
    for (const { digest } of images) {
      await google.deleteImageVersion(IMAGE_LOCATION, IMAGE_REPOSITORY, names.service, digest);
      report.line(`Deleted the old image ${this.#ref}@${digest}.`);
    }
  }

  /** Notes that the image in `ref` passed every check, and deletes the setup's images that aren't kept. */
  async passed(ref: string): Promise<void> {
    try {
      const stored = await this.stored();
      const now = this.#digestIn(ref);
      const last = stored.images.find((image) => image.tags.includes(PASSED))?.digest;
      // Google's list may not show an upload of a moment ago.
      const isOwn = now !== undefined && (now === this.#uploaded || stored.images.some((image) => image.digest === now && isOurs(image)));
      if (!isOwn || now === last) return await this.#delete(this.#old(stored, ref));
      // The one before is noted first, so a run cut short here forgets none.
      if (last !== undefined) await this.#tag(PASSED_BEFORE, last);
      await this.#tag(PASSED, now);
      // By what this run knows, since the list may not show the moved tags yet.
      await this.#delete(stored.images.filter((image) => isOurs(image) && image.digest !== now && image.digest !== last));
    } catch (error) {
      // The service passed, so this doesn't make the run a failed one.
      this.#p.report.line(`The image couldn't be noted as one that passed, or old ones couldn't be deleted (${(error as Error).message}). Run apply again to do that.`);
    }
  }

  async #tag(tag: string, digest: string): Promise<void> {
    const found = await this.#registry.manifest(digest);
    if (found === undefined) throw new Error(`Artifact Registry doesn't give ${digest}`);
    await this.#registry.putManifest(tag, found.content);
  }
}
