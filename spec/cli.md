<!-- format: https://github.com/clarabstract/spec-component/blob/v0.3/references/script.md -->
# service-deployment-setup

Puts one service built on the runtime online from its own code: its
address, its sign-in, its database and its hosting, each on a free
plan, then checks from outside who can get in.

## Usage

    service-deployment-setup init <config>
    service-deployment-setup apply <config> [--image <ref>]
        [--new-api] [--remake <credential>]... [--adopt]
    service-deployment-setup confirm-sign-in <config>

`init` writes a starter config file. `apply` does the whole setup in
one run, and is run again for every change to the code or a setting.
`confirm-sign-in` is the one check that needs a person at a browser.

`apply` works in this order. Everything up to step 3 only reads, so a
refusal there has changed nothing.

1. Read the config, the environment and the service's description, and
   put together the service's image, unless `--image` gives one.
2. Work out the address and the audience.
3. Read Auth0, Google Cloud and Neon, and refuse what Exit codes
   `2` and `3` list.
4. Set up Auth0, and read it back.
5. Set up the database, run the service's migrations, make the key
   table and the service's login, grant its rights and read them
   back.
6. Upload the image, unless it is there already, store the
   credentials, set the spend cap, and start a revision if the image,
   a setting or a credential differs from the running revision's, or
   the database is marked as changed.
7. Check from outside.

The database is marked as changed before a migration is applied, the
key table is made or a grant changes, and the mark goes only once a
new revision has started. So a run that stopped in between is made
good by the next one, even if that one finds nothing left to change.
If step 4 or 5 fails, no revision is started. If the upload in step 6
fails, as when Docker Hub doesn't answer, the migrations stay applied,
no revision is started and the one before keeps serving. If the new
revision doesn't start, the one before it keeps serving.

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
- A custom domain is verified for the owner's Google account before
  the first run. During that run the setup prints the DNS records the
  domain needs, and the owner adds them.
- There is a Google OAuth client of type web application, of the
  owner's own, whose only redirect address is
  `https://<auth0.domain>/login/callback`. Its consent screen lets in
  the owner's Google account and the second one `confirm-sign-in`
  asks for: it is published, or both are listed as test users.
- An image given with `--image` fits the description, the schema and
  the migrations in `service.folder`.
- OpenTofu 1.11 or later is on the `PATH` as `tofu`.

## Arguments and options

| Name | Required | Default | Meaning | Serves |
| --- | --- | --- | --- | --- |
| `init` | one of the three | none | Writes `<config>` with every key, its explanation, and three new IDs for `owner.user-id`, `owner.household-id` and `script.user-id`. Refuses with code `2` if the file exists. Needs no environment and contacts nobody | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `apply` | one of the three | none | Sets the service up, or brings it in line with the config and the code. With nothing changed it changes nothing, apart from what its checks make and delete again | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `confirm-sign-in` | one of the three | none | The sign-in check on the real tenant. The owner signs in through the owner's app, the setup refreshes that token, then someone signs in with a second Google account that isn't the owner's. While the service has its admin UI on, both then sign in on the admin page too, the owner in a private window, and the owner tries signing out there. Last, the owner confirms that their Auth0 user has no linked identity at all, not even one they control, and that nothing on the tenant links accounts automatically. The owner answers each question by picking from a list, as Writes says. Of the environment it uses only `GOOGLE_OAUTH_ACCESS_TOKEN` | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `<config>` | yes | none | Path of the service's config file, YAML, one file per service. Its keys are under Reads. It holds no credential | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--image <ref>` | no | the image `apply` puts together, as Writes says | Runs this image in place of one made from `service.folder`, such as an earlier one. By digest: `<registry>/<name>@sha256:<64 hex digits>`. A tag alone is refused. It is a public image on Docker Hub or GitHub's registry, or one in Artifact Registry in `google.project` and `google.region`. Any other place is refused, and an image that isn't there ends the run with code `2` before anything is changed. Everything else, the migrations included, still comes from `service.folder` | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--remake <credential>` | no | none | Makes a credential again even though it works, such as after a suspected leak: `database`, the password in both of the login's addresses, or `script`, the script's. May be given once for each. The old one stops working at once, and a new revision starts, so with `database` the service fails its calls until that revision serves | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `--adopt` | no | off | For a lost or incomplete `state-dir`: takes back what an earlier run made for this service. It looks only in the accounts the config names, and only for the exact names the setup gives things. It lists what it found, each with its account, its ID and, where the vendor records it, when it was made, and what it didn't find and would make new, and takes nothing until the owner types `yes`; any other answer ends the run with code `3`. OpenTofu's own import then takes them in, and the setup never writes OpenTofu's state itself. From there it is an `apply` like any other. Every setting the setup sets is written again on what was taken in and read back, so nothing found there is kept because it was there before, and every check runs. It makes all three credentials again, as `--remake database --remake script` would, so the owner has to fetch the script's new one. What `state-dir` already records isn't taken in twice. Not allowed with `--new-api` | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--new-api` | no | off | The owner's word that the audience may change. Without it, a run that would change the audience is refused. With it, a new API is made in Auth0. The old API and its grants, and if the region changed the old Cloud Run service and image repository (unless that one holds an image that isn't the setup's), are deleted last, once every check has passed, so a run that fails leaves them. From then on every client has to sign in again, for the new audience. `confirm-sign-in` is needed again | @spec(framework-runtime:requirements.deploy.audience-is-address) |

## Environment

The credentials the commands run with. They are read from the
environment only, never from an argument or the config, and are used
for this run and not kept. No child process that loads the service's
code gets any of them.

| Variable | Required | Meaning | Serves |
| --- | --- | --- | --- |
| `AUTH0_CLIENT_ID` | with `apply` | The Auth0 app the setup calls the Management API as | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `AUTH0_CLIENT_SECRET` | with `apply` | That app's secret. Its grant lists exactly the scopes the setup uses, which `init` lists in a comment in `<config>`. The run is refused if one is missing, if there are others, or if it has `read:client_keys` or `read:client_credentials` | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `GOOGLE_OAUTH_ACCESS_TOKEN` | with `apply`, and wanted by `confirm-sign-in` | A short-lived access token of the owner's, such as `gcloud auth print-access-token` prints. For the spend cap it needs only `resourcemanager.projects.get`, `billing.resourcebudgets.read`, `billing.resourcebudgets.write` and `billing.resourcebudgets.configureSpendCap` on the project, and never Billing Account Administrator. `confirm-sign-in` uses it only to read, close and open the service, as Writes says. Without it, it says before the first sign-in that it couldn't close the service if a stranger gets in. While a failed sign-in record is newer than the sign-in record it has to have one that works, and ends with code `2` otherwise, saying that the service may be open and that an `apply` closes it | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `NEON_API_KEY` | with `apply` | A Neon API key that may make projects in `neon.organization` | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `GOOGLE_SIGN_IN_CLIENT_SECRET` | with `apply`, while the Auth0 tenant's Google sign-in doesn't have the client ID `auth0.google-client-id` names | The secret of that Google client. The setup hands it to Auth0's Google sign-in, which keeps it, and nowhere else. It goes there by a write-only route or the setup's own call, so it is in no OpenTofu state, plan, value or output, and only the process that sends it gets it. Needed on the first run and after a change of client; without it such a run ends with code `2`. If it is given on another run it is written again, which is how a new secret is put in. A wrong one isn't noticed until someone signs in | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `TF_LOG`, `TF_LOG_CORE`, `TF_LOG_PROVIDER`, `AUTH0_DEBUG` | no | Debug logging, which can print credentials. The setup removes them from what it starts | @spec(framework-runtime:requirements.deploy.no-credential-kept) |

## Reads

Dotted names are keys of the config file. A key is required unless
its line gives a default. An unknown key is refused. An ID in wire
form is 26 characters from `0-9` and `a-z` without `i`, `l`, `o` and
`u`, the first of them `0` to `7`. `service.name`, `google.project`,
`neon.organization` and `auth0.domain` can't change after the first
run, as code `3` says.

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
  not ready for production.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
- `state-dir`: folder for the setup's saved state, relative to the
  config file, for this service alone. Refused with code `2` if it is
  inside a git working tree, `service.folder` or the folder of a
  package it needs that isn't a downloaded one, with links followed,
  whether or not it exists yet. If it is lost, a later run refuses
  until it is given `--adopt`, which rebuilds the folder from what is
  in the owner's accounts. Only the sign-in records can't be rebuilt,
  so `confirm-sign-in` is needed again.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `google.project`: the project's ID. The setup looks up its number.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
- `google.region`: `us-west1`, `us-central1` or `us-east1`. Default:
  `us-west1`. A new Neon project goes in `aws-us-west-2`,
  `aws-us-east-2` or `aws-us-east-1`, in the same order. An existing
  one stays where it is.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
- `google.spend-cap`: the monthly spend cap, a number above 0 in the
  billing account's currency. Default: `1`, meant for a currency
  worth about as much as a US dollar. In one worth far less, such as
  the yen, 1 would stop every service within minutes of use, so the
  owner sets about a dollar's worth.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `neon.organization`: the ID of the Neon organisation the project is
  made in. Refused unless Neon's API says it is on the free plan.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `auth0.domain`: the Auth0 tenant's domain. The issuer is
  `https://<auth0.domain>/`.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `auth0.all-first-party-apps-are-mine`: `true` is the owner's
  statement that every first-party app in the tenant is theirs. Only
  then may apps skip the user's consent. Default: `false`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `auth0.known-items`: IDs of Actions, Rules and Hooks the setup
  didn't install and may leave running while tokens are issued.
  Naming one is the owner's statement that it writes no claim in the
  namespace, adds no scope, links no accounts and doesn't change a
  login's primary user. Another service's copy of the stub has to be
  named too. Default: none.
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
- `owner.google-account-id`: the one Google account that signs in as
  the owner, in every app of the service, by the number Google gives
  the account (`sub`), digits only. An email address is refused,
  since another login can have the same one. `init` says in a comment
  how to find the number. The owner's Auth0 user is
  `google-oauth2|<number>`. To change the account, the owner changes
  this and runs `apply`. From then on the old account gets no token
  the service lets in, though one it already has works until it ends,
  an hour at most. `confirm-sign-in` is needed again.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `owner.user-id`: the owner's internal user ID, in wire form.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `owner.household-id`: the household's tenant ID, in wire form.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `owner.redirect-urls`: the exact addresses the owner's app may
  return to after sign-in, one at least. Each is `https`, or `http` on
  a loopback address or on `localhost`, written in lower case, with an
  exact port, with no wildcard. No other name is taken for `http`, one
  that ends in `.localhost` included. `localhost` is there for apps
  that return to nothing else, such as Claude Code.
  `http://127.0.0.1:8976/callback` can't be listed, nor the same on
  `localhost`. For each http address listed, `apply` warns that a
  program on that machine listening on its port could receive a
  sign-in code without a prompt, and for one on `localhost` also that
  a program listening at either `127.0.0.1` or `[::1]` could receive
  it, and that a browser that looks the name up goes wherever that
  machine says `localhost` is.
  `init` writes no http address here.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `script.user-id`: the script's internal user ID, in wire form. It
  differs from `owner.user-id`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `script.access`: `read` or `read-and-write`, which of the service's
  two scopes the script's app is granted. Default: `read`, so a script
  that changes anything needs `read-and-write`. The owner's app always
  gets both.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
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
  throws, if any of the description is missing, if `audiencePath`
  isn't `/mcp`, if `adminUi` is neither `null` nor gives the
  `signInReturnPath` `/admin/`, if one of the settings under Google
  Cloud: the Cloud Run service isn't there, if the service requires a
  setting besides them, or if it names the schema
  `service_deployment_setup`. The service has its admin UI on when
  `adminUi` isn't `null`, and nothing in the config says so again.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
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
  only if the service's image repository doesn't hold them yet. If
  Docker Hub doesn't answer, the run ends with code `1`. A newer base
  comes only with a new version of the setup, so the first run after
  an update can start a revision although nothing of the owner's
  changed. stdout gives the date the base was made.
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
- `the key table's SQL`: `IDEMPOTENCY_KEY_TABLE_SQL` of
  graphql-command-runner's contract, from the copy of the runner that
  the setup itself depends on at a fixed version. The copy in
  `service.folder` is never loaded into a process that has a variable
  under Environment. The SQL is trusted as the migration files are,
  because it runs as the same role.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `contracts.auth0-membership-stub.cli`: the stub's one file, its
  runtime and triggers, the names of its secrets and the roles
  `CHAT` and `SCRIPT`, from the version of the stub the setup
  depends on. While the admin UI is on, the run ends with code `2` if
  the owner's claims with every role the description names would be
  over the size the stub allows.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0 settings`: on every `apply`, after step 4, read back from
  Auth0: the API's access policies, role setting, token dialect,
  consent setting and every grant on it; of each app the setup made,
  its kind, grant types, redirect and logout addresses, web origins
  and origins for CORS, refresh token settings and the connections it
  is enabled on; of Google sign-in, its client ID, what it asks Google
  for, that it has Google ask which account to use, the apps it is
  open to and that it isn't open to third-party apps; the tenant
  settings under Writes; the Actions bound to `post-login` and
  `credentials-exchange`, and all enabled Rules and Hooks; and each
  stub Action's code, runtime, trigger version, deployed state and
  secret names. If Auth0 returns the Google client's secret with
  these, the setup holds it in memory only: it is never written,
  printed, kept in a record or read through OpenTofu. Code `5` says
  what fails the run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the login's rights`: on every `apply`, read back after they are
  granted: on the database, the schemas the description names and
  everything in them, `PUBLIC`'s rights counted, with the login's
  attributes, settings, memberships and what it owns, and every
  `SECURITY DEFINER` function in the database that no extension owns.
  Code `5` says what fails the run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the service account's roles`: on every `apply`, read back from the
  Google Cloud project. Code `5` if it has any role there.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the login's two addresses`: from Secret Manager, on every `apply`,
  to try whether they still work. They are held in memory only, with
  no second copy anywhere. The setup connects to them as `verify-full`
  says and closes the connections before the run ends. Of an error
  while trying one, it keeps only the error's code. Only a child
  process that needs one gets it.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the script's credential`: from Secret Manager, on every `apply`,
  for the check from outside. It is held in memory only, with no
  second copy anywhere, and only a child process that needs it gets
  it.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)

## Writes

- `stdout`: for a person, and its wording may change. `apply` puts
  first whether the stub is proven or unproven. Then the address and
  audience, and the admin page's address while it is on; the owner's
  app's client ID; where the owner finds the script's credential, and
  the scopes the script's app has; each first-party app in the Auth0
  tenant; each item in `auth0.known-items`; each app Google sign-in is
  open to, with its name, its ID and whether it is this service's,
  marked as made by the setup or listed in the config, and any other
  Google connection the tenant has; what was made or changed, the
  tenant's compatibility profile, new keys for its Google sign-in and
  a closed or reopened service included; the image and its size, and,
  unless `--image` is given, what went into it: one line for the
  service and one for each package that isn't a downloaded one, with
  its files and folders at the top level and the number of files in
  each folder, then one line with the number of downloaded packages;
  each check and how it ended; with `--adopt`, if the service is open
  and there is no sign-in record, that an earlier failed sign-in
  result may have been lost with the folder, that a stranger may still
  get in until `confirm-sign-in` passes, and that the owner should run
  it now; the address the check from outside called; and the warning
  for each http address in `owner.redirect-urls`. It never holds a
  credential, a token, an authorization code or a PKCE verifier.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `stderr`: for a person. What the run is doing, while it runs, so
  text there doesn't mean that anything failed: the exit code says
  that. Then why a run was refused or failed, and what to do. It never
  holds a credential, a token, an authorization code, a PKCE verifier
  or the text of an SQL statement that sets a password.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `<config>`: by `init` only.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `state-dir`: the OpenTofu state and its backup, a lock while a run
  is using it, the config of the last `apply` that passed every check
  it could make without calling the service, which an `apply` that
  finds a way in for a stranger takes away before it closes the
  service, the sign-in record and the failed sign-in record. No
  credential is in any of them, nor in a plan file, encrypted or not.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `the sign-in record`: by `confirm-sign-in`, in `state-dir`, only
  when every part of the check passed. It holds the date and what it
  was passed for: `owner.google-account-id`, `owner.user-id`,
  `owner.household-id`, the owner's app, the admin UI's app or that
  there is none, the roles the description names, the namespace, the
  audience and the stub's code. `apply` reports the stub as proven
  only while all of these are still the same and no failed sign-in
  record is newer.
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
- `Auth0: the API`: its identifier is the audience. Its scopes are the
  two the description gives. User access and client access are both
  `require_client_grant`. Auth0's roles are off for it
  (`enforce_policies` false), and its token dialect is
  `rfc9068_profile`. Access tokens are signed with RS256 and last one
  hour. Consent is skipped only as
  `auth0.all-first-party-apps-are-mine` says.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the owner's app`: a public app with no secret. Its grant
  types are authorization code with PKCE and refresh token. It may
  return to `owner.redirect-urls`. While the stub is unproven it may
  also return to `http://127.0.0.1:8976/callback`, for
  `confirm-sign-in`. The next `apply` after the sign-in record is
  written removes that address. A refresh token lasts 31,557,600
  seconds, a year, counted from the sign-in, and doesn't end sooner
  for want of use. Each use replaces it. The one just replaced still
  works for 10 seconds, for an app that sends its token twice because
  an answer got lost or two requests went at once. Using a replaced
  one after that ends every refresh token of that sign-in, so once an
  app and someone with a copy have both used it, both have to sign in
  again. Only a copy used within those 10 seconds isn't noticed then.
  Taking the app's access away in Auth0 ends them too. It has no
  multi-resource refresh token policy. The one connection it is
  enabled on is Google sign-in.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.stays-signed-in)
- `Auth0: the admin UI's app`: only while the admin UI is on. A public
  single-page app with no secret. Its one grant type is authorization
  code with PKCE: no implicit or password grant, and no refresh token,
  so no multi-resource refresh token policy either. The one address it
  may return to, after signing in and after signing out, is the
  address followed by `/admin/`, with no wildcard. After signing out
  the page comes back there with a `state` in the query, which isn't
  registered: Auth0 says it leaves the query out when it compares the
  address, and `confirm-sign-in` tries it. The app has no allowed web
  origin and no allowed origin for CORS. The one connection it is
  enabled on is Google sign-in. With no refresh token, the page goes
  back to Auth0 once its token ends, after an hour at most. When Auth0
  no longer remembers the browser, the person clicks on to Google and
  chooses the account, with nothing to type while the browser is
  signed in to Google. When the service has turned its admin UI off,
  the next `apply`, in step 4, first stops telling the stub about the
  app and the roles, then deletes the app's grant, then the app, so
  the revision still running can't sign anyone in on its page. Reading
  Auth0 back then fails the run if any of them is still there.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.stays-signed-in)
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
  tenant that signs in through it. Every option it has is written by
  the setup, so none found on one taken over is kept, such as a list
  of other Google clients whose tokens it accepts. One the setup makes
  isn't open to third-party apps. One found open to them is refused
  with code `3` and left as it is. One that is already there is taken
  over without `--adopt`, since Auth0 can make it with the tenant. The
  setup opens it to the apps it makes for this service that people
  sign in through, and never opens it to another app or closes it to
  one that isn't its own. It takes the apps it makes off every other
  connection, which Auth0 puts a new app on by itself, and the
  script's app and the check's temporary one off this one too, and
  changes no other connection otherwise. Each app it makes is marked
  in Auth0's client metadata as made by the setup, so that another
  service's run knows it and doesn't refuse it here. The mark counts
  for nothing else. It is the whole tenant's, so no run deletes it,
  and a change of its keys holds for every service in the tenant.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the script's app`: its one grant type is client credentials,
  and it is enabled on no connection. The setup makes its secret, when
  Google Cloud: the credentials says.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the grants`: one on the API for each app the setup makes,
  listing its scopes by name. The owner's app gets, for users, both of
  the service's scopes, and so does the admin UI's app.
  The script's app gets, for itself, what `script.access` says. No
  other app gets a grant or a default permission.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the membership stub`: two Actions holding the stub's file
  unchanged, bound and run as its contract says. Each gets only the
  secrets its handler needs, from the audience, the namespace, the
  config and the apps' IDs. While the admin UI is on, the one for
  logins is also told the admin UI's app's ID and the name of every
  role in the description, for the owner's login through that app
  alone, and only once that app's settings have been read back as
  Writes has them. While it is off, it is told neither. A binding the
  setup didn't make is never removed, replaced or reordered.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: tenant settings`: the resource parameter compatibility
  profile is turned on if it is off. That is for the whole tenant, and
  the setup never turns it off again. No other tenant setting is
  changed. The run is refused if dynamic client registration is on or
  the tenant has a default audience.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Neon: the project`: one for the service, with one database, one
  endpoint that scales to zero, and the role that owns the tables. No
  run deletes or replaces it. That role's password is fetched for the
  run and used only for the migrations and the setup's own SQL. The
  setup's own connections check the server's certificate and name too,
  as `verify-full` does.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Neon: the service's login`: made with SQL, with a password the
  setup makes. It owns nothing, is in no other role, and has no
  `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB` or `REPLICATION`.
  Every run sets `idle_in_transaction_session_timeout` and
  `statement_timeout` to `60s` on it, so the server ends a transaction
  held open and a statement that runs longer than any request may. It
  has no other setting of its own, and the role that owns the tables
  gets neither. `TEMPORARY` on the database is revoked from `PUBLIC`.
  After the migrations of every run, in one transaction, all its
  rights in the schemas the description names are revoked and these
  are granted: on ordinary and partitioned tables that have
  `tenant_id`, select, insert, update and delete, and use of their
  sequences; on the others, select only; on views with
  `security_invoker` on, select only; on the key table, although it
  has `tenant_id`, only select, insert and update; on other views,
  materialized views, foreign tables and the migrations' record,
  nothing. Besides those it has only `CONNECT` on the database,
  `USAGE` on the named schemas and what `PUBLIC` has by default on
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
  files before it stay applied.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Neon: the key table`: the runner's `idempotency_key` table, in the
  first schema the description names. If there is none, it is made
  after the migrations, as the role that owns the tables, with
  `search_path` set to that schema. One that is already there is kept
  with its rows, whoever made it: the setup never alters, drops or
  makes it again, also when the setup's copy of the runner is a later
  version with other SQL. The service's own startup check judges
  whether the table fits its runner. If it doesn't, the new revision
  refuses to start, which is code `4`, and stderr names the table as
  the reason. The setup has no way to bring an older table up to date.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Google Cloud: the credentials`: three in Secret Manager, the
  service's login's pooled address, its direct address and the
  script's credential. Both addresses are of the one Neon endpoint.
  Each is a Postgres URL that the setup writes itself, not Neon's own
  text: one host, and `sslmode=verify-full` as its only query
  parameter. Each is made on the first run and kept by later ones. It
  is made again only if it is missing or no longer works, or
  `--remake` names it or `--adopt` is given. It no longer works when
  Neon refuses the login's password or Auth0 refuses the script's
  secret. Any other failure to try it, such as a vendor that doesn't
  answer, ends the run and remakes nothing. Then the old one stops
  working at once, with every database session of the login ended too,
  by restarting the endpoint if need be, and the old version is
  destroyed before the new one is added, so each has one active
  version at most. A run that would take the project past six active
  versions, the free allowance, is refused, so a project holds two
  services.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `Google Cloud: the image`: put together on the owner's computer,
  with no Docker and no build service: the base image, the service's
  files and its packages on top, `NODE_ENV=production`, and the file
  of the `start` script, run by Node as a user that isn't root, in the
  service's folder. The folders keep their places relative to one
  another, and links stay links, so every module finds the same copy
  of a package as it does from `service.folder`. The setup puts no
  credential into it. It is uploaded to an Artifact Registry
  repository for this service alone, `<service.name>-images`, in
  `google.region`, which is private and has Google's paid
  vulnerability scanning off. Nothing of it stays on the owner's disk.
  File modes, owners, times and order are fixed by the setup, and so
  is the version of npm's rule for what is published. No layer holds a
  file that another removes. The image's settings, labels, history and
  manifest are the same fixed text for every service, apart from the
  service's folder, the file of the `start` script and the digests and
  sizes. A file's path in the image starts below the nearest folder
  that holds the service, all its packages and the links to them. So
  the names of the folders between that one and a package are in the
  image, and that folder's own name and what is above it aren't. The
  setup puts the user's name, the computer's name, the environment,
  the config and the time of the run in none of these. What is inside
  the files is copied as it is. So the same files give the same image
  on any computer, and a run with nothing changed uploads nothing and
  starts no revision.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: older images`: the setup marks each image it uploads
  as its own, and deletes only those. It keeps two: the one the
  service runs now, and the one of the last run with another image
  that passed every check, code `6` included, so that one can be run
  again with `--image`. The mark and which image last passed are kept
  in the image repository, so `--adopt` finds them there. The others
  are deleted before an upload and once a run has passed every check.
  The repository is made on every run, with `--image` too, and an
  image from another place is neither marked nor kept. When
  `google.region` changes, the old region's repository is deleted
  last, once every check has passed, unless it holds an image that
  isn't the setup's, and no earlier image can be run again. The images
  Artifact Registry holds for anything else are never deleted, but
  they count: a run is refused, with code `3` and the sizes, if what
  every repository in the project stores, as Google reports it
  (nothing where Artifact Registry isn't on yet), plus what this run
  would add, less what it would delete first, passes 0.5 GB. Google
  gives that allowance once for all projects on the billing account,
  and the setup counts only this one. So images in another project on
  the same account can cost money without a word from the setup.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: the service's account`: an identity for this service
  alone, with no role on the project. It may read the two database
  addresses and nothing else, so not the script's credential.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `Google Cloud: the Cloud Run service`: the image by digest, in
  production mode, open to unauthenticated requests, because the
  service checks tokens itself. No instance when idle and one at most,
  with 1 vCPU and 512 MiB, paid for only during requests, 80 requests
  at a time and 60 seconds for each. It gets these settings, each in
  the variable the description gives for it: `databaseUrl`, the pooled
  address; `directDatabaseUrl`, the direct one; `publicAddress`, the
  address; `trustedIssuers`, a JSON list of one `TrustedIssuer` of
  jwt-tenant-auth's contract, with the issuer, its keys' address and
  the namespace; and, only while the admin UI is on, `signInApp`, a
  JSON object of `issuer`, the same string as there, and `clientId`,
  the admin UI's app's. It gets no port setting, so the service
  answers HTTP/1.1 on the port Cloud Run gives it, and a client that
  needs HTTP/2, such as native gRPC, can't call it. The two database
  addresses are read from Secret Manager and the others are plain
  values. With a custom domain, a Cloud Run domain mapping too.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Google Cloud: closing the service`: the Cloud Run service is set to
  take no traffic from the internet, and the run ends with code `5`,
  when a check finds a way in for a stranger. `apply` does so when
  something the check from outside expects to be refused gets through,
  or the read-back of Auth0 finds a grant, Action, Rule or Hook that
  is neither the setup's nor in `auth0.known-items`, or an app the
  setup made with a return address, web origin or grant type that
  Writes doesn't give it. `confirm-sign-in` does so when it writes the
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
  sign-ins up to the second login's token are checked with it closed.
  Once the service's own token check has given `unauthenticated` for
  that token, and it holds no claim in the namespace, it opens the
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
  project, of `google.spend-cap`, shared by every service in it.
  Google compares it with estimated list prices, without credits or
  the free allowance, so the default trips well before that allowance
  is used up. Anyone can trip it with traffic, and then no service in
  the project answers until the next month. The setup never raises a
  cap or lifts one that has tripped, so after the first run the owner
  raises it in Google's console and `google.spend-cap` with it, and
  nothing it makes has a billing or budget permission. An equal or
  lower cap is left as it is, and a higher one is refused. The setup
  can't see that a cap has tripped. When the service doesn't answer,
  stderr says that may be why, and where in the console to look. No
  account, function or trigger that can unlink billing is made. What
  can still be charged for: use between passing the cap and Google
  acting on it; network traffic out past the free 1 GiB, which Google
  doesn't say the cap counts; and reads of the two database addresses,
  one each every time an instance starts, past the free 10,000 a
  month.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: the log exclusion`: Cloud Run's request logs aren't
  stored in the project, so a flood of requests can't use up the
  free log allowance. What the service itself logs is stored.
  @spec(framework-runtime:requirements.deploy.stays-free)
- `Google Cloud: APIs`: turns on the ones it needs in the project,
  and turns none off.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `the check from outside`: on every `apply`. The script's credential
  gets a token. The service's own token check finds in it
  `script.user-id`, `owner.household-id` as the default tenant and the
  role `SCRIPT` alone, and a call made with it is let in. A call is
  `GET /`, which runs no operation and needs no role, scope or
  surface: `404` with no body is let in, `401` is refused, and
  anything else fails the check. The `404` counts only if the call
  with no token gets its `401` in the same run. Each of these is
  refused: a call with no token, a call with a token for another API,
  an app with no grant asking for a token, the script's app asking for
  a scope it wasn't granted (the write scope, or with `read-and-write`
  one the API doesn't have), and registering a client. A scope counts
  as refused when Auth0 gives no token, or one without that scope, and
  any token it gives holds no scope beyond the app's grant, or the
  check fails. For these it makes a temporary app and API in Auth0. It
  deletes everything the check made, a registered client too, however
  the check ends. The `401` to the call with no token has a body of 1
  KiB at most, or the check fails. It uses at most four of the 1,000
  machine tokens a month of Auth0's free plan. A check that can't run,
  as when those are used up, has failed. While a custom domain isn't
  ready, the calls go to the run.app address, and after that to the
  domain.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the sign-in check`: by `confirm-sign-in`. The service's own token
  check finds in the owner's first token and in the refreshed one
  `owner.user-id`, `owner.household-id` as the default tenant and the
  role `CHAT` alone, for this audience. While the admin UI is on, the
  stub has already been told its app and the roles by then, so this
  also shows that they don't reach the owner's app. If Auth0 denies
  the owner's sign-in or the refresh, as the stub makes it do while
  the owner's Auth0 user has a linked identity, the check fails, and
  stderr gives the reason Auth0 returned, for a sign-in only from an
  answer whose `state` matches, with control characters removed and
  cut to 300 characters. For the second login's token the check gives
  `unauthenticated`, and the token holds no claim whose name starts
  with the namespace. A second login that is the owner's, or that gets
  no token, fails the check. Both sign in with Google. While the admin
  UI is on, the setup opens the service if a failed sign-in record
  kept it closed. Whoever signed in second then opens the admin page
  in the same browser window and signs in there, and the owner picks
  whether the page refused them or let them in. If they were let in,
  the setup writes the failed sign-in record and closes the service.
  Then the owner closes every private window, opens the admin page in
  a new one, signs in there as themselves and picks whether the page
  offers the service's operations, one that `CHAT` may not run among
  them if the service has such a one. No other check sees the roles in
  that app's token. It is a new private window because the page offers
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
  the browser, and stderr says so. It fails the check and leaves the
  stub unproven, but closes only a service this check opened, and
  writes no failed sign-in record. After signing out worked, the owner
  goes on to Google from there and picks whether Google showed the
  account to choose or went straight on. Nothing more is needed of the
  owner there. If it went straight on, stdout says that Google doesn't
  ask which account to use, so someone who picked the wrong one may
  not get to pick again. That doesn't fail the check, since it lets
  nobody in. When the check ends, the setup says that the first window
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
  credentials under Environment. The admin UI's app returns only to
  the page, so the setup never receives its token: for that app the
  service's own token check is the one answering the page, and what
  the owner picks is its result. It listens on `127.0.0.1` only, and
  only while it waits for a sign-in, and fails if it can't have port
  8976. Each sign-in has a fresh `state`, which it checks. If the
  owner's first token has another subject than the owner's Auth0 user,
  the check fails, and stderr gives both Google account numbers and
  says that the config may name someone else's account. Before the
  first sign-in it tries `GOOGLE_OAUTH_ACCESS_TOKEN` by reading the
  Cloud Run service, and says so if it couldn't close it. The second
  login asks for no refresh token. The owner's latest refresh token is
  revoked when the check ends, however it ends. If that fails, it says
  so and where in Auth0 to do it. Before the first sign-in it tells
  the owner that, if Auth0's Refresh Token Revocation Deletes Grant
  setting is on, this also ends their other refresh tokens for the
  same app and audience, such as a working chat sign-in.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `the service's own token check`: `authenticate` of the check that
  `createTokenCheck` makes, from the copy of jwt-tenant-auth that the
  service's runtime uses, in production mode. That is the copy that
  service-surfaces-host, as installed for the service in
  `service.folder`, resolves. If there is none, or it has no
  `createTokenCheck`, the run ends with code `2`. It gets the
  audience, the issuer, the namespace and the keys at
  `https://<auth0.domain>/.well-known/jwks.json` from the setup, never
  from the description, and no `Tenant-Id` header. `createTokenCheck`
  is first run on these before step 4 of `apply`, and settings it
  refuses end the run with code `2`. It finds a caller only when its
  result is `ok`. It runs in a child process that gets one access
  token, through standard input, and never a refresh token, a secret
  or a variable under Environment, and that ends with the check.
  Decoding a token never replaces the token check. For the script's
  token and both of the owner's, after the check finds the caller, the
  setup decodes the token and sees that the household is marked as the
  default tenant, and that the claims in the namespace are the three
  of the stub's contract, with the expected values, and no others. The
  second login's token, received straight from Auth0 in this run, must
  give `unauthenticated` from the check. The setup also decodes it and
  sees that its issuer is the tenant's, its audience includes the
  service's, it hasn't expired, its subject isn't
  the owner's Auth0 user, and no claim's name starts with the
  namespace. If the keys can't be fetched, it tries again, and if they
  still can't the check couldn't run. A token, an authorization code
  or a PKCE verifier is only ever held in memory: it is in no file,
  argument, environment variable, OpenTofu value or output.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `nothing else`: no change to the service's code, schema or
  migrations, and nothing written to any repo.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)

## Exit codes

The first that applies. After `1`, `4`, `5` or `6`, what was made
stays, and the next `apply` carries on from there.

| Code | Meaning | Serves |
| --- | --- | --- |
| `0` | `init`: the file was written. `apply`: the service is online and every check passed. The stub may still be unproven, which stdout says, and then `confirm-sign-in` is the next step. `confirm-sign-in`: every part passed, or the stub was already proven, and then nobody is asked to sign in. The service may still be closed, which stdout says, and then `apply` is the next step | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `2` | The arguments, the config or the environment are wrong, `tofu` is missing or too old, the service can't be described, its description lacks something Reads lists, it doesn't declare both `CHAT` and `SCRIPT`, its image can't be put together, as Reads says, the owner's claims would be too large, or the image `--image` names isn't there. For `confirm-sign-in`, also that no `apply` for this config has passed every check it can make without calling the service since one last found a way in for a stranger, that `GOOGLE_OAUTH_ACCESS_TOKEN` is missing or doesn't work while a failed sign-in record stands, or that the admin UI is on and the service is closed with no such record, so that an `apply` has to open it first. Nothing was changed | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `3` | Refused, and nothing was changed, because of what already exists: the audience would change without `--new-api`; `service.name`, `google.project`, `neon.organization` or `auth0.domain` differs from the first run's; a tenant setting, a spend cap or a plan isn't as it has to be; Google sign-in is open to third-party apps, to an app that carries no mark of the setup's and isn't in `auth0.other-google-apps`, which on a new tenant can be Auth0's own Default App, or to a marked one that isn't first-party; a secret or image would go past a free allowance (Artifact Registry's is 0.5 GB, of which only this project's images are counted); the Auth0 tenant would go past its free plan's 5 Actions, 10 apps or 10 APIs, the check's temporary app and API counted; something has a name the setup needs and it has no record of making it, unless `--adopt` takes it back; with `--adopt`, the Neon project wasn't found, so that no run puts an empty database in place of one with data, two things of one kind have the name, the API found has another audience than the config gives, or the owner didn't type `yes`; an applied migration file is gone or has changed, or a new one sorts before it; or another run is using `state-dir` | @spec(framework-runtime:requirements.deploy.stays-free) |
| `4` | A migration failed, a schema the description names isn't there after the migrations, or the new revision didn't start. The revision before it, if any, keeps serving | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `5` | A check failed, so the service must not be relied on. It is closed to the internet if the check found a way in for a stranger, as Writes says, and otherwise left as it was. From reading Auth0 back: a setting differs from Writes, a grant on the API isn't the setup's, the owner's app or the admin UI's app has a multi-resource policy, an app the setup made is enabled on a connection besides those Writes gives it, one has a return address, web origin or grant type beyond Writes, which also closes the service, the admin UI is off and its app, its grant or what the stub was told of them is still there, Google sign-in is open to an app that Exit code `3` would refuse, an Action, Rule or Hook is neither the setup's nor in `auth0.known-items`, a stub Action isn't exactly as installed, or any of these can't be read. From the database: the login owns something, is in a role, has an attribute, a setting of its own or a right beyond Writes, any right through `PUBLIC` that Writes doesn't name included, or there is a `SECURITY DEFINER` function that no extension owns. From Google Cloud: the service's account has a role on the project. Or a part of the check from outside or the sign-in check failed or couldn't run. | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `6` | Every check passed, but the custom domain doesn't answer yet, 15 minutes after its DNS records were printed. Google may take a day to give it a certificate. Nothing is wrong: the owner runs `apply` again once the records are in place | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `1` | Anything else, such as a vendor's API failing part way | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
