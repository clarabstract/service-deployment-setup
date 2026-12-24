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
  FailureLogger,
  TokenCheck,
  WireId,
} from 'jwt-tenant-auth';
import type { NodeRequest, NodeResponse } from 'node-http-refusal';

/**
 * Where the admin UI is, on the service's own origin:
 *
 * - `page`: the page. The host sends this surface every request for
 *   this path, and for every path that starts with it and a `/`,
 *   compared as sent.
 * - `signIn`: the `SignInDetails`, given to anyone.
 * - `description`: the `AdminDescription`, given only to a caller
 *   with a valid token.
 * - `signInReturn`: the one address the issuer sends a person back
 *   to, for signing in and after signing out. It gives the page.
 *
 * `AdminUiSurface` says how each is answered. Frozen.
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
 * `index.html` and `assets/main.js`. This package takes them from
 * the host and knows nothing else of the page.
 *
 * - `index.html` has to be there. It is the page.
 * - A path is one or more names joined by `/`. A name is made of
 *   ASCII letters, digits, `.`, `_` and `-`, and doesn't start with
 *   a `.`. The last name has a `.` in it.
 * - `sign-in.json` and `description.json` are taken.
 *
 * `createAdminUiSurface` checks these three and each `contentType`.
 * It never looks at what is in a file.
 *
 * The page has to work under the headers `AdminUiSurface` gives. So
 * it is built to be served from `/admin/`, holds no inline script or
 * style, evaluates no text as code, loads nothing from another
 * origin or a `data:` URL, and signs in by sending the whole browser
 * tab to the issuer, never in a pop-up or a frame.
 */
export type PageFiles = { readonly [path: string]: PageFile };

/**
 * The app at the token issuer that the page signs in with. It is a
 * public client: it has no secret, and there is nowhere here to give
 * one.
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
 *   `/v2/logout`. It reads no discovery document.
 * - It uses an authorization code flow with PKCE. The code challenge
 *   method is `S256`. The page sends a fresh `state` each time and
 *   takes a code only with the `state` it sent. It asks for
 *   `audience`, every one of `scopes` and `openid`, and for no
 *   refresh token.
 * - `openid` only gets it an ID token, taken from `/oauth/token`.
 *   The page signs in only when that token's `iss` is exactly
 *   `app.issuer`, its `aud` is `app.clientId` and its `nonce` is the
 *   fresh one the page sent. It doesn't check the signature. It
 *   keeps the token in memory and never sends it to the service,
 *   and what a person may do never comes from it.
 * - The one return address is the page's own origin followed by
 *   `ADMIN_UI_PATHS.signInReturn`: exactly that for signing in,
 *   and that with only `?state=` and a value after it for coming
 *   back after signing out. The deployment setup registers that
 *   address and no other, with no wildcard.
 * - To sign out, the page lets go of its tokens and then sends the
 *   whole tab to `/v2/logout` with the app's client ID and, as
 *   `returnTo`, the return address with a fresh `state`. It sends
 *   no token, no hint and no `federated`. Signing out at the issuer
 *   counts as done only when the tab is back with that `state`,
 *   which counts once.
 * - On return, from signing in or from signing out, the page takes
 *   `code`, `state`, `error` and `error_description` out of the
 *   address before it does anything else. If it then goes back to
 *   where the person was, that is a path under `/admin/` on its own
 *   origin and nothing else.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * Signing in, keeping the token and signing out are the page's. What
 * the issuer lets the app ask for is the deployment setup's.
 */
export interface SignInDetails {
  /**
   * `null` when no sign-in app is set, which happens only in
   * development and test mode.
   */
  readonly app:
    | (SignInApp & {
        readonly audience: string;
        /** The service's read scope, then its write scope. */
        readonly scopes: readonly [string, string];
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
   * another case or no value included, is production.
   */
  readonly mode?: string;
  /** Needed in production. Default: none. */
  readonly signInApp?: SignInApp;
  /** The token check's `trustedIssuers`. */
  readonly trustedIssuers: readonly string[];
}

/**
 * What is wrong with the sign-in settings, or an empty list. The
 * host can ask before it has a database, a runner or a token check,
 * and refuses to start when the list isn't empty.
 *
 * It finds the `sign_in_app_missing` and `sign_in_app_invalid` that
 * `createAdminUiSurface` would throw for the same settings, in the
 * same words. It never throws and reads nothing else.
 *
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Not starting, and naming its own setting, are the host's.
 */
export declare function signInProblems(
  settings: SignInSettings,
): readonly AdminUiProblem[];

/**
 * The documents to register with GraphQL while the admin UI is on,
 * by ID: the runner's `responseDocument` of every operation of the
 * service, unchanged, and nothing else. It is a new, frozen object
 * of the form graphql-surface takes as `registeredDocuments`. So the
 * host registers
 * `{ ...own, ...adminDocuments(service, own) }`. Each holds one
 * operation and no introspection.
 *
 * An operation's ID is `admin-ui:` and its name, such as
 * `admin-ui:addItem`. Every ID that starts with `admin-ui:`, in that
 * case, is kept for these. `ownDocuments` are the service's own, by
 * ID, and one with such an ID is refused, so none can take another's
 * place. With the admin UI off this isn't called, and no ID is kept.
 *
 * Being registered lets nobody run a document they couldn't
 * otherwise: the runner checks scope and role on every call.
 *
 * @throws {AdminUiSetupError} An ID in `ownDocuments` starts with
 *   `admin-ui:`. Every such ID is a `document_id_reserved` problem.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * Registering them, only while the page is on, is the host's.
 */
export declare function adminDocuments(
  service: ServiceDescription,
  ownDocuments: { readonly [id: string]: string },
): Readonly<Record<string, string>>;

/** Everything `createAdminUiSurface` takes. */
export interface AdminUiSurfaceOptions {
  /** The runner's description of the service. */
  readonly service: ServiceDescription;
  /**
   * The service's one token check, the same one every other surface
   * is given.
   */
  readonly tokenCheck: TokenCheck;
  /**
   * The audience `tokenCheck` was made with, which the page asks the
   * issuer for.
   */
  readonly audience: string;
  /** The page's built files, from whoever built the page. */
  readonly files: PageFiles;
  /** As in `SignInSettings`. Needed in production. Default: none. */
  readonly signInApp?: SignInApp;
  /**
   * The same value the token check was made with. As in
   * `SignInSettings`. Default: production.
   */
  readonly mode?: string;
  /** Where failures are logged. Default: `console`. */
  readonly logger?: FailureLogger;
}

/**
 * Sets up the admin UI for one service. It opens nothing, fetches
 * nothing, and takes its own copy of `files`, so changing them later
 * changes nothing. The host doesn't call it for a service whose
 * admin UI is off.
 *
 * @throws {AdminUiSetupError} The options have a problem that
 *   `AdminUiCheck` lists, other than `document_id_reserved`. In
 *   production that includes having no sign-in app.
 *
 * `AdminUiSurface` says what is served.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * Handing over the page's files, and switching the page off, are the
 * host's.
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 */
export declare function createAdminUiSurface(
  options: AdminUiSurfaceOptions,
): AdminUiSurface;

/**
 * The admin UI of one service, ready to be mounted.
 *
 * **What is answered.** The path is the request's without its query
 * string, compared as sent: nothing in it is decoded or tidied, and
 * the query is never read. No path reaches the file system. The
 * first row that fits applies:
 *
 * | Path | Answer to GET and HEAD |
 * | --- | --- |
 * | `/admin/sign-in.json` | 200, the `SignInDetails` |
 * | `/admin/description.json` | the description, below |
 * | `/admin/` and the path of one of `files` | 200, that file |
 * | an address inside the page | 200, `index.html` |
 * | any other | the token check, then 404 |
 *
 * An address inside the page is `/admin`, or a path that starts with
 * `/admin/` and has no `.` after its last `/`, such as
 * `/admin/bookings`. It gives the page whether or not the page knows
 * that address. The page's files and the sign-in details are given
 * to anyone, and no token sent with such a request is looked at.
 *
 * Any other method, on any path, goes through the token check too,
 * and a caller then gets 405 with `Allow: GET, HEAD`. The 404 and
 * the 405 have no body. A HEAD is answered as a GET without its body.
 *
 * **The description.** With a caller it is 200 and the
 * `AdminDescription` for them, in the tenant the token check gives.
 * It is worked out for each request, and nothing of the caller is
 * kept.
 *
 * **The token check.** It is `tokenCheck.authenticate` on the
 * request's headers. Without a caller the answer is the same for
 * every path and method that needs one:
 *
 * | Token check | Answer |
 * | --- | --- |
 * | `unauthenticated` | 401, with `WWW-Authenticate: Bearer` |
 * | `notAllowed` | 403 |
 * | `badInput` | 400 |
 * | `tenantNotNamed` | 400, with the tenants to choose from |
 * | it failed | 500 |
 *
 * Each has an `AdminRefusal` as its JSON body, with the token check's
 * message, or `Unexpected error.` for the 500. The 401's body is at
 * most 1 KiB: a message that would make it longer is replaced by
 * `A valid bearer token is required.` A check that fails is logged
 * as jwt-tenant-auth's `callerOrRefusal` does. After the 500, the
 * page tries again and doesn't sign in again.
 *
 * **Bodies.** Nothing takes a request body. None is ever read,
 * parsed or waited for, and no `100 Continue` is sent, whoever
 * sends it. A request has one when, on HTTP/1.1, it is chunked or
 * states a length other than 0, and on HTTP/2, when its headers
 * don't end the stream. It is answered by the same rules, from its
 * line and headers alone, and then its connection closes on
 * HTTP/1.1, or its stream ends on HTTP/2. So it does after every
 * request the token check refuses.
 *
 * **Failures.** The description is built whole before any of its
 * answer is written, so a failure while building it is always a 500
 * and never part of a description. For any failure of this package's
 * own, the caller gets the same 500 as when the token check fails,
 * and the connection or stream ends in the same way. An answer that
 * had begun is cut off. It is logged once, at `error`, with the name
 * of the error's class and nothing else of the error or the request.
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
 * - `connect-src 'self'`, and after it the origin of the sign-in
 *   app's issuer, such as `https://example.eu.auth0.com`, when an
 *   app is set
 * - `base-uri 'none'`
 * - `form-action 'none'`
 * - `frame-ancestors 'none'`
 *
 * So the page can call the service and trade its code for a token at
 * the issuer, and nothing else. Leaving for the issuer's sign-in
 * page isn't limited by it. No answer has a CORS header or sets a
 * cookie, and JSON is sent as `application/json`.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.admin.sign-in-not-borrowed")
 * Where the page keeps the token, how it shows stored text and what
 * signing out clears are the page's.
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Which tokens are valid is the token check's.
 * @spec(partly: "framework-runtime:requirements.auth.refused-before-body")
 * Limits on a request's line, headers and time are the host's.
 */
export interface AdminUiSurface {
  /**
   * Answers one request, on HTTP/1.1 or HTTP/2. The host gives it
   * both `request` and `checkContinue` events, for the paths
   * `ADMIN_UI_PATHS.page` says. It is safe to call concurrently, and
   * resolves once the request is dealt with. It never rejects, so
   * the host has nothing to answer or log.
   */
  handle(req: NodeRequest, res: NodeResponse): Promise<void>;
}

/**
 * The JSON body of an answer to a request the token check gave no
 * caller for. It says nothing of the service.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * Which of these it is, and its message, are the token check's.
 */
export interface AdminRefusal {
  readonly message: string;
  /**
   * Only when the token is good and the request has to name its
   * tenant: the token check's `tenants`. The person picks one, and
   * the page then names it in jwt-tenant-auth's `TENANT_HEADER` on
   * every request. It may hold just one, which still isn't picked
   * for them.
   */
  readonly tenants?: readonly WireId[];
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
 * left out unless the caller's scopes have its scope and the
 * caller's roles have one of its roles. Someone who may run nothing
 * gets an empty `operations`, `types` and `entities`. Nothing says
 * that something was left out.
 *
 * It helps the page and guards nothing: the runner checks every call
 * again.
 *
 * **Running an operation.** The page sends a POST to `/graphql` on
 * its own origin, with the token as a bearer token and `tenantId` in
 * jwt-tenant-auth's `TENANT_HEADER`. The body is
 * `application/json`, an object of two members, and never holds a
 * `query`:
 *
 * - `variables`: the arguments, by name.
 * - `extensions`: `{ "persistedQuery": { "version": 1,
 *   "sha256Hash": "<documentId>" } }`. The ID goes there as it is.
 *   It isn't a hash.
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
 * records up and hiding what a record's state rules out are the
 * page's.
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
   * `refersTo` or an `actsOn` here names, and each that a listed
   * entity's label links to.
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
  /** The ID its document is registered under. Take it as it is. */
  readonly documentId: string;
  /**
   * That document's text, for the page's own cache. The page sends
   * only the ID.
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
   * In schema order, then `idempotencyKey` if it takes one. Each is
   * a variable of the document, of the same name.
   */
  readonly arguments: readonly AdminInputField[];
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
   * The existing record it acts on, or `null` when the schema and
   * the entity specs don't say. Then it is offered on no record, and
   * the person types any ID it takes.
   *
   * Its entity:
   *
   * - For a mutation, the one entity that its `performs`, `changes`
   *   and `removes` name between them. With none or several, or one
   *   that it also `creates`, it is `null`.
   * - For a query, the entity of the object type it returns
   *   directly. Otherwise, such as for a page, it is `null`.
   *
   * The record's ID goes in the one value among its arguments of
   * type `ID!` that refers to that entity itself. If none does, it
   * goes in the one of type `ID!` that is named `id` and refers to
   * nothing. The values looked at are the arguments and, at any
   * depth, the fields of an argument that is an input object, but
   * nothing in a list. When there isn't exactly one, `actsOn` is
   * `null`.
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
     * The operation is offered on a record that is in one of
     * `states` in every lifecycle listed. It isn't offered on one
     * whose state in any of them can't be read. Where the page would
     * otherwise offer it, it then says that the record's state is
     * unknown and names the operation held back, which the person
     * can still run from its own form. Empty when no state matters.
     */
    readonly allowedIn: readonly {
      readonly lifecycle: string;
      readonly states: readonly string[];
    }[];
  } | null;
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
 * - `page_file_invalid`: there is no `index.html`, or a path or a
 *   `contentType` isn't as `PageFiles` and `PageFile` say. Object:
 *   the path.
 * - `document_id_reserved`: one of the service's own documents has
 *   an ID that starts with `admin-ui:`. Object: the ID.
 * - `arguments_not_describable`: graphql-input-json-schema can't
 *   describe an operation's arguments, such as an input type that
 *   contains itself. Object: the operation's name.
 */
export type AdminUiCheck =
  | 'sign_in_app_missing'
  | 'sign_in_app_invalid'
  | 'page_file_invalid'
  | 'document_id_reserved'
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
