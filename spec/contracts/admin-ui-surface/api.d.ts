// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type {
  EntityLabel,
  JsonValue,
  LifecycleDescription,
  PropertyDescription,
  ResponseShape,
  ServiceDescription,
  SpecItem,
} from 'graphql-command-runner';
import type { JsonSchema } from 'graphql-input-json-schema';
import type {
  AuthenticateResult,
  CheckFailed,
  FailureLogger,
  Refused,
  TenantNames,
  TenantNotNamed,
  WireId,
} from 'jwt-tenant-auth';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';

/**
 * Where the admin UI is, on the service's own origin:
 *
 * - `page`: the page. This path, and every path that starts with it
 *   and a `/`, compared as sent, are the admin UI's.
 * - `signIn`: the `SignInDetails`, given to anyone.
 * - `description`: the `AdminDescription`, given only to a caller
 *   with a valid token.
 * - `signInReturn`: the one address the issuer sends a person back
 *   to, for signing in and after signing out. It gives the page.
 *
 * The host decides which requests need no token, and gives those to
 * `AdminUiPage` and all others to `AdminUiSurface`. Every path here
 * that needs a token has a `.` after its last `/`, so none can be
 * taken for an address inside the page. Frozen.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * Drawing the page is graphql-admin-ui's. Switching it off, and
 * leaving it off where GraphQL is off, are the host's.
 */
export declare const ADMIN_UI_PATHS: {
  readonly page: '/admin';
  readonly signIn: '/admin/sign-in.json';
  readonly description: '/admin/description.json';
  readonly signInReturn: '/admin/';
};

/** One of the page's built files. */
export interface PageFile {
  /**
   * Sent as the `Content-Type`, as given, such as
   * `text/javascript; charset=utf-8`. Not empty, and only printable
   * ASCII.
   */
  readonly contentType: string;
  /** Sent as given. Text is sent as UTF-8. */
  readonly body: string | Uint8Array;
}

/**
 * The page's built files, by their path below `/admin/`, such as
 * `index.html` and `assets/main-CnU1f7Tg.js`. This package takes
 * them from the host and knows nothing else of the page.
 *
 * - `index.html` has to be there. It is the page.
 * - A path is one or more names joined by `/`. A name is made of
 *   ASCII letters, digits, `.`, `_` and `-`, and doesn't start with
 *   a `.`. The last name has a `.` in it.
 * - `sign-in.json` and `description.json` are taken.
 * - `index.html`'s body is at most 2048 bytes. It is still sent when
 *   the limit on page files is used up, as `AdminUiPage` says, so it
 *   has to be small enough to need no limit.
 * - The bodies of all the files together are at most half of
 *   `PAGE_FILE_LIMIT.bytes`, so that a browser that has none of them
 *   can load the page at least twice in one window.
 *
 * `createAdminUiPage` checks these five and each `contentType`.
 * It never looks at what is in a file.
 *
 * Browsers may keep a file whose path starts with `assets/` for up to
 * a year without asking for it again. So its name has to change
 * whenever its body or its `contentType` does, as a name with a hash
 * of the body in it does. A file whose name stays the same belongs
 * outside `assets/`, where a browser asks each time whether it has
 * changed. Nothing here checks that.
 *
 * The page has to work under the headers `AdminUiPage` gives. So
 * it is built to be served from `/admin/`, names its files by their
 * whole path from `/admin/` on, holds no inline script or
 * style, evaluates no text as code, loads nothing from another
 * origin or a `data:` URL, and signs in by sending the whole browser
 * tab to the issuer, never in a pop-up or a frame.
 */
export type PageFiles = { readonly [path: string]: PageFile };

/**
 * How much of the page's files one `AdminUiPage` sends: at most
 * `bytes` in each window of `windowSeconds`. `AdminUiPage` says what
 * counts and what happens then. `index.html` is outside the limit
 * once it is used up, as `AdminUiPage` says too. The numbers are
 * fixed: 4 MiB in 10 minutes. Frozen.
 *
 * Each copy of a service counts for itself, and the numbers are
 * chosen for one copy. So a deployment setup allows at most one copy
 * of a service whose admin UI is on. While a new version takes over,
 * two may run for a short time. Allowing more takes a change here: no
 * setup divides the number among copies.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.stays-free")
 * How many copies run, and the cap on spending, are the deployment
 * setup's.
 */
export declare const PAGE_FILE_LIMIT: {
  readonly bytes: 4194304;
  readonly windowSeconds: 600;
};

/**
 * The app at the token issuer that the page signs in with. It is a
 * public client: it has no secret, and there is nowhere here to give
 * one. The admin pages of several services may share one app. What
 * keeps the services apart is the `audience` each page asks for.
 */
export interface SignInApp {
  /**
   * One of the token check's `trustedIssuers`, written exactly the
   * same, which `signInProblems` checks. The page can sign in only
   * when it is also an Auth0 tenant or its custom domain, written
   * `https://<domain>/`. Nothing here checks that, and in
   * development and test mode it may be a local http issuer.
   */
  readonly issuer: string;
  /** The app's client ID, a non-empty string. */
  readonly clientId: string;
}

/**
 * How the page gets a token, as JSON at `ADMIN_UI_PATHS.signIn`. It
 * is the same for everyone and comes from the settings and the
 * service's scopes, never from the request.
 *
 * With an `app`, the page signs in like this:
 *
 * - It signs in at Auth0's own addresses, on the origin of
 *   `app.issuer`: `/authorize`, `/oauth/token` and, for signing out,
 *   `/oauth/revoke` and `/v2/logout`. It reads no discovery
 *   document.
 * - It uses an authorization code flow with PKCE. The code challenge
 *   method is `S256`. The page sends a fresh `state` each time and
 *   takes a code only with the `state` it sent. It asks for
 *   `audience`, every one of `scopes`, `openid` and `email`, always
 *   all of them. The issuer may grant fewer, and what the person may
 *   do then follows from the token they got.
 * - `offline_access`, the last of `scopes`, gets it a refresh token,
 *   which the page keeps in memory only. With it the page renews the
 *   sign-in at `/oauth/token` while it stays open, and never in a
 *   frame or a pop-up. It keeps only the newest refresh token the
 *   issuer gave it, and a renewal the issuer refuses signs the page
 *   out.
 * - `openid` only gets it an ID token, taken from `/oauth/token`.
 *   The page signs in only when that token's `iss` is exactly
 *   `app.issuer`, its `aud` is `app.clientId` and its `nonce` is the
 *   fresh one the page sent. It doesn't check the signature. It
 *   keeps the token in memory and never sends it to the service,
 *   and what a person may do never comes from it.
 * - `email` only puts the person's email address in the ID token,
 *   for the page to show them who is signed in. It may be missing,
 *   and nothing is decided by it.
 * - The one return address is the page's own origin followed by
 *   `ADMIN_UI_PATHS.signInReturn`: exactly that for signing in,
 *   and that with only `?state=` and a value after it for coming
 *   back after signing out. The deployment setup registers that
 *   address for this service and no other, with no wildcard. An app
 *   that several services share has one such address for each.
 * - To sign out, the page asks `/oauth/revoke` to end its refresh
 *   token, sending only that token and the app's client ID, and waits
 *   at most 5 seconds for the answer. It then lets go of all its
 *   tokens, whether or not that worked, and sends the whole tab to
 *   `/v2/logout` with the app's client ID and, as `returnTo`, the
 *   return address with a fresh `state`. It sends no token, no hint
 *   and no `federated` there. Signing out at the issuer counts as
 *   done only when the tab is back with that `state`, which counts
 *   once.
 * - Signing out ends this page's tokens and the person's session at
 *   the issuer, which every admin page that signs in there shares. It
 *   doesn't reach another service's admin page that is already open:
 *   that page keeps its own refresh token until it signs out, is
 *   closed or reloaded, or its renewal is refused.
 * - On return, from signing in or from signing out, the page takes
 *   `code`, `state`, `error` and `error_description` out of the
 *   address before it does anything else. If it then goes back to
 *   where the person was, that is a path under `/admin/` on its own
 *   origin and nothing else.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * Signing in, keeping and renewing the token and signing out are the
 * page's. What the issuer lets the app ask for is the deployment
 * setup's.
 */
export interface SignInDetails {
  /**
   * `null` when no sign-in app is set, which happens only in
   * development and test mode.
   */
  readonly app:
    | (SignInApp & {
        readonly audience: string;
        /**
         * The service's read scope, its write scope and its admin
         * scope, then `offline_access`.
         */
        readonly scopes: readonly [
          read: string,
          write: string,
          admin: string,
          offline: 'offline_access',
        ];
      })
    | null;
  /**
   * Whether the page may offer a box to paste a token in. True in
   * development and test mode, and false in production.
   */
  readonly tokenByHand: boolean;
}

/** What decides whether, and how, the page can sign in. */
export interface SignInSettings {
  /**
   * Exactly `development` or `test` names that mode. Anything else,
   * another case or no value included, is production. It has to be
   * the value the token check was made with.
   */
  readonly mode?: string;
  /** Needed in production. Default: none. */
  readonly signInApp?: SignInApp;
  /** The token check's `trustedIssuers`. */
  readonly trustedIssuers: readonly string[];
  /**
   * The audience the token check was made with, which the page asks
   * the issuer for.
   */
  readonly audience: string;
  /** The service's own scopes, by the names the runner gives them. */
  readonly scopes: {
    readonly read: string;
    readonly write: string;
    readonly admin: string;
  };
}

/**
 * What is wrong with the sign-in settings, or an empty list. The
 * host can ask before it has a database, a runner or a token check,
 * and refuses to start when the list isn't empty.
 *
 * It finds the `sign_in_app_missing`, `sign_in_app_invalid` and
 * `sign_in_details_too_long` that `createAdminUiPage` would throw
 * for the same settings, in the same words. It never throws and
 * reads nothing else.
 *
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Not starting, and naming its own setting, are the host's.
 */
export declare function signInProblems(
  settings: SignInSettings,
): readonly AdminUiProblem[];

/** Everything `createAdminUiPage` takes. */
export interface AdminUiPageOptions extends SignInSettings {
  /** The page's built files, from whoever built the page. */
  readonly files: PageFiles;
  /** Where failures are logged. Default: `console`. */
  readonly logger?: FailureLogger;
}

/**
 * Sets up what the admin UI gives to anyone: the page's files and how
 * to sign in. It is given nothing of the service but its audience and
 * its scopes' names, so there is nothing else it could give out or
 * run. It opens nothing, fetches nothing, and takes its own copy of
 * `files`, so changing them later changes nothing.
 *
 * The host makes one for each copy of a service, and none while the
 * admin UI is off.
 *
 * @throws {AdminUiSetupError} The options have a problem that
 *   `AdminUiCheck` lists, other than `arguments_not_describable`. In
 *   production that includes having no sign-in app.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * Handing over the page's files, and switching the page off, are the
 * host's.
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 */
export declare function createAdminUiPage(
  options: AdminUiPageOptions,
): AdminUiPage;

/**
 * The page's files and the sign-in details of one service, given
 * without a token. The host gives it only the requests it has itself
 * decided need none, and it runs no operation, knows no caller, and
 * never reads a token or a request's body.
 *
 * **What is answered.** The path is the request's without its query
 * string, compared as sent: nothing in it is decoded or tidied, and
 * the query is never read. No path reaches the file system. For GET
 * and HEAD, the first row that fits applies:
 *
 * | Path | Answer |
 * | --- | --- |
 * | `/admin/sign-in.json` | 200, the `SignInDetails` |
 * | `/admin/` and the path of one of `files` | that file |
 * | an address inside the page | `index.html` |
 *
 * An address inside the page is `/admin`, or a path that starts with
 * `/admin/` and has no `.` after its last `/`, such as
 * `/admin/bookings`. All of them get the same answer, whether or not
 * the page knows the address.
 *
 * Any other path or method is a mistake of the host's, and is
 * answered 500 as under "Failures". A HEAD is answered as a GET would
 * be at that moment, without its body.
 *
 * **What browsers keep.** A file whose own path in `files` starts
 * with `assets/` is sent with `Cache-Control: max-age=31536000,
 * immutable`. So a browser that has loaded the page can usually load
 * it again without fetching those files. A forced reload fetches
 * them.
 *
 * Every other file, `index.html` at whatever address included, is
 * sent with `Cache-Control: no-cache` and an `ETag`, so a browser
 * asks each time and a new version is seen at the next load. The
 * `ETag` is made from the file's body, its `contentType` and the
 * `Content-Security-Policy` sent with it, and from nothing of the
 * request, the copy or the time. So copies with the same files and
 * settings give the same one, and a changed policy is never hidden
 * behind a 304. When the request's `If-None-Match` matches it, as
 * HTTP says, the answer is 304 with the same headers and no body. A
 * browser keeps each address apart, its query included, so the first
 * request at an address it hasn't kept, such as the return from
 * signing in, never gets a 304. A `Range` is ignored: a file is
 * always sent whole.
 *
 * **How much is sent.** All page files share one counter, whatever
 * the file, the address or the caller. Until the window is used up,
 * every 200 to a GET adds the whole length of the file's body to it
 * when the answer begins, even if the client then takes only part. A
 * 304, a HEAD and the sign-in details add nothing. Windows of
 * `PAGE_FILE_LIMIT.windowSeconds` follow one another from when the
 * page was set up, and the counter starts each at 0.
 *
 * A window is used up from the first file that would take the counter
 * over `PAGE_FILE_LIMIT.bytes`, until it ends. That file adds
 * nothing. From then on only `index.html` is still sent, at whatever
 * address, and adds nothing. A GET or HEAD of any other file is
 * answered 503 with a `Retry-After` of the seconds that are left,
 * from 1 up, and a body of at most 1 KiB in `text/plain;
 * charset=utf-8` that says when to try again. A 304 is still given,
 * and so are the sign-in details. So a person whose browser has the
 * other files still gets in, on the return from signing in too. A
 * browser that has none of them gets `index.html` and nothing it
 * names, so the page stays empty until the window ends. The first
 * time a window is used up is logged once, at `warn`, with `{ code:
 * 'page_file_limit' }` as the details.
 *
 * **Bodies, headers and failures** are as `AdminUiSurface` says, but
 * for when a connection ends and for two headers. The connection
 * (HTTP/1.1) or the stream (HTTP/2) is ended as `AdminUiSurface` says
 * only after a request that has a body and after a 500. After every
 * other answer, a 503 included, an HTTP/1.1 connection stays open.
 *
 * `Cache-Control` is as above on a file and its 304, and `no-store`
 * on everything else. In `Content-Security-Policy`, `connect-src`
 * also has the origin of the sign-in app's issuer after `'self'`,
 * such as `https://example.eu.auth0.com`, when an app is set. So the
 * page can call the service, get and end its tokens at the issuer,
 * and nothing else. Leaving for the issuer's sign-in page isn't
 * limited by it.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * Where the page keeps the token, how it shows stored text and what
 * signing out clears are the page's.
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Which requests need no token is the host's.
 * @spec(partly: "framework-runtime:requirements.deploy.stays-free")
 * How long an answer may take, and what is sent with a token, are
 * the host's.
 */
export interface AdminUiPage {
  /**
   * Answers one request, on HTTP/1.1 or HTTP/2, that needs no token.
   * It is safe to call concurrently, and resolves once the request is
   * dealt with. It never rejects, so the host has nothing to answer
   * or log.
   */
  handle(req: NodeRequest, res: NodeResponse): Promise<void>;
}

/** Everything `createAdminUiSurface` takes. */
export interface AdminUiSurfaceOptions {
  /** The runner's description of the service. */
  readonly service: ServiceDescription;
  /** Where failures are logged. Default: `console`. */
  readonly logger?: FailureLogger;
}

/**
 * Sets up the part of one service's admin UI that needs a token: the
 * service's description. It opens nothing and fetches nothing. The
 * host doesn't call it for a service whose admin UI is off.
 *
 * @throws {AdminUiSetupError} An operation can't be described: every
 *   `arguments_not_describable` problem, and no other.
 *
 * `AdminUiSurface` says what is served.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * Switching the page off is the host's.
 */
export declare function createAdminUiSurface(
  options: AdminUiSurfaceOptions,
): AdminUiSurface;

/**
 * What the host's token check found for one request, in the forms
 * jwt-tenant-auth gives:
 *
 * - `Authenticated`: a caller, with the tenants their token lists.
 * - `TenantNotNamed`: a valid token, with no tenant chosen yet.
 * - `Refused` or `CheckFailed`: a refusal.
 */
export type HostDecision = AuthenticateResult | CheckFailed;

/**
 * The part of one service's admin UI that needs a token, ready to be
 * mounted. It checks no token: the host does, and hands over what it
 * found with each request.
 *
 * **What is answered.** Paths are compared as `AdminUiPage` says.
 * With a caller:
 *
 * | Request | Answer |
 * | --- | --- |
 * | GET, HEAD of `/admin/description.json` | 200, below |
 * | GET, HEAD of any other path | 404 |
 * | any other method, on any path | 405, `Allow: GET, HEAD` |
 *
 * The 404 and the 405 have no body. A HEAD is answered as a GET
 * without its body.
 *
 * The 200 is the `AdminDescription` for that caller, in the caller's
 * tenant. It is worked out for each request, and nothing of the
 * caller is kept.
 *
 * With no tenant chosen, the answer is the one `answerAdminRefusal`
 * gives: a 400 with the token check's message. Only for a GET or HEAD
 * of `/admin/description.json` does its `AdminRefusal` also have
 * `tenants`, and `tenantNames` where the token check gave them.
 * Nothing else of the answer differs.
 *
 * With a refusal, the answer is the one `answerAdminRefusal` gives.
 * With anything that isn't a `HostDecision`, it is the 500 under
 * "Failures".
 *
 * **Bodies.** Nothing takes a request body. None is ever read,
 * parsed or waited for, and no `100 Continue` is sent, whoever
 * sends it. A request has one when, on HTTP/1.1, it is chunked or
 * states a length other than 0, and on HTTP/2, when its headers
 * don't end the stream. It is answered by the same rules, from its
 * line and headers alone, and then its connection closes on
 * HTTP/1.1, or its stream ends on HTTP/2. So it does after every
 * request that came without a caller.
 *
 * **Failures.** The description is built whole before any of its
 * answer is written, so a failure while building it is always a 500
 * and never part of a description. For any failure of this package's
 * own, the answer is a 500 with the `AdminRefusal`
 * `Unexpected error.`, and the connection or stream ends as after a
 * refusal. An answer that had begun is cut off. It is logged once,
 * at `error`, with the name of the error's class and nothing else of
 * the error or the request. A token check that failed is the host's
 * to log.
 *
 * **Headers.** Every answer has these, whatever its status:
 *
 * | Header | Value |
 * | --- | --- |
 * | `Content-Security-Policy` | as below |
 * | `X-Frame-Options` | `DENY` |
 * | `X-Content-Type-Options` | `nosniff` |
 * | `Referrer-Policy` | `no-referrer` |
 * | `Cross-Origin-Opener-Policy` | `same-origin` |
 * | `Cross-Origin-Resource-Policy` | `same-origin` |
 * | `Cache-Control` | `no-store` |
 *
 * The policy holds these directives, and no other:
 *
 * - `default-src 'none'`
 * - `script-src 'self'`
 * - `style-src 'self'`
 * - `img-src 'self'`
 * - `font-src 'self'`
 * - `connect-src 'self'`
 * - `base-uri 'none'`
 * - `form-action 'none'`
 * - `frame-ancestors 'none'`
 *
 * No answer has a CORS header or sets a cookie, and JSON is sent as
 * `application/json`.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Checking the token is the host's.
 */
export interface AdminUiSurface {
  /**
   * Answers one request, on HTTP/1.1 or HTTP/2, that the host has
   * checked the token of. The host gives it both `request` and
   * `checkContinue` events, for the paths `ADMIN_UI_PATHS.page` says.
   * It is safe to call concurrently, and resolves once the request is
   * dealt with. It never rejects, so the host has nothing to answer
   * or log.
   */
  handle(
    req: NodeRequest,
    res: NodeResponse,
    decision: HostDecision,
  ): Promise<void>;
}

/**
 * Answers a request that the host's token check gave no caller for,
 * in the admin UI's form. It needs nothing set up, so the host uses
 * it at the admin UI's paths while the admin UI is off too, and
 * nobody can tell from a refusal whether it is on:
 *
 * | Refusal | Answer |
 * | --- | --- |
 * | `unauthenticated` | 401, with `WWW-Authenticate: Bearer` |
 * | `notAllowed` | 403 |
 * | `badInput` | 400 |
 * | `tenantNotNamed` | 400 |
 * | `internal` | 500 |
 *
 * Each has an `AdminRefusal` as its JSON body, with the refusal's
 * message and nothing else, or `Unexpected error.` for the 500. It
 * never gives `tenants` or `tenantNames`, whatever the refusal holds:
 * only `AdminUiSurface` adds them. The 401's body is at most 1 KiB: a
 * message that would make it longer is replaced by `A valid bearer
 * token is required.` After the 500, the page tries again and doesn't
 * sign in again.
 *
 * The answer depends on the refusal and on nothing of the request but
 * whether it is a HEAD, which gets no body. Its headers, and how the
 * request's own body and connection end, are as `AdminUiSurface`
 * says. It is safe to call concurrently, and resolves once the
 * request is dealt with.
 *
 * @throws {TypeError} (by rejecting, with nothing answered) `refusal`
 *   is none of the five.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Checking the token, and using this wherever the host's rules say
 * the admin UI's form applies, are the host's.
 */
export declare function answerAdminRefusal(
  req: NodeRequest,
  res: NodeResponse,
  refusal: Refused | TenantNotNamed | CheckFailed,
): Promise<void>;

/**
 * The JSON body of an answer to a request that came without a caller.
 * It says nothing of the service.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Which of these it is, and its message, are the token check's.
 * @spec(partly: "framework-runtime:requirements.memberships.named-groups")
 * Showing each tenant's ID beside its name is the page's.
 */
export interface AdminRefusal {
  readonly message: string;
  /**
   * Only when the token is good and a request for the description has
   * to name its tenant: the token check's `tenants`. The person picks
   * one, and the page then names it in jwt-tenant-auth's
   * `TENANT_HEADER` on every request. It may hold just one, which
   * still isn't picked for them.
   */
  readonly tenants?: readonly WireId[];
  /**
   * Only with `tenants`: the names the token gives for them, as in
   * `AdminDescription`.
   */
  readonly tenantNames?: TenantNames;
}

/**
 * What the page draws: the service as one caller may use it, in one
 * tenant, as JSON at `ADMIN_UI_PATHS.description`. The page takes
 * these types from here, and nothing else of this package runs in a
 * browser.
 *
 * It holds the operations the caller may run. Types, entities,
 * properties, lifecycles and transitions are listed only where a
 * listed operation or a listed label needs them. An operation is
 * left out unless the runner's `execute` would let this caller's
 * scopes and roles run it. Someone who may run nothing
 * gets an empty `operations`, `types` and `entities`. Nothing says
 * that something was left out.
 *
 * It helps the page and guards nothing: the runner checks every call
 * again.
 *
 * **Running an operation.** The page sends a POST to `/graphql` on
 * its own origin, with the token as a bearer token and `tenantId` in
 * jwt-tenant-auth's `TENANT_HEADER`. The body is
 * `application/json`, an object of two members:
 *
 * - `query`: the operation's `document`, unchanged.
 * - `variables`: the arguments, by name.
 *
 * `AdminOperation` says how to read the answer.
 *
 * **Reading a record.** An object in an answer is a record of an
 * entity when its type's `refersTo` is that entity and it has an
 * `id`, which is the record's ID. No other object is a record.
 *
 * A record's state in a lifecycle is in the first field of its type,
 * in the order of `fields`, that isn't a list and where both hold:
 *
 * - The field's `refersTo` is that lifecycle of the record's own
 *   entity, or the property of that entity that holds it.
 * - The field's type is an enum whose `refersTo` is that same
 *   lifecycle.
 *
 * The state is the one that the `refersTo` of the enum value names.
 * The state can't be read when there is no such field, when the
 * answer doesn't hold it, as in a link, when it is null, or when its
 * value refers to no state.
 *
 * Every description, meaning and label text is the author's words,
 * shown as plain text. It holds no record's data. Names in
 * kebab-case are the entity specs' keys, as in the runner's
 * `SpecItem`. All others are the schema's.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.admin.actions-on-records")
 * @spec(partly: "framework-runtime:requirements.admin.records-by-label")
 * @spec(partly: "framework-runtime:requirements.admin.forms-like-graphql")
 * Drawing forms and records, filling labels in, looking linked
 * records up, listing records to pick from and hiding what a
 * record's state rules out are the page's.
 * @spec(partly: "framework-runtime:requirements.admin.no-unmeant-change")
 * This says which operations destroy and which may be sent twice.
 * Asking to confirm, sending a key and saying what happened are the
 * page's.
 * @spec(partly: "framework-runtime:requirements.memberships.named-groups")
 * Showing the names, each with its ID where there is a choice, is
 * the page's.
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 */
export interface AdminDescription {
  /** The service's name, such as `media-wishlist`. */
  readonly name: string;
  /** What the service says it is for, or `null`. */
  readonly description: string | null;
  /**
   * The tenant this describes, the caller's. The page names it on
   * the calls it makes from this description.
   */
  readonly tenantId: WireId;
  /**
   * Every tenant the token lists, for switching. What another one
   * allows takes another request, which names it.
   */
  readonly tenants: readonly WireId[];
  /**
   * The names the token gives for tenants in `tenants`, unchanged
   * from the token check. A tenant without one isn't in it, and it
   * is left out when no tenant has one. The page then shows the ID.
   * A name is somebody's text, shown as plain text. It never decides
   * anything, and two tenants may have the same one.
   */
  readonly tenantNames?: TenantNames;
  /** Queries, then mutations, each in schema order. */
  readonly operations: readonly AdminOperation[];
  /**
   * Every type of the schema that a listed operation takes or
   * returns, at any depth, sorted by name. The built-in scalars
   * `ID`, `String`, `Int`, `Float` and `Boolean` aren't listed, and
   * neither is the union of a payload's errors, whose members are.
   */
  readonly types: readonly AdminType[];
  /**
   * In the order the service gives them: each entity that a
   * `refersTo`, an `actsOn` or a `recordIds` here names, and each
   * that a listed entity's label links to.
   */
  readonly entities: readonly AdminEntity[];
}

/** One operation the caller may run. */
export interface AdminOperation {
  /** Its field name on `Query` or `Mutation`. */
  readonly name: string;
  readonly kind: 'query' | 'mutation';
  readonly description: string | null;
  /** As the runner gives it. `null` for a query. */
  readonly effect: 'WRITE' | 'DESTRUCTIVE' | null;
  /**
   * Whether the schema declares that running it again with the same
   * arguments changes nothing more. As the runner gives it: `false`
   * for a query, and a mutation where it is `false` takes
   * `idempotencyKey`.
   */
  readonly idempotent: boolean;
  /**
   * The text of its generated GraphQL document, as the runner gives
   * it, for the page to send.
   */
  readonly document: string;
  /**
   * Each field that `document` gives an alias, which only a declared
   * error or something inside one can have. In the answer the field
   * `field` of an object of the type `type` is under `responseKey`.
   * Every other field is under its own name. Usually empty.
   */
  readonly aliases: readonly {
    readonly type: string;
    readonly field: string;
    readonly responseKey: string;
  }[];
  /**
   * In schema order, then `expectedVersion` if it is an edit, then
   * `idempotencyKey` if it takes one. Each is a variable of the
   * document, of the same name.
   */
  readonly arguments: readonly AdminInputField[];
  /**
   * The name of the argument that takes the version an edit was
   * based on, as the runner gives it, or `null` when the operation
   * isn't an edit.
   *
   * With an `actsOn` it takes that record's `version`, which every
   * object type of an entity that can be edited has as a field. The
   * page sends the one it read together with the values it showed,
   * so that an edit of a record that has changed since is refused
   * with the `graphql` code of the runner's `outdated`. Then nothing
   * was changed. Without an `actsOn`, such as for an edit of several
   * records, the person enters it.
   */
  readonly versionArgument: 'expectedVersion' | null;
  /**
   * The JSON Schema (2020-12) of all its arguments as one object,
   * from graphql-input-json-schema, for checking what a person
   * enters. `Date`, `DateTime`, `Decimal`, `Cursor` and `ID` are
   * strings:
   *
   * - `ID` has the `pattern`
   *   `^[0-7][0-9a-hjkmnp-tv-zA-HJKMNP-TV-Z]{25}$`.
   * - `Date` has the `format` `date`, and `DateTime` `date-time`.
   * - `Decimal` has the `pattern` `^[+-]?[0-9]+(\.[0-9]+)?$`.
   *
   * A scalar the service declares is a string with no rule of its
   * own. The service may still refuse what fits.
   */
  readonly argumentsSchema: JsonSchema;
  /** The type it returns, as the schema writes it: `ItemPage!`. */
  readonly returns: string;
  /**
   * The fields that come back, nested, as the runner gives them. It
   * describes the runner's `result`. The GraphQL answer to
   * `document` has the operation's value in `data`, under the
   * operation's name, and differs from the shape in three ways:
   *
   * - A `link` is an object with only `id`, not a string. In a list
   *   of links, each item is one.
   * - For an operation that returns an entity directly, the value is
   *   null when the record wasn't found, even where the shape says
   *   it is never null. A payload says so in its own errors.
   * - A field in `aliases` is under its `responseKey`.
   *
   * An answer with `errors` in place of `data` is a call that was
   * refused or failed, and has no value to read. Its HTTP status may
   * be other than 200, so the page goes by `extensions.code` of the
   * first of `errors`, one of the `graphql` codes in the runner's
   * `OUTCOME_CODES`. Only the one for `unauthenticated` means that
   * the person has to sign in again. It never lists tenants, as an
   * `AdminRefusal` can.
   */
  readonly responseShape: ResponseShape;
  /**
   * The one existing record it acts on, or `null` when the schema
   * and the entity specs don't say which that is. It is the record
   * whose state matters and whose values its form opens with.
   * `recordIds` says on which records it is offered.
   *
   * Its entity:
   *
   * - For a mutation, the one entity that its `performs`, `changes`
   *   and `removes` name between them. With none or several, or one
   *   that it also `creates`, it is `null`.
   * - For a query, the entity of the object type it returns
   *   directly. Otherwise, such as for a page, it is `null`.
   *
   * The values looked at for its ID are those of type `ID!` among
   * its arguments and, at any depth, the fields of an argument that
   * is an input object, but nothing in a list. A value is marked
   * when it refers to that entity itself, and a bare `id` when it is
   * named `id` and refers to nothing. The ID goes in:
   *
   * - The only marked value, when there is no bare `id`.
   * - The only marked value named `id`, when several are marked and
   *   there is no bare `id`.
   * - The only bare `id`, when none is marked.
   *
   * In any other case, such as a merge of the records `from` and
   * `to`, `actsOn` is `null`. An author whose operation has a bare
   * `id` beside a marked value gives `id` the same `path`, and it is
   * then the record acted on.
   *
   * Taking `id` for the record's own ID is a guess. Where it is
   * another entity's ID, the service's author gives the argument or
   * field a `@spec` `path` to that entity. With any `path` to
   * something else than the record's entity, the guess isn't made.
   */
  readonly actsOn: {
    readonly entity: string;
    /**
     * Where the ID goes: an argument's name, then the name of each
     * field below it, such as `['id']` or `['input', 'id']`.
     */
    readonly idPath: readonly [string, ...string[]];
    /**
     * The states a record has to be in, for each of the entity's
     * lifecycles the operation runs a transition of: each state one
     * of those transitions leaves from, in the lifecycle's order.
     * With the record in this place, the operation is offered only
     * when the record is in one of `states` in every lifecycle
     * listed. It isn't offered on one whose state in any of them
     * can't be read. Where the page would otherwise offer it, it
     * then says that the record's state is unknown and names the
     * operation held back, which the person can still run from its
     * own form. Empty when no state matters.
     *
     * For an idempotent operation that also `creates` a record, the
     * state each of those transitions leads to is in `states` too.
     * There the transition isn't needed any more, and the operation
     * can still do the rest of its work.
     */
    readonly allowedIn: readonly {
      readonly lifecycle: string;
      readonly states: readonly string[];
    }[];
  } | null;
  /**
   * Each value among its arguments that takes the ID of a record of
   * a known entity. In schema order, a field in its input object's
   * place. Empty when there is none. It serves two things:
   *
   * - **Picking.** In the operation's form, a person picks the
   *   record by its label.
   * - **Offering.** On a record of the entity, the operation is
   *   offered once for each entry that isn't `inList`, with the
   *   record's ID in that place. One that merges two items is
   *   offered twice on an item: as `from` and as `to`. Where it is
   *   offered more than once, the page names the place each time.
   *   `allowedIn` holds back only the one in the place that `actsOn`
   *   gives. When `actsOn` is `null`, nothing says whose state
   *   matters, so none is held back and the service refuses a record
   *   in the wrong state.
   *
   * The values looked at are the arguments and, at any depth, the
   * fields of input objects, those in lists included. One counts
   * when its type is `ID` or a list of `ID`, null allowed or not,
   * and the first of these that applies gives its entity:
   *
   * - It is where `actsOn` puts the ID, or a bare `id` of an
   *   operation that has the one entity `actsOn` looks for: that
   *   entity.
   * - It refers to an entity: that entity.
   * - It refers to a property that is a link: the entity linked to.
   *
   * An `ID` that none applies to isn't listed, and nothing says so.
   * The person types it, and the operation isn't offered for it. The
   * service's author gives such an argument or field a `@spec`
   * `path` to the entity, or to the link it is the new value of, to
   * have it picked and offered.
   */
  readonly recordIds: readonly {
    readonly entity: string;
    /**
     * An argument's name, then the name of each field below it, as
     * in `actsOn`. A list on the way adds nothing to it: each of the
     * list's items has the value, or is one.
     */
    readonly path: readonly [string, ...string[]];
    /** Whether it is a list, or anything on the way to it is. */
    readonly inList: boolean;
  }[];
}

/** An argument, or a field of an input object. */
export interface AdminInputField {
  readonly name: string;
  /** As the schema writes it, such as `[ItemKind!]!`. */
  readonly type: string;
  readonly description: string | null;
  /**
   * Its default, in the form it is sent in. Absent when it has none,
   * so that `null` is a default of null.
   */
  readonly default?: JsonValue;
  readonly refersTo: SpecItem | null;
}

/** A field that comes back. */
export interface AdminOutputField {
  readonly name: string;
  /** As the schema writes it, such as `String!`. */
  readonly type: string;
  readonly description: string | null;
  readonly refersTo: SpecItem | null;
}

/**
 * One type of the schema. `refersTo` is as in the runner's
 * `TypeDescription`, and `null` for a type the framework declares.
 * An object's `fields` are the ones a listed operation returns, in
 * schema order. For a type reached only as a link that is just `id`.
 * An input's `fields` and an enum's `values` are all there, in
 * schema order.
 */
export type AdminType = {
  readonly name: string;
  readonly description: string | null;
} & (
  | {
      readonly kind: 'object';
      readonly refersTo: SpecItem | null;
      readonly fields: readonly AdminOutputField[];
    }
  | {
      readonly kind: 'input';
      readonly refersTo: SpecItem | null;
      readonly fields: readonly AdminInputField[];
    }
  | {
      readonly kind: 'enum';
      readonly refersTo: SpecItem | null;
      readonly values: readonly {
        readonly name: string;
        readonly description: string | null;
        readonly refersTo: SpecItem | null;
      }[];
    }
  | { readonly kind: 'scalar' }
);

/** One entity, as far as the listed operations and labels need it. */
export interface AdminEntity {
  readonly name: string;
  readonly description: string;
  /**
   * How a person recognises a record, unchanged from the runner and
   * not filled in. Whoever fills it follows what the runner's
   * `EntityLabel` says about a filled label. Its `sensitivity` and
   * `untrusted` count the labels it links to.
   */
  readonly label: EntityLabel;
  /**
   * In the spec's order: each property that a `refersTo` here names,
   * itself or one of its values, that holds a listed lifecycle, or
   * that a listed label uses. A link's entity may not be among
   * `entities`. Then nothing but its key is given, and its records
   * are shown by ID.
   */
  readonly properties: readonly PropertyDescription[];
  /**
   * In the spec's order: each lifecycle that a `refersTo` here
   * names, itself or something in it, that an `allowedIn` names, or
   * that a listed property holds. Its states are all there. Its
   * `transitions` are only those that a listed operation performs or
   * that a `refersTo` here names, in the spec's order, and may be
   * empty. One that happens on its own is left out unless a
   * `refersTo` here names it. Nothing says that one was left out.
   */
  readonly lifecycles: readonly LifecycleDescription[];
  /**
   * The listed query that finds one record by its ID, for the label
   * of a record that is only linked to. `null` when there is none.
   * That doesn't say whether the service has one the caller may not
   * run.
   *
   * It is the first query in schema order whose `actsOn` is this
   * entity, that needs no value but the ID, and that returns `id`
   * and a field for every property in the label.
   *
   * Such a query can still return another record than the one asked
   * for, such as an item's parent. So the page uses an answer only
   * when its `id` is the ID it asked for, whatever the case of the
   * letters, and otherwise shows the ID. An author with such a query
   * puts the one that finds the record itself before it in the
   * schema.
   */
  readonly findById: {
    /** The query's name. */
    readonly operation: string;
    /** As its `actsOn` has it. */
    readonly idPath: readonly [string, ...string[]];
  } | null;
  /**
   * The listed query that lists this entity's records, for picking
   * one by its label. `null` when there is none, and the person
   * types the ID. That doesn't say whether the service has one the
   * caller may not run.
   *
   * All of these hold for it:
   *
   * - It returns an object with `items`, a list of an object type
   *   whose `refersTo` is this entity, and `next`, a `Cursor`.
   * - That object type has `id` and a field for every property in
   *   the label.
   * - It takes `first`, an `Int`, and `after`, a `Cursor`.
   *
   * The page sets `first` and `after` itself, so they don't count
   * as values below. With several such queries, it is the first in
   * schema order that needs no value, each argument being nullable
   * or having a default. If all need one, it is the first in schema
   * order.
   *
   * The page asks the person for each value it needs before it lists
   * anything, such as the room whose bookings to list. It offers
   * every other argument beside the list, such as a name to search
   * for, so that the person can narrow the list down to the record
   * they want. One with a default opens showing it. One left empty
   * isn't sent, and a `Boolean` that can be null can be left empty.
   * With none to offer, the person pages through the list.
   *
   * These values are entered as in the query's own form. One that
   * takes a record's ID is picked in the same way, but where that
   * would need a query the page is already picking from, the person
   * types the ID. A `next` that isn't null, sent as `after` with the
   * same values, gets the records that follow. When the person
   * submits changed values, the page lists from the start again,
   * without `after`.
   *
   * Such a query can leave records out, such as the closed ones, so
   * one that isn't in it may still exist, and the person can always
   * type an ID instead. An author with such a query puts the one
   * that lists them all before it in the schema.
   */
  readonly listRecords: {
    /** The query's name. */
    readonly operation: string;
  } | null;
}

/**
 * Each reason not to set the admin UI up, and what the problem's
 * `object` is:
 *
 * - `sign_in_app_missing`: the mode is production and no sign-in app
 *   is given. Object: `signInApp`.
 * - `sign_in_app_invalid`: its issuer isn't one of the trusted ones,
 *   or its client ID isn't a non-empty string. Object:
 *   `signInApp.issuer` or `signInApp.clientId`.
 * - `sign_in_details_too_long`: the `SignInDetails` would be over
 *   2048 bytes, as the JSON that is sent. Object: `signInApp`.
 * - `page_file_invalid`: there is no `index.html`, or a path or a
 *   `contentType` isn't as `PageFiles` and `PageFile` say. Object:
 *   the path.
 * - `page_files_too_large`: the files' bodies together are over half
 *   of `PAGE_FILE_LIMIT.bytes`, or `index.html`'s is over 2048 bytes.
 *   Object: `files` for the first, `index.html` for the second.
 * - `arguments_not_describable`: graphql-input-json-schema can't
 *   describe an operation's arguments, such as an input type that
 *   contains itself. Object: the operation's name.
 */
export type AdminUiCheck =
  | 'sign_in_app_missing'
  | 'sign_in_app_invalid'
  | 'sign_in_details_too_long'
  | 'page_file_invalid'
  | 'page_files_too_large'
  | 'arguments_not_describable';

/** One reason the admin UI can't be set up. */
export interface AdminUiProblem {
  readonly check: AdminUiCheck;
  /** What it is about, as `AdminUiCheck` says. */
  readonly object: string;
  /**
   * Names the object and what is wrong. It never repeats a setting's
   * value. Written for people and may change; match on `check`.
   */
  readonly message: string;
}

/**
 * The admin UI can't be set up. The message holds every problem's
 * `message`, each on a line of its own, and is safe to log.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * Not starting is the host's.
 */
export declare class AdminUiSetupError extends Error {
  constructor(problems: readonly AdminUiProblem[]);
  readonly name: 'AdminUiSetupError';
  /** Every problem found, at least one. */
  readonly problems: readonly AdminUiProblem[];
}
