# service-deployment-setup

![AI-DECLARATION: auto](https://img.shields.io/badge/䷼%20AI--DECLARATION-auto-ede9fe?labelColor=ede9fe)

> **Status: vibecoded, not reviewed, never run for real.** Written by Claude,
> an AI coding agent, in unattended sessions from a brief; no human has read
> the code. Its tests use fakes of Auth0, Google Cloud and Neon, so no part of
> it has met a real account yet. OpenTofu has planned the configurations under
> `infra`, and never applied them. A mistake here can put a service
> online that lets a stranger in. Details in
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

```
service-deployment-setup apply my-service.yaml --image ghcr.io/me/service@sha256:<digest>
service-deployment-setup confirm-sign-in my-service.yaml
```

Run `apply` again for each new image or changed setting. `confirm-sign-in` needs
you at a browser, and a second Auth0 login that isn't yours. After it passes, one
more `apply` takes its callback address off the owner's app.

Options of `apply`: `--remake database` or `--remake script` makes a credential
again, `--new-api` lets the audience change, and `--adopt` takes back what an
earlier run made after `state-dir` was lost. Exit codes are in the
[contract](spec/cli.md#exit-codes).

## The script's credential

It is in Secret Manager, as the newest version of the secret
`<name>-script-credential`:

```json
{ "client_id": "...", "client_secret": "..." }
```

## What isn't verified

The tests can't show how the vendors really behave. Before relying on this, a
first run on real accounts has to settle:

- **OpenTofu:** that an `apply` works, and that an import and a change work in
  one. OpenTofu 1.13.13 with the pinned providers finds the configurations
  valid and plans a first run. The plan for `--adopt` gets as far as asking the
  vendors for what it imports. After the first run, search every `*.tfstate`
  and its backup in `state-dir` for each of the credentials. The script's
  secret isn't in the plan, and by the source of the Auth0 provider 1.66.0 it is
  sent when only its version changes and isn't put in the state, but no test
  shows either.
- **Neon:** that Node's own certificate list trusts its servers under
  `verify-full`, the error code for a wrong password on the direct and the
  pooled address, what its API calls the free plan, that its provider, a
  beta, can import a project, that restarting the endpoint ends sessions held
  by its pooler too, and that a new database has no `SECURITY DEFINER` function
  outside an extension, which would end every run with code `5`.
- **Auth0:** that it lists grants by each kind the setup asks for; what it answers to a scope that wasn't granted, to an app with no
  grant and to a refused registration; whether the listed Management API scopes
  are enough for its provider. A new tenant, seen on 2026-12-23, lists its
  Rules, and refuses Hooks with `hooks_not_allowed`. The setup takes that code
  alone to mean that there are none, though Auth0's docs don't explain it.
- **Google Cloud:** that the four permissions in the contract are enough for the
  spend cap, and how a domain mapping behaves while its records are missing.

## Development

```
npm test
```

builds, checks the types and runs every test, with a PostgreSQL 18 of its own
in `.data`. `npm run test:unit` leaves out the ones that need the database.

Two of the tests plan the configurations with the real OpenTofu, from
`.data/tofu/bin` or the `PATH`, and are skipped without it. The first time, they
download the providers into `.data/tofu`. They reach no vendor. After changing a
provider's version, run `tofu init -upgrade -backend=false` in its folder under
`infra` and commit the new lock file.
