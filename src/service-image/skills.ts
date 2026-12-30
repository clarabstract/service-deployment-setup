import { runChild } from '../service-code/child.ts';
import { badInput } from '../setup-error.ts';

const script = (packageName: string): string => `
const send = (message) => new Promise((resolve) => process.send(message, resolve));
let answer = { ok: true };
try {
  const { service } = await import(${JSON.stringify(packageName)});
  const { checkSkills } = await import('service-surfaces-host');
  await checkSkills(service);
} catch (error) {
  answer = { why: String(error?.message ?? error) };
}
await send(answer);
`;

/**
 * Has the service's own copy of service-surfaces-host check the skills that are
 * installed for it, in a process that has none of the setup's credentials.
 *
 * @spec(framework-runtime:requirements.mcp.skills-served)
 */
export async function checkSkills({ folder, packageName, skills }: { readonly folder: string; readonly packageName: string; readonly skills: readonly string[] }, environment: NodeJS.ProcessEnv): Promise<void> {
  if (skills.length === 0) return;
  const answer = (await runChild({ script: script(packageName), folder, environment }).catch((error: Error) => {
    throw badInput(`The service's skills couldn't be checked: the process that does it had no answer, since ${error.message}.`);
  })) as { ok?: true; why?: string };
  if (answer.ok !== true) throw badInput(`The service's skills can't be used, as its copy of service-surfaces-host found:\n${String(answer.why)}`);
}
