import { parseArgs } from 'node:util';
import { addScriptKey, type AddScriptKeyOptions } from './add-script-key.ts';
import { apply, type ApplyOptions, type Remade } from './apply/apply.ts';
import { confirmClient } from './client-check.ts';
import { lastDayProblem } from './config.ts';
import { init } from './init.ts';
import { Report } from './report.ts';
import { Secrets } from './secrets.ts';
import { EXIT, SetupError, badInput, type ExitCode } from './setup-error.ts';
import { confirmSignIn } from './sign-in.ts';
import { isWireId } from './wire-id.ts';
import type { World } from './world.ts';

export const USAGE = `Usage:
  service-deployment-setup init <config>
  service-deployment-setup add-script-key <config>
      --role <role>... [--write] [--person-tenant <id>]
      [--last-day <day>]
  service-deployment-setup add-script-key <config> --replace
  service-deployment-setup apply <config> [--image <ref>]
      [--new-api] [--remake <credential>]... [--adopt]
      [--accept-client <address>]... [--check-other-api]
      [--remove-return-address <address>]...
  service-deployment-setup confirm-sign-in <config>
  service-deployment-setup confirm-client <config> <address>`;

const wrong = (message: string): SetupError => badInput(`${message}\n\n${USAGE}`);

type Command =
  | { readonly name: 'init' | 'confirm-sign-in'; readonly config: string }
  | { readonly name: 'confirm-client'; readonly config: string; readonly address: string }
  | ({ readonly name: 'add-script-key' } & AddScriptKeyOptions)
  | ({ readonly name: 'apply' } & ApplyOptions);

const COMMANDS = ['init', 'add-script-key', 'apply', 'confirm-sign-in', 'confirm-client'] as const;
const KEY_OPTIONS = ['role', 'write', 'person-tenant', 'last-day', 'replace'];

export function parseCommand(args: readonly string[]): Command {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args], allowPositionals: true, strict: true,
      options: {
        image: { type: 'string', multiple: true }, 'new-api': { type: 'boolean' }, adopt: { type: 'boolean' },
        remake: { type: 'string', multiple: true }, 'accept-client': { type: 'string', multiple: true },
        'check-other-api': { type: 'boolean' }, 'remove-return-address': { type: 'string', multiple: true },
        role: { type: 'string', multiple: true }, write: { type: 'boolean' }, 'person-tenant': { type: 'string', multiple: true },
        'last-day': { type: 'string', multiple: true }, replace: { type: 'boolean' },
      },
    });
  } catch (error) {
    throw wrong((error as Error).message);
  }
  const { positionals, values } = parsed;
  const [given, config, ...rest] = positionals;
  const name = COMMANDS.find((command) => command === given);
  if (name === undefined) throw wrong(given === undefined ? 'Give a command.' : `There is no command ${given}.`);
  if (config === undefined || config === '') throw wrong('Give the config file.');
  const address = name === 'confirm-client' ? rest.shift() : undefined;
  if (name === 'confirm-client' && (address === undefined || address === '')) throw wrong('Give the address of the client to check, as in service.named-clients.');
  if (rest.length > 0) throw wrong(`There is one argument too many: ${rest[0]}`);
  const foreign = Object.keys(values).find((option) => (name === 'apply' ? KEY_OPTIONS.includes(option) : name !== 'add-script-key' || !KEY_OPTIONS.includes(option)));
  if (foreign !== undefined) throw wrong(name === 'apply' || name === 'add-script-key' ? `${name} doesn't take --${foreign}.` : `${name} takes no options.`);
  const once = (option: 'image' | 'person-tenant' | 'last-day'): string | undefined => {
    if ((values[option]?.length ?? 1) !== 1) throw wrong(`Give --${option} once at most.`);
    return values[option]?.[0];
  };
  const each = (option: 'accept-client' | 'remove-return-address' | 'role' | 'remake', what: string): string[] => {
    const list = values[option] ?? [];
    if (new Set(list).size !== list.length) throw wrong(`Give --${option} once for each ${what}.`);
    return list;
  };
  if (name === 'confirm-client') return { name, config, address: address! };
  if (name === 'init' || name === 'confirm-sign-in') return { name, config };
  if (name === 'add-script-key') {
    const roles = each('role', 'role');
    const replace = values.replace === true;
    if (replace && Object.keys(values).length > 1) throw wrong('--replace goes with no other option. Change the rest of the entry in the file.');
    if (!replace && roles.length === 0) throw wrong('Give --role for each role the script needs.');
    const personTenant = once('person-tenant');
    const lastDay = once('last-day');
    if (personTenant !== undefined && !isWireId(personTenant)) throw wrong('--person-tenant takes an ID in wire form.');
    if (lastDay !== undefined && lastDayProblem(lastDay) !== undefined) throw wrong(`--last-day ${lastDayProblem(lastDay)}.`);
    return { name, config, replace, roles, write: values.write === true, personTenant, lastDay };
  }
  const remake = each('remake', 'credential');
  for (const credential of remake) if (credential !== 'database' && credential !== 'signing-key') throw wrong(`--remake takes database or signing-key, not ${credential}.`);
  return {
    name, config, image: once('image'), newApi: values['new-api'] === true, adopt: values.adopt === true,
    remake: new Set(remake as Remade[]), acceptClients: new Set(each('accept-client', 'client')),
    checkOtherApi: values['check-other-api'] === true, removeReturnAddresses: new Set(each('remove-return-address', 'address')),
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
      case 'add-script-key':
        world.stdout(`${await addScriptKey(command, world)}\n`);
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
