<!-- format: https://github.com/clarabstract/spec-component/blob/v0.3/references/script.md -->
# service-deployment-setup

Puts one service built on the runtime online from its own code: its
address, its sign-in, its database and its hosting. It says what that
adds to the monthly bill, and checks from outside who can get in.

## Usage

    service-deployment-setup init <config>
    service-deployment-setup apply <config> [--image <ref>]
        [--new-api] [--remake <credential>]... [--adopt]
        [--accept-client <address>]... [--check-other-api]
    service-deployment-setup confirm-sign-in <config>
    service-deployment-setup confirm-client <config> <address>

`init` writes a starter config file. `apply` does the whole setup in
one run, and is run again for every change to the code or a setting.
`confirm-sign-in` and, for each client the owner names,
`confirm-client` are the checks that need a person at a browser.

`apply` works in this order. Everything up to step 3 only reads, so a
refusal there has changed nothing, with two exceptions. For a preview,
the setup may turn one setting on, once it has written the client's
record, as Auth0: tenant settings says. And it closes a service that
an app which registered itself can reach, or while an unknown Rule,
Hook or Action runs, as Google Cloud: closing the service says.

1. Read the config, the environment and the service's description, and
   put together the service's image, unless `--image` gives one.
2. Work out the address and the audience.
3. Read Auth0, Google Cloud, Neon and the named clients'
   descriptions, refuse what Exit codes `2` and `3` list, and say what
   the run would add to the monthly bill.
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
- There is a Google OAuth client of type web application, of the
  owner's own, whose only redirect address is
  `https://<auth0.domain>/login/callback`. Its consent screen lets in
  the owner's Google account and the second one `confirm-sign-in`
  asks for: it is published, or both are listed as test users.
- An image given with `--image` fits the description, the schema and
  the migrations in `service.folder`. One made before the service had
  one database address doesn't: it needs a second, which it no longer
  gets, so it doesn't start and the run ends with code `4`.
- OpenTofu 1.11 or later is on the `PATH` as `tofu`.

## Arguments and options

| Name | Required | Default | Meaning | Serves |
| --- | --- | --- | --- | --- |
| `init` | one of the four | none | Writes `<config>` with every key, its explanation, and three new IDs for `owner.user-id`, `owner.household-id` and `script.user-id`. Refuses with code `2` if the file exists. Needs no environment and contacts nobody | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `apply` | one of the four | none | Sets the service up, or brings it in line with the config and the code. With nothing changed it changes nothing, apart from what its checks make and delete again | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `confirm-sign-in` | one of the four | none | The sign-in check on the real tenant. The owner signs in through the owner's app, the setup refreshes that token, then someone signs in with a second Google account that isn't the owner's. While the service has its admin UI on, both then sign in on the admin page too, the owner in a private window, and the owner tries signing out there. Last, the owner confirms that their Auth0 user has no linked identity at all, not even one they control, and that nothing on the tenant links accounts automatically. The owner answers each question by picking from a list, as Writes says. Of the environment it uses only `GOOGLE_OAUTH_ACCESS_TOKEN` | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `confirm-client` | one of the four | none | The check of one client the owner named, on the real tenant, made once for each. The owner connects the client and says which pages Auth0 showed, as Writes says. Of the environment it uses only `AUTH0_CLIENT_ID` and `AUTH0_CLIENT_SECRET` | @spec(framework-runtime:requirements.deploy.connects-by-address) @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `<config>` | yes | none | Path of the service's config file, YAML, one file per service. Its keys are under Reads. It holds no credential | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `<address>` | with `confirm-client` | none | The client to check, written as in `service.named-clients` | @spec(framework-runtime:requirements.deploy.connects-by-address) |
| `--image <ref>` | no | the image `apply` puts together, as Writes says | Runs this image in place of one made from `service.folder`, such as an earlier one. By digest: `<registry>/<name>@sha256:<64 hex digits>`. A tag alone is refused. It is a public image on Docker Hub or GitHub's registry, or one in Artifact Registry in `google.project`, in `google.region` or in Google's `us` location. Any other place is refused, and an image that isn't there ends the run with code `2` before anything is changed. One in `service-images` is under this service's name, or the run ends the same way. Everything else, the migrations included, still comes from `service.folder` | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--remake <credential>` | no | none | Makes a credential again even though it works, such as after a suspected leak: `database`, the password in the login's address, or `script`, the script's. May be given once for each. The old one stops working at once, and a new revision starts, so with `database` the service fails its calls until that revision serves | @spec(framework-runtime:requirements.deploy.no-credential-kept) |
| `--adopt` | no | off | For a lost or incomplete `state-dir`: takes back what an earlier run made for this service. It looks only in the accounts the config names, and only for the exact names the setup gives things. It lists what it found, each with its account, its ID and, where the vendor records it, when it was made, and what it didn't find and would make new, and takes nothing until the owner types `yes`; any other answer ends the run with code `3`. OpenTofu's own import then takes them in, and the setup never writes OpenTofu's state itself. From there it is an `apply` like any other. Every setting the setup sets is written again on what was taken in and read back, so nothing found there is kept because it was there before, and every check runs. It makes both credentials again, as `--remake database --remake script` would, so the owner has to fetch the script's new one. What becomes of clients registered by address is under Writes. What `state-dir` already records isn't taken in twice. Not allowed with `--new-api` | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `--accept-client <address>` | no | none | The owner's yes to a named client as it is now: to a description that has changed, to a client whose settings in Auth0 aren't as Writes has them, or to one that must be accepted, as the client records say. May be given once for each client, and together with `--adopt`. Before anything is changed, the run shows the client's record, or that there is none, the client as it is in Auth0, its description of today, each setting that differs, the names of the other APIs in the tenant where this cuts the client off, and that Auth0 can still refuse the new description after that. It takes nothing until the owner types `yes`; any other answer ends the run with code `3`. Everyone who had agreed to the client is then asked again, and `confirm-client` is needed again. There is nothing to accept, nothing is done, and stdout says so, if the client equals its record and its description of today, has every setting and its grant, and needn't be accepted. An address that isn't in `service.named-clients` is refused with code `2`, and a client this can't put right with code `3`, before the question, as Writes says | @spec(framework-runtime:requirements.deploy.connects-by-address) |
| `--check-other-api` | no | off | Has the check from outside call the service with a token for another API also when it has passed before and nothing it depends on has changed, as Writes says | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `--new-api` | no | off | The owner's word that the audience may change. Without it, a run that would change the audience is refused. With it, a new API is made in Auth0. The old API and its grants, and if the region changed the old Cloud Run service, are deleted last, once every check has passed, so a run that fails leaves them. From then on every client has to sign in again, for the new audience. `confirm-sign-in` is needed again, and so is `confirm-client` for each named client | @spec(framework-runtime:requirements.deploy.audience-is-address) |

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
| `TF_LOG`, `TF_LOG_CORE`, `TF_LOG_PROVIDER`, `AUTH0_DEBUG` | no | Debug logging, which can print credentials. The setup removes them from what it starts | @spec(framework-runtime:requirements.deploy.no-credential-kept) |

## Reads

Dotted names are keys of the config file. A key is required unless its
line gives a default. An unknown key is refused. So is
`google.spend-cap`, which earlier versions of the setup had, and
stderr then says that the cap is fixed now and the line can go. An ID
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
  not ready for production.
  @spec(framework-runtime:requirements.deploy.audience-is-address)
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
  be named still connects through the owner's app, given its client
  ID. So does one that returns to a port of the person's own computer,
  as Claude Code does, if Auth0 refuses the port: Auth0 doesn't say
  whether it takes one the description leaves out. Default: none.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `service.is-membership-service`: `true` for the service that decides
  who gets into the owner's other services, `false` for any other. No
  client can be named for that service: with one in
  `service.named-clients` the run ends with code `2`. It ends so too
  if a client is named and this key is missing, since the setup can't
  tell by itself. With no client named the key may be left out, and
  counts as `false`. `init` writes it commented out.
  @spec(framework-runtime:requirements.deploy.connects-by-address)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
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
  made in. Refused unless Neon's API says it is on the free plan.
  @spec(framework-runtime:requirements.deploy.stays-free)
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
  login's primary user. Another service's copy of the stub has to be
  named too. A Rule named here is still refused with code `3` when a
  named client would need it off. Also IDs of connections, other than
  Google sign-in, that are open to every third-party app in the
  tenant. Naming one is the owner's statement that this is meant.
  Default: none.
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
  throws, if any of the description is missing, if
  `maxDatabaseConnections` isn't a whole number of at least 1, if
  `audiencePath` isn't `/mcp`, if `adminUi` is neither `null` nor
  gives the `signInReturnPath` `/admin/`, if one of the settings under
  Google Cloud: the Cloud Run service isn't there, if the service
  requires a setting besides them, or if it names the schema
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
  consent setting and every grant on it, asked for by the API and not
  app by app, so that a default permission for third-party apps shows;
  of each app the setup made, its kind, grant types, redirect and
  logout addresses, web origins and origins for CORS, refresh token
  settings and the connections it is enabled on; of Google sign-in,
  its client ID, what it asks Google for, that it has Google ask which
  account to use, the apps it is open to and whether it is open to
  third-party apps; every other connection that is open to those;
  every app in the tenant that registered itself; of each named
  client, all that Writes gives it, its grant, and, once it has lost
  its access, that nobody's agreement to it for this API is left; the
  tenant settings under Writes; the Actions bound to `post-login` and
  `credentials-exchange`, and all enabled Rules and Hooks; and each
  stub Action's code, runtime, trigger version, deployed state and
  secret names. If Auth0 returns the Google client's secret with
  these, the setup holds it in memory only: it is never written,
  printed, kept in a record or read through OpenTofu. Code `5` says
  what fails the run.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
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
- `the script's credential`: from Secret Manager, on every `apply`,
  for the check from outside. It is held in memory only, with no
  second copy anywhere, and only a child process that needs it gets
  it.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)

## Writes

- `stdout`: for a person, and its wording may change. `apply` puts
  first whether the stub is proven or unproven, and next each named
  client that must be accepted, with the reason and `--accept-client`.
  Then the address and audience, the audience being the MCP address a
  client is given, and the admin page's address while it is on; the
  client ID to paste into a chat client, which is the owner's app's,
  only once that app's grant on this service's API has been read back;
  where the owner finds the script's credential, and the scopes the
  script's app has; each first-party app in the Auth0 tenant, and each
  third-party app there that this config doesn't name; how many of the
  ten apps of Auth0's free plan the tenant has; for the named clients,
  what the item on them below says; each item in `auth0.known-items`;
  each app Google sign-in is open to, with its name, its ID and
  whether it is this service's, marked as made by the setup or listed
  in the config, and any other Google connection the tenant has; each
  connection that is open to every third-party app; what was made or
  changed, each tenant setting, new keys for its Google sign-in and a
  closed or reopened service included; the image and its size, and,
  unless `--image` is given, what went into it: one line for the
  service and one for each package that isn't a downloaded one, with
  its files and folders at the top level and the number of files in
  each folder, then one line with the number of downloaded packages;
  each check and how it ended, with the list of callers the check from
  outside gives; with `--adopt`, if the service is open and there is
  no sign-in record, that an earlier failed sign-in result may have
  been lost with the folder, that a stranger may still get in until
  `confirm-sign-in` passes, and that the owner should run it now; the
  address the check from outside called; and the warning for each http
  address in `owner.redirect-urls`. It never holds a credential, a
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
- `<config>`: by `init` only.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `state-dir`: the OpenTofu state and its backup, a lock while a run
  is using it, the config of the last `apply` that passed every check
  it could make without calling the service, which an `apply` that
  finds a way in for a stranger takes away before it closes the
  service, the last pass of the call with a token for another API, the
  sign-in record, the failed sign-in record and the client records. Of
  a config taken away so, the addresses of the clients it names stay
  until an `apply` writes that config again. They count only for what
  the client records say of the last `apply`, never for
  `confirm-sign-in` or `confirm-client`. No credential is in any of
  them, nor in a plan file, encrypted or not.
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
  of other Google clients whose tokens it accepts. It is open to every
  third-party app in the tenant only as Auth0: tenant settings says,
  since Auth0 lets a named client use no other kind of connection.
  None of those apps gets a token for a service without a grant the
  setup made for it there. One that is already there is taken over
  without `--adopt`, since Auth0 can make it with the tenant. The
  setup opens it to the apps it makes for this service that people
  sign in through, and never opens it to another first-party app or
  closes it to one that isn't its own. It takes the apps it makes off
  every other connection, which Auth0 puts a new app on by itself, and
  the script's app and the check's temporary one off this one too. It
  takes a named client off every connection, as Auth0: the named
  clients says, and changes no other connection otherwise. Each app it
  makes is marked in Auth0's client metadata as made by the setup, so
  that another service's run knows it and doesn't refuse it here. The
  mark counts for nothing else. It is the whole tenant's, so no run
  deletes it, and a change of its keys holds for every service in the
  tenant.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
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
  and ended, as the owner's app's are. The stub is never told of it,
  so through it the owner has the role `CHAT` alone, as through the
  owner's app. A client gets its grant only once it has been read back
  and equals what stdout showed and these settings, and only once
  nobody's agreement to it for this API is left: the setup looks, and
  deletes any it finds. Where this contract speaks of the apps the
  setup makes, it doesn't mean a named client. So a named client
  carries no mark of the setup's, is enabled by name on no connection,
  reaches Google sign-in only because that is open to every
  third-party app, and isn't listed among that connection's apps. If
  one that this run connects or accepts is found enabled by name on a
  connection, step 4 takes it off, before any grant is made, and
  stdout says so. That needs no `--accept-client`, and the client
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
  confirmation on again or stops naming the client, and stderr gives
  both ways. In these two cases a proven record is set to unproven
  before the grant is deleted, and any other keeps its state. A client
  without an accepted description, unless it was named again during
  its removal, first gets a started record that it must be accepted,
  since a failed check may have been lost. This run still ends with
  code `5`. Neither case is for a client that must be accepted, which
  the end of this item covers. Once such a client reads back as it
  should, the next `apply` makes its grant again, unless it must be
  accepted. If the client is as it should be and only its grant here
  is missing or isn't as Auth0: the grants has it, as after an edit in
  Auth0's dashboard, `apply` takes the access away in the same way, a
  proven record set to unproven first, and makes the grant afresh in
  the same run, with `--new-api` on the new API only. That doesn't
  fail the run. It isn't done for a client that must be accepted, nor
  for one that may return to a loopback address while Auth0 is set not
  to ask for the confirmation: those get no grant, and what this item
  says of them holds. stdout says how the grant differed, that
  everyone has to agree again, and that `confirm-client` is needed
  again. `confirm-client` takes the access of a client that fails, and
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
- `Auth0: the script's app`: its one grant type is client credentials,
  and it is enabled on no connection. The setup makes its secret, when
  Google Cloud: the credentials says.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `Auth0: the grants`: one on the API for each app the setup makes and
  each client named for this service, unless that one must be
  accepted, listing its scopes by name. The owner's app gets, for
  users, both of the service's scopes, and so do the admin UI's app
  and each named client. The script's app gets, for itself, what
  `script.access` says. No other app gets a grant or a default
  permission.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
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
  changed. The run is refused if dynamic client registration is on; if
  Auth0 takes unknown clients by their descriptions
  (`client_id_metadata_document_dynamic_registration_supported`); if
  an app in the tenant registered itself, since it keeps working after
  either is turned off; or if the tenant has a default audience. If an
  app that registered itself has a grant on this service's API, or
  that API has a default permission for third-party apps, the service
  is closed instead, in step 3 already. For a client that may return
  to a loopback address, Auth0 has to ask the person to confirm each
  sign-in, so the tenant's
  `skip_non_verifiable_callback_uri_confirmation_prompt` may not be on
  either. The setup reads it on every run and never changes it.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
- `Neon: the project`: one for the service, with one database, one
  endpoint that scales to zero, and the role that owns the tables. No
  run deletes or replaces it. That role's password is fetched for the
  run and used only for the migrations and the setup's own SQL. The
  setup's own connections use the endpoint's direct address, and check
  the server's certificate and name too, as `verify-full` does.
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
- `Google Cloud: the credentials`: two in Secret Manager, the address
  of the service's login and the script's credential. The address is
  the direct one of the project's one Neon endpoint, which goes round
  Neon's pooler. It is a Postgres URL that the setup writes itself,
  not Neon's own text: one host, and `sslmode=verify-full` as its only
  query parameter. Each is made on the first run and kept by later
  ones. It is made again only if it is missing or no longer works, or
  `--remake` names it or `--adopt` is given. It no longer works when
  Neon refuses the login's password, the address isn't the endpoint's
  direct one, or Auth0 refuses the script's secret. Any other failure
  to try it, such as a vendor that doesn't answer, ends the run and
  remakes nothing. Then the old one stops working at once, with every
  database session of the login ended too, by restarting the endpoint
  if need be, and the old version is destroyed before the new one is
  added, so each has one active version at most. Google gives six
  active versions free, so a project's first three services stay
  within them, and what a further one costs is said and not refused.
  The direct address that an earlier version of the setup stored is
  kept as the login's address. The pooled address it stored beside
  that has the same login and password, so no new password is made for
  it. Any run deletes it once the revision that serves doesn't read
  it, and stdout then says that no earlier revision can start any
  more, nor any image made before the service had one address, with
  `--image` either, and that there is no way back until a later run
  with another image has passed every check. Until the pooled address
  is deleted, stdout says that it is still stored and which revision
  reads it.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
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
  login's address and nothing else, so not the script's credential.
  @spec(framework-runtime:requirements.deploy.no-credential-kept)
- `Google Cloud: the Cloud Run service`: the image by the digest of
  what this run uploaded, found there already or was given with
  `--image`, run as the service's account, in production mode, open to
  unauthenticated requests, because the service checks tokens itself.
  No instance when idle and one at most, with 1 vCPU and 512 MiB, paid
  for only during requests, 80 requests at a time and 60 seconds for
  each. It gets these settings, each in the variable the description
  gives for it: `databaseUrl`, the login's address; `publicAddress`,
  the address; `trustedIssuers`, a JSON list of one `TrustedIssuer` of
  jwt-tenant-auth's contract, with the issuer, its keys' address and
  the namespace; and, only while the admin UI is on, `signInApp`, a
  JSON object of `issuer`, the same string as there, and `clientId`,
  the admin UI's app's. It gets no port setting, so the service
  answers HTTP/1.1 on the port Cloud Run gives it, and a client that
  needs HTTP/2, such as native gRPC, can't call it. The login's
  address is read from Secret Manager and the others are plain values.
  With a custom domain, a Cloud Run domain mapping too.
  @spec(framework-runtime:requirements.deploy.one-run-from-code)
- `Google Cloud: closing the service`: the Cloud Run service is set to
  take no traffic from the internet, and the run ends with code `5`,
  when a check finds a way in for a stranger. `apply` does so when
  something the check from outside expects to be refused gets through,
  or the read-back of Auth0 finds a grant, Action, Rule or Hook that
  is neither the setup's nor in `auth0.known-items`, an app the setup
  made, which a named client never counts as, with a return address,
  web origin or grant type that Writes doesn't give it, a default
  permission for third-party apps, or a named client's access that it
  has seen in this run and can't take away. A grant of an app that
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
  check fails. The app with no grant is the setup's own Management API
  app (`AUTH0_CLIENT_ID`). Its refusal counts only if that app's
  credential got the setup's Management API token from Auth0 in the
  same run, or the check couldn't run. The setup never makes a grant
  on a service's API for that app. A token Auth0 gives it for the
  service is a stranger let in, and is sent nowhere. The call with a
  token for another API is made when `state-dir` holds no pass of it
  for this service's issuer, audience and token-check hash, when
  `apply` is run with `--check-other-api`, or with `--image`, since
  the setup can't see what is in that image. Every other refusal is
  tried on every `apply`. For that call alone it makes a temporary app
  and API in Auth0. The token-check hash is one SHA-256 over npm's
  records of what it installed that the image is made from, and every
  file of jwt-tenant-auth and service-surfaces-host as they go into
  the image, each by its path and content, sorted by path. A pass is
  recorded in `state-dir` with its date, the issuer, the audience and
  that hash, though not with `--image`. A call that failed or couldn't
  run records nothing. The setup sends the service no token but the
  script's and the temporary app's. It deletes everything the check
  made, a registered client too, however the check ends. The `401` to
  the call with no token has a body of 1 KiB at most, or the check
  fails. It uses at most four of the 1,000 machine tokens a month of
  Auth0's free plan. A check that can't run, as when those are used
  up, has failed. stdout ends the check with one line for each of
  these callers, saying what they got and how that is known: the
  owner, the script, a stranger who signs up, one who uses a social
  account, one whose account gives the owner's email address, one who
  registers a client, one whose client shows a description the owner
  didn't name, another app in the Auth0 tenant, another Google
  account, and a password account made with the owner's email address.
  The script, the app with no grant and the registering are tried in
  this run. The token for another API is tried in this run, or stdout
  says that it wasn't, gives the date it last passed, and names
  `--check-other-api`. A run that skips it for a recorded pass hasn't
  failed. The owner and the other Google account are as
  `confirm-sign-in` last found them, or not tried yet. The rest follow
  from the settings read back, and stdout says that they weren't
  tried. For a client nobody named that is on purpose, because Auth0
  also refuses an address it can't read, so a refusal would prove
  nothing. While a custom domain isn't ready, the calls go to the
  run.app address, and after that to the domain.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.deploy.connects-by-address)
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
| `0` | `init`: the file was written. `apply`: the service is online and every check passed. The stub may still be unproven, which stdout says, and then `confirm-sign-in` is the next step, and so may a named client, with `confirm-client`. A named client that must be accepted may be without access, which stdout says near its top. `confirm-client`: the client is proven, or was already, and then nobody is asked anything. `confirm-sign-in`: every part passed, or the stub was already proven, and then nobody is asked to sign in. The service may still be closed, which stdout says, and then `apply` is the next step | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `2` | The arguments, the config or the environment are wrong, `tofu` is missing or too old, the service can't be described, its description lacks something Reads lists, it doesn't declare both `CHAT` and `SCRIPT`, its image can't be put together, as Reads says, the owner's claims would be too large, the image `--image` names isn't there, a client is named for the membership service, a named client's description can't be used, as Reads says, or a client is named and `service.is-membership-service` isn't there. For `confirm-sign-in`, also that no `apply` for this config has passed every check it can make without calling the service since one last found a way in for a stranger, that `GOOGLE_OAUTH_ACCESS_TOKEN` is missing or doesn't work while a failed sign-in record stands, or that the admin UI is on and the service is closed with no such record, so that an `apply` has to open it first. For `confirm-client`, also that the config doesn't name the client, that no `apply` for the same service, custom domain, project, region, Auth0 tenant and owner has passed every check it can make without calling the service since one last found a way in for a stranger, or that the config of the last one that passed doesn't name the client, although the client may have its access already, which stderr then says, that the client, its settings, its grant or Auth0's confirmation isn't as it should be, so that an `apply` or `--accept-client` has to come first, or that the service doesn't answer at its address. Nothing was changed, except as Auth0: tenant settings says of a preview | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `3` | Refused, and nothing was changed, except as Auth0: tenant settings says of a preview, because of what already exists: the audience would change without `--new-api`; `service.name`, `google.project`, `neon.organization` or `auth0.domain` differs from the first run's; a tenant setting or a plan isn't as it has to be; Auth0 is set to know clients by their descriptions, or Google sign-in is open to third-party apps, while the tenant has no client registered by address and this service neither names one nor has a client record, in which case stderr names the two settings and says to run the `apply` of the service that names a client, or, if none does, where in Auth0 the owner turns both off; an app in the tenant registered itself, or Auth0 takes unknown clients by their descriptions, unless that closes the service, as Writes says; another connection is open to them and isn't in `auth0.known-items`; a client this service has no accepted description of isn't as Writes has it, needn't be accepted, has no access here still to lose, and isn't given with `--accept-client`; one that is gone from Auth0 has another description than its record, needn't be accepted and isn't given with `--accept-client`; one that may return to a loopback address has no grant, on the old API either, and needn't be accepted, and Auth0 is set not to ask for the confirmation; `--accept-client` is given for a client it can't put right, as Writes says; a client that needn't be accepted is named, or `--accept-client` is given, and a Rule in `auth0.known-items` is on, since Auth0 then refuses every sign-in through a third-party app, though no client's access is taken away for it, while a Rule that isn't there closes the service, as Writes says; the owner didn't type `yes` for `--accept-client`; Google sign-in is open to an app that carries no mark of the setup's and isn't in `auth0.other-google-apps`, which on a new tenant can be Auth0's own Default App, or to a marked one that isn't first-party; the run would add more than 5 US dollars a month to the bill, as What a run costs says, and the owner didn't type `yes`; the Auth0 tenant would go past its free plan's 5 Actions, 10 apps or 10 APIs, counted before anything is made: every app Auth0 reports, of any service, hidden ones and third-party ones included, less those the run deletes first, plus those it would make, each new named client and the check's temporary app and API among them; something has a name the setup needs and it has no record of making it, unless `--adopt` takes it back, the image repository all services share aside; with `--adopt`, the Neon project wasn't found, so that no run puts an empty database in place of one with data, two things of one kind have the name, the API found has another audience than the config gives, or the owner didn't type `yes`; an applied migration file is gone or has changed, or a new one sorts before it; or another run is using `state-dir` | @spec(framework-runtime:requirements.deploy.stays-free) |
| `4` | A migration failed, a schema the description names isn't there after the migrations, the database takes too few connections, as Reads says, or the new revision didn't start. The revision before it, if any, keeps serving | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `5` | A check failed, so the service must not be relied on. It is closed to the internet if the check found a way in for a stranger, as Writes says, and otherwise left as it was. From reading Auth0 back: a setting differs from Writes, a grant on the API isn't the setup's, the owner's app or the admin UI's app has a multi-resource policy, an app the setup made is enabled on a connection besides those Writes gives it, one has a return address, web origin or grant type beyond Writes, which also closes the service, the admin UI is off and its app, its grant or what the stub was told of them is still there, Google sign-in or another connection is open to an app that Exit code `3` would refuse, an app in the tenant registered itself, a named client isn't as its record and Writes have it, unless it must be accepted and has no access, or a client has access it should have lost, or one without an accepted description lost what access it had left and can't be taken on, an Action, Rule or Hook is neither the setup's nor in `auth0.known-items`, a stub Action isn't exactly as installed, or any of these can't be read. From the database: the login owns something, is in a role, has an attribute, a setting of its own or a right beyond Writes, any right through `PUBLIC` that Writes doesn't name included, or there is a `SECURITY DEFINER` function that no extension owns. From Google Cloud: the service's account has a role or access that Reads says it can't have, the service runs as another account, the image repository's access list has a member, or the login's address isn't the direct one. Or a part of the check from outside, the sign-in check or the client check failed or couldn't run, the owner's agreement to a client couldn't be deleted for that check, registering a client's new description failed after its access was removed, or the setting turned on for a preview couldn't be turned off again, and then stderr names it | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `6` | Every check passed, but the custom domain doesn't answer yet, 15 minutes after its DNS records were printed. Google may take a day to give it a certificate. Nothing is wrong: the owner runs `apply` again once the records are in place | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
| `1` | Anything else, such as a vendor's API failing part way | @spec(framework-runtime:requirements.deploy.one-run-from-code) |
