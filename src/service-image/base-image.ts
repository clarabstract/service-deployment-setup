import { readFileSync } from 'node:fs';

export interface Descriptor {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
}

/** The part of an image's configuration the setup reads or changes. */
export interface ImageConfig {
  readonly created?: string;
  readonly architecture: string;
  readonly os: string;
  readonly config: { readonly Env?: readonly string[] };
  readonly rootfs: { readonly type: 'layers'; readonly diff_ids: readonly string[] };
  readonly history?: readonly object[];
}

export interface BaseImage {
  /** Where it was read from, with its tag, for people. */
  readonly image: string;
  readonly digest: string;
  readonly manifest: { readonly layers: readonly Descriptor[] };
  readonly config: ImageConfig;
}

/** The image every service runs on. scripts/update-base-image.mjs writes the file. */
export const readBaseImage = (): BaseImage =>
  JSON.parse(readFileSync(new URL('../../infra/base-image.json', import.meta.url), 'utf8')) as BaseImage;
