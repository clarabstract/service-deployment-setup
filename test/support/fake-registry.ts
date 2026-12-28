// The container registries in memory, by the calls the setup makes: Docker Hub, GitHub's, and Artifact Registry behind its token service.
import { createHash } from 'node:crypto';
import type { BaseImage, Descriptor } from '../../src/service-image/base-image.ts';

export const sha256 = (content: Buffer | string): string => `sha256:${createHash('sha256').update(content).digest('hex')}`;
const MANIFEST = 'application/vnd.oci.image.manifest.v1+json';
const described = (mediaType: string, content: Buffer): Descriptor => ({ mediaType, digest: sha256(content), size: content.length });

const BASE_LAYER = Buffer.from('the base image, all of it');
const BASE_CONFIG = {
  created: '2026-12-01T00:00:00Z', architecture: 'amd64', os: 'linux', config: { Env: ['PATH=/usr/bin', 'NODE_VERSION=24.24.0'] },
  rootfs: { type: 'layers' as const, diff_ids: [sha256('uncompressed')] }, history: [{ created_by: 'base' }],
};
export const FAKE_BASE: BaseImage = {
  image: 'docker.io/library/node:24-slim', digest: sha256('base'), config: BASE_CONFIG,
  manifest: { layers: [described('application/vnd.oci.image.layer.v1.tar+gzip', BASE_LAYER)] },
};

const publicManifest = (what: string): Buffer =>
  Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: MANIFEST, config: described('c', Buffer.from(what)), layers: [described('l', Buffer.from(`${what} layer`))] }));
const PUBLIC = [publicManifest('one'), publicManifest('two')];
export const IMAGE = `ghcr.io/example/wish@${sha256(PUBLIC[0]!)}`;
export const OTHER_IMAGE = `ghcr.io/example/wish@${sha256(PUBLIC[1]!)}`;

interface Repository {
  blobs: Map<string, Buffer>;
  manifests: Map<string, Buffer>;
  /** Tag to digest. */
  tags: Map<string, string>;
}
const empty = (): Repository => ({ blobs: new Map(), manifests: new Map(), tags: new Map() });

export class FakeRegistry {
  readonly #googleToken: string;
  /** By `<region>/<repository>`, then by the image's name in it. Artifact Registry's own; made by OpenTofu. */
  readonly repositories = new Map<string, Map<string, Repository>>();
  /** Each repository's own settings, and who was given a role on it. */
  readonly settings = new Map<string, Record<string, any>>();
  readonly roles = new Map<string, Record<string, any>[]>();
  /** Every change, in order. */
  readonly changes: string[] = [];
  hubIsDown = false;
  /** While true, Artifact Registry moves no tag. */
  tagsFail = false;
  /** How many calls Artifact Registry still refuses, as it does just after it is turned on. */
  refusals = 0;
  constructor(googleToken: string) {
    this.#googleToken = googleToken;
  }

  static hosts = (host: string): boolean => host.endsWith('-docker.pkg.dev') || ['ghcr.io', 'registry-1.docker.io', 'auth.docker.io'].includes(host);

  image(region: string, repository: string, name = 'service'): Repository | undefined {
    return this.repositories.get(`${region}/${repository}`)?.get(name);
  }
  /** What is stored in one repository, each blob once. */
  bytes(key: string): number {
    const blobs = new Map([...(this.repositories.get(key)?.values() ?? [])].flatMap((image) => {
      const used = [...image.manifests.values()].flatMap((m) => {
        const { config, layers } = JSON.parse(m.toString()) as { config: Descriptor; layers: Descriptor[] };
        return [config, ...layers];
      });
      return used.map((part) => [part.digest, part.size] as const);
    }));
    return [...blobs.values()].reduce((sum, size) => sum + size, 0);
  }

  async fetch(url: URL, method: string, headers: Headers, body: Buffer | undefined): Promise<Response> {
    const isGoogle = url.host.endsWith('-docker.pkg.dev');
    if (url.host === 'auth.docker.io' || url.pathname.endsWith('/token')) {
      const login = headers.get('authorization');
      const wanted = `Basic ${Buffer.from(`oauth2accesstoken:${this.#googleToken}`).toString('base64')}`;
      if (isGoogle ? login !== wanted : login !== null) return new Response('{}', { status: 401 });
      return Response.json({ token: `for ${url.host} ${url.searchParams.get('scope')}` });
    }
    if (url.host === 'registry-1.docker.io' && this.hubIsDown) return new Response('', { status: 503 });
    const realm = url.host === 'registry-1.docker.io' ? 'auth.docker.io' : url.host;
    const scope = method === 'GET' || method === 'HEAD' ? 'pull' : 'pull,push';
    const token = headers.get('authorization');
    if (token?.startsWith(`Bearer for ${realm} `) !== true) {
      return new Response('{}', { status: 401, headers: { 'www-authenticate': `Bearer realm="https://${realm}/token",service="${url.host}",scope="${scope}"` } });
    }
    if (!token.endsWith(` ${scope}`) && scope !== 'pull') return Response.json({ errors: [{ code: 'DENIED' }] }, { status: 403 });
    const [, name, kind, rest] = /^\/v2\/(.+)\/(manifests|blobs)\/(.*)$/.exec(url.pathname)!;
    if (!isGoogle) return this.#publicOnes(url.host, name!, kind!, rest!);

    if (this.refusals > 0) {
      this.refusals--;
      return Response.json({ errors: [{ code: 'DENIED' }] }, { status: 403 });
    }
    const [, repository, ...image] = name!.split('/');
    const images = this.repositories.get(`${url.host.replace('-docker.pkg.dev', '')}/${repository}`);
    if (images === undefined) return Response.json({ errors: [{ code: 'NAME_UNKNOWN' }] }, { status: 404 });
    let stored = images.get(image.join('/'));
    if (method === 'POST' || method === 'PUT') images.set(image.join('/'), (stored ??= empty()));
    if (stored === undefined) return new Response('{}', { status: 404 });
    if (kind === 'blobs') {
      if (method === 'POST') return new Response(null, { status: 202, headers: { location: `/v2/${name}/blobs/uploads/one` } });
      if (method === 'PUT') {
        if (body === undefined || sha256(body) !== url.searchParams.get('digest')) return new Response('{}', { status: 400 });
        stored.blobs.set(sha256(body), body);
        this.changes.push(`blob ${body.length}`);
        return new Response(null, { status: 201 });
      }
      const blob = stored.blobs.get(rest!);
      return blob === undefined ? new Response(null, { status: 404 }) : new Response(method === 'HEAD' ? null : new Uint8Array(blob));
    }
    if (method === 'PUT') {
      if (this.tagsFail && !rest!.startsWith('setup-')) return Response.json({ errors: [{ code: 'DENIED' }] }, { status: 403 });
      const { config, layers } = JSON.parse(body!.toString()) as { config: Descriptor; layers: Descriptor[] };
      if ([config, ...layers].some((part) => stored.blobs.get(part.digest)?.length !== part.size)) return Response.json({ errors: [{ code: 'MANIFEST_BLOB_UNKNOWN' }] }, { status: 400 });
      stored.manifests.set(sha256(body!), body!);
      stored.tags.set(rest!, sha256(body!));
      this.changes.push(`tag ${rest!.startsWith('setup-') ? 'setup' : rest}`);
      return new Response(null, { status: 201 });
    }
    const manifest = stored.manifests.get(stored.tags.get(rest!) ?? rest!);
    return manifest === undefined ? new Response('{}', { status: 404 }) : new Response(new Uint8Array(manifest));
  }

  #publicOnes(host: string, name: string, kind: string, digest: string): Response {
    if (host === 'registry-1.docker.io' && name === 'library/node' && kind === 'blobs' && digest === sha256(BASE_LAYER)) return new Response(new Uint8Array(BASE_LAYER));
    const manifest = host === 'ghcr.io' && name === 'example/wish' && kind === 'manifests' ? PUBLIC.find((m) => sha256(m) === digest) : undefined;
    return manifest === undefined ? new Response('{}', { status: 404 }) : new Response(new Uint8Array(manifest));
  }

  make(key: string, settings: Record<string, any>): Response {
    this.repositories.set(key, new Map());
    this.settings.set(key, settings);
    return Response.json({ name: 'operations/make', done: true });
  }

  /** Artifact Registry's own API, for one repository: its images, and deleting one. */
  api(method: string, region: string, rest: string, view: string | null, body: Record<string, any> = {}): Response {
    const missing = (): Response => Response.json({ error: { status: 'NOT_FOUND', message: 'not found' } }, { status: 404 });
    if (rest.endsWith(':getIamPolicy')) return Response.json({ bindings: this.roles.get(`${region}/${rest.slice(0, -':getIamPolicy'.length)}`) });
    const [repository, , image, , digest] = rest.split('/').map(decodeURIComponent) as [string, string?, string?, string?, string?];
    const images = this.repositories.get(`${region}/${repository}`);
    if (images === undefined) return missing();
    const key = `${region}/${repository}`;
    if (rest === repository) {
      if (method === 'PATCH') this.settings.set(key, { ...this.settings.get(key), ...body });
      if (method === 'DELETE') {
        this.repositories.delete(key);
        return Response.json({ name: 'operations/delete', done: true });
      }
      return Response.json({ createTime: '2026-01-02T03:04:05Z', format: 'DOCKER', sizeBytes: String(this.bytes(key)), ...this.settings.get(key) });
    }
    const at = `projects/p/locations/${region}/repositories/${repository}/packages`;
    if (image === undefined) return Response.json({ packages: [...images.keys()].map((name) => ({ name: `${at}/${encodeURIComponent(name)}` })) });
    const stored = images.get(image);
    if (stored === undefined) return missing();
    if (digest === undefined) {
      return Response.json({
        versions: [...stored.manifests.keys()].map((d) => ({
          name: `${at}/${image}/versions/${d}`, relatedTags: view !== 'FULL' ? undefined : [...stored.tags].filter(([, to]) => to === d).map(([tag]) => ({ name: `${at}/${image}/tags/${tag}` })),
        })),
      });
    }
    if (method !== 'DELETE' || !stored.manifests.delete(digest)) return missing();
    for (const [tag, to] of stored.tags) if (to === digest) stored.tags.delete(tag);
    this.changes.push('delete');
    return Response.json({ name: 'operations/delete', done: true });
  }
}
