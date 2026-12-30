<!-- format: https://github.com/clarabstract/spec-component/blob/v0.3/references/script.md -->
# service-deployment-setup

Puts one service built on the runtime online from its own code: its
address, its sign-in, its database and its hosting. It says what that
adds to the monthly bill, and checks from outside who can get in.

## Usage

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
    service-deployment-setup confirm-client <config> <address>

`init` writes a starter config file. `add-script-key` puts the public
half of a script's key in it. `apply` does the whole setup in one run,
and is run again for every change to the code or a setting.
`confirm-sign-in` and, for each client the owner names,
`confirm-client` are the checks that need a person at a browser.

The membership service, which decides who gets into the others, goes
online first, and its run installs the membership Action. Every other
service is then added to that one Action. Two Auth0 apps are shared by
all services: the admin pages' app, which every admin page signs in
through, and the chat and script app, which chat clients and scripts
that a person starts sign in through. A run makes either when it needs
it and it isn't there. A service adds and takes away only what is its
own in them.

`apply` works in this order. Everything up to step 3 only reads, so a
refusal there has changed nothing, with two exceptions. For a preview,
the setup may turn one setting on, once it has written the client's
record, as Auth0: tenant settings says. And it closes a service that
an app which registered itself can reach, or while an unknown Rule,
Hook or Action runs, as Google Cloud: closing the service says.

1. Read the config, the environment and the service's description, and
   check its skills and put together its image, unless `--image` gives
   one.
2. Work out the address and the audience.
3. Read Auth0, Google Cloud, Neon and the named clients'
   descriptions, refuse what Exit codes `2` and `3` list, and say what
   the run would add to the monthly bill.
4. Set up Auth0, and read it back.
5. Set up the database: make the service's login and the runtime's own
   tables, run the service's migrations, grant the login its rights
   and read them back.
6. Upload the image, unless it is there already, store the
   credentials, set the spend cap, and start a revision if the image,
   a setting or a credential differs from the running revision's, or
   the database is marked as changed. Once that revision serves, give
   the Action its key, for the membership service, or its entry for a
   service that moves from an earlier version.
7. Check from outside.

The database is marked as changed before a migration is applied, one
of the runtime's tables or functions is made, moved or changed, or a
grant changes, and the mark goes only once a new revision has started.
So a run that stopped in between is made good by the next one, even if
that one finds nothing left to change. If step 4 or 5 fails, no
revision is started. If the upload in step 6 fails, as when Docker Hub
doesn't answer, the migrations stay applied, no revision is started
and the one before keeps serving. If the new revision doesn't start,
the one before it keeps serving.

The address is `https://<name>-<number>.<region>.run.app`, from
`service.name`, the Google Cloud project's number and
`google.region`. With `service.custom-domain` it is
`https://<custom-domain>`, and the service also still answers at its
run.app address, for tokens with the same audience. The audience is
the address followed by `/mcp`, with no slash after it. The claim
namespace is the address followed by `/`. Each is worked out once,
and the same string goes everywhere it is needed.

The owner sees to these, which the setup doesn't do:

- The Auth0 tenant and the Neon organisation are on their free plans,
  and the Google Cloud project has billing on. Auth0's plan can't be
  read, so the setup can't check that one.
- Every service set up this way is in one Google Cloud project, and
  nothing else on its billing account uses Cloud Run, Secret Manager
  or Artifact Registry. The free allowances are shared by the whole
  billing account, and the setup counts and caps one project.
- The billing account is in US dollars or a currency worth about as
  much. The spend cap is 5 of that currency, so in one worth far less,
  such as the yen, it would stop every service within minutes of use.
- Runs for two services aren't made at the same time, and the setup
  doesn't stop them. They share the image repository, the spend cap
  and the Auth0 tenant, and a run doesn't notice another service's. If
  two run at once, one may undo what the other just wrote in Auth0,
  and that service then refuses its callers until its next `apply`.
- A custom domain is verified for the owner's Google account before
  the first run. During that run the setup prints the DNS records the
  domain needs, and the owner adds them.
- The membership service is online before any other service, and the
  owner has let people into a service there. A new service is listed
  there once somebody has tried to sign in to it.
- The tenant has no second Google connection, and Auth0's protection
  against guessed passwords and its throttling of suspicious addresses
  stay on, as they are in a new tenant.
- A tenant that offers a password sends its mail through a mail
  service of the owner's, which the owner sets in Auth0, with its
  password. The setup never asks for that one or changes the setting.
  That mail service has a sending limit or an alert. Auth0's mail for
  resetting a password is on, and its email code lifetime is 5 minutes
  or less, which the setup can't read.
- There is a Google OAuth client of type web application, of the
  owner's own, whose only redirect address is
  `https://<auth0.domain>/login/callback`. Its consent screen lets in
  the owner's Google account and the second one `confirm-sign-in`
  asks for: it is published, or both are listed as test users.
- An image given with `--image` fits the description, the schema and
  the migrations in `service.folder`. One made before the service had
  one database address doesn't: it needs a second, which it no longer
  gets, so it doesn't start and the run ends with code `4`. The skills
  are part of it too: chats get the ones that image holds, which an
  earlier run checked if it made the image. The run checks none then.
- OpenTofu 1.11 or later is on the `PATH` as `tofu`.
- Every skill a service names is fit for everyone the service lets in.
  All of them can read all of it, and its scripts may run on their
  computers. So it holds no secret, key, token or password and nothing
  about any person or tenancy group. It never tells anyone to hand a
  credential to anything, or to send what a person holds to an address
  that isn't the service's own. A script in it holds no credential,
  asks for none, and never tells a person or their chat to paste one.
  If it calls the service, it signs the person in through their own
  browser, as the service's other scripts do, and never asks for the
  admin scope. It sends what it reads to no address but the service's
  own. The setup can't check any of this, apart from the check for
  secrets. A skill that somebody else wrote needs a security review
  first.

## Arguments and options

| Name | Required | Default | Meaning | Serves |
| --- | --- | --- | --- | --- |
| `init` | one of the five | none | Writes `<config>` with every key and its explanation, as for an ordinary service. The four keys that the membership service needs, the three of `owner` and `membership-action.user-id`, are commented out, the IDs with a new one each, and a comment says to take them in for the membership service, and otherwise only the two IDs, for a service that already keeps things under them. Refuses with code `2` if the file exists. Needs no environment and contacts nobody | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `add-script-key` | one of the five | none | Adds a script's key to `<config>`, under `service.script-keys`, and keeps the file's comments. It reads from standard input the line that `make-script-key` of script-key-tokens printed, and takes the key's name and its public half from it. It makes a new ID for the script's user and, unless `--person-tenant` is given, a new ID for a tenant of the script's own. Ends with code `2`, and changes nothing, for an entry that `apply` would refuse without contacting anybody, as the service's script keys says, or when the name is there already and `--replace` isn't given. Needs no environment and contacts nobody. The service takes the key once `apply` has run | @spec(framework-runtime:requirements.deploy.script-keys) |
| `apply` | one of the five | none | Sets the service up, or brings it in line with the config and the code. With nothing changed it changes nothing, apart from what its checks make and delete again | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `confirm-sign-in` | one of the five | none | The sign-in check on the real tenant. The owner signs in through the chat and script app, as a script that does admin work would, and the setup renews that sign-in once. Then someone tries with a second Google account that the owner has let into nothing. While the service has its admin UI on, both then sign in on the admin page too, the owner in a private window, and the owner tries signing out there. For the membership service, which takes no sign-in through the chat and script app, only the admin page is tried. Last, the owner confirms that nothing on the tenant links accounts automatically. The owner answers each question by picking from a list, as Writes says. On a service other than the membership service, the owner has to be let in as its admin first. Of the environment it uses only `GOOGLE_OAUTH_ACCESS_TOKEN` | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `confirm-client` | one of the five | none | The check of one client the owner named, on the real tenant, made once for each. The owner connects the client and says which pages Auth0 showed, as Writes says. Of the environment it uses only `AUTH0_CLIENT_ID` and `AUTH0_CLIENT_SECRET` | @spec(framework-runtime:requirements.deploy.connects-by-address) @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `<config>` | yes | none | Path of the service's config file, YAML, one file per service. Its keys are under Reads. It holds no credential | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `<address>` | with `confirm-client` | none | The client to check, written as in `service.named-clients` | @spec(framework-runtime:requirements.deploy.connects-by-address) |
| `--image <ref>` | no | the image `apply` puts together, as Writes says | Runs this image in place of one made from `service.folder`, such as an earlier one. By digest: `<registry>/<name>@sha256:<64 hex digits>`. A tag alone is refused. It is a public image on Docker Hub or GitHub's registry, or one in Artifact Registry in `google.project`, in `google.region` or in Google's `us` location. Any other place is refused, and an image that isn't there ends the run with code `2` before anything is changed. One in `service-images` is under this service's name, or the run ends the same way. The skills are the image's own. Everything else, the migrations included, still comes from `service.folder` | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--role <role>` | with `add-script-key`, once for each role | none | A role the script has, by its name in the service's schema. Give it only the ones the script needs. A role made for that script is better than `SCRIPT`. Not allowed with `--replace` | @spec(framework-runtime:requirements.deploy.script-keys) |
| `--write` | no | off | With `add-script-key`: the script may change things, and not only read | @spec(framework-runtime:requirements.deploy.script-keys) |
| `--person-tenant <id>` | no | a new tenant of the script's own | With `add-script-key`: the script works in this tenant, in wire form, which is a person's or another script's. It can then read and, with `--write`, change what is there, as far as its roles allow | @spec(framework-runtime:requirements.deploy.script-keys) |
| `--last-day <day>` | no | the key has no end | With `add-script-key`: the last day the key works, as `YYYY-MM-DD`. It works to the end of that day, UTC | @spec(framework-runtime:requirements.deploy.script-keys) |
| `--replace` | no | off | With `add-script-key`: puts a new public half in the entry of that name, and leaves the rest of the entry as it is. No other option goes with it: the owner changes the rest in the file. Ends with code `2` if there is no entry of that name. The old key works until an `apply` has put the new settings in place, and the script is refused between making the new key and that moment. To swap without that gap, make the new key under another name, add it, run `apply`, and take the old entry out once the script uses the new one | @spec(framework-runtime:requirements.deploy.script-keys) |
| `--remake <credential>` | no | none | Makes a credential again even though it works, such as after a suspected leak: `database`, the password in the login's address, or, for the membership service alone, `signing-key`, the key the membership Action signs its calls with. May be given once for each. With `database` the old one stops working at once, and the service fails its calls until the new revision serves. With `signing-key` the old one stops working once that revision serves, and sign-ins to every other service say to try again until the Action has the new one, moments later | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `--adopt` | no | off | For a lost or incomplete `state-dir`: takes back what an earlier run made for this service. It looks only in the accounts the config names, and only for the exact names the setup gives things. It lists what it found, each with its account, its ID and, where the vendor records it, when it was made, and what it didn't find and would make new, and takes nothing until the owner types `yes`; any other answer ends the run with code `3`. OpenTofu's own import then takes them in, and the setup never writes OpenTofu's state itself. From there it is an `apply` like any other. Every setting the setup sets is written again on what was taken in and read back, so nothing found there is kept because it was there before, and every check runs. It makes the login's address again, as `--remake database` would, and for the membership service the signing key too. What services share isn't taken in, since it belongs to none of them: the two shared apps, the membership Action and its form, Google and Discord sign-in, and the image repository. The service's own entry in the Action is. What becomes of clients registered by address is under Writes. What `state-dir` already records isn't taken in twice. Not allowed with `--new-api` | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--accept-client <address>` | no | none | The owner's yes to a named client as it is now: to a description that has changed, to a client whose settings in Auth0 aren't as Writes has them, or to one that must be accepted, as the client records say. May be given once for each client, and together with `--adopt`. Before anything is changed, the run shows the client's record, or that there is none, the client as it is in Auth0, its description of today, each setting that differs, the names of the other APIs in the tenant where this cuts the client off, and that Auth0 can still refuse the new description after that. It takes nothing until the owner types `yes`; any other answer ends the run with code `3`. Everyone who had agreed to the client is then asked again, and `confirm-client` is needed again. There is nothing to accept, nothing is done, and stdout says so, if the client equals its record and its description of today, has every setting and its grant, and needn't be accepted. An address that isn't in `service.named-clients` is refused with code `2`, and a client this can't put right with code `3`, before the question, as Writes says | @spec(framework-runtime:requirements.deploy.connects-by-address) |
| `--remove-return-address <address>` | no | none | The owner's word that no service uses this return address any more. The run takes it off the chat and script app, which all services share. Refused with code `2` while this config still lists it, or for the scripts' address. May be given more than once | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `--check-other-api` | no | off | Has the check from outside call the service with a token for another API also when it has passed before and nothing it depends on has changed, as Writes says | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `--new-api` | no | off | The owner's word that the audience may change. Without it, a run that would change the audience is refused. With it, a new API is made in Auth0. The old API and its grants, and if the region changed the old Cloud Run service, are deleted last, once every check has passed, so a run that fails leaves them. From then on every client has to sign in again, for the new audience. To the membership service a new audience is a new service, so for any other service the owner has to let people into it again there. For the membership service itself, every sign-in to the others says to try again until the run has ended. `confirm-sign-in` is needed again, and so is `confirm-client` for each named client | @spec(framework-runtime:requirements.deploy.audience-is-address) |

## Environment

The credentials the commands run with. They are read from the
environment only, never from an argument or the config, and are used
for this run and not kept. No child process that loads the service's
code gets any of them.

| Variable | Required | Meaning | Serves |
| --- | --- | --- | --- |
| `AUTH0_CLIENT_ID` | with `apply` and `confirm-client` | The Auth0 app the setup calls the Management API as | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `AUTH0_CLIENT_SECRET` | with `apply` and `confirm-client` | That app's secret. Its grant lists exactly the scopes the setup uses, which `init` lists in a comment in `<config>`. The run is refused if one is missing, if there are others, or if it has `read:client_keys` or `read:client_credentials` | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `GOOGLE_OAUTH_ACCESS_TOKEN` | with `apply`, and wanted by `confirm-sign-in` | A short-lived access token of the owner's, such as `gcloud auth print-access-token` prints. For the spend cap it needs only `resourcemanager.projects.get`, `billing.resourcebudgets.read`, `billing.resourcebudgets.write` and `billing.resourcebudgets.configureSpendCap` on the project, and never Billing Account Administrator. `confirm-sign-in` uses it only to read, close and open the service, as Writes says. Without it, it says before the first sign-in that it couldn't close the service if a stranger gets in. While a failed sign-in record is newer than the sign-in record it has to have one that works, and ends with code `2` otherwise, saying that the service may be open and that an `apply` closes it | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `NEON_API_KEY` | with `apply` | A Neon API key that may make projects in `neon.organization` | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `GOOGLE_SIGN_IN_CLIENT_SECRET` | with `apply`, while the Auth0 tenant's Google sign-in doesn't have the client ID `auth0.google-client-id` names | The secret of that Google client. The setup hands it to Auth0's Google sign-in, which keeps it, and nowhere else. It goes there by a write-only route or the setup's own call, so it is in no OpenTofu state, plan, value or output, and only the process that sends it gets it. Needed on the first run and after a change of client; without it such a run ends with code `2`. If it is given on another run it is written again, which is how a new secret is put in. A wrong one isn't noticed until someone signs in | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `DISCORD_SIGN_IN_CLIENT_SECRET` | with `apply`, while the service offers Discord and the Auth0 tenant's Discord sign-in doesn't have the client ID `auth0.discord-client-id` names | The secret of that Discord application. It is handled as the Google one above is | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `TF_LOG`, `TF_LOG_CORE`, `TF_LOG_PROVIDER`, `AUTH0_DEBUG` | no | Debug logging, which can print credentials. The setup removes them from what it starts | @spec(framework-runtime:requirements.deploy.no-credential-kept) |

## Reads

Dotted names are keys of the config file. A key is required unless its
line gives a default. An unknown key is refused. So are
keys that only earlier versions of the setup had: `google.spend-cap`,
`owner.redirect-urls`, `script.user-id` and `script.access`. stderr
then says what took their place, or that the line can go. An ID
in wire form is 26 characters from `0-9` and `a-z` without `i`, `l`,
`o` and `u`, the first of them `0` to `7`. `service.name`,
`google.project`, `neon.organization` and `auth0.domain` can't change
after the first run, as code `3` says.

- `service.folder`: path of the service's code, relative to the
  config file, with its dependencies installed.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `service.name`: the Cloud Run service's name, and the start of the
  name of everything else the setup makes. Lower case letters, digits
  and hyphens, starting with a letter, not ending in a hyphen, 49
  characters at most. With the hyphen and the project number after it,
  63 at most. Default: the name in the service's description, and the
  run ends with code `2` if that one breaks these rules. It needn't
  match the description's name, which the scopes are built from.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
- `service.custom-domain`: a host name in lower case, with no scheme,
  port or path and no dot at the end, because the audience is compared
  exactly as written. Default: none, which means the run.app address.
  It uses Cloud Run's domain mapping, which Google calls a preview and
  not ready for production. This version gives no web.app address: no
  key asks for one, and one that tries to is refused as unknown.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
  @spec(partly: "framework-runtime:requirements.deploy.web-app-address")
- `service.named-clients`: the MCP clients that may connect given only
  the service's MCP address, which is the audience. Each is the full
  address where the client publishes its own description, a client ID
  metadata document, written exactly as the description gives it:
  `https`, with a path, and with no wildcard, port `0`, user name,
  query or fragment, 120 bytes at most. A bare host is refused. Naming
  a client is the owner's statement that they trust whoever controls
  that address with what every person let into the service may do
  there through chat, and with giving a sign-in only to the person who
  started it. The setup names none by itself. The client must sign in
  without a secret or key of its own (`token_endpoint_auth_method`
  `none`), since Auth0's free plan takes no other. A client that can't
  be named still connects through the chat and script app, given its
  client ID. So does one that returns to a port of the person's own
  computer, as Claude Code does, if Auth0 refuses the port: Auth0
  doesn't say whether it takes one the description leaves out.
  Default: none.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `service.is-membership-service`: `true` for the service that decides
  who gets into the owner's other services, `false` for any other.
  Required, since the setup can't tell by itself. `init` writes
  `false`. For the membership service the run ends with code `2` if
  the config names a client, a script key, a chat return address or a
  way of signing in, or if the service has its admin UI off or doesn't
  declare `SCRIPT`. For any other it does if
  `membership-action.user-id` is there. It can't change after the
  first run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `service.shown-name`: what people call the service, which the
  membership service lists it by and the sign-in form shows: 1 to 64
  characters with no control character or line break, and no white
  space at either end. Default: the name in the service's description.
  @spec(partly: "framework-runtime:requirements.memberships.invited-people-only")
- `service.sign-in-ways`: the ways of signing in that the service
  offers, one or more of `google`, `discord` and `password`, which is
  an email address with a password. Not for the membership service,
  which takes Google alone. Default: `google` alone. The two shared
  apps serve every service, so a way that one service offers is on the
  sign-in page of all of them. Nobody gets in by that alone: the
  membership Action decides each sign-in. A service that offers
  `password` needs the three `auth0.mail` keys. It is refused with
  code `2` while `real-message-arrived` isn't `true`, and with code
  `3` while the membership service's own run hasn't set the Action to
  send messages.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `service.script-keys`: the keys of scripts that run with nobody
  present, at most eight. `add-script-key` writes an entry, and taking
  one out and running `apply` ends that key. Each has: `name`, 1 to 64
  characters, lower case letters, digits and hyphens, the first a
  letter; `public-key`, the public half as `make-script-key` prints
  it, with `kty` `EC`, `crv` `P-256`, `x` and `y` and nothing else;
  `user-id`, the script's own ID, in wire form; exactly one of
  `own-tenant-id`, a tenant made for the script, and
  `person-tenant-id`, one that is somebody else's; `roles`, at least
  one; `access`, `read` or `read-and-write`, by default `read`; and,
  if wanted, `last-day`, the last day it works, as `YYYY-MM-DD`: it
  works to the end of that day, UTC. A key is for the owner's own
  scripts, and works while the membership service is down. The run
  ends with code `2`, before anything is changed, for an entry not in
  this form; a role the service doesn't declare; a name or a user ID
  given twice; a user ID that is `owner.user-id`; the same key under
  two names, however `x` and `y` are written; a point that isn't on
  the curve; an `own-tenant-id` that is another entry's
  `own-tenant-id` or `owner.household-id`, while a `person-tenant-id`
  may be either; a `last-day` that has passed; a ninth key; or any key
  for the membership service. If what is given as a public half holds
  a private one, stderr says that this key has to be thrown away and a
  new one made, and repeats none of it.
  @spec(framework-runtime:requirements.deploy.script-keys)
- `state-dir`: folder for the setup's saved state, relative to the
  config file, for this service alone. Refused with code `2` if it is
  inside a git working tree, `service.folder` or the folder of a
  package it needs that isn't a downloaded one, with links followed,
  whether or not it exists yet. If it is lost, a later run refuses
  until it is given `--adopt`, which rebuilds the folder from what is
  in the owner's accounts. Only the sign-in records and the client
  records can't be rebuilt, so `confirm-sign-in`, and `confirm-client`
  for each named client, are needed again, and a named client without
  access has to be accepted.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `google.project`: the project's ID. The setup looks up its number.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
- `google.region`: `us-west1`, `us-central1` or `us-east1`. Default:
  `us-west1`. A new Neon project goes in `aws-us-west-2`,
  `aws-us-east-2` or `aws-us-east-1`, in the same order. An existing
  one stays where it is.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
- `neon.organization`: the ID of the Neon organisation the project is
  made in. Refused with code `3`, before anything is changed, unless
  Neon's API says it is on the free plan. No service is approved to
  cost more yet, so no key or option allows a paid one.
  @spec(framework-runtime:requirements.deploy.stays-free)
  @spec(framework-runtime:requirements.deploy.paid-when-agreed)
- `auth0.domain`: the Auth0 tenant's domain. The issuer is
  `https://<auth0.domain>/`.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `auth0.all-first-party-apps-are-mine`: `true` is the owner's
  statement that every first-party app in the tenant is theirs. Only
  then may apps skip the user's consent. It doesn't cover named
  clients, which are third-party apps: Auth0 always asks before one
  first gets a token for a person. Default: `false`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `auth0.known-items`: IDs of Actions, Rules and Hooks the setup
  didn't install and may leave running while tokens are issued. Naming
  one is the owner's statement that it writes no claim in the
  namespace, adds no scope, links no accounts and doesn't change a
  login's primary user. The stub Actions of another service that
  hasn't moved to the membership Action yet have to be named too. The
  membership Action needn't be. A Rule named here is still refused
  with code `3` when a named client would need it off. Also IDs of
  connections, other than Google sign-in, that are open to every
  third-party app in the tenant. Naming one is the owner's statement
  that this is meant. Default: none.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `auth0.google-client-id`: the client ID of the owner's Google
  client, which ends in `.apps.googleusercontent.com`. It is no
  secret. Every service in the tenant shares the one Google sign-in,
  so their configs name the same client.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `auth0.other-google-apps`: client IDs of the apps Google sign-in is
  open to that no run of the setup made. Naming one is the owner's
  statement that they sign in through it. Default: none.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `auth0.discord-client-id`: the client ID of the owner's Discord
  application, digits only. It is no secret. Needed while the service
  offers Discord, and every config that has it names the same one.
  Default: none.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
- `auth0.chat-return-addresses`: the exact addresses chat clients
  return to after a sign-in through the chat and script app. Each is
  `https`, or `http` on a loopback address or on `localhost`, written
  in lower case, with an exact port, with no wildcard. No other name
  is taken for `http`, one that ends in `.localhost` included.
  `localhost` is there for apps that return to nothing else, such as
  Claude Code. The scripts' own address,
  `http://127.0.0.1:8976/callback`, can't be listed, nor the same on
  `localhost`. For each address, `apply` warns that whoever controls
  it is trusted, for every service but the membership service and for
  every person let in, with what that person may do through chat, and
  with giving a sign-in only to the person who started it, and that
  the second isn't documented for Claude. For each http one it also
  warns that a program on that machine listening on its port could
  receive a sign-in code, and for one on `localhost` that a program
  listening at either `127.0.0.1` or `[::1]` could, and that a browser
  that looks the name up goes wherever that machine says `localhost`
  is. The app is shared, so an address that one service lists works
  for all of them, and taking it out of a config leaves it on the app,
  as Auth0: the chat and script app says. `init` writes none. Default:
  none.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `auth0.mail`: three keys about the mail Auth0 sends for this tenant:
  `host`, the owner's mail server; `from-address`, the address it
  sends as; and `real-message-arrived`, `true` once a message from
  Auth0 has arrived, which is the owner's word, since the setup can't
  see it. All three or none. A service that offers `password` is
  refused with code `2` while the last isn't `true`. Needed for
  `password`. In the membership service's config they also let the
  sign-in form send messages, once the last is `true`, which a Discord
  account whose address isn't verified needs too. Default: none, and
  then the form sends no message.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `auth0.sign-in-page`: how Auth0's sign-in page looks, for the whole
  tenant: `name`, `logo-address`, an `https` address of a picture,
  `main-colour` and `background-colour`, each a `#` and six hex
  digits. Each may be left out, and is then left as it is in Auth0.
  Configs that give one give the same, since the last run wins.
  @spec(partly: "framework-runtime:requirements.memberships.one-sign-in")
- `owner.google-account-id`: for the membership service alone: the one
  Google account that signs in as the owner there, by the number
  Google gives the account (`sub`), digits only. An email address is
  refused, since another login can have the same one. `init` says in a
  comment how to find the number. The owner's Auth0 user is
  `google-oauth2|<number>`, which needn't exist yet. Every other
  service's run reads it from the membership Action's settings, for
  `confirm-sign-in` alone, and refuses the key in its own config. To
  change the account, the owner changes this and runs `apply`. From
  then on the old account gets no token the membership service lets
  in, though one it already has works until it ends, an hour at most.
  `confirm-sign-in` is needed again.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `owner.user-id`: the owner's internal user ID, in wire form.
  Required for the membership service, whose owner gets this ID there.
  For any other it is the ID the owner has as a person in the
  membership service, and `confirm-sign-in` fails if their token has
  another. Without it, that check shows the ID the token has and
  compares nothing. A service that kept things under an ID of its own
  before it moved to the membership Action gives that one here, and
  the owner gives it to their person in the membership service, or
  they won't find what it holds.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `owner.household-id`: the tenant ID of the owner's household, in
  wire form. For the membership service, the one reserved household
  there. For any other, the owner's own tenancy group, under the same
  rules as `owner.user-id`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `membership-action.user-id`: for the membership service alone, and
  required there: the user ID that the membership Action's own calls
  count as, in wire form. It is nobody else's: the run ends with code
  `2` if it equals `owner.user-id`.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `the service's description`: the `DeploymentDescription` that
  `describeDeployment` of service-surfaces-host's contract returns for
  the service in `service.folder`, from the copy of that package
  installed for the service: plain JSON, got without starting the
  service. The service is the export `service` of the main entry of
  the package in that folder (`.` in its `exports`). A child process
  that has none of the variables under Environment imports it and
  describes it. The setup trusts nothing in it to be right. Nothing
  here is asked of the owner. The run ends with code `2` if the entry
  can't be imported or has no such export, if `describeDeployment`
  throws, if any of the description is missing, except `skills`,
  without which it names none, if `maxDatabaseConnections` isn't a
  whole number of at least 1, if `audiencePath` isn't `/mcp`, if
  `adminUi` is neither `null` nor gives the `signInReturnPath`
  `/admin/`, if one of the settings under Google Cloud: the Cloud Run
  service isn't there, `fixedCallerIssuers` only when this run would
  set it, if the service requires a setting besides them, if a role's
  name isn't 1 to 64 ASCII letters, digits or `_` with a letter first,
  if there are more than 64 roles or `CHAT` isn't among them, if an
  entry of `skills` isn't the name of a package as that contract has
  it, if a name is there twice, if `scopes` doesn't give a read, a
  write and an admin scope with three different names, if `schemas` is
  empty, if `runtimeSchema` isn't `service_runtime`, or if `schemas`
  names `service_deployment_setup`, `service_runtime` or
  `record_history`. The service has its admin UI on when `adminUi`
  isn't `null`, and nothing in the config says so again. An ID in the
  schema that doesn't say which record it is of is the runner's to
  find, and `describeDeployment` throws for it.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
  @spec(partly: "framework-runtime:requirements.author.ids-say-their-record")
- `the service's files`: for the image, unless `--image` is given.
  From `service.folder`, the files npm would publish. Nothing is
  compiled or installed, and no script of any package runs, so a
  service that has a build step is built before `apply`. The service,
  and each package it needs that isn't a downloaded one, must say what
  goes in: the run ends with code `2` if the `package.json` of one has
  no `files` list, or if an entry in it, other than one starting with
  a single `!`, doesn't begin with the name of a file or folder
  written without a wildcard, bracket, brace or backslash. One leading
  `./` or `/` is taken off before an entry is judged. An entry that
  holds `..` or a line break, or starts with `!!`, is refused too. So
  `dist`, `./dist` and `dist/**/*.js` are allowed, and `*`, `./*`,
  `.`, `**/*.json` and `dist/../*` aren't. Besides what `files` names,
  only what npm always publishes goes in, such as `package.json`, the
  readme, the licence and the files `main` and `bin` name. The run
  also ends with code `2` if the `start` script in the service's
  `package.json` isn't `node <file>`, with a file that goes into the
  image and nothing more, or if `engines.node` doesn't allow the
  image's Node.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `the service's skills`: unless `--image` is given. The service's
  code names the npm package of each skill it hands to chats, and the
  description passes that on. They are dependencies of the service,
  and go into its image like its other packages, as they are
  installed. Nothing is fetched for them, and the owner is asked
  nothing. Before anything is changed, `checkSkills` of
  service-surfaces-host's contract, from the copy of that package
  installed for the service, checks them in `service.folder`. The
  child process that does it has none of the variables under
  Environment. The run ends with code `2`, and stderr names the skill
  and what is wrong, if one isn't in the service's `dependencies` or
  isn't installed; if the check finds it isn't in order, such as when
  `files` in its `package.json` isn't the path of each file to hand
  out, one by one, when one of those isn't there, or when its package
  has dependencies or a script npm runs on installing it; if npm would
  leave a file that `files` names out of the package, as it does a
  lock file; or if npm's record of what it installed, looked up as
  under `the packages the service needs`, doesn't say that the skill
  came from a git repository, at one whole commit. So a skill that is
  linked in, or installed from a folder, a tarball or the npm
  registry, stops the run. `package.json` may ask for it by a tag or a
  branch, since npm records the commit. Whether the installed files
  are still what that commit has isn't checked.
  @spec(framework-runtime:requirements.mcp.skills-served)
- `the check for secrets`: of every file that would go into the image
  from the service or from a package that isn't a downloaded one, also
  one that `files` or `main` names itself. The run ends with code `2`
  if the file's name, or that of a folder it is in within the package,
  starts with a dot; if its name ends in `.pem`, `.key`, `.p12`,
  `.pfx` or `.tfvars` or contains `.tfstate`, in upper or lower case;
  if it holds a private key in PEM form, the `BEGIN` line with key
  data after it, also inside a JSON string; or if it is `<config>`
  itself, with links followed and whatever its name. No option turns
  this off, and nothing is left out because of it: the owner moves the
  file or excludes it with a `!` entry in `files`, which leaves out
  what it matches, as npm 11 does. stderr names each file and why,
  never what is in it. A secret this doesn't know, in a folder `files`
  names, still goes in, which is why stdout lists what went in.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the packages the service needs`: for the image too. Its
  `dependencies`, `optionalDependencies` and `peerDependencies`, and
  theirs in turn, each found as Node finds it from the real folder of
  the package that names it, also above `service.folder`. A downloaded
  package goes in whole, and any other by the same rules as the
  service. A package is a downloaded one only if it isn't a link and
  npm's record of what it installed, `.package-lock.json` in a
  `node_modules` folder above the package or in the service's own, has
  an entry for its exact place and version whose `resolved` starts
  with `https://`. If two records have an entry for it, both must say
  so. One that npm marks as bundled in another package, with no
  `resolved` of its own, counts as that package does. So a copy of a
  folder, a `file:` tarball and a git dependency aren't downloaded
  ones. If a package that isn't a link has no such entry, or one with
  another version or no `resolved`, the run ends with code `2`, and
  stderr names it and says to install again with npm. Of a
  `node_modules` folder, wherever it is, only the packages these rules
  name go in. One under `optionalDependencies`, or a peer that
  `peerDependenciesMeta` marks optional, that isn't installed is left
  out, and stdout names it. The run ends with code `2` if any other is
  missing, if one is on another drive than the service, if the nearest
  folder that holds the service, all its packages and the links to
  them, with links followed, is the root of the drive, the user's home
  folder or one above that, if a file or folder in any package that
  goes in, other than a package in a `node_modules` folder, is a link
  that leads outside that package, even where npm would skip it, if
  its `os` or `cpu` doesn't allow 64-bit Intel Linux, or if it holds a
  compiled Node add-on (a `.node` file), because the one installed
  here may not run on Linux. Such a service needs an image made
  elsewhere, given with `--image`.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `the base image`: the official Node 24 image `node:24-slim` for
  64-bit Intel Linux, by a digest fixed in the setup, which also holds
  its settings, its date and the digests and sizes of its layers. The
  layers are fetched from Docker Hub, without a login, in step 6 and
  only if the image repository doesn't hold them yet. If Docker Hub
  doesn't answer, the run ends with code `1`. A newer base comes only
  with a new version of the setup, so the first run after an update
  can start a revision although nothing of the owner's changed. stdout
  gives the date the base was made.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `the migration files`: every `.sql` file directly in the folder
  `migrations` of `service.folder`, read as data, in the byte order of
  their names. A name that leads out of the folder, through a link or
  otherwise, ends the run with code `2`, and so does a missing or
  empty folder. Each is plain SQL with no client commands, no
  statement that begins or ends a transaction, none that makes a
  `SECURITY DEFINER` function or turns one into it, and none that
  grants a right or changes default rights. Every file is parsed
  before anything is changed, and one that doesn't parse or breaks a
  rule ends the run with code `2`. What parsing can't see, such as SQL
  that a `DO` block builds, is left to the database: a transaction
  statement or one that can't run in a transaction fails there, with
  code `4`, and the rights and functions are read back.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `the runtime's SQL`: `IDEMPOTENCY_KEY_TABLE_SQL` and
  `OPERATION_RUN_TABLE_SQL` of graphql-command-runner's contract, and
  what `installHistorySql` of pg-record-history's gives for the
  service's login and the setting `app.tenant_id`, from the copies
  that the setup itself depends on at a fixed version. A copy in
  `service.folder` is never loaded into a process that has a variable
  under Environment. The SQL is trusted as the migration files are,
  because it runs as the same role.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
  @spec(partly: "framework-runtime:requirements.changes.who-ran-what")
  @spec(partly: "framework-runtime:requirements.changes.history-kept")
- `contracts.auth0-membership-action.cli`: the Action's one file, its
  form and flows, its runtime and trigger, the name of its secret, the
  form of its settings and what whoever installs it sees to, from the
  version of the Action the setup depends on. For the membership
  service, the run ends with code `2` if the owner's claims with every
  role the description names would be over the 4096 bytes that
  jwt-tenant-auth's contract allows.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `Auth0 settings`: on every `apply`, after step 4, read back from
  Auth0: the API's access policies, scopes, role setting, token
  dialect, offline access, consent setting and every grant on it, and
  every grant on the membership service's API, asked for by the API
  and not app by app, so that a default permission for third-party
  apps shows; of the two shared apps, their kind, grant types,
  redirect and logout addresses, web origins and origins for CORS,
  refresh token settings and every connection they are enabled on; of
  Google sign-in, its client ID, what it asks Google for, that it has
  Google ask which account to use, the apps it is open to and whether
  it is open to third-party apps; of Discord sign-in and the password
  one, while a service offers it, what Writes gives it; every other
  connection that is open to those; every app in the tenant that
  registered itself; of each named client, all that Writes gives it,
  its grant, and, once it has lost its access, that nobody's agreement
  to it for this API is left; the tenant settings under Writes; the
  Actions bound to `post-login` and `credentials-exchange`, and all
  enabled Rules and Hooks; the membership Action's code, runtime,
  trigger version, deployed state and the names of its secrets, where
  only a run of the membership service that is about to set
  `MEMBERSHIP_SIGNING_KEY` may find it missing, and reads it again
  once it has, and its form and flows; and, while a service offers a
  password, the mail provider, as its own item says. If Auth0 returns
  the Google client's secret with these, the setup holds it in memory
  only: it is never written, printed, kept in a record or read through
  OpenTofu. Code `5` says what fails the run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the tenant's mail provider`: in step 3 of every `apply` of a
  service that offers a password, and of the membership service while
  it has the `auth0.mail` keys. The setup asks Auth0 only for the
  provider's name, whether it is on, its host and its from-address.
  The run ends with code `3` unless it is an SMTP server of the
  owner's own that is on, with the host and the from-address the
  config gives. It never turns a password off. The setup never asks
  for or takes the mail password, never writes the provider, and its
  Auth0 app may read it and not change it. stdout and the saved state
  get only that it passed and the from-address.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `what protects passwords`: in step 3 of every `apply` of a service
  that offers a password: that Auth0's protection against guessed
  passwords and its throttling of suspicious addresses are on, for
  sign-ups too, and that Auth0's own mail asking people to verify an
  address is off. Otherwise the run ends with code `3`, and stderr
  says where in Auth0 each is. The setup changes none of them.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `the named clients' descriptions`: on every `apply`, in step 3, each
  as Auth0 reads it from its address (Auth0's preview, which registers
  nothing). What counts of it is the name, the return addresses, the
  application type, the grant types and the authentication method. It
  can be used only if Auth0's answer lists no error, calls it valid
  and gives `none` as the authentication method: an answer that
  succeeds can still report a problem inside. With `--accept-client`,
  the run ends with code `2` if that client's description can't be
  read or used. So it does for a client this service has accepted no
  description of, registered in Auth0 or not, and for one that is gone
  from Auth0, unless the client must be accepted, or still has access
  here to lose, and was named again or has something wrong with it
  that Auth0 alone shows, as Writes says. For any other, a description
  that can't be read or used changes nothing, and stdout says that the
  setup couldn't see whether it has changed, or what is wrong with it.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `the login's rights`: on every `apply`, read back after they are
  granted: on the database, the schemas the description names and
  everything in them, `PUBLIC`'s rights counted, with the login's
  attributes, settings, memberships and what it owns, and every
  `SECURITY DEFINER` function in the database that no extension owns.
  Code `5` says what fails the run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the service account's roles`: on every `apply`, read back from
  Google Cloud before a revision is started: its roles on the project
  and its access to the image repository and to each secret in the
  project; and once one serves, which account the service runs as.
  Code `5` if it has any role on the project or any access to the
  repository, can read a secret other than its own database address
  and, until it is deleted, the pooled one an earlier version of the
  setup stored for this service, or if the service runs as another
  account, such as the Compute Engine default one.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the image repository's access list`: on every `apply`, in step 6,
  before anything is uploaded. The setup gives nobody access there,
  since Cloud Run fetches images by the access Google gives its own
  agent on the project. If the list has any member, `allUsers` and
  `allAuthenticatedUsers` included, nothing is uploaded, no revision
  is started and the run ends with code `5`. stderr names the member.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `what the project is charged for`: on every `apply`, in step 3: what
  every Artifact Registry repository in the project stores, as Google
  reports it, and how many active versions the project's secrets have.
  Each counts as nothing where its API isn't on yet. If either can't
  be read, the run ends with code `1` before anything is changed.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `the database's connection limit`: on every `apply`, in step 5,
  before a migration runs, from the database itself: how many
  connections it takes, less those it keeps for its superuser. That
  has to be more than twice the description's
  `maxDatabaseConnections`, the most that one instance holds, plus two
  for the setup: there are two instances while a new revision takes
  over. At 10 for each instance that is more than 22. Otherwise the
  run ends with code `4` and no migration runs.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `how full the database is`: on every `apply`, at the end of step 5,
  from Neon: how much the project stores, against the 1 GB that Neon's
  free plan gives each project. stdout says both. From 700 MB on it
  starts with a warning, which says that at the limit the service can
  add and change nothing until something is removed, and that who ran
  what and the history are only ever added to. It never fails the run.
  If Neon doesn't say, stdout says so.
  @spec(framework-runtime:requirements.deploy.stays-free)
  @spec(partly: "framework-runtime:requirements.changes.history-kept")
- `the login's address`: from Secret Manager, on every `apply`, to try
  whether it still works and to see that it is the direct address of
  the project's endpoint, as Neon gives it, with no `-pooler` in the
  host name. After the setup has stored one, it reads it back the same
  way, and code `5` if it isn't. It is held in memory only, with no
  second copy anywhere. The setup connects to it as `verify-full` says
  and closes the connection before the run ends. Of an error while
  trying it, it keeps only the error's code. Only a child process that
  needs it gets it.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the keys the service takes`: on every `apply`, once the new
  revision serves, or of the one that serves when none was started,
  from Google Cloud: which issuers and keys it trusts. They have to be
  the tenant's own, the script keys in the config, each with its name,
  user ID, roles, access, tenant and last day, and for the membership
  service the Action's key, and nothing else. If it trusts an issuer
  or a key that isn't one of these, that is a way in for a stranger,
  as Google Cloud: closing the service says. If one of these is
  missing or differs, the run ends with code `5`. stdout lists the
  script keys as read back.
  @spec(framework-runtime:requirements.deploy.script-keys)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)

## Writes

- `stdout`: for a person, and its wording may change. `apply` puts
  first whether sign-in to this service is proven or unproven, and
  next each named client that must be accepted, with the reason and
  `--accept-client`. Then the address and audience, the audience being
  the MCP address a client is given, and the admin page's address
  while it is on; the client ID to paste into a chat client, which is
  the chat and script app's, only once that app's grant on this
  service's API has been read back, so never for the membership
  service; for a script that a person starts, that same client ID, the
  scripts' address, the issuer, the audience and the three scopes; for
  each script key, its issuer name and the audience, which are what
  the script needs, its roles, access, tenant and last day, and for
  one in somebody else's tenant that whoever holds the key can read,
  or with `read-and-write` change, that tenant's data as far as the
  roles allow; each key that was taken out, and when the last revision
  that took it stopped getting requests; every return address the chat
  and script app has, with a mark on each this config doesn't list;
  which ways of signing in are on, which services offer each, and that
  no service's safety depends on that; each first-party app in the
  Auth0 tenant, and each third-party app there that this config
  doesn't name; how many of the ten apps of Auth0's free plan the
  tenant has; for the named clients, what the item on them below says;
  each item in `auth0.known-items`; each app Google sign-in is open
  to, with its name, its ID and whether it is this service's, marked
  as made by the setup or listed in the config, and any other Google
  connection the tenant has; each connection that is open to every
  third-party app; what was made or changed, each tenant setting, new
  keys for its Google sign-in and a closed or reopened service
  included; the image and its size, and, unless `--image` is given,
  what went into it: one line for the service and one for each package
  that isn't a downloaded one, with its files and folders at the top
  level and the number of files in each folder, then one line with the
  number of downloaded packages, and for each skill the commit it was
  installed from and each file of it that chats get, with its SHA-256
  sum; with `--image`, for a service that
  names a skill, that no skill was checked and chats get what that
  image holds; each check
  and how it ended, with the list of callers the check from outside
  gives; with `--adopt`, if the service is open and there is no
  sign-in record, that an earlier failed sign-in result may have been
  lost with the folder, that a stranger may still get in until
  `confirm-sign-in` passes, and that the owner should run it now; how
  full the database is; the address the check from outside called; and
  the warnings for each address in
  `auth0.chat-return-addresses`. `add-script-key` says that the
  service takes the key once `apply` has run, and with `--replace`
  that the old key works until then. It never holds a credential, a
  token, an authorization code or a PKCE verifier.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `stderr`: for a person. What the run is doing, while it runs, so
  text there doesn't mean that anything failed: the exit code says
  that. Then why a run was refused or failed, and what to do. It never
  holds a credential, a token, an authorization code, a PKCE verifier
  or the text of an SQL statement that sets a password.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `what a run costs`: by `apply`, in stdout, at the end of step 3 and
  so before the changes of step 4 on: what the run would add to the
  owner's monthly bill at Google, or take off it, and what the total
  would then be, in US dollars, also when either is nothing. It counts
  what is charged for whether or not a service is used, for every
  service in the project, as it will be when the run has ended: the
  images stored past 0.5 GB, at 10 cents a GB, and the active versions
  of secrets past six, at 6 cents each. These prices are Google's list
  prices as fixed in the setup, and stdout gives their date. Auth0 and
  Neon add nothing, being on their free plans. Beside the total,
  stdout says what use can add to it: up to the spend cap, and what
  that cap doesn't stop, as Google Cloud: the spend cap says. The run
  then goes on by itself, unless it would add more than 5 dollars a
  month. Then it asks, and goes on only once the owner types `yes`.
  Any other answer, or no more input, ends the run with code `3`.
  Google gives its free amounts once for all projects on the billing
  account, and the setup counts only this one. So if another project
  there uses them too, the bill is higher than stdout says.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `<config>`: by `init`, which makes it, and by `add-script-key`,
  which changes the entry of one script key and nothing else.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `state-dir`: the OpenTofu state and its backup, a lock while a run
  is using it, the config of the last `apply` that passed every check
  it could make without calling the service, which an `apply` that
  finds a way in for a stranger takes away before it closes the
  service, the last pass of the call with a token for another API, the
  sign-in record, the failed sign-in record, the client records, a
  mark that a move from an earlier version has begun, until its next
  steps are printed, and, for the membership service, a mark that the
  Action's key is being replaced, which holds no key. Of a config
  taken away so, the addresses of the clients it names stay until an
  `apply` writes that config again. They count only for what the
  client records say of the last `apply`, never for `confirm-sign-in`
  or `confirm-client`. No credential is in any of them, nor in a plan
  file, encrypted or not.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the sign-in record`: by `confirm-sign-in`, in `state-dir`, only
  when every part of the check passed. It holds the date and what it
  was passed for: the owner's Auth0 user, the user ID and the tenant
  their token had, the client IDs of the two shared apps, whether the
  admin UI is on, the roles and the admin scope the description names,
  the namespace, the audience and the Action's code outside its
  settings. `apply` reports sign-in as proven only while all of these
  are still the same and no failed sign-in record is newer.
  `confirm-sign-in` deletes it, and a failed sign-in record older than
  it, right before it asks whether anything on the tenant links
  accounts, so only a pass writes a new one.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the failed sign-in record`: by `confirm-sign-in`, in `state-dir`,
  when the second login's token holds a claim in the namespace or the
  admin page lets the second login in, and by `apply` when `--adopt`
  finds the service closed. It is written before the service is
  closed, so a close that fails or is cut short still keeps `apply`
  from opening it. It holds the date, what was found and whether the
  service was open to the internet when it was found, and no token.
  One written by `apply` after `--adopt`, or by a run that read the
  service as closed, couldn't read it, or found it open only for the
  checks of an `apply` that was cut short, says that it wasn't. One
  written while another still stands says what that one says.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the client records`: in `state-dir`, by `apply`, one for each
  client this service names or is still removing. A record holds the
  client's address, what counts of its description, as stdout showed
  it, the date, the ID Auth0 gave it, its state and, apart from the
  state, whether the client must be accepted, and why. It holds no
  token or credential. The states: started, written for a client
  without a record before the setup takes away a grant it has here,
  turns on a tenant setting for it or registers it, with which of the
  two settings it is about to turn on; unproven, written before the
  client's grant is made, for whatever reason; proven, by
  `confirm-client`; and being removed, written before its access is
  taken away because the owner stopped naming it. Only an unproven or
  a proven record holds an accepted description. Before the setup
  turns on a setting for a client that has such a record, or registers
  it again, the record notes the settings and otherwise stays as it
  is, so that a run that stops can't lose what the owner accepted.
  With a started one, the next run shows today's afresh and goes on as
  for a client without a record, or, if its name is gone from the
  config by then, removes it like any other. With one being removed
  whose client is named again, the next run goes on as for a client
  without a record, but the need to be accepted stays if there is one.
  While such a client still has access here, codes `2` and `3` don't
  refuse a run over it, unless `--accept-client` is given for it. Step
  4 takes that access away first. Then the client is taken on if one
  without a record could be, and if not the run ends with code `5`. A
  record goes last, once the removal has finished. A client with the
  recorded address but another ID in Auth0 counts as one that is gone
  from Auth0 and was registered again. A client must be accepted once
  it has failed `confirm-client`, when `--adopt` holds it back, when
  its access is taken away without an accepted description, as a named
  client's access taken away says, or when an `apply` without
  `--adopt` finds it in the tenant with no record and no grant on this
  service's API while the config of the last `apply` in `state-dir`,
  or the addresses kept from it, names it, since a failed check may
  have been lost with its record. A name taken out and put back before
  an `apply` has passed without it counts so too. Such a client counts
  as one that must be accepted from the moment step 3 finds it. Its
  record, like the one `--adopt` writes for a client held back, is
  written first in step 4. If the last `apply` names a client without
  a record that has its grant, or that isn't in the tenant, stdout
  warns as with `--adopt` that an earlier failed check may have been
  lost. The need to be accepted stands whether the client is still in
  Auth0, gone from it or registered again by another service, and
  while it stands no `apply` registers the client or makes it a grant.
  While a client that must be accepted is still named, nothing about
  its own description, settings or record, or its being gone from
  Auth0, ends an `apply` with code `2`, `3` or `5`, since it gets no
  access. What access it still has here is taken away in step 4, and
  the run fails only if that can't be done or can't be read back. Its
  record keeps its state. This changes nothing about what is refused
  in the config, such as a client named for the membership service,
  about what holds for every app in the tenant, such as one that
  registered itself, or about a run given `--accept-client` for the
  client. Only `--accept-client` ends the need to be accepted, once
  the client has been read back as the owner accepted it and before
  its grant is made, so that a run that fails sooner leaves it
  standing, or a removal that has finished: when the record of a
  client that failed goes, stdout says that the failure is forgotten
  with it. With `--accept-client`, one write ends the need and makes
  the record unproven, with the accepted description and the client's
  ID. Naming the client again before then ends nothing.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `clients registered by address, with --adopt`: what `--adopt` makes
  of them when this service has no record of them. A named client that
  has its grant on the service's API, or isn't in the tenant, is taken
  on or registered as unproven, and stdout warns that an earlier
  failed check may have been lost with the folder. One that has its
  grant is held back instead if it isn't as Writes has it, no longer
  equals its description of today, or has a description that can be
  read but not used: it loses its access and must be accepted, and
  stdout says what differs or what is wrong. The list shown before the
  `yes` says so too. If its description can't be read, it is still
  held back for whatever Auth0 alone shows to be wrong with it. If
  that shows nothing, the run ends with code `2`, and stderr says that
  the owner can run it again later, or stop naming the client, which
  takes its access away. A description can't be read when Auth0's
  answer lists a retrieval error, or doesn't say whether the
  description is valid. A named client that is in the tenant without
  that grant may have failed `confirm-client`, which takes the grant
  away. So it gets none and must be accepted, and stdout says that it
  has no access, that a lost failed check may be why, and that
  `--accept-client` gives it access. A client that has a grant on the
  service's API but isn't named loses it, if an administrator
  registered it by address. The list shown before the `yes` says of
  each such client that it has access now, that the config doesn't
  name it, that its access will be taken away, and whether the client
  itself will be deleted. The records of a client held back, cut off
  or no longer named, one started that must be accepted and one being
  removed, hold the client's address, its ID in Auth0, the date and
  the reason, and no description. A client held back counts as one
  that must be accepted from the moment step 3 finds it. The records
  are written right after the `yes`, before anything is taken in or
  changed, so that a run that stops can't lose them. Any other grant
  the setup doesn't know closes the service, as without `--adopt`.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the API`: its identifier is the audience. Its scopes are the
  three the description gives: read, write and admin. User access and
  client access are both `require_client_grant`, but on the membership
  service's API client access is `deny_all`. Offline access is
  allowed, without which nobody's sign-in could be renewed. Auth0's
  roles are off for it (`enforce_policies` false), and its token
  dialect is `rfc9068_profile`. Access tokens are signed with RS256
  and last one hour. Consent is skipped only as
  `auth0.all-first-party-apps-are-mine` says, which has to be `true`
  while the admin UI is on, or the run ends with code `2`: the page
  renews its sign-in with no page of Auth0's to ask on.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.stays-signed-in)
- `Auth0: the chat and script app`: one for all services. A public,
  native, first-party app with no secret. Its grant types are
  authorization code with PKCE and refresh token, and no device code.
  It may return to `http://127.0.0.1:8976/callback`, the one address
  scripts return to, and to the addresses that configs list in
  `auth0.chat-return-addresses`. A run adds the ones its own config
  lists. It takes none off, since it can't tell whether another
  service needs it: only `--remove-return-address` does. A return
  address there in a form `auth0.chat-return-addresses` refuses, such
  as one with a wildcard, `http` on a name that isn't a loopback one,
  or the scripts' address on `localhost`, is a way in that the setup
  didn't make. A refresh token lasts 31,557,600 seconds, a year,
  counted from the sign-in, and doesn't end sooner for want of use.
  Each use replaces it. The one just replaced still works for 10
  seconds, for an app that sends its token twice because an answer got
  lost or two requests went at once. Using a replaced one after that
  ends every refresh token of that sign-in, so once an app and someone
  with a copy have both used it, both have to sign in again. Only a
  copy used within those 10 seconds isn't noticed then. Taking a
  person's access through this app away in Auth0 ends every chat
  client and script they signed in through it. It has no
  multi-resource refresh token policy. It is never given access to the
  membership service.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.stays-signed-in)
- `Auth0: the admin pages' app`: one for all services, made by the
  first run of a service whose admin UI is on. A public, first-party
  single-page app with no secret. Its grant types are authorization
  code with PKCE and refresh token: no implicit, password, client
  credentials or device code grant. For each service whose admin UI is
  on it may return to that service's address followed by `/admin/`,
  after signing in and after signing out, in full and with no
  wildcard, and to nothing else. After signing out the page comes back
  there with a `state` in the query, which isn't registered: Auth0
  says it leaves the query out when it compares the address, and
  `confirm-sign-in` tries it. The app has no allowed web origin and no
  allowed origin for CORS. A refresh token lasts 604,800 seconds, 7
  days, from the sign-in, and 259,200 seconds, 3 days, without use.
  Each use replaces it, and using a replaced one ends every refresh
  token of that sign-in, with the same 10 seconds as for the chat and
  script app. It has no multi-resource refresh token policy. So a page
  that stays open and in use works for a week. After that, or once the
  page was closed, the person signs in again, and when Auth0 no longer
  remembers the browser they click on to Google and choose the
  account. A run gives the app its grant on this API first, then the
  page's address, then puts the address in the Action's entry. When
  the service has turned its admin UI off, the next `apply`, in step
  4, takes the page's address out of the Action's entry, then the
  app's grant on this API away, then the address off the app, so the
  revision still running can't sign anyone in on its page.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.stays-signed-in)
- `Auth0: what services share`: the two apps, the membership Action,
  the form and the connections belong to no service, and no OpenTofu
  state owns one of them as a whole. A run writes only its own
  service's part: its return addresses, grants and entry in the
  Action. It reads the whole back after writing. If a part that isn't
  its own changed meanwhile, the run ends with code `5` and names it.
  On every run each return address of the admin pages' app has to be
  that of an API with a grant for users of that app. One that is the
  admin page of an API in the tenant without that grant was left
  behind by a run: a run of any other service ends with code `5`,
  names the API and closes nothing. That service's own `apply` doesn't
  fail for it and puts it right in step 4. Any other is a way in that
  the setup didn't make, as Google Cloud: closing the service says.
  Each shared app is deleted only when no API in the tenant has a
  grant for it, by a run that took the last one away. One with no
  return address and no grant is unfinished. A run that makes or finds
  such a one first takes it off every connection, since Auth0 puts a
  new app on some by itself, only then gives it a return address or a
  grant, and only after that turns a connection on for it.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the ways of signing in`: every run turns Google on for both
  shared apps, whatever its config offers, but not for one that is
  unfinished and that the run itself doesn't use, and also the other
  ways its config offers; the membership service's run turns on Google
  alone. Google counts as offered while the membership Action is
  installed, so no run takes the apps off it. Which service offers
  which way is kept in that service's entry in the Action, under
  `waysToSignIn`, which the Action ignores. Any run can read there
  what every other service offers. When a service stops offering a
  way, its next run takes that out of its entry, and takes both apps
  off that connection if no other entry offers it. Otherwise it stays
  on, and stdout names the services that still offer it. A connection
  that a shared app is on though no entry offers it ends the run with
  code `5`, which names it. The setup leaves it on, since somebody
  turned it on by hand or by mistake and the owner should see it.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: Google sign-in`: the tenant's connection with both the name
  and the strategy `google-oauth2`, made if there is none. It gets the
  client ID `auth0.google-client-id` and its secret in place of
  Auth0's shared developer keys or another client's, and asks Google
  for the basic profile and the email address only. It asks Google to
  have the person choose the account at every sign-in that reaches
  Google (`upstream_params` with `prompt` set to the fixed value
  `select_account`), which `confirm-sign-in` tries, and which an app
  that sends a `login_hint` may undo, so that someone who came in with
  the wrong account can pick another. That holds for every app in the
  tenant that signs in through it. The user's profile is synced at
  each login. Every option it has is written by the setup, so none
  found on one taken over is kept, such as a list of other Google
  clients whose tokens it accepts. It is open to every third-party app
  in the tenant only as Auth0: tenant settings says, since Auth0 lets
  a named client use no other kind of connection. None of those apps
  gets a token for a service without a grant the setup made for it
  there. One that is already there is taken over without `--adopt`,
  since Auth0 can make it with the tenant. The setup opens it to the
  two shared apps, and never opens it to another first-party app or
  closes it to one that isn't its own. It takes the check's temporary
  app off every connection. It takes a named client off every
  connection, as Auth0: the named clients says, and changes no other
  connection otherwise. Each app it makes is marked in Auth0's client
  metadata as made by the setup, so that another service's run knows
  it. The mark counts for nothing else. It is the whole tenant's, so
  no run deletes it, and a change of its keys holds for every service
  in the tenant.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: Discord sign-in`: made by the first run of a service that
  offers it: a custom OAuth 2 connection named `discord`, with the
  client ID `auth0.discord-client-id` and its secret. It asks Discord
  for the scopes `identify` and `email`. It takes `email_verified`
  from Discord's own `verified` field and never sets it to true by
  itself, and syncs the user's profile at each login. Every option is
  written and read back by each run of a service that offers it, the
  code that reads the profile included, so none found there is kept.
  No run deletes the connection. A change of its keys holds for every
  service in the tenant.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `Auth0: password sign-in`: the tenant's own database connection,
  `Username-Password-Authentication`, made if there is none. A run
  opens it to the two shared apps only when its service offers a
  password, after what protects passwords and the mail provider have
  been read and passed. If either fails on a later run, that run ends
  with code `3` and leaves the way on. Of the connection's own options
  the setup writes none.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `Auth0: the sign-in page`: the tenant's name, logo and two colours,
  as `auth0.sign-in-page` gives them, and nothing else about how it
  looks. Only what differs is written.
  @spec(partly: "framework-runtime:requirements.memberships.one-sign-in")
- `Auth0: the named clients`: one third-party app for each address in
  `service.named-clients`, registered by the setup as an
  administrator, from the client's own description. Auth0 has one such
  app for the whole tenant, which all services that name the address
  share. It is registered only if the tenant has none for that
  address, or as `--accept-client` says, since registering again would
  take a changed description unseen. One this service has a record of
  that is gone from Auth0 is registered again if its description is
  still as recorded, and stdout says that it was gone and that
  removing the name is how to end its access. If the description has
  changed, only `--accept-client` registers it. One this service has
  no record of, such as one another service registered, is taken on as
  it is, if an administrator registered it, it equals its description
  of today in all that counts, and it has the settings below, unless
  it must be accepted, as the client records say. If not, a grant it
  has here is taken away first and the run ends with code `5`; without
  one the run is refused with code `3`. `--accept-client` puts it
  right. A client that a run of the setup registered, and then stopped
  before all its settings were set, is treated the same, since the
  setup can't tell it from one somebody else left like that.
  `--accept-client` doesn't put it right in these cases, which it
  refuses with code `3` too. A client that registered itself, or that
  isn't in Auth0's strict mode, which is fixed when an app is made,
  the owner has to delete in Auth0. A client whose own
  `skip_non_verifiable_callback_uri_confirmation_prompt` is on, or
  that may return to a loopback address, by its registered or its new
  description, while the tenant's is on, waits until the owner has
  turned that off in Auth0. The settings: the named address, exactly,
  as its external client ID; registered by an administrator; Auth0's
  strict mode for third-party apps; no secret; authorization code with
  PKCE and, if the description asks for it, refresh token, as its only
  grant types; the return addresses of the description, with nothing
  added, not even a port; no allowed web origin or origin for CORS;
  Auth0's protection against open redirects on; OpenID Connect off;
  its own `skip_non_verifiable_callback_uri_confirmation_prompt` not
  on, which the setup reads and never changes; no multi-resource
  refresh token policy; and refresh tokens that last, and are replaced
  and ended, as the chat and script app's are. Through it a person's
  token lists the same roles as through any other app. But its grant
  never has the admin scope, so the service counts `CHAT` alone and
  the roles it marks for chat. A client gets its grant only once it
  has been read back and equals what stdout showed and these settings,
  and only once nobody's agreement to it for this API is left: the
  setup looks, and deletes any it finds. Where this contract speaks of
  the apps the setup makes, it doesn't mean a named client. So a named
  client carries no mark of the setup's, is enabled by name on no
  connection, reaches Google sign-in only because that is open to
  every third-party app, and isn't listed among that connection's
  apps. If one that this run connects or accepts is found enabled by
  name on a connection, step 4 takes it off, before any grant is made,
  and stdout says so. That needs no `--accept-client`, and the client
  keeps its access and its record. On Google sign-in, Exit code `3`
  comes first, unless `auth0.other-google-apps` lists the client. It
  does count towards the ten apps of Auth0's free plan.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.stays-signed-in)
- `a named client's changed description`: stdout shows the old and the
  new, and the registered one stays in use until the owner gives
  `--accept-client`. What that does after the owner's `yes`, for a
  client with anything to accept, depends on the client in Auth0. If
  it already equals its description of today and has every setting, as
  when another service's run took the change, the setup takes away the
  access the client still has here, if any, then makes this service's
  record and grant. It deletes nothing on another API. Otherwise the
  setup deletes the client's grants on every API in the tenant, then
  everyone's agreement to it for every API, then registers the new
  description and sets its settings, reads it back, and makes the
  grant for this service alone. The other services it was cut off
  from, which stdout names by their APIs, need `--accept-client` on
  their own `apply`. If an agreement is still listed after 60 seconds,
  or a step before the registering fails, the new description isn't
  registered, stdout names the APIs where the client is cut off by
  then, and the run ends with code `5`. So it does if the registering
  itself fails, which Auth0 can do after a preview without fault. Then
  this service's old record stays, and the old description is still
  the registered one. A later `apply` of each service, without
  `--accept-client`, gives the client its access back under it,
  unproven, if it reads back as that service recorded it and needn't
  be accepted.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `a named client's access taken away`: its grant on this service's
  API first, so that nobody can agree again in between, then
  everyone's agreement to it for this API, which ends the refresh
  tokens they gave it. Both are read back. While a run with
  `--new-api` hasn't deleted the old API yet, both are done there too.
  An access token it already has works until it ends, an hour at most,
  and stdout says so. `apply` does it in step 4 for a client the
  config no longer names, then deletes the client from the tenant if
  no other API has a grant for it, and then its record. It does it too
  when a client in Auth0 differs from the settings above or from its
  record, as one does whose changed description was accepted for
  another service, or, if this service has no accepted description of
  it, from its description of today. Every run then ends with code
  `5`, unless the client must be accepted, until the client is put
  right, as `--accept-client` does, or is no longer named. For a
  client without an accepted description only the run that takes its
  access away ends so, and later ones go as the client records say.
  And it does it when a client that may return to a loopback address
  has a grant, on the old API too while a run with `--new-api` hasn't
  deleted it, and Auth0 is set not to ask for the confirmation, as
  Auth0: tenant settings says. A run with `--new-api` then makes it no
  grant on the new API either. That run ends with code `5`, and later
  ones are refused with code `3` until the owner turns the
  confirmation on again. stderr says so, and that no longer naming the
  client takes its access away but doesn't let a run go on. In these
  two cases a proven record is set to unproven before the grant is
  deleted, and any other keeps its state. A client without an accepted
  description, unless it was named again during its removal, first
  gets a started record that it must be accepted, since a failed check
  may have been lost. This run still ends with code `5`. Neither case
  is for a client that must be accepted, which the end of this item
  covers. Once such a client reads back as it should, the next `apply`
  makes its grant again, unless it must be accepted. If the client is
  as it should be and only its grant here is missing or isn't as
  Auth0: the grants has it, as after an edit in Auth0's dashboard,
  `apply` takes the access away in the same way, a proven record set
  to unproven first, and makes the grant afresh in the same run, with
  `--new-api` on the new API only. That doesn't fail the run, unless
  the grant had the admin scope, as Auth0: the grants says. It isn't
  done for a client that must be accepted, nor for one that may return
  to a loopback address while Auth0 is set not to ask for the
  confirmation: those get no grant, and what this item says of them
  holds. stdout says how the grant differed, that everyone has to
  agree again, and that `confirm-client` is needed again.
  `confirm-client` takes the access of a client that fails, and
  `apply` takes what is left of the access of any client that must be
  accepted. Once that is read back as gone, it doesn't fail the run.
  If a run has seen a grant or an agreement of a client whose access
  has to go, in step 3 or later, and can't take it away or can't read
  back that it is gone, `apply` closes the service. If it has seen
  neither and Auth0 doesn't answer when it looks, the run ends with
  code `5`, stderr says that it couldn't see whether the client still
  has access here, and the service is left as it was.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `what stdout says of the named clients`: for each, its name,
  application type, grant types and authentication method, whether it
  is proven, and each address it may return to, marked if it is on
  another host than the description or is a loopback address,
  `localhost` included. For one with a loopback address, a warning
  that on the computer of whoever connects it, any program that can
  listen on a port the client may use could receive a sign-in code, if
  that person confirms a sign-in they didn't start. For one that must
  be accepted, why, and that `--accept-client` is the way back. For
  any other that isn't proven, that `confirm-client` is the next step.
  When a client is registered, taken on or accepted, that a person
  should agree only to a sign-in they started themself, after checking
  the client's name and the host it returns to on Auth0's page, and
  where in Auth0 the owner takes an agreement back, since a person has
  no page for that. The setup never makes, copies or skips an
  agreement.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `Auth0: the grants`: on this service's API, each listing its scopes
  by name, for users only and with no default permission. The admin
  pages' app gets one with read, write and admin while the service has
  its admin UI on. The chat and script app gets one with read, write
  and admin, but none on the membership service. Each client named for
  this service, unless it must be accepted, gets one with read and
  write, and never admin. No other app gets one. On every run of every
  service the setup also reads the grants on the membership service's
  API: any but the admin pages' app's there ends the run with code
  `5`, or closes the service when this run is the membership service's
  own. A named client's grant that has the admin scope is put right as
  one that isn't as it should be, and that run ends with code `5`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `Auth0: the membership Action`: one Action for the whole tenant,
  bound once to `post-login`. Its code is the package's file unchanged
  but for the settings block, on the runtime and trigger version its
  contract gives, with all changes deployed. The first run of the
  membership service installs it, with its form and two flows. A run
  for another service ends with code `3` while it, or its secret,
  isn't there. Every run brings the code, the form and the flows to
  the version the setup depends on, and reads them back. The settings
  block is data anyone who can read the Action can read. A run adds,
  changes or removes one entry of `services`, the one for its own
  audience: `service.shown-name`, the audience, the namespace, every
  role the description names, the admin scope, the admin pages' app,
  the admin page's address while it is on, the scripts' address and
  `waysToSignIn`. Only the membership service's run writes
  `MEMBERSHIP_AUDIENCE` and `membershipService`: its namespace and
  roles, the admin pages' app, its admin page's address, the owner's
  Auth0 user, `owner.user-id` and `owner.household-id`, the issuer,
  its address, the form's ID, and as `sendsMessages` whether
  `real-message-arrived` is `true`. After deploying, the run
  reads the block back. If an entry that isn't its own, or for another
  service the owner's part, differs from before, it ends with code
  `5`. If the block can't be read, every run ends with code `3` but
  one of the membership service with `--adopt`, which writes it
  afresh: every other service then refuses its callers until its own
  next `apply` has added it again, and the list shown before the `yes`
  says so. A binding the setup didn't make is never removed, replaced
  or reordered.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
  @spec(framework-runtime:requirements.memberships.invited-people-only)
  @spec(framework-runtime:requirements.memberships.one-sign-in)
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `the Action's key`: the P-256 key the membership Action signs its
  own calls with. The membership service's run makes the pair in
  memory. The public half goes into that service's settings, as the
  one fixed caller the Action is: `membership-action.user-id` in
  `owner.household-id`, with the role `SCRIPT` and the write and admin
  scopes, under the issuer `https://auth0-membership-action.invalid/`.
  Once the revision with it serves, the private half goes into the
  Action's secret `MEMBERSHIP_SIGNING_KEY`, and nowhere else. It is
  never printed, recorded or in OpenTofu's state. A new pair is made
  only when the secret isn't there, when `state-dir` has the mark that
  a run stopped while replacing it, or with `--remake signing-key` or
  `--adopt`. With `--remake signing-key`, stdout gives the time the
  last revision that took the old key stopped getting requests, as for
  a script key, and stderr says the same as there if the run ends
  sooner. A run that changes the Action's code or settings never sends
  the secret again. No other service's run makes one or gets either
  half.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the move from an earlier version`: a service that an earlier
  version of the setup put online with the membership stub moves in
  the first `apply` of this version, in this order. In step 4 both of
  the service's stub Actions are unbound and deleted, and the run ends
  with code `5` if any of the stub is left. Then its own three apps,
  their grants and, in Secret Manager, the script's credential are
  deleted. Before the entry below goes in, every other Cloud Run
  service of this service that runs an earlier version's revision, as
  in a region it is leaving, is closed and read back. So a run with
  `--new-api` that then fails leaves that service there, but closed.
  If closing or reading back fails, no entry goes in and the run ends
  with code `5`. A closed one is opened again only with a revision of
  this version. If a revision of this version already serves somewhere
  when a run begins, the run isn't a move. First in step 4 it closes
  each service of it, in any region, this run's own included, that is
  open and runs an earlier version's revision, and reads that back. If
  that fails, its entry is taken out and the run ends with code `5`.
  Once the new revision serves, the service's entry goes into the
  membership Action and is read back. A way of signing in that the
  service offers besides Google is turned on right after that, not in
  step 4, and a password only once its mail provider and what protects
  passwords have passed. A run that stopped in between is finished by
  the next `apply` in the same order: until a revision started by this
  version serves, no run puts the service's entry into the Action. The
  entry waits because the revision before it counts every role
  whatever the scopes are. In between, and after a run that stops in
  between, a sign-in gets no token the service lets in. The service
  keeps its address, its data and its audience. What the owner has to
  do next is said in stdout, in order, by the run that finishes the
  move, also when an earlier one stopped after the new revision
  served: try to sign in to the service, which is refused and makes it
  known to the membership service; let their own address in there as
  the service's admin; sign in to the service, which makes their
  account; give that account and their tenancy group there the IDs in
  `owner.user-id` and `owner.household-id`, and sign in again, before
  adding anything; run `confirm-sign-in`; give each chat client the
  new client ID, unless it is a named client; and move each script to
  a sign-in of a person or to a key. If a step fails, nobody gets in
  and the data stays as it is. A token the stub wrote works for up to
  an hour more. The stub of a service that hasn't moved yet isn't
  touched by any other run, for which it has to be in
  `auth0.known-items`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: tenant settings`: the resource parameter compatibility
  profile is turned on if it is off. That is for the whole tenant, and
  the setup never turns it off again. Two more are for named clients,
  and for the whole tenant too: that Auth0 knows a client by the
  address of its description
  (`client_id_metadata_document_supported`), and that Google sign-in
  is open to every third-party app (domain level). The setup turns
  them on only when this config names a client that needn't be
  accepted, or with `--accept-client`, in step 4, after it has written
  the client's record. It turns the first on in step 3 only if Auth0's
  answer to a preview says that this setting being off is the reason
  it can't read a description. By then it has read that both kinds of
  registering below are off, ruled out every other refusal and written
  the record. If the run is refused after that, the setting is turned
  off again, if this run turned it on and the tenant has no client
  registered by address, and stderr says that this happened. The setup
  leaves both on while the tenant has one an administrator registered
  by address, for whichever service. When this service stops naming
  its last client, or every one it still names must be accepted, is
  gone from Auth0 and isn't given with `--accept-client`, it turns
  both off, before it deletes a client, but only if that leaves no
  such client in the tenant. One that stays because another service's
  API has a grant for it keeps both on. No other tenant setting is
  changed. The run is refused if Auth0's setting that revoking a
  refresh token deletes the grant is on (Refresh Token Revocation
  Deletes Grant), since signing one script out would then sign out
  every chat client and script of that person; if dynamic client
  registration is on; if Auth0 takes unknown clients by their
  descriptions
  (`client_id_metadata_document_dynamic_registration_supported`); if
  an app in the tenant registered itself, since it keeps working after
  either is turned off; or if the tenant has a default audience. If an
  app that registered itself has a grant on this service's API, or
  that API has a default permission for third-party apps, the service
  is closed instead, in step 3 already. For the scripts' address, and
  any other loopback one, Auth0 has to ask the person to confirm each
  sign-in. So `skip_non_verifiable_callback_uri_confirmation_prompt`
  may be on neither for the tenant nor for the chat and script app.
  The setup reads both on every run and never changes them. If either
  is on, the run is refused with code `3`, unless a named client that
  may return to a loopback address has access to lose, as a named
  client's access taken away says: that comes first.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `Neon: the project`: one for the service, with one database, one
  endpoint that scales to zero, and the role that owns the tables. No
  run deletes or replaces it. That role's password is fetched for the
  run and used only for the migrations, the runtime's SQL and the
  setup's own. The setup's own connections use the endpoint's direct
  address, and check the server's certificate and name too, as
  `verify-full` does.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Neon: the service's login`: made with SQL before the migrations,
  with a password the setup makes. It owns nothing, is in no other
  role, and has no `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB`
  or `REPLICATION`. Every run sets
  `idle_in_transaction_session_timeout` and `statement_timeout` to
  `60s` on it, so the server ends a transaction held open and a
  statement that runs longer than any request may. It has no other
  setting of its own, and the role that owns the tables gets neither.
  `TEMPORARY` on the database is revoked from `PUBLIC`. After the
  migrations of every run, in one transaction, all its rights in the
  schemas the description names are revoked and these are granted: on
  ordinary and partitioned tables that have `tenant_id`, select,
  insert, update and delete, and use of their sequences; on each table
  the description lists in `sharedTables`, what Records every tenant
  reads says; on the others, select only, but nothing on one with an
  inheritance descendant that has `tenant_id`; on views with
  `security_invoker` on, select only; on other views, materialized
  views, foreign tables and the migrations' record, nothing. On the
  runtime's own tables it has what the runtime's tables says. Besides
  those it has only `CONNECT` on the database, `USAGE`, never
  `CREATE`, on the named schemas and what `PUBLIC` has by default on
  Postgres's own catalogues and built-in functions. It never has
  `TRUNCATE`, `REFERENCES`, `TRIGGER` or `MAINTAIN`, and can't grant
  any right on. `PUBLIC`'s default rights to call functions and
  procedures and to use types and domains in those schemas are left as
  they are; a function that runs with its owner's rights is refused,
  as code `5` says.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Neon: the service's migrations`: the setup sends each migration
  file that hasn't been applied to the database as it is, as the role
  that owns the tables, before a revision starts. None of the
  service's code runs. Each file has its own transaction, which also
  records its name and SHA-256 hash in the table
  `service_deployment_setup.applied_migrations`. The mark that the
  database has changed is kept in the same schema, and set before the
  change it is for. The service's login has no right on that schema or
  anything in it. The first file that fails stops the run, and the
  files before it stay applied. If a schema the description names
  isn't there once all of them are applied, the run ends with code
  `4`, since the service would skip it without saying so.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Neon: the runtime's tables`: made before the service's migrations,
  which may use them, as the role that owns the tables. The schema
  `service_runtime` holds the runner's `idempotency_key` and
  `operation_run`, each made with `search_path` set to that schema.
  The schema `record_history` holds what pg-record-history makes, in
  every service, whether or not a table keeps history. A description
  that names either schema is refused. The login gets `USAGE` on both.
  On `idempotency_key` it gets select, insert and update. On
  `operation_run`, the record of who ran what, it gets insert and
  nothing else, so the service can't read it back. On the history it
  gets exactly what `installHistorySql` grants: select on its tables,
  insert on `record_version` and `shared_record_version`, and the
  functions named there. It never gets update or delete on a record of
  the past. After the migrations of every run these rights are revoked
  and granted again with the others, and read back, since a migration
  can change them by mistake. The run ends with code `5` if either
  schema, or anything in it, has another owner than the tables. A
  table that is already there is kept with its rows. An
  `idempotency_key` that an earlier version of the setup made in a
  service's schema is moved here with its rows. From then until the
  new revision serves, the one before it fails each call that carries
  an idempotency key. If the run ends before the new revision serves,
  for any reason, it moves the table back. If it was killed, the next
  `apply` moves it back, unless it gets as far as a new revision. What
  decides is the revision that served when the run began, which it
  reads before it changes anything. Once it has asked for a new
  revision, it reads that again. It leaves the table where it is if a
  revision of this version serves, and also if it can't tell, which
  stderr then says. If one of these tables sits in a schema of the
  service's too after the migrations, the run ends with code `5` and
  names it, since the service would go on using that one. A runtime
  table or history of another version than the setup's isn't changed:
  the history's own SQL refuses it, which is code `4`, and the
  service's startup check judges the rest. If one doesn't fit, the new
  revision refuses to start, which is code `4` too, and stderr names
  it as the reason.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
  @spec(framework-runtime:requirements.changes.who-ran-what)
  @spec(partly: "framework-runtime:requirements.changes.history-kept")
- `Neon: records every tenant reads`: the setup makes no table a
  shared one and no policy on it: the service's migrations do. After
  them, and once the login has `USAGE` on the named schemas, it finds
  each table of the description's `sharedTables` as the service does:
  in the first of the description's `schemas` that the login may use
  and that has anything of exactly that name, a view included, and
  never in `service_runtime`. It has to be an ordinary table with no
  `tenant_id`, no partition and no inheritance parent or child, with
  row-level security enabled and forced. All of them are found and
  checked before any right is given, in the transaction that gives the
  login its rights. If one is missing or anything else, no right on
  any table changes and the run ends with code `4`. On each the login
  gets select, and insert, update or delete only where the list for it
  isn't empty. A right no longer listed is taken away, and a table
  with no `tenant_id` that isn't listed, such as one that left the
  list, gets what the service's login says for the others: never
  insert, update or delete. Then the setup reads what the login can
  really do on each, through `PUBLIC` and any role it is in too, and
  more than that ends the run with code `5`.
  @spec(partly: "framework-runtime:requirements.tenancy.shared-by-every-tenant")
- `Google Cloud: the credentials`: one in Secret Manager, the address
  of the service's login. It is the direct one of the project's one
  Neon endpoint, which goes round Neon's pooler. It is a Postgres URL
  that the setup writes itself, not Neon's own text: one host, and
  `sslmode=verify-full` as its only query parameter. It is made on the
  first run and kept by later ones. It is made again only if it is
  missing or no longer works, or `--remake database` or `--adopt` is
  given. It no longer works when Neon refuses the login's password or
  the address isn't the endpoint's direct one. Any other failure to
  try it, such as a vendor that doesn't answer, ends the run and
  remakes nothing. Then the old one stops working at once, with every
  database session of the login ended too, by restarting the endpoint
  if need be, and the old version is destroyed before the new one is
  added, so there is one active version at most. Google gives six
  active versions free, so a project's first six services stay within
  them, and what a further one costs is said and not refused. The
  direct address that an earlier version of the setup stored is kept
  as the login's address. The pooled address it stored beside that has
  the same login and password, so no new password is made for it. Any
  run deletes it once the revision that serves doesn't read it, and
  stdout then says that no earlier revision can start any more, nor
  any image made before the service had one address, with `--image`
  either, and that there is no way back until a later run with another
  image has passed every check. Until the pooled address is deleted,
  stdout says that it is still stored and which revision reads it. The
  setup stores nothing for a script, and never has one's private key.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
  @spec(framework-runtime:requirements.deploy.script-keys)
- `Google Cloud: the image`: put together on the owner's computer,
  with no Docker and no build service: the base image, the service's
  files and its packages on top, `NODE_ENV=production`, and the file
  of the `start` script, run by Node as a user that isn't root, in the
  service's folder. The folders keep their places relative to one
  another, and links stay links, so every module finds the same copy
  of a package as it does from `service.folder`. The setup puts no
  credential into it. It is uploaded under the name `<service.name>`
  to the one Artifact Registry repository that all services in the
  project share, `service-images`, in Google's `us` location, from
  which every region the setup allows fetches it at no charge. That
  repository is private, has Google's paid vulnerability scanning off,
  and keeps a layer that several images share once. Nothing of the
  image stays on the owner's disk. File modes, owners, times and order
  are fixed by the setup, and so is the version of npm's rule for what
  is published. No layer holds a file that another removes. The
  image's settings, labels, history and manifest are the same fixed
  text for every service, apart from the service's folder, the file of
  the `start` script and the digests and sizes. A file's path in the
  image starts below the nearest folder that holds the service, all
  its packages and the links to them. So the names of the folders
  between that one and a package are in the image, and that folder's
  own name and what is above it aren't. The setup puts the user's
  name, the computer's name, the environment, the config and the time
  of the run in none of these. What is inside the files is copied as
  it is. So the same files give the same image on any computer, and a
  run with nothing changed uploads nothing and starts no revision.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: older images`: the setup marks each image it uploads
  as its own, and deletes only those, and only under this service's
  name. It never uploads, marks or deletes anything under another
  service's. It keeps two: the one the service runs now, and the one
  of the last run with another image that passed every check, code `6`
  included, so that one can be run again with `--image`. The mark and
  which image last passed are kept in the image repository, so
  `--adopt` finds them there. The others are deleted before an upload
  and once a run has passed every check. The repository is made on any
  run that finds none, with `--image` too. One that is already there
  is used without `--adopt`, since another service's run may have made
  it: its settings are written as above, and no run deletes it. An
  image from another place is neither marked nor kept. The repository
  `<service.name>-images`, which an earlier version of the setup made
  for this service alone, is deleted last, once every check has
  passed, unless it holds an image that isn't the setup's or the one
  the service runs now. No image in it can be run again after that.
  The images Artifact Registry holds for anything else are never
  deleted, but they count in what a run costs.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: the service's account`: an identity for this service
  alone, never the Compute Engine default one, with no role on the
  project and no access to the image repository. It may read the
  login's address and nothing else.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `Google Cloud: the Cloud Run service`: the image by the digest of
  what this run uploaded, found there already or was given with
  `--image`, run as the service's account, in production mode, open to
  unauthenticated requests, because the service checks tokens itself.
  No revision has an address of its own. No instance when idle and one
  at most, with 1 vCPU and 512 MiB, paid for only during requests, 80
  requests at a time and 60 seconds for each. It gets these settings,
  each in the variable the description gives for it: `databaseUrl`,
  the login's address; `publicAddress`, the address; `trustedIssuers`,
  a JSON list of one `TrustedIssuer` of jwt-tenant-auth's contract,
  with the issuer, its keys' address and the namespace; only while
  there is a script key or the service is the membership service,
  `fixedCallerIssuers`, as Google Cloud: the script keys says; and,
  only while the admin UI is on, `signInApp`, a JSON object of
  `issuer`, the same string as there, and `clientId`, the admin pages'
  app's. It gets no port setting, so the service answers HTTP/1.1 on
  the port Cloud Run gives it, and a client that needs HTTP/2, such as
  native gRPC, can't call it. The login's address is read from Secret
  Manager and the others are plain values. With a custom domain, a
  Cloud Run domain mapping too.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Google Cloud: the script keys`: in the setting
  `fixedCallerIssuers`, a JSON list of one `FixedCallerIssuer` of
  jwt-tenant-auth's contract for each key in the config, and nothing
  for a service with none. Its `issuer` is
  `https://script-keys.invalid/<name>`, an address that can't exist,
  from the key's name. Its `publicKey` is the public half. Its
  `caller` has the key's `user-id`, its one tenant, its `roles`, and
  as `scopes` the service's read scope, its write scope with
  `read-and-write`, and its admin scope, without which only `CHAT` and
  the roles marked for chat would count. `lastDay` is `last-day`. A
  token lasts 60 seconds at most. None of it is a secret. A changed
  list starts a new revision. A key that was taken out works until
  that revision has taken over and the one before it gets no more
  requests, which stdout gives the time of. The run fails with code
  `5` if that can't be read. When a run that would take a key out ends
  before its revision has taken over, stderr says that the key still
  works, and that closing the service in Google Cloud ends it at once.
  A request that was already running then may still finish, within its
  60 seconds.
  @spec(framework-runtime:requirements.deploy.script-keys)
- `Google Cloud: closing the service`: the Cloud Run service is set to
  take no traffic from the internet, and the run ends with code `5`,
  when a check finds a way in for a stranger. A move closes services
  too, as the move from an earlier version says, and that alone ends
  no run. `apply` closes it for a way in when something the check from
  outside expects to be refused gets through, or the read-back of
  Auth0 finds a grant, Action, Rule or Hook that is neither the
  setup's nor in `auth0.known-items`, an app the setup made, which a
  named client never counts as, with a return address, web origin or
  grant type that Writes doesn't give it, though a return address of
  the chat and script app that this config doesn't list is only shown
  in stdout if some config could list it, and one of the admin pages'
  app that a run left behind only fails the run, as Auth0: what
  services share says, a default permission for third-party apps, or a
  named client's access that it has seen in this run and can't take
  away, or the running service trusts an issuer or a key beyond those
  that the keys the service takes allows. A grant of an app that
  registered itself, such a default permission, or an enabled Rule, an
  enabled Hook or an Action bound to `post-login` or
  `credentials-exchange` that is neither the setup's nor in
  `auth0.known-items`, closes the service in step 3 already. The run
  then ends with code `5`, whatever else step 3 would refuse with code
  `2` or `3`, so that no other refusal can leave the service open.
  Only a changed `service.name`, `google.project`, `neon.organization`
  or `auth0.domain` is refused before that, since the setup would be
  looking in the wrong accounts. In step 3 an Action counts as the
  setup's if `state-dir` records it or it has the name the setup gives
  its own, and the read-back judges it in full. All this comes before
  a setting is turned on for a preview and, with `--adopt`, before the
  question. Step 4 doesn't run then, and stderr says so: that access
  this run was to take away may still be in Auth0, that the next
  `apply` that gets to step 4 takes it away before the service can
  open, and that an option such as `--remake` or `--accept-client` has
  to be given again. `confirm-sign-in` does so when it writes the
  failed sign-in record. If it can't, for want of a token or
  otherwise, it says plainly that the service is open to a stranger
  and that the owner has to close it. A closed service is opened by an
  `apply`, for the checks that call it, once every other check has
  passed, or by `confirm-sign-in`, as below. It is closed again before
  the run ends if any check fails. While the failed sign-in record is
  newer than the sign-in record, `apply` doesn't open the service,
  closes it if it is open, makes no call to it, says why and ends with
  code `5`. Only `confirm-sign-in` opens it then, and only while such
  a record stands. It first closes the service if it is open, and the
  sign-ins up to the second login are checked with it closed. Once the
  second login has passed, as the sign-in check says, it opens the
  service for the admin page, or, with the admin UI off, once the
  whole check has passed. If every part passes, the service stays
  open, with no `apply` in between, and stdout says that the check
  from outside hasn't called it since it was closed and that the owner
  should run `apply`. That holds only if the standing record says that
  the service was open. Otherwise something other than a sign-in may
  have closed it, which only the check from outside can clear. Then a
  `confirm-sign-in` that passes closes the service again before it
  ends, or with the admin UI off never opens it, writes the sign-in
  record, and says in stdout that an `apply` now opens the service.
  With the admin UI off the record is written before the service is
  opened, so if the opening fails, the run ends with code `5` and says
  that an `apply` opens it. If any part fails or can't run, or the
  owner stops the command with Ctrl+C or ends the input at a prompt,
  it closes the service again before it ends. If it can't, it says
  plainly that the service is open and that the owner has to close it,
  and ends with code `5`. If the command is killed while the service
  is open, the record still stands, so the next `apply` or
  `confirm-sign-in` closes it. If `confirm-sign-in` finds the service
  closed and no such record, an `apply` found a way in or never
  finished, and `confirm-sign-in` doesn't open it. A service that
  `--adopt` finds closed stays closed, since a lost failed sign-in
  record may be why: `apply` writes a new one. A service that is open
  when a run starts is never closed only to run the checks, nor
  because a check couldn't run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Google Cloud: the spend cap`: one monthly cap on Cloud Run for the
  project, shared by every service in it, of 5 in the billing
  account's currency. A run sets it when there is none or it is lower.
  It never sets a higher one, and leaves one that the owner has set
  higher, which stdout then says. Google lets nobody change a cap
  while it is stopping use, so a lower one that has tripped stays as
  it is until the first run in a later month, and stdout says that
  too. Google compares the cap with estimated list prices, without
  credits or the free allowance, so it can trip while all the use was
  still free. Anyone can trip it with traffic, and then no service in
  the project answers until the next month. The setup never lifts a
  cap that has tripped, and nothing it makes has a billing or budget
  permission. The setup can't see that a cap has tripped, except when
  Google refuses to change it. When the service doesn't answer, stderr
  says that may be why, and where in the console to look. No account,
  function or trigger that can unlink billing is made. What can still
  be charged for: use between passing the cap and Google acting on it,
  for which Google states no limit; network traffic out past the free
  1 GiB, which Google doesn't say the cap counts; and reads of the
  login's address, one for each setting that holds it every time an
  instance starts, past the free 10,000 a month.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: the log exclusion`: Cloud Run's request logs aren't
  stored in the project, so a flood of requests can't use up the
  free log allowance. What the service itself logs is stored.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: APIs`: turns on the ones it needs in the project,
  and turns none off.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `the check from outside`: on every `apply`. A call is `GET /`, which
  runs no operation and needs no role, scope or surface: `404` with no
  body is let in, `401` is refused, and anything else fails the check.
  Each of these is refused: a call with no token; a call with a token
  for another API; for each script key, and on the membership service
  for the Action's key, a call with a token that carries that key's
  issuer name, this audience and good times, but is signed with a key
  the setup makes for this check and forgets; an app with no grant
  asking for a token; and registering a client. Such a token goes out
  as `signToken` of script-key-tokens' contract would make it. One
  that is let in is a way in for a stranger. The app with no grant is
  the setup's own Management API app (`AUTH0_CLIENT_ID`). Its refusal
  counts only if that app's credential got the setup's Management API
  token from Auth0 in the same run, or the check couldn't run. The
  setup never makes a grant on a service's API for that app. A token
  Auth0 gives it for the service is a stranger let in, and is sent
  nowhere. The call with a token for another API is made when
  `state-dir` holds no pass of it for this service's issuer, audience
  and token-check hash, when `apply` is run with `--check-other-api`,
  or with `--image`, since the setup can't see what is in that image.
  Every other refusal is tried on every `apply`. For that call alone
  it makes a temporary app and API in Auth0. The token-check hash is
  one SHA-256 over npm's records of what it installed that the image
  is made from, and every file of jwt-tenant-auth and
  service-surfaces-host as they go into the image, each by its path
  and content, sorted by path. A pass is recorded in `state-dir` with
  its date, the issuer, the audience and that hash, though not with
  `--image`. A call that failed or couldn't run records nothing.
  `apply` has no token the service should let in, since it holds
  neither a person's sign-in nor a script's key. So it can't show that
  anybody gets in: `confirm-sign-in` shows it for the owner, and a
  script's own first call for its key. stdout says so. The setup
  deletes everything the check made, a registered client too, however
  the check ends. The `401` to the call with no token has a body of 1
  KiB at most, or the check fails. It uses at most two of the 1,000
  machine tokens a month of Auth0's free plan. A check that can't run,
  as when those are used up, has failed. stdout ends the check with
  one line for each of these callers, saying what they got and how
  that is known: the owner, a token in the name of each script key
  that another key signed, a stranger who signs up, one who uses a
  social account, one whose account gives the owner's email address,
  one who registers a client, one whose client shows a description the
  owner didn't name, another app in the Auth0 tenant, another Google
  account, and a password account made with the owner's email address.
  The tokens in a script key's name, the app with no grant and the
  registering are tried in this run. The token for another API is
  tried in this run, or stdout says that it wasn't, gives the date it
  last passed, and names `--check-other-api`. A run that skips it for
  a recorded pass hasn't failed. The owner and the other Google
  account are as `confirm-sign-in` last found them, or not tried yet.
  The rest follow from the settings read back, and stdout says that
  they weren't tried. For a client nobody named that is on purpose,
  because Auth0 also refuses an address it can't read, so a refusal
  would prove nothing. While a custom domain isn't ready, the calls go
  to the run.app address, and after that to the domain.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.script-keys)
- `the sign-in check`: by `confirm-sign-in`. For any service but the
  membership service, the owner signs in through the chat and script
  app at the scripts' address, asking for the read, write and admin
  scopes and for a refresh token, and the setup renews once. The
  service's own token check has to find in both tokens the same user
  and default tenant, those of `owner.user-id` and
  `owner.household-id` if the config has them, every role the
  description names and no other, and all three scopes, for this
  audience. The setup calls the service once with the first token, as
  the check from outside calls it, and it has to be let in, unless the
  service is closed, when stdout says that this wasn't tried. If Auth0
  denies the owner's sign-in or the renewal, the check fails, and
  stderr gives the reason Auth0 returned, for a sign-in only from an
  answer whose `state` matches, with control characters removed and
  cut to 300 characters. Until the owner has let themselves into the
  service as an admin, Auth0 shows them a page that asks for an invite
  code and the setup gets no answer. So while it waits, the owner can
  pick that such a page came. The check then fails, and stderr says to
  let themselves in in the membership service, which has listed the
  service since that try, and to run this again. The setup waits 10
  minutes for a sign-in, and the check fails if none has come by then.
  Then somebody tries with a second Google account, in a private
  window. The setup says beforehand that it has to be one the owner
  has let into nothing, and to type no code. It passes when Auth0
  answers `access_denied` in an answer whose `state` matches, when the
  owner picks that a page asked for an invite code, or said the
  address has to be verified, and offered no way on without a code, or
  when a token comes for which the check gives `unauthenticated` and
  that holds no claim whose name starts with the namespace. A page
  that can be skipped is no result: the person goes on, and what comes
  back is judged. An answer that has reached the setup by the time the
  owner picks is judged in place of the pick. stdout gives the reason
  Auth0 returned, treated as the owner's is. If it is the Action's try
  again text, that is no result and the sign-in is tried again. Any
  other token is a way in for a stranger, also when the account turns
  out to be someone the owner has let in, which the setup can't tell.
  A second login that is the owner's fails the check. For the
  membership service none of this is done, since no token for it may
  come through that app. There the admin page's steps and the last
  question are the whole check. While the admin UI is on, the setup
  opens the service if a failed sign-in record kept it closed. Whoever
  signed in second then opens the admin page in the same browser
  window and signs in there, and the owner picks whether the page
  refused them or let them in. If they were let in, the setup writes
  the failed sign-in record and closes the service. Then the owner
  closes every private window, opens the admin page in a new one,
  signs in there as themselves and picks whether the page offers the
  service's operations, one that needs the admin scope among them if
  the service has such a one. No other check sees the roles in that
  app's token. It is a new private window because the page offers
  whoever it refuses no way to sign out, so the first window would
  sign the second login in again. Last, in that private window, the
  owner presses sign out on the page and then sign in, and picks that
  signing out worked only if all of this happened: the tab came back
  to the admin page by itself; the page said they are signed out, and
  not that they may still be known in this browser; and signing in
  then stopped at Auth0's sign-in page, the one that offers Google,
  without going on to Google or back to the admin page. An error page
  of Auth0's counts as none of these. Otherwise the owner picks that
  it didn't, which means Auth0 refused the way back or still remembers
  the browser, and stderr says so. It fails the check and leaves
  sign-in unproven, but closes only a service this check opened, and
  writes no failed sign-in record. After signing out worked, the owner
  goes on to Google from there and picks whether Google showed the
  account to choose or went straight on. Nothing more is needed of the
  owner there. If it went straight on, stdout says that Google doesn't
  ask which account to use, so someone who picked the wrong one may
  not get to pick again. That doesn't fail the check, since it lets
  nobody in. Last of all, for every service, the owner picks whether
  they have looked and nothing in the Auth0 tenant links accounts
  automatically. If something does, or they haven't looked, the check
  fails. When the check ends, the setup says that the first window
  still holds the second login's Auth0 session, and that opening
  `https://<auth0.domain>/v2/logout` there ends it. The owner picks
  each answer from a list, with the arrow keys or a number and then
  Enter. The first choice in each list is never a result: it says that
  the owner isn't done, and asks the same question again, opening the
  page again where there is one. Nothing typed before a question
  appears counts for it, and a key that picks nothing changes nothing.
  Any other choice stands, but that the second login was let in is
  asked once more, and only taking it back undoes it. If nobody
  answers, the check fails. Each address is printed, and the setup
  also opens it in the owner's default browser where it can, on
  Windows, in a private window for the second sign-in and the admin
  page. The owner's admin page opens only once they have picked that
  every private window is closed. The browser gets none of the
  credentials under Environment. The admin pages' app returns only to
  the page, so the setup never receives its token: for that app the
  service's own token check is the one answering the page, and what
  the owner picks is its result. It listens on `127.0.0.1` only, and
  only while it waits for a sign-in, and fails if it can't have port
  8976. Each sign-in has a fresh `state`, which it checks. If the
  owner's first token has another subject than the owner's Auth0 user,
  which the setup reads from the Action's settings, the check fails,
  and stderr gives both Google account numbers and says that the
  membership service's config may name someone else's account. For a
  service with a way to sign in besides Google, the owner still uses
  Google here. Before the first sign-in it tries
  `GOOGLE_OAUTH_ACCESS_TOKEN` by reading the Cloud Run service, and
  says so if it couldn't close it. The second login asks for no
  refresh token. The owner's latest refresh token is revoked when the
  check ends, however it ends. If that fails, it says so and where in
  Auth0 to do it.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `the client check`: by `confirm-client`. It first reads the client,
  its settings, its grant and, for a client that may return to a
  loopback address, whether Auth0 is set to ask for the confirmation.
  If any isn't as the record and Writes have it, the command ends with
  code `2`, for a client that was proven too: an `apply` has to come
  first, or, for one that must be accepted, `--accept-client`, which
  stderr names. It then calls the service's address with no token, and
  ends with code `2` unless it gets the service's `401`, as when the
  service is closed or its custom domain doesn't answer yet. Auth0
  shows its page only to someone who hasn't agreed yet. So the setup
  says that it ends the owner's sign-in through this client here,
  deletes the owner's own agreement to the client for this API, if
  there is one, and reads back that it is gone. It finds that one by
  the owner's Auth0 user, the client and the API together, deletes it
  by its own ID, and touches nobody else's and none of the owner's
  others. The setup then gives the owner the MCP address, and the
  owner removes the service from the client if it is there, adds it
  again and signs in, since a client that only reconnects may not go
  to Auth0. The owner then picks what Auth0's page that asks them to
  agree showed: the host the client returns to, which the setup names
  from the client's record; another host; or that no such page came.
  The setup says beforehand not to agree to a page with another host,
  and that answer fails the check whether or not they did. For the
  other two the setup looks for a new agreement of the owner's to this
  client for this API, for up to 60 seconds. If there is one, the
  right host passes and no page fails. If there is none, the owner
  hasn't signed in here through the client, so neither is a result,
  and the question is asked again. For a client that may return to a
  loopback address, the owner then removes and adds the service once
  more, right away and in the same browser, and the agreement stays.
  They pick one of four: Auth0 asked them to confirm the sign-in,
  which passes; a browser opened and went straight back to the client
  with no page to act on, which fails; another page came first, such
  as the sign-in page or Google's list of accounts, and no
  confirmation after it; or no browser opened. The last two are no
  result, and the owner does it again. The setup takes and prints no
  token. The owner answers as in the sign-in check: from a list whose
  first choice says that they aren't done and asks again, and an
  answer that fails the check is asked once more. If each page was as
  it should be, the client is proven. If one wasn't, the check has
  failed: the record says so first, and that the client must be
  accepted, then the client's access is taken away. If that can't be
  done, stderr says that the client still has access and that an
  `apply` takes it away. stderr also names the other APIs in the
  tenant that have a grant for the client, where the owner should
  check it too, and nothing is changed there. If nobody answers, no
  result comes or the owner stops the command, the run ends with code
  `5`, nothing else is changed, and the client stays unproven and
  keeps its access. A client that is unproven can already be used.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the service's own token check`: `authenticate` of the check that
  `createTokenCheck` makes, from the copy of jwt-tenant-auth that the
  service's runtime uses, in production mode. That is the copy that
  service-surfaces-host, as installed for the service in
  `service.folder`, resolves. If there is none, or it has no
  `createTokenCheck`, the run ends with code `2`. It gets the
  audience, the issuer, the namespace and the keys at
  `https://<auth0.domain>/.well-known/jwks.json` from the setup, never
  from the description, and no `Tenant-Id` header. It also gets the
  fixed callers that this run gives the service, script keys included.
  `createTokenCheck` is first run on these before step 4 of `apply`,
  and settings it refuses end the run with code `2`. It finds a caller
  only when its result is `ok`. It runs in a child process that gets
  one access token, through standard input, and never a refresh token,
  a secret or a variable under Environment, and that ends with the
  check. Decoding a token never replaces the token check. For both of
  the owner's tokens, after the check finds the caller, the setup
  decodes the token and sees that one tenant is marked as the default,
  and that the claims in the namespace are those of the membership
  Action's contract: the user, the tenants and the roles, and the
  tenants' names if there are any, and no others. The second login's
  token, received straight from Auth0 in this run, must give
  `unauthenticated` from the check. The setup also decodes it and sees
  that its issuer is the tenant's, its audience includes the
  service's, it hasn't expired, its subject isn't the owner's Auth0
  user, and no claim's name starts with the namespace. If the keys
  can't be fetched, it tries again, and if they still can't the check
  couldn't run. A token, an authorization code or a PKCE verifier is
  only ever held in memory: it is in no file, argument, environment
  variable, OpenTofu value or output.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `nothing else`: no change to the service's code, schema or
  migrations, and nothing written to any repo.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `SQL that people write`: nothing yet. The setup makes no login,
  limit or setting for a service that lets people write SQL of their
  own. Such a service asks for a setting the setup doesn't know, so
  its run ends with code `2`.
  @spec(partly: "framework-runtime:requirements.sql.reads-only-own-data")
  @spec(partly: "framework-runtime:requirements.sql.stays-within-limits")

## Exit codes

The first that applies, except that a run which closes the service in
step 3 ends with `5`, as Writes says, whatever else would be refused
with `2` or `3`. After `1`, `4`, `5` or `6`, what was made stays, and
the next `apply` carries on from there. The one exception is a named
client that a run registered in Auth0 without getting to the end of
its settings. It has no access here, and the next `apply` doesn't
finish it by itself: it ends with code `3`, or with code `5` for a
client this service has an accepted description of, and
`--accept-client` finishes it.

| Code | Meaning | Serves |
| --- | --- | --- |
| `0` | `init`: the file was written. `apply`: the service is online and every check passed. `add-script-key`: the entry was written. Sign-in may still be unproven, which stdout says, and then `confirm-sign-in` is the next step, and so may a named client, with `confirm-client`. A named client that must be accepted may be without access, which stdout says near its top. `confirm-client`: the client is proven, or was already, and then nobody is asked anything. `confirm-sign-in`: every part passed, or sign-in was already proven, and then nobody is asked to sign in. The service may still be closed, which stdout says, and then `apply` is the next step | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `2` | The arguments, the config or the environment are wrong, `tofu` is missing or too old, the service can't be described, its description lacks something Reads lists, it doesn't declare `CHAT`, or, for the membership service, `SCRIPT`, one of its skills can't be used or its image can't be put together, as Reads says, the owner's claims would be too large, the image `--image` names isn't there, a client is named for the membership service, a named client's description can't be used, as Reads says, or a script's key can't be used, as Reads says. For `add-script-key`, also that the name is there already and `--replace` isn't given, or the other way round, or that another option was given with it. For `confirm-sign-in`, also that no `apply` for this config has passed every check it can make without calling the service since one last found a way in for a stranger, that `GOOGLE_OAUTH_ACCESS_TOKEN` is missing or doesn't work while a failed sign-in record stands, or that the admin UI is on and the service is closed with no such record, so that an `apply` has to open it first. For `confirm-client`, also that the config doesn't name the client, that no `apply` for the same service, custom domain, project, region, Auth0 tenant and owner has passed every check it can make without calling the service since one last found a way in for a stranger, or that the config of the last one that passed doesn't name the client, although the client may have its access already, which stderr then says, that the client, its settings, its grant or Auth0's confirmation isn't as it should be, so that an `apply` or `--accept-client` has to come first, or that the service doesn't answer at its address. Nothing was changed, except as Auth0: tenant settings says of a preview | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `3` | Refused, and nothing was changed, except as Auth0: tenant settings says of a preview, because of what already exists: the audience would change without `--new-api`; `service.name`, `google.project`, `neon.organization` or `auth0.domain` differs from the first run's; a tenant setting, a plan, the mail provider or what protects passwords isn't as it has to be; the membership Action or its secret isn't there and this isn't the membership service, or its settings can't be read, unless the membership service's run is given `--adopt`; a service offers a password while the Action isn't set to send messages; `service.is-membership-service` differs from the first run's, or says `true` while the Action names another service; Auth0 is set to know clients by their descriptions, or Google sign-in is open to third-party apps, while the tenant has no client registered by address and this service neither names one nor has a client record, in which case stderr names the two settings and says to run the `apply` of the service that names a client, or, if none does, where in Auth0 the owner turns both off; an app in the tenant registered itself, or Auth0 takes unknown clients by their descriptions, unless that closes the service, as Writes says; another connection is open to them and isn't in `auth0.known-items`; a client this service has no accepted description of isn't as Writes has it, needn't be accepted, has no access here still to lose, and isn't given with `--accept-client`; one that is gone from Auth0 has another description than its record, needn't be accepted and isn't given with `--accept-client`; one that may return to a loopback address has no grant, on the old API either, and needn't be accepted, and Auth0 is set not to ask for the confirmation; `--accept-client` is given for a client it can't put right, as Writes says; a client that needn't be accepted is named, or `--accept-client` is given, and a Rule in `auth0.known-items` is on, since Auth0 then refuses every sign-in through a third-party app, though no client's access is taken away for it, while a Rule that isn't there closes the service, as Writes says; the owner didn't type `yes` for `--accept-client`; Google sign-in is open to an app that carries no mark of the setup's and isn't in `auth0.other-google-apps`, which on a new tenant can be Auth0's own Default App, or to a marked one that isn't first-party; the run would add more than 5 US dollars a month to the bill, as What a run costs says, and the owner didn't type `yes`; the Auth0 tenant would go past its free plan's 5 Actions and forms together, 10 apps or 10 APIs, counted before anything is made: every app Auth0 reports, of any service, hidden ones and third-party ones included, less those the run deletes first, plus those it would make, each new named client and the check's temporary app and API among them; something has a name the setup needs and it has no record of making it, unless `--adopt` takes it back, what all services share aside; with `--adopt`, the Neon project wasn't found, so that no run puts an empty database in place of one with data, two things of one kind have the name, the API found has another audience than the config gives, or the owner didn't type `yes`; an applied migration file is gone or has changed, or a new one sorts before it; or another run is using `state-dir` | @spec(framework-runtime:requirements.deploy.stays-free) |
| `4` | A migration failed, a schema the description names isn't there after the migrations, a shared table it names isn't there or isn't as Writes says, the database takes too few connections, as Reads says, or the new revision didn't start. The revision before it, if any, keeps serving, except in a service that the move from an earlier version says is closed | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `5` | A check failed, so the service must not be relied on. It is closed to the internet if the check found a way in for a stranger, as Writes says, or if the move from an earlier version says it is closed, and otherwise left as it was. From reading Auth0 back: a setting differs from Writes, a grant on the API isn't the setup's, one of the two shared apps has a multi-resource policy, an app the setup made is enabled on a connection besides those Writes gives it, one has a return address, web origin or grant type beyond Writes, which also closes the service, the admin UI is off and its grant, its page's return address or its part of the Action's entry is still there, a shared app is on a connection that no service offers, Google sign-in or another connection is open to an app that Exit code `3` would refuse, an app in the tenant registered itself, a named client's grant had the admin scope, a named client isn't as its record and Writes have it, unless it must be accepted and has no access, or a client has access it should have lost, or one without an accepted description lost what access it had left and can't be taken on, an Action, Rule or Hook is neither the setup's nor in `auth0.known-items`, the membership Action, its settings, its form or its flows aren't exactly as installed, a part of what services share that isn't this run's changed meanwhile, some of a stub is left after a move, or any of these can't be read. From the database: the schema of the runtime's tables or of the history has another owner, one of the runtime's tables is in a schema of the service's too, the login owns something, is in a role, has an attribute, a setting of its own or a right beyond Writes, any right through `PUBLIC` that Writes doesn't name included, or there is a `SECURITY DEFINER` function that no extension owns. From Google Cloud: the service trusts an issuer or a key it shouldn't, which also closes the service, or not one it should, it can't be read when the revision before stopped getting requests, the service's account has a role or access that Reads says it can't have, the service runs as another account, an open service of it that runs an earlier version's revision couldn't be closed, as the move from an earlier version says, the image repository's access list has a member, or the login's address isn't the direct one. Or a part of the check from outside, the sign-in check or the client check failed or couldn't run, the owner's agreement to a client couldn't be deleted for that check, registering a client's new description failed after its access was removed, or the setting turned on for a preview couldn't be turned off again, and then stderr names it | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `6` | Every check passed, but the custom domain doesn't answer yet, 15 minutes after its DNS records were printed. Google may take a day to give it a certificate. Nothing is wrong: the owner runs `apply` again once the records are in place | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `1` | Anything else, such as a vendor's API failing part way | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
