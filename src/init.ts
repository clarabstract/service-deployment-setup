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
# prints, and NEON_API_KEY is a Neon API key. GOOGLE_SIGN_IN_CLIENT_SECRET
# is the secret of the Google client below, needed on the first run and
# after a change of client. DISCORD_SIGN_IN_CLIENT_SECRET is the same for a
# Discord application, if the service offers Discord.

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
  # MCP clients that may connect given only the service's MCP address, each
  # by the full https address where it publishes its own description. Naming
  # one is your statement that you trust whoever controls that address with
  # what every person let into the service may do there through chat, and
  # with giving a sign-in only to the person who started it. After apply, run
  # confirm-client for each. A client that can't be named still connects
  # through the chat and script app, given its client ID.
  named-clients: []
  # true for the service that decides who gets into your other services, and
  # false for any other. Can't change after the first run. The membership
  # service names no client, script key, return address or way of signing in,
  # and needs the four keys further down that are commented out.
  is-membership-service: false
  # What people call the service, 1 to 64 characters. The sign-in form shows
  # it. Left out: the name in the service's description.
  # shown-name: My service
  # The ways of signing in the service offers: google, discord, password.
  # password needs auth0.mail, and discord needs auth0.discord-client-id.
  sign-in-ways: [google]
  # The keys of scripts that run with nobody present, eight at most. Don't
  # write one by hand: make-script-key makes it, and add-script-key puts its
  # public half here. Taking one out and running apply ends that key.
  script-keys: []

# A folder for the setup's saved state, for this service alone and outside
# any git working tree. Relative to this file. Keep it.
state-dir: <path to a folder>

google:
  # The project's ID. It needs billing on. Can't change after the first run.
  project: <project ID>
  # us-west1, us-central1 or us-east1.
  region: us-west1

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
  # a login's primary user. The stub Actions of another service that hasn't
  # moved to the membership Action yet have to be named too.
  # Also IDs of connections, other than Google sign-in, that are open to every
  # third-party app in the tenant. Naming one is your statement that it is
  # meant to be.
  known-items: []
  # The client ID of a Google OAuth client of your own: a web application
  # whose only redirect address is https://<tenant>.auth0.com/login/callback.
  # Every service in the tenant shares it. It is no secret.
  google-client-id: <....apps.googleusercontent.com>
  # Client IDs of apps in the tenant that you sign in through with Google
  # and that no run of the setup made.
  other-google-apps: []
  # The client ID of a Discord application of your own, digits only and in
  # quotes. Its only redirect address is
  # https://<tenant>.auth0.com/login/callback. It is no secret.
  # discord-client-id: "<number>"
  # The exact addresses chat clients may return to after a sign-in through
  # the chat and script app: https, or http on localhost or a loopback
  # address, with an exact port. Whoever controls one is trusted, for every
  # service but the membership service, with what a person may do through
  # chat. Claude Code uses localhost, the port it is given with
  # --callback-port, and the path /callback. Taking one out of here leaves it
  # on the app: apply --remove-return-address takes it off.
  chat-return-addresses: []
  # The mail account that Auth0 sends through, which you set in Auth0 yourself,
  # with its password. real-message-arrived is true once a message that Auth0
  # sent through it has arrived. All three, or none.
  # mail:
  #   host: <smtp.example.com>
  #   from-address: <sign-in@example.com>
  #   real-message-arrived: false
  # How Auth0's sign-in page looks, for the whole tenant. What is left out
  # stays as it is in Auth0. Give the same in every service's config.
  # sign-in-page:
  #   name: <what the page calls itself>
  #   logo-address: https://<a picture>
  #   main-colour: "#334455"
  #   background-colour: "#ffffff"

# Take the two IDs in for the membership service, and otherwise only for a
# service that already keeps things under them. For the membership service
# also take in the number and membership-action.
# owner:
  # The number of the one Google account you sign in to the membership service
  # with, in quotes, and for that service alone. Not an email address. With
  # gcloud signed in as that account, it is "sub" in what this gives (in
  # PowerShell):
  #   $h = @{ Authorization = "Bearer $(gcloud auth print-access-token)" }
  #   Invoke-RestMethod https://openidconnect.googleapis.com/v1/userinfo -Headers $h
  # It is also what follows google-oauth2| in the ID of your user in Auth0's
  # dashboard, once you have signed in there with Google.
  # google-account-id: "<number>"
  # Your user ID and your household's ID. New ones.
  # user-id: ${newWireId()}
  # household-id: ${newWireId()}

# For the membership service alone: the user ID that the membership Action's
# own calls count as. Nobody else's. A new one.
# membership-action:
  # user-id: ${newWireId()}
`;

export function init(file: string): void {
  try {
    writeFileSync(file, starterConfig(), { flag: 'wx' });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw badInput(code === 'EEXIST' ? `${file} is there already.` : `${file} can't be written (${code}).`);
  }
}
