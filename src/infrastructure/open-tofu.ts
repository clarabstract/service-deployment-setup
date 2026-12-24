import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Secrets } from '../secrets.ts';
import { badInput } from '../setup-error.ts';
import { readSavedState } from './saved-state.ts';
import { InfrastructureError, PROTECTED_TYPES, type Change, type ImportTarget, type Infrastructure, type RootName, type RootRun } from './infrastructure.ts';

const CONFIGURATIONS = fileURLToPath(new URL('../../infra', import.meta.url));
const LEAST = [1, 11] as const;

export interface OpenTofuOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly secrets: Secrets;
  /** The variables each provider reads its credential from. */
  readonly credentials: Readonly<Record<RootName, Readonly<Record<string, string>>>>;
  /** Told each thing OpenTofu starts and finishes at a vendor, as it happens. */
  readonly progress?: (text: string) => void;
  /** How OpenTofu is started. */
  readonly command?: readonly [string, ...string[]];
}

/** Everything but debug switches, OpenTofu's own settings and any vendor's credentials. */
export function tofuEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => !/^(TF_|TOFU_|AUTH0_|GOOGLE_|GCLOUD_|CLOUDSDK_|NEON_)/i.test(name)),
  );
}

const cacheFolder = (environment: NodeJS.ProcessEnv): string =>
  path.join(environment['LOCALAPPDATA'] ?? environment['XDG_CACHE_HOME'] ?? path.join(os.homedir(), '.cache'), 'service-deployment-setup', 'providers');

/** A quoted HCL string. What would start a template in it is doubled, so it stays text. */
const hclText = (value: string): string => JSON.stringify(value).replace(/[$%](?=\{)/g, (sign) => sign + sign);

const importBlocks = (imports: readonly ImportTarget[]): string =>
  imports.map(({ address, id }) => `import {\n  to = ${address}\n  id = ${hclText(id)}\n}\n`).join('\n');

/** The lines of `tofu apply` that say what is under way. */
const PROGRESS = /^[\w.-]+(\[.+\])?: (Creating|Modifying|Destroying|Importing|Still |Creation |Modifications |Destruction |Import )/;

interface PlannedChange {
  readonly address: string;
  readonly type: string;
  readonly mode: string;
  readonly change: { readonly actions: readonly string[]; readonly importing?: unknown };
}

export class OpenTofu implements Infrastructure {
  readonly #options: OpenTofuOptions;
  constructor(options: OpenTofuOptions) {
    this.#options = options;
  }

  #run(args: readonly string[], folder: string, extra: Readonly<Record<string, string>>, onLine?: (line: string) => void): Promise<{ code: number; stdout: string; stderr: string }> {
    const [program, ...first] = this.#options.command ?? ['tofu'];
    return new Promise((resolve, reject) => {
      const child = spawn(program, [...first, ...args], {
        cwd: folder,
        env: { ...tofuEnvironment(this.#options.environment), TF_IN_AUTOMATION: '1', TF_INPUT: '0', CHECKPOINT_DISABLE: '1', ...extra },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        const from = stdout.lastIndexOf('\n') + 1;
        stdout += chunk;
        for (const line of stdout.slice(from).split('\n').slice(0, -1)) onLine?.(line.trim());
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      child.once('error', reject);
      child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
  }

  async check(): Promise<void> {
    let version: string | undefined;
    try {
      const { code, stdout } = await this.#run(['version', '-json'], os.tmpdir(), {});
      if (code === 0) version = (JSON.parse(stdout) as { terraform_version?: string }).terraform_version;
    } catch {
      version = undefined;
    }
    const parts = /^(\d+)\.(\d+)\./.exec(version ?? '');
    if (parts === null) throw badInput('OpenTofu can\'t be started. Install version 1.11 or later, so that "tofu" is on the PATH.');
    const [major, minor] = [Number(parts[1]), Number(parts[2])];
    if (major < LEAST[0] || (major === LEAST[0] && minor < LEAST[1])) {
      throw badInput(`OpenTofu ${version} is too old. Install version 1.11 or later.`);
    }
  }

  async apply(run: RootRun): Promise<Change[]> {
    return this.#inFolder(run, async (step) => {
      const parallel = run.root === 'auth0' ? ['-parallelism=1'] : [];
      if (run.root === 'auth0') await this.#keepCredentials(run.state, step);
      const saved = readSavedState(run.state);
      for (const address of (run.forget ?? []).filter((a) => saved.has(a))) await step(['state', 'rm', `-backup=${run.state}.backup`, address], [0]);
      const planned = await step(['plan', '-no-color', '-detailed-exitcode', '-out=plan', ...parallel], [0, 2]);
      if (planned.code === 0) return [];
      const shown = await step(['show', '-json', 'plan'], [0]);
      const changes = this.#changes(run, (JSON.parse(shown.stdout) as { resource_changes?: PlannedChange[] }).resource_changes ?? []);
      await step(['apply', '-no-color', '-auto-approve', ...parallel, 'plan'], [0]);
      return changes;
    });
  }

  /**
   * When making an app's credentials failed halfway, OpenTofu wants to delete them and make them again. To delete them the
   * provider lists the app's credentials, for which the setup has no permission. Without the mark it updates them in place.
   */
  async #keepCredentials(state: string, step: (args: readonly string[], fine: readonly number[]) => Promise<unknown>): Promise<void> {
    for (const address of readSavedState(state).tainted) {
      if (address.startsWith('auth0_client_credentials.')) await step(['untaint', '-no-color', address], [0]);
    }
  }

  async destroy(run: RootRun): Promise<void> {
    await this.#inFolder(run, async (step) => {
      await step(['destroy', '-no-color', '-auto-approve'], [0]);
    });
  }

  #changes(run: RootRun, planned: readonly PlannedChange[]): Change[] {
    const changes: Change[] = [];
    for (const { address, type, mode, change } of planned) {
      if (mode !== 'managed') continue;
      const deletes = change.actions.includes('delete');
      if (deletes && PROTECTED_TYPES.has(type) && run.mayDelete?.(address) !== true) {
        throw new InfrastructureError(`OpenTofu would delete ${address}, which a run never does. Nothing was changed by it.`);
      }
      if (change.importing !== undefined && change.importing !== null) changes.push({ address, action: 'took in' });
      const creates = change.actions.includes('create');
      if (deletes && creates) changes.push({ address, action: 'replaced' });
      else if (deletes) changes.push({ address, action: 'deleted' });
      else if (creates) changes.push({ address, action: 'made' });
      else if (change.actions.includes('update')) changes.push({ address, action: 'changed' });
    }
    return changes;
  }

  /** Works in a copy of the configuration, so that nothing is written beside the package or the service. */
  async #inFolder<T>(
    run: RootRun,
    work: (step: (args: readonly string[], fine: readonly number[]) => Promise<{ code: number; stdout: string }>) => Promise<T>,
  ): Promise<T> {
    const folder = mkdtempSync(path.join(os.tmpdir(), `service-deployment-setup-${run.root}-`));
    try {
      const source = path.join(CONFIGURATIONS, run.root);
      cpSync(source, folder, { recursive: true, filter: (file) => path.basename(file) !== '.terraform' });
      writeFileSync(path.join(folder, 'terraform.tfvars.json'), JSON.stringify(run.variables));
      if (run.imports !== undefined && run.imports.length > 0) writeFileSync(path.join(folder, 'imports.tf'), importBlocks(run.imports));
      const cache = cacheFolder(this.#options.environment);
      mkdirSync(cache, { recursive: true });
      const extra: Record<string, string> = { TF_PLUGIN_CACHE_DIR: cache, ...this.#options.credentials[run.root] };
      for (const [name, value] of Object.entries(run.secrets ?? {})) extra[`TF_VAR_${name}`] = value;
      const tellProgress = (line: string): void => {
        if (PROGRESS.test(line)) this.#options.progress?.(line);
      };
      const step = async (args: readonly string[], fine: readonly number[]) => {
        const done = await this.#run(args, folder, extra, args[0] === 'apply' ? tellProgress : undefined);
        if (!fine.includes(done.code)) {
          const text = this.#options.secrets.clean(done.stderr.trim() || done.stdout.trim()).split('\n').slice(-80).join('\n');
          throw new InfrastructureError(`OpenTofu's ${args[0]} for ${run.root} failed:\n${text}`);
        }
        return done;
      };
      const locked = existsSync(path.join(folder, '.terraform.lock.hcl')) ? ['-lockfile=readonly'] : [];
      await step(['init', '-no-color', '-input=false', ...locked, `-backend-config=path=${run.state}`], [0]);
      return await work(step);
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }
}
