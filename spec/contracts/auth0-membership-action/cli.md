<!-- format: https://github.com/clarabstract/spec-component/blob/v0.3/references/script.md -->
# auth0-membership-action

An Auth0 Action that asks the membership service who signed in, which
tenancy groups they are in and which roles they have, and puts that
into the access tokens of every service in its settings. It also lets
the owner into the membership service itself, without asking it. Where
a person has to do something first, it shows one form: to verify their
address, to type a code, or both. It is installed once per Auth0
tenant. Tokens for anything not in its settings pass through it
unchanged.

## Usage

It is not run from a command line. Auth0 runs it while it issues a
token. It is installed as one Action on the `node22` runtime, with no
dependencies:

    trigger post-login, v3             bound into the Login flow

Auth0 runs it for a login and again each time a sign-in is renewed, so
a change in the membership service reaches a token at its next
renewal. When the first handler shows the form, Auth0 pauses the login
and runs the same Action's continue handler once the form is sent.

A sign-in goes one of two ways, by the API its token is for, and
nothing of one way is used in the other:

- **The membership service.** Only the owner gets in, by the Action's
  settings and Auth0's event alone. Nothing is asked over the network
  and no form is shown. So the owner gets in while the membership
  service can't answer.
- **Any other service in the settings.** The Action asks the
  membership service. While that can't answer, nobody gets in, the
  owner included.

The Action calls the membership service with tokens it signs itself.
It has no app at Auth0 and asks Auth0 for no token.

What is installed is the package's file with its settings block filled
in. Everything outside the block is unchanged. In the package the
block is these four lines, once in the file:

    // settings: start
    const MEMBERSHIP_AUDIENCE = "";
    const SETTINGS = "";
    // settings: end

Each value is replaced by a JavaScript string on the same line, as
`JSON.stringify` writes it. `SETTINGS` holds JSON text, so its value
is that text put through `JSON.stringify` once more. Environment says
what is in both. As the package has it, the Action does nothing to any
token.

The form is installed once too, with its two flows. Auth0 lets an
Action show one form in a login, so this one holds every screen, and
the Action says which one it starts at:

    start      who sees it                    screens
    verify     a new sign-in whose provider   choice, message code,
               doesn't vouch for its address  have a code, code
    password   a new sign-in by email         message code, have a
               address and password           code, code
    code       a sign-in that needs a code    code
    offer      someone who gets in, with an   offer, message code
               address that isn't verified

- The choice screen says that the provider, by name, didn't confirm
  the address, and shows the address. The person has us send a message
  to it, or verifies it with the provider, signs out by the link and
  signs in again.
- The message code screen comes once the message is sent. It takes the
  code from the message, says when a typed one is wrong or too old,
  and can send a new one 3 times, a minute apart. It says that the
  message may take a few minutes and to look in the spam folder: Auth0
  tells the form that a message was taken for sending, not that it
  arrived. When Auth0 doesn't take the message, the screen says that
  it couldn't be sent. When the last message or the wrong tries are
  used up, it says so, and that signing in again brings new ones. In
  each case the link to sign out stays.
- Someone who came to the message code screen from `offer` can go on
  without a code at any moment, those cases included. From `verify` or
  `password`, the screens after it can't be reached without a good
  code.
- The code screen takes an invite code, or one that adds this way to
  sign in to an account the person has. The field is required, and at
  start `code` the Action's explanation stands above it.
- The have a code screen comes after a good message code at start
  `verify` or `password`. The person goes to the code screen, or goes
  on without a code. It says that whoever already has an account here
  can go on without one, and is told how that account signs in once
  they sign in again.
- The offer screen says that the address isn't confirmed, and can
  always be skipped. Someone who skips it sees it again each time they
  sign in on a page that can show it, at every service, until the
  address is verified. Nothing on it says that the address will be the
  person's, or that somebody has it: the membership service doesn't
  tell.
- The choice, message code, have a code and code screens have a link
  to sign out, for someone who wants to sign in another way, has just
  verified the address with the provider, or gave a wrong address. A
  refusal or a form left open doesn't end the browser's Auth0 session,
  so without it the next sign-in would silently use the same login
  again. The link opens in the same tab, and the text beside it says
  to go back to the app afterwards and sign in again.

**Without an email provider.** Auth0 sends a form's message only
through an email provider of the tenant's own. Until there is one,
`sendsMessages` in the settings is false. The form then only ever
starts at `code`. Someone new whose provider doesn't vouch for their
address is told to verify it there. Email-and-password sign-in stays
turned off at Auth0, because nobody new could get in with it.

Whoever installs it sees to these things the Action can't check:

- The settings are right. An `audience` is the one the service's token
  check has, and a `claimNamespace` the very string it has as its
  `namespace`. `roles` names every role the service's schema declares.
- `tokenIssuer` is the `iss` of the tokens the tenant issues, and the
  issuer the membership service knows people by. When people sign in
  through a custom domain, it is that domain. Changing it later makes
  everyone a stranger.
- `owner.auth0UserId` is `google-oauth2|` and the number Google gives
  the owner's account. The tenant has one Google connection, with
  Auth0's own name for it, `google-oauth2`.
- The app in `adminPagesClientId` signs people in to the services'
  admin pages and nothing else. Its callback addresses are those
  pages', written out in full.
- A service's API can only be reached by apps that were given access
  to it, and the membership service's by the admin pages' app alone.
  An app's access has the admin scope only if the app is one of the
  two that every service shares.
- `MEMBERSHIP_SIGNING_KEY` is made for this Action on this one tenant
  and signs nothing else. Its private half is kept nowhere but in the
  Action's secret: whatever makes it doesn't write it to a file, a log
  or its own records.
- The membership service, and no other service, trusts the key's
  public half, as a jwt-tenant-auth `FixedCallerIssuer` whose `issuer`
  is `https://auth0-membership-action.invalid/`. Its `caller` is
  always the same one: a user ID made for the Action alone, which is
  nobody's and not `owner.userId`; the household of `owner.tenantId`;
  the role `SCRIPT` and no other; and the membership service's write
  scope, which the Action's calls need, and its admin scope, without
  which `SCRIPT` wouldn't count. Until it does, it refuses this Action
  and every sign-in to another service says to try again.
- There is one key at a time. To replace it, the membership service is
  given the new public key in place of the old one, then the Action
  gets the new private key. In between, sign-ins to the other services
  say to try again.
- When a private key may have leaked, it is replaced at once. The old
  one is worth nothing only when no running copy of the membership
  service still has its public half. Whoever had it could have let an
  account of their own in by any invite by address that was waiting,
  as an admin if the invite said so, or by a code they knew, marked
  addresses as verified for a sign-in of theirs, renamed a service and
  looked people up. So the owner then checks the services' names, and
  the people, ways to sign in and verified addresses added since it
  may have leaked, and removes what they don't know.
- Nothing else that runs while Auth0 issues a token writes a claim
  whose name starts with a `claimNamespace`, or adds a scope to a
  token. A service that an earlier stub still serves isn't in the
  settings until the stub is gone.
- No app has a multi-resource refresh token policy, and nothing on the
  tenant links accounts automatically.
- The only ways to sign in that are turned on are Google, Discord and
  Auth0's own email-and-password accounts. For the first two the
  Action takes Auth0's word on whether the provider vouches for the
  address, and Auth0 repeats the provider's. A false one lets nobody
  in as someone else, but it tells which provider the real owner signs
  in with, or keeps the address from them. So the Discord connection
  is a custom one named `discord`, takes `email_verified` from
  Discord's own `verified` field, never sets it to true by itself, and
  asks for the `email` scope. Both connections sync the user's profile
  at each login. Otherwise the address, and whether it is verified,
  may be those of the first sign-in. Another provider is turned on
  only once the same things have been checked for it.
- Auth0's brute-force protection and suspicious IP throttling are on,
  for sign-ups too. Where the plan has bot detection, it asks for a
  CAPTCHA on password sign-in, sign-up and reset.

Before email-and-password sign-in is turned on, they also see to
these:

- The tenant's email provider works, `sendsMessages` is true, and the
  provider has a sending limit or an alert.
- Auth0's own mail that asks someone who signs up to verify their
  address is turned off. If it is sent anyway, the Action ignores its
  result.
- Auth0's mail to reset a password is on and goes through the same
  provider. It is Auth0's own mail and page, and the Action has no
  part in either. Resetting a password never counts as verifying the
  address: at the next sign-in the person still gets our message, if
  they haven't typed a code from one before.
- Password rules and protection against guessing passwords are Auth0's
  settings.
- If Auth0 has a free limit on how many messages one address gets, it
  is on. Its documentation gives none. Without one, somebody can have
  us mail a stranger 4 times at each sign-in, over and over, slowed
  only by the settings above.
- The code lifetime for email and for phone messages in Auth0's
  multi-factor settings stays at 5 minutes or less. Auth0 support says
  that it changes how long the form's code works too.

Before anything relies on the part named, this is tried on the real
tenant. If one fails, this contract has to change first.

- The form on an admin page: the event the continue handler gets still
  has the protocol, return address, answer mode and scopes that the
  first handler saw. If one is missing, everyone who was shown the
  form there is refused.
- Refusals: after one, the sign-out address is opened as it is, and by
  the form's link. The next sign-in must then ask how to sign in. A
  Discord account that was refused because its address wasn't
  verified, and has verified it since, must then come in as verified.
- `sendsMessages`: a form sends its message on the tenant's Auth0
  plan, through its email provider. Auth0's price list has "Email
  Workflow" as not available on the free plan, and doesn't say whether
  that covers a form's message.
- `logoAddress`: a message sent with one shows the picture, and one
  sent without it has no empty or broken picture in its place. A
  browser that sends the form's requests again with an added
  `logo_address` gets no picture of its choosing into the message.
- `sendsMessages`, and again when the form changes: with an address
  nobody verified, the form's requests are sent again with an added
  `vars`, an added `verified_address` field, a jump past the message
  code screen, and an earlier request repeated. None of them may end
  with the address verified. Auth0 documents that `vars` stay on its
  side, but not that a browser can't get past a screen.
- Email-and-password sign-in: someone signs up with another person's
  address and is refused; the address's holder resets the password,
  verifies the address and gets in; the first browser must then not
  get in without the new password, neither by a new sign-in, silent or
  not, nor by going on with a form it had left open since before the
  reset, nor by renewing.

## Arguments and options

The files that are installed, and the functions the Action exports.

| Name | Required | Default | Meaning | Serves |
| --- | --- | --- | --- | --- |
| `membership-action.cjs` | yes | none | The whole of the installed code, at the package root, with the settings block that Usage shows. CommonJS JavaScript with no `require` or `import`, which signs with the runtime's own `crypto.subtle`. With the block filled in it has to stay under Auth0's limit of 100 kB for an Action's code. As the package has it, it holds no ID, address or secret value. Its only exports are the two handlers | @spec(framework-runtime:requirements.memberships.current-groups-in-token) @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) |
| `sign-in-form.json` | yes | none | The form and its two flows, at the package root, as JSON: `{ form, flows }`. `flows` is an object with two keys, `#FLOW-1#`, which sends a message, and `#FLOW-2#`, which checks a code, each a body for the Management API's create-flow call. `form` is a body for its create-form call, once every string `#FLOW-1#` or `#FLOW-2#` in it is replaced by the ID Auth0 gave that flow. The form uses no stored credential and calls nothing outside Auth0. Its screens are those Usage gives. Every field people type in is masked in Auth0's logs. The wording may change | @spec(framework-runtime:requirements.memberships.invited-people-only) @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in) |
| `onExecutePostLogin(event, api)` | yes | none | The handler for a login or a renewal. For the membership service it lets in the owner or refuses, and calls nothing. For another service in the settings it calls `resolveSignIn`, and after a good answer at a login `makeServiceKnown`, and ends as Exit codes says | @spec(framework-runtime:requirements.memberships.current-groups-in-token) @spec(framework-runtime:requirements.memberships.one-sign-in) @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) |
| `onContinuePostLogin(event, api)` | yes | none | The handler for a login the form paused. For the membership service, which never has a form, it always refuses. It repeats every check on the event. Of what the first handler found it uses only `vars.start`. Unless that is `code` or `offer`, a form that didn't verify the address ends the login as `denied: verified address needed`, with no call to the membership service, even if the person could get in by now: somebody else may have taken the password over while the form was open. Otherwise, in this order, it calls `recordVerifiedAddress` if the form verified the address, `resolveSignIn`, and `useSignInCode` if the answer is `InviteNeeded` and a code was typed. It never shows a form | @spec(framework-runtime:requirements.memberships.invited-people-only) @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in) |

## Environment

The Action has one secret, read as `event.secrets.<NAME>`, and the two
values of its settings block. Values are used as given: nothing is
trimmed or changed in case. Everything but the secret can be read by
anyone who can read the Action's code at Auth0.

An ID in wire form is a `WireId` of jwt-tenant-auth's contract. A web
address here starts with `https://`. A client ID is a non-empty
string.

| Variable | Required | Meaning | Serves |
| --- | --- | --- | --- |
| `MEMBERSHIP_SIGNING_KEY` | yes | The Action's one secret: the private key it signs its own tokens with. A P-256 key as a JSON Web Key, written as JSON, with `kty` `EC`, `crv` `P-256`, and `x`, `y` and `d` as non-empty strings. Any other field in it is ignored. A key the runtime can't load is not in this form. It is loaded so that it can't be read out again, and neither it nor the text of an error from reading or loading it is ever logged, thrown or put in a reason. It is never read for a sign-in to the membership service | @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) @spec(framework-runtime:requirements.memberships.current-groups-in-token) |
| `MEMBERSHIP_AUDIENCE` | yes | In the settings block. The membership service's API identifier, and the `aud` of the tokens the Action signs. It stands outside `SETTINGS` so that sign-ins to the membership service are refused, and not let through unchanged, even when `SETTINGS` can't be read. Empty, it is no API's, and every sign-in to a listed service ends as `denied: settings` | @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) |
| `SETTINGS` | yes | In the settings block. JSON text: an object with `membershipService`, an object, and `services`, a list, in the form given below | @spec(framework-runtime:requirements.memberships.current-groups-in-token) @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) |

`SETTINGS` looks like this. The IDs and addresses are made up:

    {
      "membershipService": {
        "claimNamespace": "https://members.example.test/",
        "roles": ["CHAT", "SCRIPT", "OWNER"],
        "adminPagesClientId": "fake-admin-pages-client",
        "adminPageAddress": "https://members.example.test/admin/",
        "owner": {
          "auth0UserId": "google-oauth2|1000",
          "userId": "01jdq8m2k4t9v6x3c5b7n0p2r6",
          "tenantId": "01jdq8m2k4t9v6x3c5b7n0p2r5"
        },
        "tokenIssuer": "https://sign-in.example.test/",
        "address": "https://members.example.test",
        "signInFormId": "ap_fake",
        "sendsMessages": false,
        "logoAddress": "https://pictures.example.test/logo.png"
      },
      "services": [
        {
          "name": "Example service",
          "audience": "https://service.example.test/mcp",
          "claimNamespace": "https://service.example.test/",
          "roles": ["CHAT", "SCRIPT", "EDITOR"],
          "adminScope": "example:admin",
          "adminPagesClientId": "fake-admin-pages-client",
          "adminPageAddress": "https://service.example.test/admin/",
          "scriptsAddress": "http://127.0.0.1:43110/signed-in"
        }
      ]
    }

In `membershipService`, the first five are for the owner's way in.
`address`, `signInFormId` and `sendsMessages` are for asking the
membership service about sign-ins to other services. `tokenIssuer` is
for both, and `logoAddress`, which may be left out, is for the message
alone. A fault in a field only one of the two ways uses changes
nothing for the other.

- `membershipService claimNamespace`: what the membership service's
  own claim names start with. Same form as a service's.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `membershipService roles`: every role the membership service
  declares, all of which the owner gets. Same form as a service's.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `membershipService adminPagesClientId`: the client ID of the app
  that every admin page signs in through.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `membershipService adminPageAddress`: the membership service's own
  admin page, a web address, exactly as a sign-in there gives it to
  return to.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `membershipService owner`: `auth0UserId`, the owner's user ID at
  Auth0, which starts with `google-oauth2|` and has something after
  it; and `userId` and `tenantId`, both in wire form, the internal
  user ID and the one reserved household the owner's token gets.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `membershipService tokenIssuer`: the tenant's issuer, a web address
  with no path, ending in `/`. Sent as `issuer`.
  `<tokenIssuer>v2/logout`, with nothing added to it, is the sign-out
  address people are given.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
- `membershipService address`: where the Action's calls go, a web
  address with no path, with or without the `/` at the end.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `membershipService signInFormId`: the Auth0 ID of the form: letters,
  digits, `_` and `-`.
  @spec(framework-runtime:requirements.memberships.invited-people-only)
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `membershipService sendsMessages`: true or false: whether the form
  may offer to send a message, which needs an email provider at Auth0.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `membershipService logoAddress`: the picture at the top of the
  form's message, for every service. A web address of 1 to 500
  characters that starts with `https://`, of printable ASCII
  characters only, with no white space, quotation mark, apostrophe,
  backtick, `<`, `>`, `\`, `{` or `}`, where anyone can load a PNG or
  JPEG. Left out when there is none. One not in this form counts as
  left out, and the log says so. It is never at fault, so a wrong
  picture stops nobody signing in.
- `services name`: what people call the service. Sent to the
  membership service, and shown in the form and its message. 1 to 64
  characters with no control character or line break, and no white
  space at either end. The membership service refuses a few more, such
  as invisible characters. The service then isn't made known, and the
  log says so.
  @spec(framework-runtime:requirements.memberships.invited-people-only)
- `services audience`: the service's API identifier, 1 to 500
  characters with no white space. No two entries have the same one. An
  entry with `MEMBERSHIP_AUDIENCE` is never used.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `services claimNamespace`: what the service's claim names start
  with. A web address that is also a `namespace` as jwt-tenant-auth's
  `Auth0ClaimsMapping` allows: in its normalised form, with no query
  or fragment, ending in `/`, and not on a host that Auth0 keeps for
  itself.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `services roles`: every role the service declares, at most 64, none
  listed twice and `CHAT` among them. Each is 1 to 64 ASCII letters,
  digits or `_`, the first a letter.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `services adminScope`: the name of the scope that a sign-in asks for
  to do admin work, a non-empty string with no white space.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `services adminPagesClientId`: the client ID of the app that every
  admin page signs in through. A service with no admin page has it
  too, so that nobody signs in to it through that app.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `services adminPageAddress`: the service's own admin page, a web
  address, exactly as a sign-in there gives it to return to. Left out
  when it has none.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `services scriptsAddress`: the one address scripts return to on the
  person's own computer. It starts with `http://127.0.0.1:`.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)

A field is at fault when it is missing, unless it may be left out, or
not in this form. A field not named here is ignored, so whoever
installs the Action can keep a note of their own in an entry. When two
entries have the same audience, both are at fault. A fault counts for
its own service alone, and the other services go on working. An entry
that isn't an object, or whose `audience` can't be read, belongs to no
service that can be told, so its service's tokens are left unchanged.

## Reads

Of the event, only these fields besides the secret. Each comparison is
exact, and a field that is absent equals nothing. Every value comes
from the event and never from something typed in the form.

- `event.resource_server.identifier`: the API the token is for. It is
  the membership service's when it equals `MEMBERSHIP_AUDIENCE`, and
  otherwise the listed service's whose `audience` it equals. When it
  is absent the token is left unchanged, and the service refuses it.
  Everything below about "the service" is about that entry of
  `services` and no other, claims included.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `event.user.user_id`: for the membership service, compared with
  `owner.auth0UserId`. For any other, sent as `subject`, and the login
  is refused when it isn't a non-empty string. One that starts with
  `auth0|` is an email address and a password.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `provider names`: what the form and the reasons call a provider. The
  one this sign-in came through is told by `event.user.user_id`. The
  one an existing account signs in with is told by
  `existingAccountProvider`, and only the form names it, never a
  reason: `google-oauth2` is Google, `oauth2|discord` is Discord and
  `auth0` is an email address and a password. In the user ID it is
  what comes before the `|` that the provider's own ID follows. Any
  other is "another provider".
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `event.user.identities`: the sign-in is refused, to any service in
  the settings, unless this is an array of exactly one element. A
  second one means that Auth0 linked two logins, and either could be
  the one that signed in. A person's ways to sign in are joined in the
  membership service and never in Auth0.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `event.connection.name`: for the membership service only, where it
  has to be `google-oauth2`.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `event.user.email`: sent as `address`, whether or not it is
  verified, and left out when it isn't a non-empty string. It is the
  only address a message ever goes to. Never read for the membership
  service.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
  @spec(framework-runtime:requirements.memberships.invited-people-only)
- `event.user.email_verified`: `providerVouches` is sent as true only
  when this is `true`, there is an address, and the sign-in isn't an
  email address and a password. For one of those, only our message
  counts.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `event.client.client_id`: which app the sign-in came through, used
  for one thing: whether it is the admin pages' app. No app's name or
  other mark decides anything.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `event.transaction.protocol`: `oauth2-refresh-token` is a renewal,
  and anything else is a login. `oidc-basic-profile` is a login in a
  browser by authorization code.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `return rule`: a login through the admin pages' app is refused
  unless its protocol is `oidc-basic-profile`,
  `event.transaction.redirect_uri` equals the service's own
  `adminPageAddress`, and `event.transaction.response_mode` isn't
  `web_message`. A renewal has no return address and gets no such
  rule: the person and their roles are worked out again, as at a
  login. For any other app there is no rule but the next one.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `admin scope rule`: a login to a service other than the membership
  service, through any app, that asks for its `adminScope` is refused
  unless its protocol is `oidc-basic-profile` and
  `event.transaction.redirect_uri` equals the service's
  `adminPageAddress` or its `scriptsAddress`. It asks for the scope
  when `event.transaction.requested_scopes` or
  `event.transaction.target_scopes` lists it. When neither is a list,
  the login is refused too. So is a login whose protocol isn't
  `oidc-basic-profile` and whose two lists together name no scope:
  Auth0 gives a password sign-in that asks for no scope every scope of
  the API. A renewal gets no such rule. The scopes listed are what was
  asked for, and Auth0 may drop some before it issues the token. So
  the Action only ever refuses by them, and never takes one as held.
  @spec(framework-runtime:requirements.deploy.only-intended-callers)
- `api.redirect.canRedirect()`: `onExecutePostLogin`. The form is
  shown only when it gives `true` and the protocol is
  `oidc-basic-profile`. Auth0 documents that it doesn't for a renewal
  or a request with `prompt=none`.
  @spec(framework-runtime:requirements.memberships.invited-people-only)
- `event.prompt`: the continue handler, and only when its `id` equals
  `signInFormId`. Otherwise nothing was typed or verified. The invite
  or account code is `fields.code`, with white space around it taken
  off; empty counts as not typed. One over 200 characters is refused
  without being sent. `vars.start` is read as the continue handler's
  row says, and a missing or unknown one is neither `code` nor
  `offer`. The address was verified only when `sendsMessages` is true
  and `vars.verified_address` equals `event.user.email`. One step in
  the form sets it: the flow that checks the message code, only after
  Auth0 answers that the code is valid, and to the value of
  `vars.address`. That flow checks the code against
  `vars.message_reference`. The typed code is the only thing either
  flow takes from the browser. The Action never passes
  `verified_address` to the form, and no field in the form, hidden or
  not, has the name of one of the `vars`. Nothing in `fields`, which
  comes from the browser, ever counts as verifying.
  @spec(framework-runtime:requirements.memberships.invited-people-only)
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `contracts.membership-service.schema.Mutation.resolveSignIn`: a
  `POST` of one JSON-RPC 2.0 call to `/jsonrpc` at the membership
  service's `address`, with the arguments `audience` (the service's),
  `issuer`, `subject`, `address` when there is one, and
  `providerVouches`. The other operations are called the same way. All
  it says of a person is asked for again each time.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `membership-service answers`: a good one is HTTP 200 with the call's
  `id` and either a `result` or a declared error that is expected.
  From `resolveSignIn` and `useSignInCode`, the result has
  `addressUnverified`, true or false, and a `signIn` that has `userId`
  in wire form, a `role` of `ADMIN` or `MEMBER`, at least one tenancy
  group, each with `tenantId` in wire form and listed once and a
  `name` that is a string, and a `defaultTenantId` that is listed. Its
  `otherRoles` never makes an answer a bad one. A declared error is
  JSON-RPC error -32009 whose `data.errors` has exactly one entry,
  told by its `__typename`. The ones expected are
  `VerifiedAddressNeeded` from either, `InviteNeeded` from
  `resolveSignIn` and `CodeRefused` from `useSignInCode`.
  `InviteNeeded` may name an `existingAccountProvider`; absent counts
  as `null`. From `makeServiceKnown` and `recordVerifiedAddress` any
  `result` is good, and so are the errors `ServiceAlreadyKnown` from
  the first and `AddressAlreadyVerified` from the second, which mean
  that there was nothing to write. Anything else is an odd answer.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `membership-service authorization`: every call carries a token as
  `Authorization: Bearer <token>`, signed for that call alone with
  `MEMBERSHIP_SIGNING_KEY`. It is a JWT whose header has `alg` `ES256`
  and `typ` `JWT`. Its claims are `iss`, always
  `https://auth0-membership-action.invalid/`, `aud`, which is
  `MEMBERSHIP_AUDIENCE`, `iat`, the time now in whole seconds, and
  `exp`, 60 seconds later. It has no others, so it says nothing about
  the person signing in or what the Action may do. The issuer is a
  name in the form the token check wants, on a domain that can't
  exist, and nothing is ever fetched from it. The token goes only to
  the membership service's `address`. Until it expires, whoever got
  hold of it could make any call the Action can: it isn't tied to one
  request, and the membership service doesn't notice a second use. If
  the two clocks are too far apart, the membership service refuses the
  token, and the sign-in says to try again. No token is kept, logged
  or used twice, and a call that is refused isn't made again.
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)

One handler run spends at most 10 seconds on all its calls together,
within the 20 Auth0 gives a trigger. Nothing is kept from one run to
the next, in `api.cache` or anywhere else. No redirect is followed.

## Writes

Below, `<ns>` is the `claimNamespace` of the service the token is for.
The claims are set on the access token, through
`api.accessToken.setCustomClaim`, the first three always together.
They don't depend on the app the person signed in through or on the
scopes asked for.

- `<ns>user_id`: `userId` from the membership service, or for the
  membership service `owner.userId`.
  @spec(framework-runtime:requirements.memberships.one-sign-in)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `<ns>tenants`: an object from each group's tenant ID to the person's
  roles there, which are the same in every group. An `ADMIN` has every
  role in the service's `roles`, `SCRIPT` included. A `MEMBER` has
  `CHAT` and those of `roles` that `otherRoles` names, compared whole
  and exactly. Both are in the order of `roles`, and written as
  `roles` has them. Anything else in `otherRoles` is left out, such as
  a role no longer declared, a repeat or an entry that isn't a string,
  and one that is missing or not a list counts as empty. For the
  membership service it is `owner.tenantId` alone, with every role in
  its `roles`.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `<ns>default_tenant`: `defaultTenantId`, or for the membership
  service `owner.tenantId`.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
  @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service)
- `<ns>tenant_names`: an object from each group's tenant ID to its
  name, as the membership service gives it. For display only. Left out
  whole when the four claims together would be over 4096 bytes, and
  never set for the membership service, whose page then shows the ID.
  @spec(framework-runtime:requirements.memberships.named-groups)
- `api.prompt.render`: `render(signInFormId, { vars })`, once at most.
  `vars` stay on Auth0's side but for what a screen shows: `start`,
  one of the four in Usage; `service_name`; `address`, but at start
  `code`; `provider_name`; `sign_out_address`; `explanation`, at start
  `code`; `message_reference`, a new random value that ties a message
  code to this one sign-in; and `logo_address`, the `logoAddress` when
  there is one, for the message alone. The explanation is one of a few
  fixed texts. It says that this way of signing in can't use the
  service yet or, when there is an `existingAccountProvider`, that the
  person already has an account here, which provider it signs in with,
  to sign out by the link and sign in that way instead, and that only
  a code made for that account works.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
  @spec(framework-runtime:requirements.memberships.invited-people-only)
- `message`: one email, sent by the form when the person asks for it,
  and at start `password` at once. It goes to `address` alone, through
  the tenant's email provider. It holds a code of 6 digits that works
  for 5 minutes, only in the sign-in that asked for it, and for as
  many wrong tries as Auth0 allows, which is 10 and can't be changed.
  Each new message brings a new code and may bring new tries, so one
  sign-in sends 4 messages and allows 40 tries at most. It says that
  the code is to confirm the address for a sign-in to the service, by
  name, to type it only on the page that asked for it, and to ignore
  the message if that wasn't them. It holds no link. With a
  `logoAddress` it opens with that picture, 64 pixels wide, marked as
  decoration so that a screen reader skips it. It is not a link, and
  its address is written into the message through the template's
  `escape` filter. Its address is the same in every message and has
  nothing added to it. Whoever hosts it may see when it is loaded and
  from which network address, but not for which message or email
  address. A mail app that doesn't load pictures loses nothing else.
  Without one the message has no picture. Its wording may change.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `contracts.membership-service.schema.Mutation.makeServiceKnown`:
  called by `onExecutePostLogin` at every login that isn't a renewal,
  once `resolveSignIn` has given a good answer, a refusal included,
  and before the form is shown. It gets the `audience`, `name` and
  `roles` of the service's entry, and what is left of the 10 seconds.
  If it fails or that time runs out, one line is logged and the login
  ends as it would have.
  @spec(partly: "framework-runtime:requirements.memberships.invited-people-only")
- `contracts.membership-service.schema.Mutation.recordVerifiedAddress`:
  called once by the continue handler when the form verified the
  address, with `issuer`, `subject` and `event.user.email` as
  `address`.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
- `contracts.membership-service.schema.Mutation.useSignInCode`: called
  at most once, by the continue handler, as `resolveSignIn` is, with
  `code` besides. The Action can't tell an invite from a code that
  adds a way to sign in, and treats them alike.
  @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in)
  @spec(framework-runtime:requirements.memberships.invited-people-only)
- `api.access.deny`: `deny(reason)` refuses the sign-in. Auth0 hands
  the reason to the app as `error_description`, beside the error
  `access_denied`; at a renewal the HTTP status is 500, and the
  renewal token goes on working. So a refusal never means that the
  token is dead. The reason is a fixed text, one for each way to end
  and each provider. It holds nothing from the event, the form or the
  membership service but which provider this sign-in itself came
  through, as `provider names` says, and nothing from the settings but
  the sign-out address, as plain text. That is no secret: it is in the
  address bar of the sign-in page. Only the "try again" text is exact,
  and apps may compare it. The others' may change.
  @spec(framework-runtime:requirements.memberships.invited-people-only)
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `try again text`: the whole reason of `denied: try again`, and of no
  other ending:
  `Signing in isn't working right now. Try again in a few minutes.`
  It is one line with one space between the words, the apostrophe is
  U+0027, and it has nothing before or after it. An app that gets it
  at a renewal keeps its renewal token and tries again later. Changing
  it breaks the admin page and the script sign-in.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `log`: one line, through `console.log`, when a request ends as
  `denied: try again` or `denied: settings`, when the owner's way in
  is refused because of the settings, when a service couldn't be made
  known, when the form is shown with `sendsMessages` true and a
  `logoAddress` not in its form, and whenever `SETTINGS` as a whole
  can't be read. It names the step and how it failed: an HTTP status,
  a JSON-RPC code, that it timed out, wasn't reached or answered
  oddly, which fields named in this contract are at fault or not in
  their form, or only that something unexpected failed. It never holds
  a code, an address, a name, an ID, a token, a key or any value from
  the settings. Nothing parses it, and nothing else is logged.
  @spec(framework-runtime:requirements.memberships.current-groups-in-token)
- `nothing else`: no claim on the ID token, no scope added or removed,
  and no change to the user's profile or metadata.
  @spec(partly: "framework-runtime:requirements.memberships.current-groups-in-token")

## Exit codes

A handler has no exit code. The first of these that applies is how it
ends. "The answer" is the last one the membership service gave about
the sign-in: the one to `useSignInCode` when that was called, and
otherwise the one to `resolveSignIn`. A row that says "Asking" is for
a service other than the membership service. Apart from `claims set`
and `owner let in`, only `denied: try again` may leave a claim set.
The claims' size is the length in UTF-8 of one JSON object that holds
them and nothing else, with no spaces between its parts.

| Code | Meaning | Serves |
| --- | --- | --- |
| `owner let in` | The token is for the membership service, in `onExecutePostLogin`. Every field the owner's way in uses is in order, `event.user.user_id` is the owner's, the connection is Google's, there is exactly one identity, the app is the admin pages', and the return rule holds. The first three claims are set. Nothing is called and no form is shown | @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) |
| `denied: not the owner` | The token is for the membership service in any other case: another person, app or way of signing in, a return address elsewhere, a linked identity, a fault in the settings, or anything that throws. One reason for all of them, which says that only the owner can sign in here, with the Google account set up for it, and to sign out at the sign-out address to use another account. When `tokenIssuer` is at fault, the reason leaves that address out | @spec(framework-runtime:requirements.memberships.owner-reaches-membership-service) |
| `unchanged: settings unreadable` | `SETTINGS` isn't JSON, or isn't an object with a list `services`. No other service can then be told apart, and refusing would block every login on the tenant. So nothing is set, refused or called, and one line is logged. Every service refuses the unchanged token | @spec(framework-runtime:requirements.memberships.current-groups-in-token) |
| `unchanged: another service` | The token is for no audience in `services`, or for no API at all. Nothing is set, refused, called or logged | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `denied: settings` | Asking. The service's own entry is at fault, or a field of `membershipService` that asking uses, or `MEMBERSHIP_SIGNING_KEY` isn't set or not in its form, or `MEMBERSHIP_AUDIENCE` is empty. The reason says that signing in to this service isn't set up right and to tell its owner. Which field it is stands in the log alone. A fault in another service's entry changes nothing | @spec(framework-runtime:requirements.memberships.current-groups-in-token) |
| `denied: return address` | Asking. The return rule or the admin scope rule isn't met. The reason says that this sign-in was started in a way that isn't allowed, and to start it from the service's own page or program | @spec(framework-runtime:requirements.deploy.only-intended-callers) |
| `denied: identity` | Asking. The user has no ID, or not exactly one identity. The reason says that this login isn't set up in a way that can be used here, that signing in again won't help, and to tell the service's owner | @spec(framework-runtime:requirements.memberships.one-sign-in) |
| `denied: try again` | Asking. A call other than `makeServiceKnown` got no good answer, whatever an earlier one said: the membership service can't be reached, is too slow, refuses the Action or answers oddly. Or anything else in the handler throws. The reason is the exact text that Writes gives. A claim may have been set before the refusal, and no token is issued with it | @spec(framework-runtime:requirements.memberships.current-groups-in-token) |
| `form shown` | `onExecutePostLogin` only, and only when a form can be shown, as Reads says. With `sendsMessages` true: the answer is `VerifiedAddressNeeded` and there is an address: start `password` or `verify`. Or it lets the person in with `addressUnverified` true: start `offer`. Whatever `sendsMessages` is: the answer is `InviteNeeded`: start `code`. The login waits for the form | @spec(framework-runtime:requirements.memberships.invited-people-only) @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in) |
| `denied: no address` | Asking. The answer is `VerifiedAddressNeeded` and the sign-in has no address. The reason says that the account gives no email address, and to sign out at the sign-out address and sign in another way | @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in) |
| `denied: verified address needed` | Asking. The form started at `verify` or `password`, or its start can't be told, and it didn't verify the address, whatever the membership service would answer. Or the answer is `VerifiedAddressNeeded` in any other case, such as when no form can be shown. The reason asks them to verify it with the provider, by name, then sign out at the sign-out address and sign in again. For an email address and a password it asks them to sign in again and type the code we send, or, if the address is wrong, to sign out there first and sign in another way; with `sendsMessages` false it says only that this way of signing in can't be used yet, and to sign out there and sign in another way | @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in) |
| `denied: existing account` | Asking. `resolveSignIn` answered `InviteNeeded` with an `existingAccountProvider`, and no form can be shown or no code let the person in. The reason says that an account here already has this address, and to sign in again in a browser to be told how that account signs in, or to sign in again this way with a code made for that account. It is the same whether a code was typed or not, so it tells nothing about the code | @spec(framework-runtime:requirements.memberships.several-ways-to-sign-in) |
| `denied: code` | `onContinuePostLogin` only. The answer is `CodeRefused`, or it is `InviteNeeded` and the code typed is over 200 characters. One reason for both, which says that an invite is needed and to sign in again to try another code. The form is not shown again in the same login | @spec(framework-runtime:requirements.memberships.invited-people-only) |
| `denied: invite needed` | Asking. The answer is `InviteNeeded` in any other case. The reason says that an invite is needed, and that someone who has another account signs out at the sign-out address first | @spec(framework-runtime:requirements.memberships.invited-people-only) |
| `denied: size` | Asking. The claims are over 4096 bytes even without `<ns>tenant_names`. The reason says that the account is in too many tenancy groups to sign in here, and to tell the service's owner. Nothing is shortened | @spec(framework-runtime:requirements.memberships.current-groups-in-token) |
| `claims set` | Every other case. Someone the first handler would let in gets in after the form too, whether they verified the address, skipped it or typed anything | @spec(framework-runtime:requirements.memberships.current-groups-in-token) |
| `rejects` | Only when Auth0's `api.access.deny` itself throws. That error reaches Auth0 unchanged | @spec(partly: "framework-runtime:requirements.memberships.current-groups-in-token") |
