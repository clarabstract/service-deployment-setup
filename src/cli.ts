import { parseArgs } from 'node:util';
import { apply, type ApplyOptions } from './apply/apply.ts';
import { confirmClient } from './client-check.ts';
import { init } from './init.ts';
import { Report } from './report.ts';
import { Secrets } from './secrets.ts';
import { EXIT, SetupError, badInput, type ExitCode } from './setup-error.ts';
import { confirmSignIn } from './sign-in.ts';
import type { World } from './world.ts';

export const USAGE = `Usage:
  service-deployment-setup init <config>
  service-deployment-setup apply <config> [--image <ref>]
      [--new-api] [--remake <credential>]... [--adopt]
      [--accept-client <address>]...
  service-deployment-setup confirm-sign-in <config>
  service-deployment-setup confirm-client <config> <address>`;

const wrong = (message: string): SetupError => badInput(`${message}\n\n${USAGE}`);

type Command =
  | { readonly name: 'init' | 'confirm-sign-in'; readonly config: string }
  | { readonly name: 'confirm-client'; readonly config: string; readonly address: string }
  | ({ readonly name: 'apply' } & ApplyOptions);

export function parseCommand(args: readonly string[]): Command {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args], allowPositionals: true, strict: true,
      options: {
        image: { type: 'string', multiple: true }, 'new-api': { type: 'boolean' }, adopt: { type: 'boolean' },
        remake: { type: 'string', multiple: true }, 'accept-client': { type: 'string', multiple: true },
      },
    });
  } catch (error) {
    throw wrong((error as Error).message);
  }
  const { positionals, values } = parsed;
  const [name, config, ...rest] = positionals;
  if (name !== 'init' && name !== 'apply' && name !== 'confirm-sign-in' && name !== 'confirm-client') throw wrong(name === undefined ? 'Give a command.' : `There is no command ${name}.`);
  if (config === undefined || config === '') throw wrong('Give the config file.');
  const address = name === 'confirm-client' ? rest.shift() : undefined;
  if (name === 'confirm-client' && (address === undefined || address === '')) throw wrong('Give the address of the client to check, as in service.named-clients.');
  if (rest.length > 0) throw wrong(`There is one argument too many: ${rest[0]}`);
  if (name !== 'apply') {
    if (Object.keys(values).length > 0) throw wrong(`${name} takes no options.`);
    return name === 'confirm-client' ? { name, config, address: address! } : { name, config };
  }
  if (values.image !== undefined && values.image.length !== 1) throw wrong('Give --image once at most.');
  const remake = values.remake ?? [];
  for (const credential of remake) if (credential !== 'database' && credential !== 'script') throw wrong(`--remake takes database or script, not ${credential}.`);
  if (new Set(remake).size !== remake.length) throw wrong('Give --remake once for each credential.');
  const acceptClients = values['accept-client'] ?? [];
  if (new Set(acceptClients).size !== acceptClients.length) throw wrong('Give --accept-client once for each client.');
  return {
    name, config, image: values.image?.[0], newApi: values['new-api'] === true, adopt: values.adopt === true,
    remake: new Set(remake as ('database' | 'script')[]), acceptClients: new Set(acceptClients),
  };
}

/** Runs one command and gives its exit code. No credential, token or code reaches either output. */
export async function run(args: readonly string[], world: World): Promise<ExitCode> {
  const secrets = new Secrets();
  const report = new Report(world.stdout, world.stderr, secrets);
  try {
    const command = parseCommand(args);
    switch (command.name) {
      case 'init':
        init(command.config);
        world.stdout(`Wrote ${command.config}. Fill in what is in angle brackets.\n`);
        return EXIT.ok;
      case 'confirm-sign-in':
        return await confirmSignIn(command.config, world, report, secrets);
      case 'confirm-client':
        return await confirmClient(command.config, command.address, world, report, secrets);
      case 'apply':
        return await apply(command, world, report, secrets);
    }
  } catch (error) {
    report.end();
    world.stderr(`${secrets.clean(error instanceof Error ? error.message : 'Something failed.')}\n`);
    return error instanceof SetupError ? error.code : EXIT.other;
  }
}
