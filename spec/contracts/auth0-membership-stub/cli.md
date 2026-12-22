<!-- format: https://github.com/clarabstract/spec-component/blob/v0.3/references/script.md -->
# auth0-membership-stub

An Auth0 Action that puts one fixed household membership into the
access tokens of the one service it is installed for. Every other
service's tokens pass through it unchanged.

## Usage

It is not run from a command line. Auth0 runs it while it issues a
token. It is installed as two Actions on the `node22` runtime, both
holding the same file, unchanged and with no dependencies:

    trigger post-login, v3             bound into the Login flow
    trigger credentials-exchange, v2   bound into Machine to Machine

Auth0 runs Post Login for a login and again each time a refresh token
is exchanged. The handler runs the same code both times. That a
refreshed token gets the same claims is an assumption: it holds only
if `event.resource_server.identifier` then names the API the new
token is for, which Auth0's documentation doesn't say. If the field
is absent, the refreshed token is left unchanged and the service
refuses it. If it named another API than the token's, the claims
could go into another service's token, and the stub couldn't tell.

Whoever installs it sees to six things the stub can't check:

- The service's own schema declares the roles `CHAT` and `SCRIPT`.
  The service drops a role it doesn't declare.
- `CLAIM_NAMESPACE` is the very string the service's token check has
  as its `namespace`.
- `SERVICE_AUDIENCE` is the very string the service's token check has
  as its `audience`, and the API's identifier in Auth0. With any
  other value every token of the service is left unchanged, and
  nothing is denied to show it.
- Nothing else that runs while Auth0 issues a token, whether an
  Action, a Rule or a Hook, writes a claim whose name starts with
  `CLAIM_NAMESPACE` into this service's tokens. The stub doesn't look
  for such claims or remove them, so one that did could put a
  stranger in the household.
- The owner's app has no multi-resource refresh token policy, so its
  refresh token serves this one API. A refreshed token is checked on
  the real tenant before the stub is relied on.
- No identity is linked to the owner's Auth0 user unless the owner
  controls it, and nothing on the tenant links accounts
  automatically. A login through a linked identity counts as the
  owner's.

## Arguments and options

The file that is installed and the two functions it exports. Auth0
calls only the one for the Action's own trigger.

| Name | Required | Default | Meaning | Serves |
| --- | --- | --- | --- | --- |
| `membership-stub.cjs` | yes | none | The whole of the installed code, at the package root. CommonJS JavaScript with no `require` or `import`, under Auth0's limit of 100 kB. It holds no ID, login, address or secret value. Its only exports are the two handlers | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `onExecutePostLogin(event, api)` | yes | none | The `post-login` handler. It knows one login, the owner's, and gives it the role `CHAT` | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `onExecuteCredentialsExchange(event, api)` | yes | none | The `credentials-exchange` handler. It knows one credential, the service's script's, and gives it the role `SCRIPT` | @spec(framework-runtime:requirements.memberships.fixed-household) |

## Environment

Auth0 Action secrets, read as `event.secrets.<NAME>`. A secret is set
when it is a non-empty string. Values are used as given: nothing is
trimmed or changed in case. An ID in wire form is a `WireId` of
jwt-tenant-auth's contract: 26 characters from `0-9` and `a-z`
without `i`, `l`, `o` and `u`, the first of them `0` to `7`.

Each handler needs the three secrets marked "both" and its own two.
It ignores the other handler's, so both Actions may be given all
seven. Exit codes says what a secret that is not set, or an ID that
is not in wire form, leads to. A `CLAIM_NAMESPACE` in another form
than the one given here is not noticed: the handler ends as it would
with a good one, and the service finds no user in the token.

| Variable | Required | Meaning | Serves |
| --- | --- | --- | --- |
| `CLAIM_NAMESPACE` | yes | Both. What the three claim names start with, each suffix following it directly. As jwt-tenant-auth's `Auth0ClaimsMapping` has it: an absolute http or https URL in normalised form, ending in `/`, with no query or fragment, whose host isn't `auth0.com`, `webtask.io`, `webtask.run` or a subdomain of one. The stub checks only that it is set | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `SERVICE_AUDIENCE` | yes | Both. The API identifier of the one service the stub is installed for | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `HOUSEHOLD_ID` | yes | Both. The fixed household's tenant ID, in wire form | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `OWNER_AUTH0_USER_ID` | yes | Post Login. Auth0's own `user_id` of the owner's login, such as `auth0\|...` | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `OWNER_USER_ID` | yes | Post Login. The internal user ID the owner's login gets, in wire form | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `SCRIPT_CLIENT_ID` | yes | Credentials Exchange. The Auth0 client ID of the service's script credential | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `SCRIPT_USER_ID` | yes | Credentials Exchange. The internal user ID the script credential gets, in wire form | @spec(framework-runtime:requirements.memberships.fixed-household) |

## Reads

Only these fields of the event Auth0 passes, besides the secrets.
Each comparison is exact string equality. A field that is absent
matches nothing.

- `event.resource_server.identifier`: both handlers. The token is for
  the service only when this equals `SERVICE_AUDIENCE`.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `event.user.user_id`: Post Login only. The login is the owner's
  only when this equals `OWNER_AUTH0_USER_ID`. No other field of the
  user is read: not the email address, whether it is verified, the
  name, the metadata or the connection.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `event.client.client_id`: Credentials Exchange only. The credential
  is the script's only when this equals `SCRIPT_CLIENT_ID`. Post
  Login does not read the client.
  @spec(framework-runtime:requirements.memberships.fixed-household)

## Writes

Custom claims on the access token, each set through
`api.accessToken.setCustomClaim(name, value)`, all three or none.
Their names and shapes are those of `AUTH0_CLAIM_SUFFIXES` and
`Auth0CallerClaims` in jwt-tenant-auth's contract. Below, `<ns>` is
the value of `CLAIM_NAMESPACE`.

- `<ns>user_id`: a string. `OWNER_USER_ID` from Post Login,
  `SCRIPT_USER_ID` from Credentials Exchange.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `<ns>tenants`: an object, not a string holding one, with the one
  key `HOUSEHOLD_ID`. Its value is an array of one role name:
  `["CHAT"]` from Post Login, `["SCRIPT"]` from Credentials Exchange.
  The role names are fixed in the file.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `<ns>default_tenant`: a string, `HOUSEHOLD_ID`.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `api.access.deny`: refuses the login or token request, in the cases
  Exit codes gives. Post Login calls `deny(reason)`, Credentials
  Exchange `deny('server_error', reason)`. The reason is a sentence
  that names every secret at fault, or says that the claims are over
  4096 bytes. Auth0 may show it to whoever is logging in, so it never
  holds a secret's value or anything from the event. Its wording may
  change.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `nothing else`: no claim on the ID token, no scope added or
  removed, no change to the user's profile or metadata, no network
  call and no log output. A token the stub leaves unchanged has no
  user ID and no household as long as nothing else writes them,
  which is the installer's part, under Usage.
  @spec(partly: "framework-runtime:requirements.memberships.fixed-household")

## Exit codes

A handler has no exit code. The first of these that applies is how it
ends. The claims' size is the length in UTF-8 of one JSON object
holding the three claims and nothing else, with no spaces between its
parts.

| Code | Meaning | Serves |
| --- | --- | --- |
| `unchanged: another service` | `SERVICE_AUDIENCE` is not set, or the token is not for that service. Resolves with nothing set and nothing denied | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `denied: secrets` | One of the handler's other four secrets is not set, or its `HOUSEHOLD_ID` or internal user ID is not in wire form. Resolves after `api.access.deny`, with no claim set, whoever is logging in | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `unchanged: not known` | The login is not the owner's, or the credential is not the script's. Resolves with nothing set and nothing denied | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `denied: size` | The three claims together would be over 4096 bytes. Resolves after `api.access.deny`, with no claim set and nothing shortened | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `claims set` | Every other case. Resolves with the three claims set | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `rejects` | No case is deliberate. The stub throws no error of its own, and a missing event field or secret never makes it throw. It catches no error, so one thrown by Auth0's `api` reaches Auth0 unchanged, and Auth0 is relied on to refuse that login or token request. Auth0 may return an error's text to the application, so the stub never puts a secret's value or anything from the event into an error | @spec(partly: "framework-runtime:requirements.memberships.fixed-household") |
