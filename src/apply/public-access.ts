import type { Region } from '../config.ts';
import type { Report } from '../report.ts';
import { CLOSED, OPEN, type GoogleCloud } from '../vendors/google.ts';

/**
 * Whether the internet reaches the service, in every region it is in.
 *
 * @spec(framework-runtime:requirements.deploy.only-intended-callers)
 */
export class PublicAccess {
  readonly #google: GoogleCloud;
  readonly #name: string;
  readonly #regions: readonly Region[];
  readonly #report: Report;
  constructor(google: GoogleCloud, name: string, regions: readonly Region[], report: Report) {
    this.#google = google;
    this.#name = name;
    this.#regions = regions;
    this.#report = report;
  }

  async open(region: Region): Promise<void> {
    await this.#google.setIngress(region, this.#name, OPEN);
    this.#report.line(`Opened the service in ${region} to the internet.`);
  }

  /** Stops all traffic from the internet in one region, which Google then has to show. */
  async closeIn(region: Region): Promise<void> {
    await this.#google.setIngress(region, this.#name, CLOSED);
    this.#report.line(`Closed the service in ${region}: it takes no traffic from the internet.`);
  }

  /**
   * Stops all traffic from the internet, in every region. Gives undefined
   * when none gets in any more, and otherwise what the owner has to do.
   */
  async close(): Promise<string | undefined> {
    const stillOpen: string[] = [];
    for (const region of this.#regions) {
      try {
        const service = await this.#google.service(region, this.#name);
        if (service === undefined || service.ingress === CLOSED) continue;
        await this.closeIn(region);
      } catch {
        stillOpen.push(region);
      }
    }
    return stillOpen.length === 0 ? undefined : openToAStranger(this.#name, stillOpen);
  }
}

export const openToAStranger = (name: string, regions: readonly string[]): string =>
  `THE SERVICE IS OPEN TO A STRANGER, and this run couldn't close it. Close it now: in Google Cloud's console, Cloud Run, ` +
  `${name} (${regions.join(', ')}), Networking, set Ingress to Internal.`;
