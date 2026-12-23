import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import { pack } from 'tar-stream';
import type { Descriptor } from './base-image.ts';

export const sha256 = (content: Buffer | string): string => `sha256:${createHash('sha256').update(content).digest('hex')}`;

/** A file by its content, or a link by where it leads. Paths have no leading `/`. */
export type LayerEntry = { readonly path: string } & ({ readonly content: Buffer } | { readonly linkTo: string });

export interface Layer extends Descriptor {
  /** Of the uncompressed layer, so it doesn't depend on the compressor. */
  readonly diffId: string;
  readonly content: Buffer;
}

const FIXED = { uid: 0, gid: 0, uname: '', gname: '', mtime: new Date(0) } as const;

/** A layer that is the same bytes, before compression, for the same entries on any computer. */
export async function makeLayer(entries: readonly LayerEntry[]): Promise<Layer> {
  const tar = pack();
  const whole = buffer(tar);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const folders = new Set<string>();
  for (const { path } of entries) {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
  }
  // In plain order a folder comes before what is in it.
  for (const path of [...new Set([...folders, ...byPath.keys()])].sort((a, b) => (a < b ? -1 : 1))) {
    const entry = byPath.get(path);
    if (entry === undefined) tar.entry({ ...FIXED, name: `${path}/`, type: 'directory', mode: 0o755 });
    else if ('linkTo' in entry) tar.entry({ ...FIXED, name: path, type: 'symlink', linkname: entry.linkTo, mode: 0o777 });
    else tar.entry({ ...FIXED, name: path, type: 'file', mode: 0o644 }, entry.content);
  }
  tar.finalize();
  const uncompressed = await whole;
  const content = gzipSync(uncompressed, { level: 9 });
  return { mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', digest: sha256(content), size: content.length, diffId: sha256(uncompressed), content };
}
