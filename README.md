# service-deployment-setup

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed, run for real once.** Written by Claude,
> an AI coding agent, from a brief; no human has read the code. On 2026-12-23
> it put a throwaway service online on real Auth0, Neon and Google Cloud
> accounts, and every check passed after two fixes and a re-run. Making the
> service's image came after that run, and only the upload has been tried for
> real, not a whole `apply` with it. The admin page's app, Google sign-in and
> clients named by address have only run against fakes. Its tests use fakes of the three. A mistake
> here can put a service online that lets a stranger in. Details in
> [AI-DECLARATION.md](AI-DECLARATION.md).

Puts one service built on [service-surfaces-host](../service-surfaces-host)
online from its own code: its address, its Auth0 sign-in, its Neon database
and its Cloud Run hosting, each on a free plan. Then it checks from outside
who can get in. The contract is [spec/cli.md](spec/cli.md).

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

```
service-deployment-setup apply my-service.yaml
service-deployment-setup confirm-sign-in my-service.yaml
```

Run `apply` again for each change to the code or a setting. `confirm-sign-in` needs
you at a browser, and a second Google account that isn't yours. It opens each page
in your default browser on Windows, if that is Chrome, Edge, Brave, Vivaldi or Firefox,
and has you pick what happened from a list. After it passes,
one more `apply` takes its callback address off the owner's app.

Options of `apply`: `--accept-client <address>` takes a named client's changed
description, `--remake database` or `--remake script` makes a credential
again, `--new-api` lets the audience change, and `--adopt` takes back what an
earlier run made after `state-dir` was lost. Exit codes are in the
[contract](spec/cli.md#exit-codes).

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

An Auth0 app made for the setup before version 0.4.0 needs two more scopes,
`read:grants` and `delete:grants`, before its next `apply`, whether or not the
config names a client. One made before 0.2.0 needs three more besides:
`create:connections`, `read:connections_options` and `update:connections_options`.
Auth0 [leaves a connection's options out](https://auth0.com/docs/troubleshoot/product-lifecycle/deprecations-and-migrations/migrate-connection-options-scope)
without the last two.

## The admin page

A service with its admin UI on has a page at `<address>/admin/`, with an Auth0 app
of its own. The owner gets every role there, and `CHAT` alone everywhere else. The
membership stub is told of that app only after Auth0, read back, shows it as it has
to be. `confirm-sign-in` then has more steps, at that page: whoever signed in
second is refused, the owner is let in, and signing out works. With the admin UI
off, `apply` deletes the app.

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

The images are kept in a private Artifact Registry repository,
`<name>-images`: the one that runs and the last other one that passed every
check. To go back to that one, give it as `--image`. `--image` also runs an image
made elsewhere, by its digest, from Docker Hub, GitHub's registry or the
project's Artifact Registry.

## Signing in from Claude

Every app the owner signs in with returns to its own address, and each has to be
in `owner.redirect-urls`:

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

`apply` shows what the description says and registers the client with Auth0. Then
once an `apply` that names it has passed, check it, once for each client. You need a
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

## The script's credential

It is in Secret Manager, as the newest version of the secret
`<name>-script-credential`:

```json
{ "client_id": "...", "client_secret": "..." }
```

## What a real run has shown

On 2026-12-23, with a new Auth0 tenant, a free Neon organization and a new
Google Cloud project, `apply` and `confirm-sign-in` both ended with code `0`,
and so did an `apply` after them. OpenTofu's state held none of the credentials
that could be told by their form. The listed Management API scopes were enough.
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

- **Auth0's Google sign-in and the admin page's app:** all of it on a real tenant.
  The first try, on 2026-12-24, stopped before changing anything: Auth0 refused the
  query for the tenant's connections. The query is mended, and not tried again yet.
  That includes whether Auth0 gives the Google client's secret back, whether it
  adds options of its own that the read-back would refuse, and deleting the app.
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
- **Neon:** the error code for a wrong password on the direct and the pooled
  address, that its provider, a beta, can import a project, and that restarting
  the endpoint ends sessions held by its pooler too.
- **Google Cloud:** that the four permissions in the contract are enough for the
  spend cap, since the run was the project owner's; that the cap stops the
  service when it is reached; and how a domain mapping behaves while its
  records are missing.
- **The service's image:** a whole `apply` that makes it, and Cloud Run starting it.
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
