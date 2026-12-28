import type { Config } from './config.ts';
import { IMAGE_LOCATION, IMAGE_REPOSITORY } from './names.ts';
import { badInput } from './setup-error.ts';

export interface Image {
  /** As given, by digest. */
  readonly ref: string;
}

const PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const REF = new RegExp(`^([a-z0-9.-]+(?::\\d+)?)/(${PART}(?:/${PART})*)@sha256:[0-9a-f]{64}$`);

/** Reads `--image`: by digest, from Docker Hub, GitHub's registry or the project's own Artifact Registry. */
export function parseImage(ref: string, google: Config['google']): Image {
  const places = [google.region, IMAGE_LOCATION].map((place) => `${place}-docker.pkg.dev`);
  const match = REF.exec(ref);
  if (match === null) {
    throw badInput('--image: give the image by digest, as <registry>/<name>@sha256:<64 hex digits>.');
  }
  const [, registry, name] = match as unknown as [string, string, string];
  if (registry === 'docker.io' || registry === 'ghcr.io') return { ref };
  if (places.includes(registry)) {
    const [project, repository, ...image] = name.split('/');
    if (project === google.project && repository !== undefined && image.length > 0) return { ref };
  }
  throw badInput(
    `--image: the image has to be public on docker.io or ghcr.io, or in Artifact Registry at ${places.map((place) => `${place}/${google.project}`).join(' or ')}.`,
  );
}

/** Refuses another service's image in the repository that all services share. */
export function checkOwnImage({ ref }: Image, project: string, service: string): void {
  const shared = `${IMAGE_LOCATION}-docker.pkg.dev/${project}/${IMAGE_REPOSITORY}/`;
  if (ref.startsWith(shared) && !ref.startsWith(`${shared}${service}@`)) {
    throw badInput(`--image: in ${IMAGE_REPOSITORY} this service's images are under the name ${service} alone.`);
  }
}
