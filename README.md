# service-deployment-setup

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed, run for real once.** Written by Claude,
> an AI coding agent, from a brief; no human has read the code. On 2026-12-23
> it put a throwaway service online on real Auth0, Neon and Google Cloud
> accounts, and every check passed after two fixes and a re-run. That was
> before version 0.5.0, which gives people their access in another way: one
> membership Action, two shared apps, script keys, Discord and passwords, the
> runtime's own tables, the move of a service off an earlier version and a
> service's skills have only run against fakes of the vendors. AI models have reviewed it up to
> 0.6.0. A mistake here can put a service
> online that lets a stranger in. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

Puts one service built on [service-surfaces-host](../service-surfaces-host)
online from its own code: its address, its Auth0 sign-in, its Neon database
and its Cloud Run hosting, each on a free plan. Then it checks from outside
who can get in. The contract is [spec/cli.md](spec/cli.md).

One of your services is the membership service, which decides who gets into the
others. Set it up first, with `is-membership-service: true`. Its run installs one
Action in the Auth0 tenant that asks it about every sign-in. Every other service
gets an entry in that Action's settings. Don't run the setup for two services at
once: they share the tenant, the image repository and the spend cap.

## Usage

Needs Node 22.18 or later, and [OpenTofu](https://opentofu.org) 1.11 or later
on the `PATH` as `tofu`.

```
service-deployment-setup init my-service.yaml
```

writes a config with every key explained, and the exact list of Management API
scopes the setup's Auth0 app needs. Fill it in, then set the credentials in the
environment. They are never read from the config or an argument.

| Variable | What it is |
| --- | --- |
| `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET` | A machine-to-machine app with exactly the scopes `init` lists |
| `GOOGLE_OAUTH_ACCESS_TOKEN` | What `gcloud auth print-access-token` prints |
| `NEON_API_KEY` | A key that may make projects in the organisation |
| `GOOGLE_SIGN_IN_CLIENT_SECRET` | The secret of your Google client, on the first run in a tenant and after a change of client |
| `DISCORD_SIGN_IN_CLIENT_SECRET` | The same for your Discord application, once a service offers Discord |

```
service-deployment-setup apply my-service.yaml
service-deployment-setup confirm-sign-in my-service.yaml
```

Run `apply` again for each change to the code or a setting. Before
`confirm-sign-in`, let yourself in to the service as its admin, on the membership
service's admin page. It needs you at a browser, and a second Google account that
you have let into nothing. It opens each page in your default browser on Windows,
if that is Chrome, Edge, Brave, Vivaldi or Firefox, and has you pick what happened
from a list.

Options of `apply`: `--accept-client <address>` takes a named client's changed
description, `--remake database` makes the database login's password again, and for
the membership service `--remake signing-key` the Action's key. `--new-api` lets
the audience change, `--remove-return-address <address>` takes one off the app that
all services share, and `--adopt` takes back what an earlier run made after
`state-dir` was lost. Exit codes are in the [contract](spec/cli.md#exit-codes).

## What the setup's Auth0 app may do

The setup's own machine-to-machine app needs exactly these scopes of the Auth0
Management API. `init` writes the same list.

- `read:`, `create:`, `update:` and `delete:` of `resource_servers`, `clients`,
  `client_grants` and `actions`
- `read:grants`, `delete:grants`
- `read:connections`, `create:connections`, `update:connections`,
  `read:connections_options`, `update:connections_options`
- `read:tenant_settings`, `update:tenant_settings`
- `read:`, `create:` and `update:` of `forms` and `flows`
- `read:branding`, `update:branding`
- `read:email_provider`, `read:email_templates`, `read:attack_protection`
- `read:rules`, `read:hooks`

For an app made for version 0.4.0, add the scopes of `forms`, `flows`, `branding`,
`email_provider`, `email_templates` and `attack_protection`, and take
`update:client_keys` away, which nothing uses any more. It can read the mail
provider and what protects passwords, and change neither.

## Signing in with Google

Everyone signs in with Google, through one Google client of your own that every
service in the Auth0 tenant shares. Make it once in Google Cloud's console, as a
web application whose only redirect address is
`https://<tenant>.auth0.com/login/callback`, and put its client ID in the config.
The setup writes the tenant's Google sign-in with calls of its own and not with
OpenTofu, because Auth0 may give the client's secret back and OpenTofu would keep
it in its state.

A run refuses to go on while Google sign-in is open to an app that no run of the
setup made. On a new tenant that can be Auth0's Default App. Close it for that
app, or list it in `auth0.other-google-apps`.

## Discord and passwords

A service offers them with `sign-in-ways`. The two apps that people sign in
through are shared, so a way that one service offers is on the sign-in page of all
of them. That lets nobody in: the membership Action decides each sign-in.

- **Discord** needs an application of your own at Discord, whose only redirect
  address is `https://<tenant>.auth0.com/login/callback`.
- **A password** needs mail that Auth0 can send. You set that up yourself:
  1. In Auth0, under Branding, Email Provider, give your own SMTP server, with its
     password, and turn it on. Never give that password to the setup. Use a mail
     service with a sending limit or an alert.
  2. Have Auth0 send a test message from that page, and see it arrive in a real
     mailbox.
  3. Only then put `real-message-arrived: true` under `auth0.mail`, with the
     provider's `host` and `from-address`, in the membership service's config, and
     run its `apply`.
  4. Put the same three keys and `sign-in-ways: [google, password]` in the config
     of the service that offers it, and run its `apply`.

  Leave Auth0's Brute-force Protection and Suspicious IP Throttling on, for
  sign-ups too, and its own Verification Email off, both kinds. Auth0's mail for
  resetting a password has to be on, with codes that last 5 minutes or less, which
  the setup can't check. A later `apply` that finds the mail provider or the
  protection changed is refused, and leaves the password on.

## The admin page

A service with its admin UI on has a page at `<address>/admin/`. All services'
pages sign in through one Auth0 app. `confirm-sign-in` then has more steps, at that
page: whoever signed in second is refused, the owner is let in, and signing out
works. With the admin UI off, `apply` takes the page's address and the app's grant
on that service away.

## When a sign-in check finds a stranger getting in

`confirm-sign-in` then takes the service off the internet, for you as well. Put
the cause right and run it again. It checks with the service still down that the
second account's sign-in gives no access, and only then opens the service for the
steps at the admin page. If every part passes, the service stays up. If one fails,
or you stop it, the service goes down again. If the terminal is killed in those
few minutes, the service stays up until the next `apply` or `confirm-sign-in`,
which takes it down.

## The service's image

`apply` puts the image together itself, from the service's folder and the
packages installed for it, on a fixed Node 24 image. It needs no Docker and no
build service. It compiles nothing, so run the service's own build first. For
that, the service has to have:

- a `files` list in its `package.json`, which says what goes into the image.
  Linked and copied packages of your own need one too. stdout lists what went in;
- a `start` script that is `node <file>` and nothing more;
- its packages installed by npm, and none that is compiled for one system;
- no file in the listed folders that looks like a secret, such as `.env` or a
  private key. One stops the run.

The images are kept in one private Artifact Registry repository for all services,
`service-images`: for each service the one that runs and the last other one that
passed every check. To go back to that one, give it as `--image`. `--image` also runs an image
made elsewhere, by its digest, from Docker Hub, GitHub's registry or the
project's Artifact Registry.

## The service's skills

A service can hand skills to the chats that connect to it. Each is an npm package,
a dependency of the service that its code names, as service-surfaces-host's README
shows. `apply` puts them in the image with the other packages. The config says
nothing about them.

- What goes online is what is installed in the service's `node_modules`. After a
  change to a skill, commit it, install that commit there, and deploy.
- It has to be installed from its git repository, such as with
  `npm install git+https://github.com/<owner>/<skill>.git`. A skill that is linked in
  while you work on it, or installed from a folder or the npm registry, stops the run.
- Chats get only the files that the skill's `package.json` names one by one in
  `files`. stdout lists them, with the commit and each file's SHA-256 sum.
- Everyone who can connect to the service can read them, and a script in one may run on
  their computer. So a skill holds no secret, nothing about any person, and no script
  that holds or asks for a credential. Nothing but the check for files that look like
  secrets checks that for you.
- The run stops before it changes anything if a skill can't be used, such as when a file
  it names isn't there or its package has dependencies or an install script.
- With `--image`, chats get the skills that image holds.

## Tables that every tenant reads

For whoever writes a service. A table that the service lists as shared has to be an
ordinary one with no `tenant_id`, in no inheritance, with row-level security both
enabled and forced, or `apply` ends with code `4`. The login may use sequences only
of tables that have `tenant_id`, so give a shared table an identity column or a
UUID as its key, and not `serial`.

## Signing in from Claude

Every service has the same client ID for chat clients, which `apply` prints. Each
client returns to its own address, which has to be in `auth0.chat-return-addresses`
of one of your configs:

- claude.ai, on the web, on a phone and in the desktop app:
  `https://claude.ai/api/mcp/auth_callback`
- Claude Code: `http://localhost:<port>/callback`, with a port you pick, but not
  8976. Give Claude Code the same port, and the client ID `apply` prints:

  ```
  claude mcp add --transport http --client-id <client ID> --callback-port <port> <name> <address>/mcp
  ```

  Version 2.1.229 of Claude Code used `127.0.0.1` in place of `localhost`
  ([its docs](https://code.claude.com/docs/en/mcp)). If a sign-in fails with a
  redirect mismatch, compare that first.

## Clients that connect with only the address

A client that publishes its own description at an https address can connect given
only the service's MCP address, once you name it:

```yaml
service:
  named-clients: [https://client.example.com/oauth/client]
  is-membership-service: false
```

`apply` shows what the description says and registers the client with Auth0.
Once an `apply` that names it has passed, check it, once for each client. You need a
browser and the client itself:

```
service-deployment-setup confirm-client my-service.yaml https://client.example.com/oauth/client
```

- A changed description isn't taken by itself. `apply --accept-client <address>`
  shows what changed and asks for a `yes`. If another service has the client too,
  that cuts it off there until the same is done for that service.
- A client that fails `confirm-client` loses its access, and `--accept-client`
  gives it back. Removing the client completely forgets the failure too, so naming
  it again later gives it access again.
- To end a client's access, take its name out of the config and run `apply`.
- The first named client turns two settings on for the whole Auth0 tenant. They go
  off again once no service's client is left in the tenant. While a client is named
  that doesn't have to be accepted first, `apply` refuses to run if a Rule in
  `auth0.known-items` is enabled, since Auth0 then refuses these clients. An enabled
  Rule that isn't listed there closes the service, with or without named clients.
- For a client that returns to `localhost` or another loopback address, read the
  warning `apply` prints before you name it.

## Scripts

A script that you start yourself can sign you in, with the client ID, the return
address and the scopes that `apply` prints. One that runs with nobody present gets
a key of its own, made on the machine and as the account that runs it, with
[script-key-tokens](../script-key-tokens):

```
make-script-key nightly-import | service-deployment-setup add-script-key my-service.yaml --role IMPORTER
service-deployment-setup apply my-service.yaml
```

Only the public half leaves that machine: the first command prints one line, which
you can carry to where the config is. `apply` prints the issuer name and the
audience that the script needs. Give the script only the roles it needs, `--write`
only if it changes things, and a `--last-day` if you know one. A key can't be used
on the membership service.

### When a script's key leaks

1. Take its entry out of `service.script-keys` and run `apply`. The key works until
   that run's new revision has taken over. stdout then says when the last revision
   that took it stopped getting requests, and a request that was running then may go
   on for 60 seconds.
2. If you can't wait, or the run fails, stderr says that the key still works. Close
   the service in Google Cloud's console, which ends it at once: Cloud Run, the
   service, Networking, Ingress, Internal. The next `apply` that passes doesn't mind.
3. Look at what the key did: each change it made is recorded under the script's own user ID,
   which is in the entry you took out. What it only read isn't.
4. Find out how it leaked before you make a new one. Then
   `make-script-key <name> --replace` on the script's machine, and `add-script-key`
   again.

`add-script-key --replace` is for an ordinary change of key: it keeps the entry's
roles and user, and the old key works until the next `apply`. Making the new key
alone doesn't end the old one.

## Moving a service off an earlier version

A service that version 0.4.0 or earlier put online has a membership stub and three
Auth0 apps of its own. The first `apply` of this version moves it. It keeps its
address, its audience and its data, and it is out of reach from the start of the
move until step 6 below. Do them in this order:

1. Give the setup's Auth0 app its [new scopes](#what-the-setups-auth0-app-may-do).
2. Put the membership service online and pass its `confirm-sign-in`. While other
   services haven't moved, its config and every other one need the IDs of their stub
   Actions in `auth0.known-items`.
3. Change the service's config. `init` in another folder shows the new keys, and
   `apply` names each old one and what took its place. Put the IDs that the service
   keeps your data under in `owner.user-id` and `owner.household-id`.
4. Install the service's new runtime packages, build it, and run `apply`. It deletes
   the stub, then the three apps and the script's credential, starts the new
   revision, and only then adds the service to the membership Action. If it stops
   halfway, run it again: nobody gets in meanwhile, and the data stays.
5. Try to sign in to the service. That is refused, and makes the service known to
   the membership service. Let your own address in there, as the service's admin.
6. Sign in to the service, which makes your account. In the membership service, give
   that account and its tenancy group the two IDs of step 3. Sign in again before
   you add anything.
7. Run `confirm-sign-in`.
8. Give each chat client the new client ID, unless it is a named client, and move
   each script to a sign-in of yours or to a key. The old script credential is gone.

A token that the stub wrote works for up to an hour more. An image made before the
move can't be started any more, with `--image` either.

If the move changes the region too, the service in the old region is closed to the
internet before the new one's entry goes in, and deleted once every check has passed.
A run that stops in between leaves it closed.

## What a real run has shown

This was before version 0.5.0. On 2026-12-23, with a new Auth0 tenant, a free Neon organization and a new
Google Cloud project, `apply` and `confirm-sign-in` both ended with code `0`,
and so did an `apply` after them. OpenTofu's state held none of the credentials
that could be told by their form. The Management API scopes listed then were enough.
The run found three things, now handled:

- Auth0 refuses a client secret of fewer than 48 characters.
- A new tenant lists its Rules, and refuses Hooks with `hooks_not_allowed`. The
  setup takes that code alone to mean that there are none, though Auth0's docs
  don't explain it.
- Cloud Run failed with an internal error when it had been turned on a minute
  before. The setup now tries again. That retry has only been tested on a fake.

On the same day the image part was tried alone on that Google Cloud project,
with four versions of the throwaway service's image. Uploading, finding an image
again and deleting old ones worked. The first took 10 seconds and the later ones
3, and Google counted the base image once: two images came to 87 MB.

## What isn't verified

- **The membership Action, its form and flows, and its key:** all of it on a real
  tenant. Above all: how Auth0 takes the list of an Action's bindings, forms and
  flows; that a change of the code alone keeps the Action's secret; and the paths and
  scopes of the mail provider, the message templates and the attack protection. These
  come from Auth0's docs, or from what its API does elsewhere.
- **Discord sign-in, passwords and the sign-in page:** all of it on a real tenant.
- **Script keys:** that Google says when a revision stopped getting requests. The
  setup reads that from the revision's `Active` condition, which Google doesn't
  document in full. If it can't, the run ends with code `5` and the key is out.
- **The move of a service:** only on a fake that is left as version 0.4.0 left it.
- **Auth0's Google sign-in and the admin page's app:** all of it on a real tenant.
  The first try, on 2026-12-24, stopped before changing anything: Auth0 refused the
  query for the tenant's connections. The query is mended, and not tried again yet.
  That includes whether Auth0 gives the Google client's secret back, whether it
  adds options of its own that the read-back would refuse.
  Also that signing out lands back on `/admin/`: the page adds `?state=` to that
  address, and Auth0 has to ignore it when it compares the address with the app's.
  `confirm-sign-in` tries this. If Auth0 refuses, a wildcard address isn't a fix.
- **`confirm-sign-in`'s lists and browser windows:** the lists were tried in a real
  Windows console, with made-up steps and piped output as `deploy-service` has it. No browser window has been opened by it yet.
- **Clients named by address:** all of it on a real tenant. Above all: how Auth0
  answers a preview while its setting `client_id_metadata_document_supported` is
  off (the setup looks for the setting's name or for words such as "not enabled"),
  or for an address that gives a 404 or broken JSON; whether
  Auth0 always asks for the confirmation at a loopback address, even right after its
  sign-in page; and whether deleting a person's agreement ends the refresh tokens
  they gave the client.
- **OpenTofu:** `--adopt` on real accounts, and that an import and a change work
  in one.
- **Neon:** the error code for a wrong password on the direct address, that its
  provider, a beta, can import a project, that restarting the endpoint ends every
  session, and the field that says how full the database is.
- **Google Cloud:** that the four permissions in the contract are enough for the
  spend cap, since the run was the project owner's; that the cap stops the
  service when it is reached, and how Google refuses to change one that is stopping
  use; turning vulnerability scanning off for the image repository; and how a domain
  mapping behaves while its records are missing.
- **The service's image:** a whole `apply` that makes it, and Cloud Run starting it.
- **A service's skills:** all of it on a real deployment.
- **Changes to a service that is online:** a new image, `--remake`, `--new-api`,
  another region, and closing the service when a stranger gets in.

## Development

`node scripts/update-base-image.mjs` moves the base image to the newest
`node:24-slim`. Every service starts a new revision at its next `apply` after that.

```
npm test
```

builds, checks the types and runs every test, with a PostgreSQL 18 of its own
in `.data`. `npm run test:unit` leaves out the ones that need the database.

Three of the tests plan the configurations with the real OpenTofu, from
`.data/tofu/bin` or the `PATH`, and are skipped without it. The first time, they
download the providers into `.data/tofu`. They reach no vendor. After changing a
provider's version, run `tofu init -upgrade -backend=false` in its folder under
`infra` and commit the new lock file.
