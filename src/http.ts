import type { Secrets } from './secrets.ts';

export type Fetch = typeof globalThis.fetch;

/** A vendor's answer that isn't a success, by its status and the vendor's own code. */
export class VendorError extends Error {
  override readonly name = 'VendorError';
  readonly status: number;
  /** The vendor's code for it, or an empty text. */
  readonly code: string;
  constructor(what: string, status: number, code: string, detail: string) {
    super(`${what}: ${status === 0 ? 'no answer' : `HTTP ${status}`}${code === '' ? '' : ` ${code}`}${detail === '' ? '' : `, ${detail}`}`);
    this.status = status;
    this.code = code;
  }
}

export interface ApiOptions {
  readonly vendor: string;
  readonly base: string;
  readonly fetch: Fetch;
  readonly secrets: Secrets;
  /** Asked for before each request, so that a token can be fetched late. */
  readonly headers: () => Promise<Record<string, string>> | Record<string, string>;
  readonly sleep: (ms: number) => Promise<void>;
}

type Json = Record<string, any>;

function describe(body: unknown): { code: string; detail: string } {
  if (typeof body !== 'object' || body === null) return { code: '', detail: '' };
  const outer = body as Json;
  const error = typeof outer['error'] === 'object' && outer['error'] !== null ? (outer['error'] as Json) : outer;
  const reason = Array.isArray(error['details']) ? (error['details'] as Json[]).find((d) => typeof d?.['reason'] === 'string')?.['reason'] : undefined;
  const code = reason ?? error['errorCode'] ?? error['status'] ?? (typeof outer['error'] === 'string' ? outer['error'] : undefined) ?? error['code'];
  const detail = error['message'] ?? outer['error_description'];
  return { code: code === undefined ? '' : String(code).slice(0, 100), detail: typeof detail === 'string' ? detail.slice(0, 500) : '' };
}

/** One vendor's JSON API. Reads are tried again when the vendor is busy; a change only when it was plainly not taken. */
export class Api {
  readonly #options: ApiOptions;
  constructor(options: ApiOptions) {
    this.#options = options;
  }

  async request<T = Json>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: unknown): Promise<T> {
    const { vendor, base, fetch, secrets, headers, sleep } = this.#options;
    // The query can hold a name, never a credential; it is left out all the same.
    const what = `${vendor}, ${method} ${path.split('?')[0]}`;
    for (let attempt = 1; ; attempt++) {
      let response: Response;
      let text: string;
      try {
        response = await fetch(`${base}${path}`, {
          method,
          headers: {
            accept: 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            ...(await headers()),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(60_000),
        });
        text = await response.text();
      } catch (error) {
        if (error instanceof VendorError) throw error;
        if (method === 'GET' && attempt < 4) {
          await sleep(1000 * 2 ** attempt);
          continue;
        }
        throw new VendorError(what, 0, '', '');
      }
      // Neon answers 423 while another operation runs. None of these took the change.
      const untaken = response.status === 429 || response.status === 423;
      if ((untaken && attempt < 8) || (method === 'GET' && response.status >= 500 && attempt < 4)) {
        await sleep(Math.min(1000 * 2 ** attempt, 20_000));
        continue;
      }
      let parsed: unknown;
      try {
        parsed = text === '' ? {} : JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (!response.ok) {
        const { code, detail } = describe(parsed);
        throw new VendorError(what, response.status, code, secrets.clean(detail));
      }
      if (parsed === undefined) throw new VendorError(what, response.status, '', "the answer isn't JSON");
      return parsed as T;
    }
  }

  get<T = Json>(path: string): Promise<T> {
    return this.request<T>('GET', path);
  }

  /** The answer, or undefined when the vendor says there is no such thing. */
  async find<T = Json>(path: string): Promise<T | undefined> {
    try {
      return await this.get<T>(path);
    } catch (error) {
      if (error instanceof VendorError && error.status === 404) return undefined;
      throw error;
    }
  }
}
