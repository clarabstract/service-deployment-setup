import { spawn } from 'node:child_process';

/** The only variables a process that loads the service's code gets, so none under the contract's Environment. */
const PASSED_ON = [
  'PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'TZ',
  'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'NO_PROXY',
];

export function childEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => PASSED_ON.includes(name.toUpperCase())));
}

export interface ChildOptions {
  /** A module's text. Bare imports in it resolve from `folder`. */
  readonly script: string;
  readonly folder: string;
  readonly environment: NodeJS.ProcessEnv;
  /** Written to the child's standard input, which is then closed. */
  readonly input?: string;
  readonly timeoutMs?: number;
}

/**
 * Runs a script beside the service's own dependencies, in a process of its
 * own, and gives the one message it sends back. What it prints is dropped,
 * since the service's code may print anything.
 */
export function runChild(options: ChildOptions): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', options.script], {
      cwd: options.folder,
      env: childEnvironment(options.environment),
      stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
      windowsHide: true,
    });
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill('SIGKILL');
      finish();
    };
    const timer = setTimeout(() => settle(() => reject(new Error('it took too long'))), options.timeoutMs ?? 60_000);
    child.once('message', (message) => settle(() => resolve(message)));
    child.once('error', () => settle(() => reject(new Error("it couldn't be started"))));
    child.once('exit', (code) => settle(() => reject(new Error(`it ended with code ${code} and no answer`))));
    child.stdin!.on('error', () => {});
    child.stdin!.end(options.input ?? '');
  });
}
