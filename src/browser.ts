import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';

/** What opens a private window in each browser, by its program's name. */
const PRIVATE: Readonly<Record<string, string>> = {
  'chrome.exe': '--incognito', 'brave.exe': '--incognito', 'vivaldi.exe': '--incognito', 'msedge.exe': '--inprivate', 'firefox.exe': '-private-window',
};
const HTTPS_CHOICE = 'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice';
/** The credentials under the contract's Environment, which a browser has no use for. */
const CREDENTIALS = ['AUTH0_CLIENT_ID', 'AUTH0_CLIENT_SECRET', 'NEON_API_KEY', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'GOOGLE_SIGN_IN_CLIENT_SECRET', 'DISCORD_SIGN_IN_CLIENT_SECRET'];

/** The program and arguments that open `address`, or undefined for a browser this doesn't know. `command` is how Windows starts the browser. */
export function browserCommand(command: string, address: string, inPrivate: boolean): { program: string; args: string[] } | undefined {
  const program = /^\s*"([^"]+\.exe)"/i.exec(command)?.[1] ?? /^\s*(\S+\.exe)/i.exec(command)?.[1];
  const flag = program === undefined ? undefined : PRIVATE[path.win32.basename(program).toLowerCase()];
  if (program === undefined || flag === undefined) return undefined;
  return { program, args: inPrivate ? [flag, address] : [address] };
}

export const browserEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(environment).filter(([name]) => !CREDENTIALS.includes(name.toUpperCase())));

/** Opens an address in the owner's default browser, on Windows. Gives false when it can't, and then the owner opens it by hand. */
export async function openPage(address: string, inPrivate: boolean): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const env = browserEnvironment(process.env);
  const registry = (...query: string[]): Promise<string> =>
    new Promise((resolve) => {
      execFile('reg', ['query', ...query], { env, timeout: 5_000, windowsHide: true }, (error, out) =>
        resolve(error === null ? (/\sREG_(?:EXPAND_)?SZ\s+(.*\S)/.exec(out)?.[1] ?? '') : ''));
    });
  const id = await registry(HTTPS_CHOICE, '/v', 'ProgId');
  const found = id === '' ? undefined : browserCommand(await registry(`HKCR\\${id}\\shell\\open\\command`, '/ve'), address, inPrivate);
  if (found === undefined) return false;
  try {
    const browser = spawn(found.program, found.args, { env, detached: true, stdio: 'ignore' });
    await once(browser, 'spawn');
    browser.unref();
    return true;
  } catch {
    return false;
  }
}
