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

Whoever installs it sees to eight things the stub can't check:

- The service's own schema declares the roles `CHAT` and `SCRIPT`.
  The service drops a role it doesn't declare.
- `CLAIM_NAMESPACE` is the very string the service's token check has
  as its `namespace`.
- `SERVICE_AUDIENCE` is the very string the service's token check has
  as its `audience`, and the API's identifier in Auth0. With any
  other value every token of the service is left unchanged, and
  nothing is denied to show it.
- `SERVICE_ROLES` names every role the service's own schema
  declares, `CHAT` and `SCRIPT` included, and is set again when the
  schema's roles change. The stub doesn't check that any role is in
  it, not even `CHAT` or `SCRIPT`: the owner goes without a missing
  one on the admin page, and nothing is denied.
- The app `ADMIN_UI_CLIENT_ID` names is an app of its own, used by
  the service's admin page and nothing else. It is not the owner's
  app, which other clients sign in through, and not the script's.
  Its only allowed callback addresses are that page's own, each
  written out in full with no wildcard. Its allowed web origins and
  its allowed origins for CORS are empty, or hold that page's origin
  and nothing else, because Auth0 hands a silent sign-in's code to a
  page on any origin in the first list. Its only grant type is
  authorization code with PKCE. It has no refresh token grant: the
  stub gives a refresh through it `CHAT` alone, so the page signs in
  again to renew its token. A client ID is public, so any looser app
  would let a sign-in elsewhere get every role, and the owner's app
  under this name would give every role to every sign-in of the
  owner's.
- Nothing else that runs while Auth0 issues a token, whether an
  Action, a Rule or a Hook, writes a claim whose name starts with
  `CLAIM_NAMESPACE` into this service's tokens. The stub doesn't look
  for such claims or remove them, so one that did could put a
  stranger in the household.
- The owner's app has no multi-resource refresh token policy, so
  its refresh token serves this one API. The admin page's app has
  no such policy either, and no refresh token grant. Before the
  stub is relied on, and again when either app,
  `ADMIN_UI_CLIENT_ID`, `SERVICE_ROLES` or the stub's code changes,
  the real tenant is checked. Through the owner's app, the service's
  own token check is used: the owner's sign-in and a refresh of that
  token each carry `CHAT` alone, while the stub is told the admin
  page's app. Through the admin page's app, whose token never leaves
  the page, a login that isn't the owner's is refused on the page
  and the owner is let in. No refresh through that app is checked,
  because it has no refresh grant and the stub would give one `CHAT`
  alone. A login that isn't the owner's gets no claim through either
  app.
- No identity is linked to the owner's Auth0 user, not even one the
  owner controls, and nothing on the tenant links accounts
  automatically. The stub denies the owner's login while the user
  has more than one identity. It sees a link only at a login made
  after it, and can't tell which identity signed in.

## Arguments and options

The file that is installed and the two functions it exports. Auth0
calls only the one for the Action's own trigger.

| Name | Required | Default | Meaning | Serves |
| --- | --- | --- | --- | --- |
| `membership-stub.cjs` | yes | none | The whole of the installed code, at the package root. CommonJS JavaScript with no `require` or `import`, under Auth0's limit of 100 kB. It holds no ID, login, address or secret value. Its only exports are the two handlers | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `onExecutePostLogin(event, api)` | yes | none | The `post-login` handler. It knows one login, the owner's, and gives it every role in `SERVICE_ROLES` when it comes through the admin page's app by an authorization code sign-in, and the role `CHAT` in every other case, a refresh through that app included. It denies the owner's login while the Auth0 user has a linked identity | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `onExecuteCredentialsExchange(event, api)` | yes | none | The `credentials-exchange` handler. It knows one credential, the service's script's, and gives it the role `SCRIPT` | @spec(framework-runtime:requirements.memberships.fixed-household) |

## Environment

Auth0 Action secrets, read as `event.secrets.<NAME>`. A secret is set
when it is a non-empty string. Values are used as given: nothing is
trimmed or changed in case. An ID in wire form is a `WireId` of
jwt-tenant-auth's contract: 26 characters from `0-9` and `a-z`
without `i`, `l`, `o` and `u`, the first of them `0` to `7`.

Each handler needs the three secrets marked "both" and its own two
required ones. Post Login also takes two that go together: with both
set, the admin page's sign-in gets every role, and with neither set,
as for a service without an admin page, no sign-in does. A handler
ignores the other's secrets, so both Actions may be given all nine.
Exit codes says what a secret that is not set, or an ID that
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
| `ADMIN_UI_CLIENT_ID` | with `SERVICE_ROLES` | Post Login. The Auth0 client ID of the app the service's admin page signs in through. An app of its own: never the owner's app or the script's | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `SERVICE_ROLES` | with `ADMIN_UI_CLIENT_ID` | Post Login. The names of every role the service declares, with one space between them and none before or after, such as `CHAT SCRIPT`. A name is a GraphQL name: the ASCII letters `A-Z` and `a-z`, digits and `_`, not starting with a digit. A name given twice is not in this form. Auth0 allows a secret 4096 characters, which the stub doesn't check | @spec(framework-runtime:requirements.memberships.fixed-household) |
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
  only when this equals `OWNER_AUTH0_USER_ID`. Besides the one
  below, no other field of the user is read: not the email address,
  whether it is verified, the name, the metadata or the connection.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `event.user.identities`: Post Login only, and only once the login
  is the owner's. The user has no linked identity only when this is
  an array of exactly one element. Only the elements are counted:
  nothing inside one is read. When it is absent, not an array,
  empty or longer, the login is denied. It never makes anyone the
  owner. Auth0's documentation doesn't say that the field is always
  present.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `event.client.client_id`: both handlers. In Credentials Exchange,
  the credential is the script's only when this equals
  `SCRIPT_CLIENT_ID`. In Post Login, the owner's login comes through
  the admin page's app only when this equals `ADMIN_UI_CLIENT_ID`
  and the protocol below is the one allowed. It never makes anyone
  the owner, and when it is absent the owner gets `CHAT` alone.
  Whoever asks for a token names the client ID, so it counts for
  nothing by itself. It decides the roles only because the
  installer's rules under Usage fix where that app's code and token
  can go, which the requester can't change. jwt-tenant-auth's rule
  that nothing a client can set decides a claim holds only while
  those rules do. Auth0's documentation doesn't say that the field
  is always present.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `event.transaction.protocol`: Post Login only, and only to decide
  between every role and `CHAT`. The login comes through the admin
  page's app only when this is `oidc-basic-profile`, Auth0's name
  for an authorization code sign-in. With any other value, or none,
  the owner gets `CHAT` alone. That covers `oauth2-refresh-token`,
  so a refresh through the admin page's app gets `CHAT` alone.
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
  key `HOUSEHOLD_ID`. Its value is an array of role names:
  `["SCRIPT"]` from Credentials Exchange. From Post Login, the names
  in `SERVICE_ROLES`, in its order and nothing added, when the login
  comes through the admin page's app, and `["CHAT"]` otherwise. `CHAT`
  and `SCRIPT` are fixed in the file.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `<ns>default_tenant`: a string, `HOUSEHOLD_ID`.
  @spec(framework-runtime:requirements.memberships.fixed-household)
- `api.access.deny`: refuses the login or token request, in the cases
  Exit codes gives. Post Login calls `deny(reason)`, Credentials
  Exchange `deny('server_error', reason)`. The reason is a sentence
  that names every secret at fault, says that the user has a linked
  identity, or says that the claims are over 4096 bytes. Auth0 may
  show it to whoever is logging in, so it never holds a secret's
  value or anything from the event. Its wording may change.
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
| `denied: secrets` | One of the handler's other four secrets is not set, or its `HOUSEHOLD_ID` or internal user ID is not in wire form. In Post Login, also when only one of `ADMIN_UI_CLIENT_ID` and `SERVICE_ROLES` is set, and the one not set is then at fault, or when `SERVICE_ROLES` is not in the form Environment gives. Resolves after `api.access.deny`, with no claim set, whoever is logging in | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `unchanged: not known` | The login is not the owner's, or the credential is not the script's. Resolves with nothing set and nothing denied | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `denied: linked identity` | Post Login only. The login is the owner's, and `event.user.identities` is not an array of exactly one element. Resolves after `api.access.deny`, with no claim set | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `denied: size` | The three claims together would be over 4096 bytes. Resolves after `api.access.deny`, with no claim set and nothing shortened | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `claims set` | Every other case. Resolves with the three claims set | @spec(framework-runtime:requirements.memberships.fixed-household) |
| `rejects` | No case is deliberate. The stub throws no error of its own, and a missing event field or secret never makes it throw. It catches no error, so one thrown by Auth0's `api` reaches Auth0 unchanged, and Auth0 is relied on to refuse that login or token request. Auth0 may return an error's text to the application, so the stub never puts a secret's value or anything from the event into an error | @spec(partly: "framework-runtime:requirements.memberships.fixed-household") |
