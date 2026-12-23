import { type Fetch, VendorError } from '../http.ts';
import type { Descriptor } from '../service-image/base-image.ts';
import { sha256 } from '../service-image/layer.ts';

const IMAGE = 'application/vnd.oci.image.manifest.v1+json';
const ACCEPT = [IMAGE, 'application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.v2+json', 'application/vnd.docker.distribution.manifest.list.v2+json'].join(', ');

export interface Manifest {
  readonly config: Descriptor;
  readonly layers: readonly Descriptor[];
}
interface Index {
  readonly manifests: readonly (Descriptor & { readonly platform?: { readonly os: string; readonly architecture: string } })[];
}

export interface RegistryOptions {
  /** The registry's API host, and what people call it. */
  readonly host: string;
  readonly title: string;
  /** The image's name there. */
  readonly name: string;
  readonly fetch: Fetch;
  readonly sleep: (ms: number) => Promise<void>;
  /** A user and password for the registry's own token service, or none for a public image. */
  readonly login?: { readonly user: string; readonly password: string };
}

interface Call {
  readonly method: 'GET' | 'HEAD' | 'POST' | 'PUT';
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly body?: Buffer;
}

/** One image's name in a container registry, by the protocol every registry speaks: https://github.com/opencontainers/distribution-spec */
export class Registry {
  readonly #options: RegistryOptions;
  readonly #base: string;
  #token: string | undefined;
  constructor(options: RegistryOptions) {
    this.#options = options;
    this.#base = `https://${options.host}/v2/${options.name}`;
  }

  /** Gets a token as the registry's refusal says to. The login goes only to the registry's own host. */
  async #signIn(challenge: string): Promise<void> {
    const { host, login, fetch } = this.#options;
    const part = (key: string): string | undefined => new RegExp(`${key}="([^"]*)"`).exec(challenge)?.[1];
    const realm = part('realm');
    if (!/^bearer /i.test(challenge) || realm === undefined) return;
    const url = new URL(realm);
    if (url.protocol !== 'https:') return;
    for (const key of ['service', 'scope']) if (part(key) !== undefined) url.searchParams.set(key, part(key)!);
    const withLogin = login !== undefined && url.host === host;
    const response = await fetch(url, {
      headers: withLogin ? { authorization: `Basic ${Buffer.from(`${login.user}:${login.password}`).toString('base64')}` } : {},
      redirect: 'error', signal: AbortSignal.timeout(60_000),
    });
    const answer = response.ok ? ((await response.json()) as { token?: string; access_token?: string }) : {};
    this.#token = answer.token ?? answer.access_token;
  }

  /** Sends one call, and again when the registry is busy: each of them can be repeated without harm. */
  async #call({ method, url, headers, body }: Call): Promise<Response> {
    const { title, fetch, sleep } = this.#options;
    let signedIn = false;
    let tokenDropped = false;
    for (let attempt = 1; ; attempt++) {
      let response: Response | undefined;
      try {
        response = await fetch(url, {
          method, body,
          headers: { ...headers, ...(this.#token === undefined ? {} : { authorization: `Bearer ${this.#token}` }) },
          signal: AbortSignal.timeout(10 * 60_000),
        });
        if (response.status === 401 && !signedIn) {
          signedIn = true;
          this.#token = undefined;
          await this.#signIn(response.headers.get('www-authenticate') ?? '');
          attempt--;
          continue;
        }
        // The token may be one that only reads. Without it, the registry says what this call needs.
        if (response.status === 403 && this.#token !== undefined && !tokenDropped) {
          tokenDropped = true;
          signedIn = false;
          this.#token = undefined;
          attempt--;
          continue;
        }
      } catch {
        response = undefined;
      }
      if (response !== undefined && response.status !== 429 && response.status < 500) return response;
      if (attempt === 4) throw new VendorError(`${title}, ${method} ${new URL(url).pathname}`, response?.status ?? 0, '', '');
      await sleep(1000 * 2 ** attempt);
    }
  }

  async #wanted(call: Call, statuses: readonly number[]): Promise<Response> {
    const response = await this.#call(call);
    if (statuses.includes(response.status)) return response;
    const text = await response.text().catch(() => '');
    const code = /"code"\s*:\s*"([A-Z_]+)"/.exec(text)?.[1] ?? '';
    throw new VendorError(`${this.#options.title}, ${call.method} ${new URL(call.url).pathname}`, response.status, code, '');
  }

  /** The manifest as it is stored, or undefined when it isn't there, or not for this login. */
  async #stored(reference: string): Promise<Buffer | undefined> {
    const response = await this.#wanted({ method: 'GET', url: `${this.#base}/manifests/${reference}`, headers: { accept: ACCEPT } }, [200, 401, 403, 404]);
    if (response.status !== 200) return undefined;
    const content = Buffer.from(await response.arrayBuffer());
    if (reference.startsWith('sha256:') && sha256(content) !== reference) {
      throw new VendorError(this.#options.title, 200, '', `what it gave for ${reference} isn't that`);
    }
    return content;
  }

  /** What an image is made of; of one for several platforms, the one for 64-bit Intel Linux. */
  async manifest(reference: string): Promise<{ readonly content: Buffer; readonly manifest: Manifest } | undefined> {
    const content = await this.#stored(reference);
    if (content === undefined) return undefined;
    const manifest = JSON.parse(content.toString('utf8')) as Manifest | Index;
    if (!('manifests' in manifest)) return { content, manifest };
    const ours = manifest.manifests.find(({ platform }) => platform?.os === 'linux' && platform.architecture === 'amd64');
    return ours === undefined ? undefined : this.manifest(ours.digest);
  }

  async hasBlob(digest: string): Promise<boolean> {
    return (await this.#wanted({ method: 'HEAD', url: `${this.#base}/blobs/${digest}` }, [200, 404])).status === 200;
  }

  async blob(digest: string): Promise<Buffer> {
    const response = await this.#wanted({ method: 'GET', url: `${this.#base}/blobs/${digest}` }, [200]);
    const content = Buffer.from(await response.arrayBuffer());
    if (sha256(content) !== digest) throw new VendorError(this.#options.title, 200, '', `what it gave for ${digest} isn't that`);
    return content;
  }

  async putBlob(digest: string, content: Buffer): Promise<void> {
    const started = await this.#wanted({ method: 'POST', url: `${this.#base}/blobs/uploads/` }, [202]);
    const target = new URL(started.headers.get('location') ?? '', `${this.#base}/blobs/uploads/`);
    // The token goes along, so not to another host.
    if (target.host !== this.#options.host || target.protocol !== 'https:') throw new VendorError(this.#options.title, 202, '', 'it sends the upload to another host');
    target.searchParams.set('digest', digest);
    await this.#wanted({ method: 'PUT', url: String(target), headers: { 'content-type': 'application/octet-stream' }, body: content }, [201]);
  }

  /** Stores a manifest under a tag, or moves the tag to it. */
  async putManifest(tag: string, content: Buffer): Promise<void> {
    const { mediaType } = JSON.parse(content.toString('utf8')) as { mediaType?: string };
    await this.#wanted({ method: 'PUT', url: `${this.#base}/manifests/${tag}`, headers: { 'content-type': mediaType ?? IMAGE }, body: content }, [201]);
  }
}

