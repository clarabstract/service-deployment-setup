import { writeFileSync } from 'node:fs';
import { badInput } from './setup-error.ts';
import { MANAGEMENT_SCOPES } from './vendors/auth0.ts';
import { newWireId } from './wire-id.ts';

const scopeLines = (): string => {
  const lines: string[] = [];
  for (const scope of MANAGEMENT_SCOPES) {
    const last = lines.at(-1);
    if (last === undefined || last.length + scope.length > 68) lines.push(scope);
    else lines[lines.length - 1] = `${last} ${scope}`;
  }
  return lines.map((line) => `#   ${line}`).join('\n');
};

/** A config with every key and what it means. The values in angle brackets are the owner's to give. */
export const starterConfig = (): string => `# The config of service-deployment-setup for one service. It holds no
# credential: those come from the environment of each run.
#
# AUTH0_CLIENT_ID and AUTH0_CLIENT_SECRET are of a machine-to-machine app
# in the tenant, granted exactly these scopes of the Management API, no
# fewer and no more:
${scopeLines()}
# GOOGLE_OAUTH_ACCESS_TOKEN is what "gcloud auth print-access-token"
# prints, and NEON_API_KEY is a Neon API key.

service:
  # The service's code, with its dependencies installed. Relative to this file.
  folder: <path to the service's package>
  # The Cloud Run service's name, and the start of every other name the setup
  # gives. Can't change after the first run. Left out: the name in the
  # service's description.
  # name: my-service
  # A domain of your own, in lower case, verified for your Google account.
  # Cloud Run's domain mapping is a preview. Left out: the run.app address.
  # custom-domain: service.example.com

# A folder for the setup's saved state, for this service alone and outside
# any git working tree. Relative to this file. Keep it.
state-dir: <path to a folder>

google:
  # The project's ID. It needs billing on. Can't change after the first run.
  project: <project ID>
  # us-west1, us-central1 or us-east1.
  region: us-west1
  # The monthly spend cap on Cloud Run for the whole project, in the billing
  # account's currency. When it is reached every service in the project stops
  # until the next month. In a currency worth far less than a US dollar, give
  # about a dollar's worth.
  spend-cap: 1

neon:
  # The ID of an organisation on the free plan. Can't change after the first run.
  organization: <organisation ID>

auth0:
  # The tenant's domain. Can't change after the first run.
  domain: <tenant>.auth0.com
  # true is your statement that every first-party app in the tenant is yours.
  # Only then may apps skip the consent page.
  all-first-party-apps-are-mine: false
  # IDs of Actions, Rules and Hooks the setup didn't install and may leave
  # running. Naming one is your statement that it writes no claim in the
  # service's namespace, adds no scope, links no accounts and doesn't change
  # a login's primary user. Another service's membership stub counts too.
  known-items: []

owner:
  # Auth0's own user_id of your login, and not an email address.
  auth0-user-id: <auth0|...>
  # The name of the Auth0 connection that login signs in through.
  connection: Username-Password-Authentication
  # Your user ID and your household's ID inside the service. New ones.
  user-id: ${newWireId()}
  household-id: ${newWireId()}
  # The exact addresses your app may return to after sign-in, one at least:
  # https, or http on localhost or a loopback address, with an exact port.
  # Claude Code uses localhost, the port it is given with --callback-port, and
  # the path /callback.
  redirect-urls:
    - <https://...>

script:
  # The script's user ID inside the service. A new one.
  user-id: ${newWireId()}
  # read, or read-and-write for a script that changes anything.
  access: read
`;

export function init(file: string): void {
  try {
    writeFileSync(file, starterConfig(), { flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw badInput(code === 'EEXIST' ? `${file} is there already.` : `${file} can't be written (${code}).`);
  }
}
