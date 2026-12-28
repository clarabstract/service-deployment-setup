import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isMap, parseDocument, YAMLMap, YAMLSeq, type Document } from 'yaml';
import { parseConfig, publicKeyProblem, scriptKeyProblems, type ScriptPublicKey } from './config.ts';
import { describeService } from './service-code/describe.ts';
import { badInput } from './setup-error.ts';
import { newWireId } from './wire-id.ts';
import type { World } from './world.ts';

export interface AddScriptKeyOptions {
  readonly config: string;
  readonly replace: boolean;
  readonly roles: readonly string[];
  readonly write: boolean;
  readonly personTenant?: string;
  readonly lastDay?: string;
}

/** Reads the line that make-script-key prints. No message repeats any of it. */
export function readMadeKey(input: string): { name: string; publicKey: ScriptPublicKey } {
  const line = input.replace(/^\uFEFF/, '').trim();
  const wrong = badInput('Standard input has to be the one line that make-script-key prints, and it isn\'t.');
  let made: unknown;
  try {
    made = JSON.parse(line);
  } catch {
    // It may be a private key in another form, which the owner has to hear of.
    if (/PRIVATE KEY|"d"\s*:/.test(line)) throw badInput(`What was given ${publicKeyProblem({ d: '' })}.`);
    throw wrong;
  }
  if (typeof made !== 'object' || made === null || Array.isArray(made)) throw wrong;
  const { name, publicKey, ...others } = made as Record<string, unknown>;
  const isPrivate = Object.hasOwn(others, 'd') || (typeof publicKey === 'object' && publicKey !== null && Object.hasOwn(publicKey, 'd'));
  if (isPrivate) throw badInput(`What was given ${publicKeyProblem({ d: '' })}.`);
  if (typeof name !== 'string' || Object.keys(others).length > 0) throw wrong;
  const problem = publicKeyProblem(publicKey);
  if (problem !== undefined) throw badInput(`The public half ${problem}.`);
  const { kty, crv, x, y } = publicKey as ScriptPublicKey;
  return { name, publicKey: { kty, crv, x, y } };
}

const nameOf = (entry: unknown): unknown => (isMap(entry) ? entry.get('name') : undefined);

function scriptKeysOf(document: Document): YAMLSeq {
  const path = ['service', 'script-keys'];
  const found = document.getIn(path);
  if (found instanceof YAMLSeq) return found;
  if (found !== undefined && found !== null) throw badInput('service.script-keys: must be a list.');
  if (!(document.get('service') instanceof YAMLMap)) throw badInput('service: must be a group of keys.');
  const made = new YAMLSeq();
  document.setIn(path, made);
  return made;
}

/**
 * Puts the public half of a script's key in the config, and keeps the rest of the file with its comments.
 *
 * @spec(framework-runtime:requirements.deploy.script-keys)
 */
export async function addScriptKey(options: AddScriptKeyOptions, world: World): Promise<string> {
  let file: string;
  let source: string;
  try {
    file = realpathSync(options.config);
    source = readFileSync(file, 'utf8');
  } catch (error) {
    throw badInput(`The config ${options.config} can't be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
  const base = path.dirname(path.resolve(options.config));
  // First by itself, so that what is wrong with it already isn't taken for the new entry's fault.
  parseConfig(source, base);
  const { name, publicKey } = readMadeKey(await world.readInput());
  const document = parseDocument(source, { prettyErrors: false });
  const keys = scriptKeysOf(document);
  const entry = keys.items.find((item) => nameOf(item) === name);
  if (options.replace) {
    if (!isMap(entry)) throw badInput('service.script-keys has no entry with the name of this key. To add it as a new one, leave out --replace and give its roles.');
    entry.set('public-key', document.createNode({ ...publicKey }, { flow: true }));
  } else {
    if (entry !== undefined) throw badInput('service.script-keys has an entry with the name of this key already. Give --replace to put the new public half in it.');
    const made = document.createNode({
      name,
      'public-key': { ...publicKey },
      'user-id': newWireId(),
      ...(options.personTenant === undefined ? { 'own-tenant-id': newWireId() } : { 'person-tenant-id': options.personTenant }),
      roles: [...options.roles],
      access: options.write ? 'read-and-write' : 'read',
      // In quotes, since a bare date is another type to some readers of YAML.
      ...(options.lastDay === undefined ? {} : { 'last-day': options.lastDay }),
    }) as YAMLMap;
    const inner = made.get('public-key');
    if (inner instanceof YAMLMap) inner.flow = true;
    keys.flow = false;
    keys.items.push(made);
  }
  const text = document.toString({ lineWidth: 0 });
  const config = parseConfig(text, base);
  const added = config.service.scriptKeys.find((key) => key.name === name)!;
  const description = await describeService(config.service.folder, world.environment, { setsFixedCallers: true });
  const problems = scriptKeyProblems([added], description.roles, world.now());
  if (problems.length > 0) throw badInput(`The key wasn't added:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  try {
    writeFileSync(`${file}.new`, text);
    renameSync(`${file}.new`, file);
  } catch (error) {
    throw badInput(`${options.config} can't be written (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
  return options.replace
    ? `Put the new public half of ${name} in ${options.config}. The old key works until an apply has put the new settings in place, and the new one works from then on.`
    : `Added the key ${name} to ${options.config}. It works once apply has run.`;
}
