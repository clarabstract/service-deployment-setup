import type { Config } from './config.ts';
import { badInput } from './setup-error.ts';

export interface Image {
  /** As given, by digest. */
  readonly ref: string;
  /** Set for an image in Artifact Registry, whose size counts against the free allowance. */
  readonly repository?: string;
}

const PART = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const REF = new RegExp(`^([a-z0-9.-]+(?::\\d+)?)/(${PART}(?:/${PART})*)@sha256:[0-9a-f]{64}$`);

/** Reads `--image`: by digest, from Docker Hub, GitHub's registry or the project's own Artifact Registry. */
export function parseImage(ref: string, google: Config['google']): Image {
  const match = REF.exec(ref);
  if (match === null) {
    throw badInput('--image: give the image by digest, as <registry>/<name>@sha256:<64 hex digits>.');
  }
  const [, registry, name] = match as unknown as [string, string, string];
  if (registry === 'docker.io' || registry === 'ghcr.io') return { ref };
  if (registry === `${google.region}-docker.pkg.dev`) {
    const [project, repository, ...image] = name.split('/');
    if (project === google.project && repository !== undefined && image.length > 0) return { ref, repository };
  }
  throw badInput(
    `--image: the image has to be public on docker.io or ghcr.io, or in Artifact Registry at ${google.region}-docker.pkg.dev/${google.project}.`,
  );
}
