// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type { DescService } from '@bufbuild/protobuf';
import type { SignInApp } from 'admin-ui-surface';
import type {
  FailureRecord,
  Handler,
  ServiceDefinition,
  Surface,
} from 'graphql-command-runner';
import type {
  FailureLogger,
  FixedCallerIssuer,
  TrustedIssuer,
} from 'jwt-tenant-auth';

/**
 * What handlers and start files need from graphql-command-runner,
 * unchanged, so that a service depends on this package alone and its
 * `BadInputError` is the class the runner it is started with knows.
 * `IDEMPOTENCY_KEY_TABLE_SQL` and `OPERATION_RUN_TABLE_SQL` are for
 * whatever creates the runtime's own tables, since the service's own
 * migrations leave them out.
 *
 * Only passes them on: what each one does is in
 * graphql-command-runner's contract. The last two classes are ones
 * `startService` and `describeDeployment` pass on.
 *
 * @spec(partly: "framework-runtime:requirements.author.schema-and-handlers")
 */
export {
  BadInputError,
  newId,
  IDEMPOTENCY_KEY_TABLE_SQL,
  OPERATION_RUN_TABLE_SQL,
  ServiceDefinitionError,
  StartupCheckError,
  type Handler,
  type HandlerContext,
} from 'graphql-command-runner';

/**
 * A service as its author writes it, without its handlers: the
 * runner's `ServiceDefinition`, and what only the host needs. Nothing
 * in it depends on where the service runs.
 *
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * What the admin UI serves is admin-ui-surface's, and the page is
 * graphql-admin-ui's.
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 * What a skill holds is its author's, and installing it the setup's.
 */
export interface HostedServiceDefinition extends ServiceDefinition {
  /**
   * `false` switches a surface off for this service. Default: every
   * surface is on. At least one has to stay on.
   *
   * At the addresses of a surface that is off, a caller gets the 404
   * of any path nothing serves. A request without a valid token is
   * refused there exactly as if the surface were on. With `mcp` off
   * the login discovery document isn't served: its path then needs a
   * token like any other, so anyone can tell that MCP is off, as
   * `RunningService` says. The audience stays the same, so that
   * tokens issued before the switch still work.
   */
  readonly surfaces?: { readonly [S in Surface]?: boolean };
  /**
   * `false` switches the admin UI off for this service. Default: it
   * is on. It is always off while `graphql` is off, whatever this
   * says, and `true` is then no mistake.
   *
   * It isn't one of the `surfaces`, so it doesn't count as the one
   * that has to stay on. Its page comes with this package, and there
   * is nothing else to give for it here. In production it needs
   * `ServiceSettings.signInApp`. While it is off, all its addresses
   * need a token, and are then answered as those of a surface that is
   * off. So anyone can tell whether the admin UI is on, as
   * `RunningService` says.
   */
  readonly adminUi?: boolean;
  /**
   * The names of the schemas that handlers' unqualified names resolve
   * in. Default: `['public']`.
   *
   * The host hands them to the runner in this order, with
   * `service_runtime` added at the end. That schema is for the
   * runtime's own tables, `idempotency_key` and `operation_run`. A
   * list that names it is refused, and so is one that names
   * `record_history`, pg-record-history's own. Names are compared
   * exactly, case included, as they are used. An empty list is
   * refused too, and so is a value that isn't a list: with the
   * runtime's schema added, the runner could take either, and the
   * service's names would resolve in the runtime's schema alone.
   *
   * As pg-tenant-guard's `TenantScope` says, a schema that doesn't
   * exist is skipped. Postgres skips one the service's login may not
   * use too. The first of the others that has anything of a name, a
   * view included, is the one used. So where one of the service's
   * own schemas has the runtime's tables, as in a test database,
   * those are used. A table of the service's own by one of those
   * names stops the service wherever the runner needs its own, as
   * `StartupCheckError` says.
   *
   * Only the runner checks the rest, so a list it can't use stops
   * `startService` with a `ServiceDefinitionError` that lists
   * `schemas_invalid`, and `describeDeployment` gives it back
   * unchecked.
   */
  readonly schemas?: readonly string[];
  /**
   * The service descriptor that `buf generate` wrote from the
   * protobuf contract generated from this schema. Needed while the
   * Connect surface is on, and ignored, its name included, while it
   * is off. Its type name can't be `api` or `admin`, even with REST
   * or the admin UI off, because those paths are theirs.
   */
  readonly connectService?: DescService;
  /**
   * The Agent Skills this service hands to chats over MCP, each by
   * the name of its npm package, such as `media-wishlist-skill`.
   * Default: none, and an empty list is the same.
   *
   * Each is one of the service's own dependencies: it is listed in
   * `dependencies` in the service's `package.json`, and installed
   * like any other. A service serves what is installed for it, once
   * put online and on the computer it is developed on alike. There
   * the package may be linked in from the folder it is worked on in,
   * so that a change shows at the next start. The files are read
   * once, at the start, and never again.
   *
   * What is served is exactly the files that `files` in the skill's
   * own `package.json` names one by one, `SKILL.md` among them, each
   * at an address of its own, `skill://<name>/<path>`. Nothing is
   * served at a folder's. What that list may be, what else a skill's
   * package and its files have to be, and what its author has to see
   * to, is in mcp-tools-surface's `readSkills`. The skill's name is
   * its package's, without any `@scope/`.
   *
   * It is refused if it isn't a list of packages' names, each with 1
   * to 64 lower-case letters a to z, digits and single hyphens
   * between them after any scope, if two of them are the same but for
   * the scope, or if it names any while `mcp` is off. `startService`
   * and `checkSkills` also refuse one that isn't in `dependencies`,
   * isn't installed, or was installed by another name than its own.
   * They look for it from the folder the process runs in, which has
   * to be that of the service's `package.json`, as it is under `npm
   * start`.
   */
  readonly skills?: readonly string[];
}

/**
 * A whole service, ready to start.
 *
 * A service's package exports it as `service` from its main entry
 * (`"."` in the package's `exports`), and importing that entry starts
 * nothing and reads no settings. The start file is another file,
 * which imports `service` from there. So a setup finds any service
 * the same way, by importing `service` from the package's main entry,
 * and describes it with `describeDeployment`.
 */
export interface HostedService extends HostedServiceDefinition {
  /** One handler per query and mutation, by the operation's name. */
  readonly handlers: { readonly [operation: string]: Handler };
}

/**
 * Where and how one copy of a service runs. All of it but `logger` is
 * JSON. `settingsFromEnvironment` reads it from the environment;
 * `startService` itself never reads a setting from there.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.web-app-address")
 * It takes its public address from here alone and uses it on every
 * surface. Nothing here is particular to a web.app address yet.
 */
export interface ServiceSettings {
  /**
   * The service's one database address: a `postgres://` or
   * `postgresql://` URL, which mean the same, with the service's own
   * login, one that owns no tables. One pool of at most 10
   * connections to it runs the startup check and every operation.
   *
   * Each service has a database of its own. Two services must never
   * share one, since they would share the runtime's tables: each
   * other's remembered results, and one record of who ran what
   * that can't be told apart afterwards. Nothing here can tell, so
   * whoever sets the address sees to that.
   *
   * It has to reach Postgres itself and not a connection pooler such
   * as PgBouncer. Nothing here can tell the two apart, so whoever
   * sets it sees to that.
   *
   * In production mode it has to say `sslmode=verify-full`, so that
   * the server's certificate is checked against Node's bundled
   * certificate authorities, unless the host is a loopback IP
   * address. A hosting provider's own URL often says less, such as
   * `sslmode=require`. It is then refused, so a setup has to change
   * that part.
   *
   * In production, the service doesn't start against a remote
   * database if Node trusts any authority beyond its bundled list,
   * however that was added.
   *
   * The host parses the URL once and gives the driver the parsed
   * settings, never the text. In every mode a URL is refused if
   * `sslmode` appears other than exactly once, if it names more than
   * one host (in the authority or in a `host` or `hostaddr`
   * parameter), or if it has a query parameter other than `sslmode`,
   * `channel_binding` and `application_name`, so `sslrootcert` is
   * refused too. The loopback exception goes by the one host the
   * driver connects to.
   */
  readonly databaseUrl: string;
  /**
   * Where callers reach the service, such as
   * `https://wishlist.example.org`: an https origin, with no path but
   * an optional `/`, and no query, fragment or credentials. In
   * development and test mode it may also be http, on `localhost` or
   * a loopback IP address.
   *
   * The service's one audience is
   * `new URL(publicAddress).origin + '/mcp'`, so every token has to
   * be issued for that address, whichever surface it is used on. That
   * puts the host in lower case and drops a final `/` and a default
   * port: `https://Wishlist.Example.org:443/` gives
   * `https://wishlist.example.org/mcp`. Wherever this contract says
   * the public address, it means that origin.
   *
   * The service takes its own address from here alone, never from a
   * request's `Host` or forwarded headers.
   *
   * Each service has its own origin. Two services must never share
   * one, since they would share an audience and accept each other's
   * tokens.
   */
  readonly publicAddress: string;
  /**
   * The issuers whose tokens are accepted, at least one, under the
   * rules of jwt-tenant-auth's `TokenCheckSettings`. While `mcp` is
   * on, the login discovery document that lists them, as the bytes of
   * the body sent, has to be at most 2048 bytes, in every mode. More
   * or longer issuers than that are refused.
   */
  readonly trustedIssuers: readonly TrustedIssuer[];
  /**
   * The issuers whose every token counts as one fixed caller, such as
   * a script that runs with nobody present, under the rules of
   * jwt-tenant-auth's `TokenCheckSettings`. They are handed to the
   * token check unchanged. Who such a caller is, with which tenant,
   * roles and scopes, comes from here alone. Default: none, and an
   * empty list is the same.
   *
   * An entry the token check refuses stops the service, one with a
   * member it doesn't know included. One whose `lastDay` has passed
   * doesn't: the service starts, and only that issuer's tokens are
   * refused.
   */
  readonly fixedCallerIssuers?: readonly FixedCallerIssuer[];
  /**
   * The app at one of the `trustedIssuers` that the admin UI's page
   * signs people in with, under the rules of admin-ui-surface's
   * `SignInApp`. It holds no secret, and anyone can read it from the
   * service.
   *
   * While the admin UI is on, the service doesn't start in production
   * without it, and one that breaks a rule stops it in every mode.
   * So does one whose sign-in details, as the bytes of the body sent,
   * are over 2048 bytes. Ignored, and not checked, while the admin UI
   * is off.
   */
  readonly signInApp?: SignInApp;
  /**
   * The port to serve HTTP/1.1 on, in plain HTTP without TLS. Left
   * out, HTTP/1.1 isn't served. 0 takes any free port.
   */
  readonly http1Port?: number;
  /**
   * The port to serve HTTP/2 on, in plain HTTP without TLS and
   * without an upgrade
   * from HTTP/1.1: a client has to speak HTTP/2 from the first byte,
   * as native gRPC does. Left out, HTTP/2 isn't served. 0 takes any
   * free port.
   *
   * At least one of the two ports has to be given. Unless both are 0
   * they have to differ.
   */
  readonly http2Port?: number;
  /**
   * The most bytes the service takes of one request's body, whether
   * or not the request says how long it is. A whole number, at least
   * 1. Default: 1048576 (1 MiB).
   *
   * It holds for the bytes as sent and again for what they
   * decompress to, whatever the encoding, on every surface.
   * Decompression stops as soon as its output passes the limit, and
   * the body is refused; nothing decompresses a whole body before
   * measuring it. A surface that can't stop decompression there
   * refuses compressed bodies, after the token check.
   */
  readonly maxRequestBodyBytes?: number;
  /**
   * How many seconds a request may take to arrive in full, from its
   * first byte to the last of its body. More than 0 and at most 3600.
   * Default: 30.
   */
  readonly requestTimeoutSeconds?: number;
  /**
   * Exactly `development` or `test` names that mode. Anything else,
   * another case or no value included, is production. One mode goes
   * to the token check, to every surface and to the admin UI.
   *
   * In development and test mode the service listens on `127.0.0.1`
   * only, and in production mode on every address. Since both ports
   * speak plain HTTP, bearer tokens cross the hop to the service
   * unencrypted: in production it needs a TLS front end, such as
   * Cloud Run's, that is the only way to reach it.
   *
   * In development and test mode nothing on the service's ports
   * issues a token or accepts one from a cookie. jwt-tenant-auth's
   * local issuer publishes only its keys over HTTP.
   */
  readonly mode?: string;
  /**
   * Where the service logs. Default: `console.error` and
   * `console.warn`. A logger that throws changes nothing for a
   * caller.
   */
  readonly logger?: FailureLogger;
}

/**
 * Reads a service's settings from environment variables, for its
 * start file:
 *
 * ```ts
 * await startService(service, settingsFromEnvironment(process.env));
 * ```
 *
 * | Variable | Setting | Value |
 * | --- | --- | --- |
 * | `DATABASE_URL` | `databaseUrl` | as is |
 * | `PUBLIC_ADDRESS` | `publicAddress` | as is |
 * | `TRUSTED_ISSUERS` | `trustedIssuers` | a JSON list |
 * | `FIXED_CALLER_ISSUERS` | `fixedCallerIssuers` | a JSON list |
 * | `HTTP1_PORT` | `http1Port` | digits |
 * | `HTTP2_PORT` | `http2Port` | digits |
 * | `MAX_REQUEST_BODY_BYTES` | `maxRequestBodyBytes` | digits |
 * | `REQUEST_TIMEOUT_SECONDS` | `requestTimeoutSeconds` | digits |
 * | `SIGN_IN_APP` | `signInApp` | a JSON object |
 *
 * The first three are required. `SIGN_IN_APP` is needed too by a
 * service whose admin UI is on, but this function isn't told the
 * service, so it is `startService` that refuses without it. It looks
 * like this:
 * `{"issuer":"https://example.eu.auth0.com/","clientId":"abc123"}`.
 * A variable that is empty or only white space counts as missing.
 *
 * When neither `HTTP1_PORT` nor `HTTP2_PORT` is there, `PORT`, which
 * Cloud Run sets, is the HTTP/1.1 port. So a service that should
 * speak HTTP/2 there, which native gRPC needs, is given `HTTP2_PORT`
 * with the container's port, and `PORT` is then ignored.
 *
 * No variable gives the mode, so a service started this way is in
 * production. To run one for development or tests, its start file
 * adds `mode` to the result in code. `logger` is added the same way.
 *
 * Reads only `environment`, and only these names. It checks that the
 * values can be read; `startService` checks the rest.
 *
 * @throws {ServiceConfigurationError} A required variable is missing,
 *   or one isn't in the form above. It names every such variable.
 *
 * Creating the variables and their values is the deployment setup's.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.one-run-from-code")
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 */
export declare function settingsFromEnvironment(environment: {
  readonly [variable: string]: string | undefined;
}): ServiceSettings;

/** One setting that `settingsFromEnvironment` reads. */
export interface SettingDescription {
  /** Its name in `ServiceSettings`. */
  readonly setting: Exclude<keyof ServiceSettings, 'mode' | 'logger'>;
  /** The environment variable it is read from. */
  readonly variable: string;
  /**
   * Whether the service refuses to start without it, whatever else is
   * set. It is false for both ports, but the service needs a port:
   * `HTTP1_PORT`, `HTTP2_PORT` or both, or else the platform's
   * `PORT`, which then is the HTTP/1.1 port. When either of the two
   * is set, `PORT` is ignored.
   *
   * For `signInApp` it is true exactly when the service's admin UI is
   * on, since a service started from the environment is in
   * production.
   */
  readonly required: boolean;
  /**
   * Whether its value holds a credential, and so belongs in a secret
   * store: true for the database URL and false for the rest.
   */
  readonly secret: boolean;
}

/**
 * A table that every tenant reads, and who may change it, from its
 * entity spec's `written-by`. It is one of the `sharedEntities` that
 * the runner's `describeService` gives, with `table` as `name` and
 * `add`, `change` and `remove` as `insert`, `update` and `delete`,
 * the names in pg-tenant-guard's `SharedTable`. An empty list means
 * nobody. The service's login gets `SELECT` on the table, and
 * `INSERT`, `UPDATE` or `DELETE` unless that one is an empty list,
 * and no other right on it. A setup takes away any of those three
 * that is no longer listed. It takes away all three on every other
 * table in `schemas` with no `tenant_id`, such as one that left the
 * list.
 *
 * Unlike a `SharedTable` it names no schema, because only the
 * database can tell. The service takes the first of the
 * description's `schemas` that its login may use and that has
 * anything of this name in `pg_class`, a view included. A setup
 * looks the name up the same way, compared exactly, after the
 * migrations and after it has given the login `USAGE` on the
 * schemas. What counts is what the service's login may use, not the
 * user the setup runs as. A setup never looks in `runtimeSchema`,
 * where the service would look last.
 *
 * A setup grants only on an ordinary table that has no `tenant_id`,
 * is no partition and no inheritance parent or child, and has
 * row-level security enabled and forced. It looks up and checks every
 * table here before it grants on any, in one transaction. If one is
 * missing or anything else, it changes no right on any table and
 * stops. Its SQL names the schema it found and quotes both names.
 * Whoever makes a `SharedTable` of this adds that `schema`, which
 * would otherwise be `public`.
 */
export interface SharedTableDescription {
  /** The table's exact name: the entity's key in snake_case. */
  readonly name: string;
  /** The roles that may add rows, or any caller of any tenant. */
  readonly insert: readonly string[] | 'everyone';
  /** The roles that may change rows. */
  readonly update: readonly string[];
  /** The roles that may remove rows. */
  readonly delete: readonly string[];
}

/**
 * What a deployment setup needs to know of a service. All of it is
 * plain JSON, so it can be printed by one process and read by
 * another. It holds no setting's value.
 */
export interface DeploymentDescription {
  /** The service's `name`, such as `media-wishlist`. */
  readonly name: string;
  /**
   * The service's scopes, as the runner names them. `admin` decides
   * which of a caller's roles count. It is for whatever sets up
   * sign-in and the callers of `fixedCallerIssuers`, and is never
   * shown to a chat client.
   */
  readonly scopes: {
    readonly read: string;
    readonly write: string;
    readonly admin: string;
  };
  /** The values of the schema's `Role` enum, in order. */
  readonly roles: readonly {
    readonly name: string;
    readonly description: string | null;
  }[];
  /**
   * What follows the origin of `publicAddress` in the service's one
   * audience, which is what an issuer has to call this service. Build
   * it as `new URL(publicAddress).origin + audiencePath`, because
   * tokens are compared with it exactly as written. For
   * `https://wishlist.example.org/` it is
   * `https://wishlist.example.org/mcp`.
   */
  readonly audiencePath: '/mcp';
  /**
   * The surfaces that are on, always in the order `graphql`, `rest`,
   * `jsonrpc`, `connect`, `mcp`.
   */
  readonly surfaces: readonly Surface[];
  /**
   * `null` when the service's admin UI is off, whether by its own
   * switch or because GraphQL is off. Otherwise the setting
   * `signInApp` names the app its page signs people in with, and the
   * setup sees to it that there is one. The admin pages of several
   * services may share one app, which then belongs to none of them.
   *
   * That app is a public one, with no secret. The setup lets it use
   * the authorization code flow with PKCE and refresh tokens, and
   * nothing else: no implicit or password grant. Its refresh tokens
   * rotate: each is replaced when it is used, and using an old one
   * later ends every token that came from the same sign-in. The page
   * keeps its refresh token in memory only.
   * As admin-ui-surface's `SignInDetails` says, the page always asks
   * for the service's audience, all three of its `scopes`,
   * `openid` and `offline_access`, and signs in only at an issuer
   * whose endpoints are on the issuer's own origin.
   *
   * `signInReturnPath` is what follows the origin of `publicAddress`
   * in the one address of this service that the app may send a person
   * back to, for signing in and after signing out. Build it as
   * `new URL(publicAddress).origin + signInReturnPath`. The app
   * allows that one address for each service that shares it, and no
   * other and no wildcard. For `https://wishlist.example.org` it is
   * `https://wishlist.example.org/admin/`.
   */
  readonly adminUi: { readonly signInReturnPath: '/admin/' } | null;
  /**
   * The npm packages of the skills the service hands out, as it names
   * them, in its order. Empty when there is none. A setup puts them
   * online with the service's other dependencies, after `checkSkills`
   * has looked at them. Whether they are installed isn't looked at
   * here.
   */
  readonly skills: readonly string[];
  /**
   * The database schemas of the service's own, in its order, or
   * `['public']`. Neither `runtimeSchema` nor `record_history` is
   * ever one of them. They aren't checked further here. After the
   * migrations, the setup gives the service's login `USAGE` on each
   * one that exists, and never `CREATE`.
   */
  readonly schemas: readonly string[];
  /**
   * The schema for the runtime's own tables, the same for every
   * service. `startService` hands the runner `schemas` and then this
   * one. Whoever makes the tables makes the schema too, and runs
   * their SQL with `search_path` set to it alone. The service's
   * login gets `USAGE` on the schema, on each table the rights the
   * runner states, and nothing more there: never the rights a
   * tenant table of the service's own gets.
   *
   * The service's own schemas come first. So a table of the runtime's
   * that already sits in one of them stays the one used until it is
   * moved here with its rows. The setup never leaves one there beside
   * one here, since the service would go on using the old one and
   * nothing would say so. It looks for that on every run, after the
   * migrations, and stops when it finds both.
   */
  readonly runtimeSchema: 'service_runtime';
  /**
   * Each table that every tenant reads: one for each entity whose
   * spec has `belongs-to: every-tenant`, in the order of
   * `entitySpecs`. The rest of the service's tables without a
   * `tenant_id` are read-only to it. Empty when there is none.
   */
  readonly sharedTables: readonly SharedTableDescription[];
  /**
   * The most database connections one copy of the service holds at
   * once, from its start to its stop: 10. So a setup can see to it
   * that this times the most copies it allows, plus the login that
   * runs the migrations, stays under the database's own limit.
   */
  readonly maxDatabaseConnections: number;
  /**
   * Every setting `settingsFromEnvironment` reads, in the order of
   * its table. `PORT` isn't listed, since the platform sets it and a
   * setup doesn't. On a platform that does, a setup sets neither port
   * for HTTP/1.1, and for HTTP/2 sets `HTTP2_PORT` to the port the
   * platform sends requests to.
   */
  readonly settings: readonly SettingDescription[];
}

/**
 * Describes a service without starting it, for a setup that puts it
 * online. It is told which service by being given the value the
 * service's own module exports (see `HostedService`); it finds and
 * loads nothing itself.
 *
 * Needs no handlers, settings, database or network, reads no
 * environment variable, and gives no way to run an operation. It
 * never looks at `handlers` if there are any, so a service it
 * describes can still be refused by `startService`. The same service
 * always gives an equal description.
 *
 * Importing the service's module runs the service's code. So do that,
 * and call this, in a process that holds none of the setup's
 * credentials, and pass the description on as JSON.
 *
 * @throws {ServiceDefinitionError} The runner's own error, unchanged:
 *   the definition has a problem that the runner's `describeService`
 *   finds.
 * @throws {ServiceConfigurationError} `surfaces`, `adminUi`,
 *   `connectService` or `skills` breaks a rule
 *   `HostedServiceDefinition` gives, or `schemas` isn't a list, is
 *   empty, or names `service_runtime` or `record_history`, and that
 *   problem's `name` is `schemas`.
 *
 * Doing something with the description, and running the service's
 * migrations, which it says nothing about, are the setup's.
 *
 * @spec(partly: "framework-runtime:requirements.deploy.one-run-from-code")
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 * @spec(partly: "framework-runtime:requirements.author.ids-say-their-record")
 * Finding an ID that doesn't say its record is the runner's, and
 * whatever its `describeService` finds is thrown here.
 */
export declare function describeDeployment(
  service: HostedServiceDefinition,
): DeploymentDescription;

/**
 * Checks a service's skills without starting it, for a setup, before
 * anything goes online. It looks for them just as `startService`
 * does, from the folder the process runs in, which has to be that of
 * the service's `package.json`, and resolves when the service could
 * start with them. For a service that names no skill it looks at
 * nothing, and resolves.
 *
 * It only reads the service's `package.json`, that of each skill, and
 * the files named there. It runs nothing in a skill, serves nothing,
 * and needs no handlers, settings, database or network. As with
 * `describeDeployment`, call it in a process that holds none of the
 * setup's credentials.
 *
 * @throws {ServiceDefinitionError} (by rejecting) As for
 *   `describeDeployment`.
 * @throws {ServiceConfigurationError} (by rejecting) As for
 *   `describeDeployment`, or a skill's package isn't among the
 *   service's `dependencies`, isn't installed, or is there by another
 *   name than its own.
 * @throws {Error} (by rejecting) mcp-tools-surface's own error,
 *   unchanged: a skill or its package isn't in order, such as when a
 *   file it names isn't there or holds the name of the service's
 *   admin scope. Its message says what is wrong with every such
 *   skill, each on a line of its own.
 *
 * What makes a skill in order is mcp-tools-surface's. Deploying the
 * packages as they are installed here, and stopping when this
 * rejects, are the setup's.
 *
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 */
export declare function checkSkills(
  service: HostedServiceDefinition,
): Promise<void>;

/** One thing wrong with a service's configuration. */
export interface ConfigurationProblem {
  /**
   * What it is about: a field of `ServiceSettings` or
   * `HostedServiceDefinition`, such as `publicAddress` or
   * `surfaces.grpc`, or, from `settingsFromEnvironment`, the
   * variable, such as `PUBLIC_ADDRESS`.
   */
  readonly name: string;
  /**
   * Names it again and says what is wrong. It never repeats the value
   * given. Written for people and may change; match on `name`.
   */
  readonly message: string;
}

/**
 * A service's settings, or what its definition says to the host,
 * can't be used. The message holds every problem's `message`, each on
 * a line of its own, and no setting's value, so it is safe to log.
 *
 * Covers only the configuration. A database the tenant wall doesn't
 * hold is refused by the runner's errors, as `startService` says.
 *
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.tenancy.unguarded-table-refused")
 */
export declare class ServiceConfigurationError extends Error {
  constructor(problems: readonly ConfigurationProblem[]);
  readonly name: 'ServiceConfigurationError';
  /** Every problem found, at least one. */
  readonly problems: readonly ConfigurationProblem[];
}

/**
 * Starts a service: checks everything, then listens. It does these in
 * order, and the first that fails rejects:
 *
 * 1. The settings and the host's part of the definition are checked,
 *    types included, because they may come from JSON. The package of
 *    each skill is looked for.
 * 2. The runner checks the definition and the handlers, and then the
 *    database, on the pool the handlers will use. This happens
 *    whichever surfaces are off.
 * 3. The skills the service names are read and checked, each surface
 *    that is on is set up, and then the admin UI if it is on.
 * 4. The ports are opened. When this resolves, the service answers on
 *    every port it was given.
 *
 * No port opens before steps 1 to 3 have passed. When it rejects,
 * nothing is left listening and no database connection is left open.
 * No error it rejects with holds a database URL or a password.
 *
 * From then until it is closed, the process getting `SIGTERM`, as a
 * host such as Cloud Run sends before it stops a container, calls
 * `close`. No other signal is handled.
 *
 * From when the ports open until `close` resolves, the host handles
 * `uncaughtException` and `unhandledRejection`. Each such error is
 * logged as a `RequestFailureRecord` with `surface: null` and
 * `processError: true`. The first one starts `close`, and the
 * process ends with exit code 1 when `close` resolves. Later ones
 * during that close are logged and change nothing else. Before the
 * ports open and after `close` resolves, the host installs no such
 * handler; an error that escapes before the ports open rejects
 * `startService`.
 *
 * Apart from that one case the host never exits the process: it
 * ends by itself once `close` is done, unless the service's own code
 * keeps it running.
 *
 * @throws {ServiceConfigurationError} (by rejecting) A setting breaks
 *   a rule that `ServiceSettings` gives, such as no
 *   `databaseUrl` or no port, an issuer breaks a rule of the
 *   token check's, `surfaces`, `adminUi`, `connectService` or
 *   `skills` breaks a rule that `HostedServiceDefinition` gives, or
 *   `schemas` isn't a list, is empty, or names `service_runtime` or
 *   `record_history`, and that problem's `name` is `schemas`. For an
 *   issuer the problem's `name` is the list the entry is in,
 *   `trustedIssuers` or `fixedCallerIssuers`. It is
 *   `fixedCallerIssuers` too for an `issuer` that is in both lists. A
 *   production service whose admin UI is on and that has no
 *   `signInApp` is refused too. That problem's `name` is `signInApp`,
 *   and so it is in every mode for one that isn't an object. For one
 *   that breaks a rule it is `signInApp.issuer` or
 *   `signInApp.clientId`. For sign-in details over 2048 bytes it is
 *   `signInApp`, and for a login discovery document over 2048 bytes,
 *   `trustedIssuers`, whichever setting made it long. Both are
 *   measured in step 1, with the service's `name` as given.
 * @throws {ServiceDefinitionError} (by rejecting) The runner's own
 *   error, unchanged: such as operations and handlers that don't
 *   match one to one, with every mismatch named, or `schemas` it
 *   can't use.
 * @throws {StartupCheckError} (by rejecting) The runner's own error,
 *   unchanged: it couldn't vouch for the database, such as when
 *   `databaseUrl` can't be reached, the database is full, or it
 *   gives no connection within 10 seconds.
 * @throws {TenantWallError} (by rejecting) pg-tenant-guard's own
 *   error, unchanged: a table the wall isn't really on, or a login
 *   that it doesn't hold, named with the reason. This package doesn't
 *   export the class, so tell it by its `name`, `TenantWallError`.
 * @throws {AdminUiSetupError} (by rejecting) admin-ui-surface's own
 *   error, unchanged, when the admin UI is on and can't be set up for
 *   this service. It comes from step 3, so never before
 *   the database has passed, and is never about `signInApp`. This
 *   package doesn't export the class, so tell it by its `name`,
 *   `AdminUiSetupError`.
 * @throws {Error} (by rejecting) A surface's own error, unchanged,
 *   when that surface can't serve this service, such as when
 *   `connectService` no longer matches the schema, or when a file
 *   of a skill is missing or a skill isn't in order. For the skills
 *   it is the error `checkSkills` gives.
 * @throws {Error} (by rejecting) Node's own error when a port can't
 *   be opened, with its `code`, such as `EADDRINUSE`.
 *
 * Leaves to the runner and pg-tenant-guard finding what is wrong with
 * a service, its tables and its login. `RunningService` says what is
 * served, and what is left to the surfaces.
 *
 * @spec(partly: "framework-runtime:requirements.author.schema-and-handlers")
 * @spec(partly: "framework-runtime:requirements.tenancy.unguarded-table-refused")
 * @spec(partly: "framework-runtime:requirements.tenancy.privileged-login-refused")
 * @spec(partly: "framework-runtime:requirements.deploy.one-run-from-code")
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 */
export declare function startService(
  service: HostedService,
  settings: ServiceSettings,
): Promise<RunningService>;

/**
 * What the host logs, as the details of one `error` line, about a
 * failure of the service's own outside any operation. It holds
 * nothing from the request and no error's message, because either can
 * hold a token or a stored value.
 *
 * It is the one form for every surface's failures and the host's
 * own, including an error that escaped everything else (see
 * `startService`). Only an operation's failure, which the runner
 * describes, and a token check's have forms of their own, as
 * `RunningService` says.
 *
 * @spec(partly: "framework-runtime:requirements.errors.no-internals")
 */
export interface RequestFailureRecord {
  /**
   * The surface the request was for, or `null` if for none, the admin
   * UI included.
   */
  readonly surface: Surface | null;
  /** The error and its causes, in the form the runner logs them. */
  readonly errors: FailureRecord['errors'];
  /**
   * True only for an error that escaped everything else, which
   * closes the service, so an operator can tell it from a failed
   * request.
   */
  readonly processError: boolean;
}

/**
 * A service that is listening. Both ports, where there are two, serve
 * the same surfaces with the same token check and the same database
 * pool.
 *
 * **The token check.** The host checks a request's token once, from
 * its headers, before it looks at which surface the request is for.
 * Only the requests under "Served without a token" skip that. No
 * surface checks a token itself. The host hands it one of three
 * things: the caller, a valid token's tenants when none is chosen
 * yet, or a refusal.
 *
 * - With a caller, the surface answers.
 * - With no tenant chosen, MCP and the admin UI's description may
 *   say which tenants there are, and run nothing. Every other
 *   surface refuses the request as bad input.
 * - With a refusal, nothing runs and no body is taken. The answer is
 *   written in the form that "The form of a refusal" gives for the
 *   path.
 *
 * The caller of a token from one of `fixedCallerIssuers` is a caller
 * like any other. No surface is told which kind it has, and no
 * document of the service shows anyone that there are such issuers.
 * How a request's token is answered never shows that one is there, or
 * has ended, to someone who has neither its key nor a token it
 * signed. Whoever has such a token may be told that it has expired or
 * that its issuer has ended. A token that names one of them and isn't
 * signed by its key gets the same answer, message included, as a
 * token that names an issuer the service doesn't trust. The token
 * check gives both the same refusal, as jwt-tenant-auth's
 * `TokenCheck` says. The host adds nothing that tells them apart: it
 * never reads what a token says, and what it and the surfaces answer
 * comes from the token check's result alone. How long an answer takes
 * is no part of this: an issuer's name is no secret, and knowing that
 * a key exists gives nothing without its private half.
 *
 * No surface gets the token check itself, or anything the request
 * held in an `Authorization` header. Before the host hands a request
 * on, it takes every such header off it, wherever Node keeps them,
 * the raw list included. Where there was at least one it leaves a
 * single `Authorization` header with an empty value, so that a
 * refusal can still depend on whether one was sent. A surface tells
 * that by the header being there, whatever its value, and never by
 * the value. A request served without a token is left with none.
 * The host keeps the token for that request's own tenant function
 * alone, and lets go of it when the request ends.
 *
 * The admin UI's page files and sign-in details are the one case
 * where a surface gets a request with none of the three. For a
 * request under "Served without a token" on the admin UI's paths, the
 * host runs no token check and calls a separate entry of
 * admin-ui-surface. That entry is given no caller, token, token check
 * or description of the service, and can give only the page's files
 * and the sign-in details. It never reads a body. Asked for anything
 * else, it answers an internal error. A token sent with such a
 * request is not checked, not read and not passed on, so the answer
 * is the same with a good token, a bad one or none. The entry that
 * gives the description takes one of the three, like every surface's.
 * No other surface has a second entry.
 *
 * The caller is worked out anew for each request, and on HTTP/2 for
 * each call. It is frozen, and never kept for a connection or an MCP
 * session. For a tool call that names its tenant, MCP is given a
 * function that takes the tenant's ID, in the form jwt-tenant-auth
 * gives, and returns the caller there or a refusal. It is bound to
 * the request's own token, already checked. It never shows the token
 * or its claims, and once the request has ended it gives no caller.
 * A check that fails there is an internal error, logged as any other
 * failed token check. A `Tenant-Id` header that names another tenant
 * is bad input.
 *
 * **Which surface answers.** A request goes to a surface by its path:
 *
 * | Surface | Path |
 * | --- | --- |
 * | `graphql` | `/graphql` |
 * | `mcp` | `/mcp` |
 * | `jsonrpc` | `/jsonrpc` |
 * | `rest` | every path that starts with `/api/` |
 * | `connect` | every path that starts with `/<type name>/` |
 *
 * The type name is `connectService`'s, such as
 * `/media_wishlist.v1.MediaWishlistService/`. Only the query string
 * is cut off first. A path is otherwise compared as it was sent, case
 * included, and nothing in it is decoded or tidied, so `/graphql/`
 * and `//graphql` are served by nothing. Whatever the method, the
 * surface answers, in its own form.
 *
 * **The form of a refusal.** A refusal of someone without a valid
 * token never shows whether the path, the surface or the operation
 * exists, nor whether a surface or the admin UI is off: status,
 * headers and body are the same either way. Only what is served
 * without a token shows something, by being there. The login
 * discovery document is served only while `mcp` is on, and the admin
 * UI's page and sign-in details only while the admin UI is on, which
 * also means `graphql` is on. A stranger can tell those two things
 * about a service's surfaces and nothing else.
 *
 * So the form of every refusal by the token check goes by these fixed
 * rules, the same for every service, and the first that fits applies:
 *
 * | Path | Form |
 * | --- | --- |
 * | `/graphql`, `/mcp`, `/jsonrpc` | that surface's |
 * | starts with `/api/` | REST's |
 * | `/admin`, or starts with `/admin/` | the admin UI's |
 * | any other `/<one part>/<one part>` | Connect's |
 * | anything else | the host's, below |
 *
 * A part is one or more characters other than `/`. The table holds
 * even for a path that is routed to a surface, such as `/<type
 * name>/a/b`, which gets the host's form.
 *
 * Within a form, the answer depends only on the kind of refusal, the
 * request's method and headers and the public address, never on the
 * rest of the path or on what the service has. Each surface's package
 * writes its own form from those alone, with no service set up. The
 * host has it do so at these paths whether that surface is on or off.
 * A surface that is off gets no request and runs nothing. There, a
 * valid token with no tenant chosen is refused as bad input and no
 * tenants are listed.
 *
 * **The admin UI.** While it is on, `/admin` and every path that
 * starts with `/admin/`, compared in the same way, go to
 * admin-ui-surface, whose `AdminUiSurface` says how each is answered.
 * It is given the service's audience, mode and logger, the settings'
 * `signInApp`, and the page's built files as graphql-admin-ui ships
 * them. It is given no token check. What is said here of the surfaces
 * holds for it too.
 *
 * **The login discovery document.** While `mcp` is on, GET and HEAD
 * of `/.well-known/oauth-protected-resource/mcp` are answered 200
 * without a token, as `application/json`. For the public address
 * `https://wishlist.example.org`:
 *
 * ```json
 * {
 *   "resource": "https://wishlist.example.org/mcp",
 *   "authorization_servers": ["https://example.eu.auth0.com/"],
 *   "scopes_supported": [
 *     "media-wishlist:read",
 *     "media-wishlist:write"
 *   ],
 *   "bearer_methods_supported": ["header"]
 * }
 * ```
 *
 * The servers are the `trustedIssuers`, as written and in the
 * settings' order, and never one of `fixedCallerIssuers`. The scopes
 * are the read and the write scope. The admin scope is never among
 * them, nor in anything else the host gives the MCP surface to show.
 * The body sent is this JSON in UTF-8, in this order, with no space
 * between its parts. The MCP surface is given the document's full
 * address, at the public address, for its challenges. Nothing in it
 * ever comes from the request.
 *
 * **The skills.** Those the service's `skills` name are offered by
 * the MCP surface, as `McpSurface` there says, to every caller with a
 * valid token and to nobody else. Only the files that a skill's own
 * `package.json` names are served, each at its own address, as they
 * were installed at the start: they come from no request, no database
 * and no setting, and don't change until it starts again. No other
 * surface shows that there are any, and neither does anything served
 * without a token.
 *
 * **Served without a token.** Only GET and HEAD of these, which the
 * host knows by itself. No surface can add to them:
 *
 * - The login discovery document, while `mcp` is on.
 * - While the admin UI is on, `/admin/sign-in.json`, which says where
 *   and how to sign in, and the exact path of each of the page's
 *   built files.
 * - While the admin UI is on, `/admin` and every path that starts
 *   with `/admin/` and has no `.` after its last `/`. This is one
 *   fixed rule of the host's, the same for every service, and no
 *   setting, surface or page file changes it. The host applies it
 *   itself, to the path as sent, before it routes. Each such path
 *   gets the page's `index.html`: the same bytes and headers whatever
 *   the path, with nothing of the request in them, whether or not the
 *   page knows the address. No such path reaches the file system or
 *   picks between files. So a person can reload the page wherever
 *   they are in it, and the answer never shows which addresses the
 *   page has. A path under `/admin/` that needs a token always has a
 *   `.` after its last `/`, as `/admin/description.json` does, so
 *   none fits the rule.
 *
 * There is no open health check, and the OpenAPI document and the
 * admin UI's description of the service need a token. How much of the
 * page's files strangers can fetch is bounded by admin-ui-surface:
 * one counter for each copy of the service, which counts every answer
 * that sends a page file without a token, `index.html` at any address
 * included. A browser that already has a file may be told instead
 * that it hasn't changed, which sends no file and isn't counted.
 * Over the limit only `index.html`, which is at most 2 KiB, is still
 * sent, bounded like the answers below by the charge for each
 * request. The host adds no counter of its own and serves no page
 * file itself. Nothing else answered without a token has a body over
 * 2 KiB.
 *
 * **The host's own answers.** A caller who asks for a path nothing
 * serves, or for the discovery document's with another method, gets
 * a 404. The rest of this table is the host's form of a refusal:
 *
 * | Token check | Answer |
 * | --- | --- |
 * | `unauthenticated` | 401, with `WWW-Authenticate: Bearer` |
 * | `notAllowed` | 403 |
 * | `badInput`, `tenantNotNamed` | 400 |
 * | it failed | 500 |
 * | a caller | 404, with no body |
 *
 * The first four have the JSON body `{"message": "..."}`, with the
 * token check's message, or `Unexpected error.` for the 500. None
 * says whether the path exists, and none lists the tenants. The host
 * never picks a tenant for a request, here or for a surface.
 *
 * A refusal of a request without a valid token has a body of at
 * most 1 KiB, on the host's paths and on every surface's. On the
 * host's, a token check message that would make it longer is
 * replaced by `A valid bearer token is required.`
 *
 * **Before the token is checked.** Nothing of a request but its line
 * and headers is parsed or kept, and no `100 Continue` is sent, until
 * the host has accepted the token. After that it takes no more of a
 * body than `maxRequestBodyBytes`, on every surface, and the surface
 * refuses a longer one in its own form.
 *
 * An answer the host gives to a request that still has a body to
 * send doesn't wait for it: on HTTP/1.1 the connection then closes
 * and anything sent behind the request is never run, and on HTTP/2
 * only that call ends. A client that is still sending may see the
 * connection close before it can read the answer. HTTP/1.1 requests
 * sent on one connection without waiting for answers run one at a
 * time, in order, and a ninth waiting closes the connection.
 *
 * **Limits before a surface sees the request:**
 *
 * - A request's line and headers take at most 16 KiB together. On
 *   HTTP/1.1 they have to arrive within 10 seconds, or
 *   `requestTimeoutSeconds` if that is less.
 * - A request that hasn't arrived in full in `requestTimeoutSeconds`
 *   is ended at most 2 seconds later, whatever surface it is for.
 * - On HTTP/1.1, one over a limit, or not well-formed, is answered
 *   with a bare 408, 431 or 400 when nothing was answered yet, and
 *   the connection closes. One that gives both a `Content-Length` and
 *   a `Transfer-Encoding` isn't well-formed. A kept-open connection
 *   closes after 5 seconds with no request.
 * - On HTTP/2 the 16 KiB counts the decoded header list, not the
 *   compressed bytes. The host checks each call's decoded headers
 *   itself and resets a call over 16 KiB, before any token check,
 *   whether or not the client has acknowledged the server's settings.
 *   Until then Node may hold up to 64 KiB of one header block. A
 *   connection has the same 10 seconds from opening to deliver its
 *   first complete header block, and is closed otherwise. A later
 *   one that starts with no call open has what is left of the 30
 *   seconds below. One that starts while another call on the
 *   connection is open has no deadline of its own, but its size and
 *   the connection's calls and memory are bounded.
 * - On HTTP/2, a call without a valid token ends as soon as its
 *   answer is written, without waiting for the rest of the request.
 *   When the client doesn't take the answer, the call is reset 5
 *   seconds after the token was refused. The login discovery document
 *   is held to the same, and so are the admin UI's sign-in details
 *   and its page files of at most 1 KiB.
 * - The admin UI's page files over 1 KiB have longer, since a slow
 *   line may need it, on both protocols: 60 seconds from when the
 *   answer began. One not fully taken by then is cut off: on HTTP/2
 *   its call is reset, and on HTTP/1.1 its connection closes.
 *   On HTTP/1.1 a smaller one's connection closes too if it isn't
 *   fully taken by then.
 * - On HTTP/2, one over a limit has its call reset, and the
 *   connection's other calls go on. One connection has at most 100
 *   calls open, and one more is refused in a way that says it can be
 *   retried. A call still open 60 seconds after
 *   `requestTimeoutSeconds` have passed since it began is reset,
 *   whatever it is waiting for; its operation may still commit. A
 *   connection closes after 30 seconds with no call open. If a header
 *   block was begun on it and not finished, or its client hasn't
 *   closed its side, the service closes it a second later. One whose
 *   client resets more than 1000 calls in a burst, or then more than
 *   33 a second, is closed.
 *
 * **A full database.** A call waits at most 10 seconds for a database
 * connection, whether the database doesn't answer or all 10 of the
 * pool's are busy, and no longer once the database refuses it. It
 * then fails as an internal error, in its surface's form, and its
 * operation never runs. It is logged as an operation's failure is.
 * The startup check waits no longer than that for its connection
 * either, and `startService` then rejects. Nobody without a valid
 * token can make the service ask for a database connection.
 *
 * **Failures.** When a surface fails without answering, the caller
 * gets a 500 with `{"message": "Unexpected error."}`, and one that
 * had begun its answer has it cut off. Either is logged once, as a
 * `RequestFailureRecord`. A surface that has already dealt with its
 * answer may still report a failure to the host, as the MCP surface
 * does by rejecting. The host catches that, logs it once in the same
 * form and writes nothing more to that answer. The service goes on.
 * An operation's failure is logged once too, at `error`, with the
 * runner's `FailureRecord` as the details. A token check that fails
 * is logged as jwt-tenant-auth's `callerOrRefusal` does. A request
 * that isn't well-formed, or is over a limit, is logged at `warn` at
 * most, by a fixed code and never with what was sent.
 *
 * The same logger goes to every surface. Every line that goes
 * through it is cleaned, whichever part wrote it: anything in the
 * form of a signed JWT, and the value after the word `Bearer`, is
 * taken out, by the rules `callerOrRefusal` gives, and so is every
 * `postgres://` or `postgresql://` URL, whole, up to the next white
 * space or quote, leaving only the scheme. The host gives the
 * database driver, and every dependency that takes a logger or a
 * notice handler, the service's logger or none. Database notices are
 * dropped. A line a dependency writes straight to the console isn't
 * seen, and so isn't cleaned.
 *
 * Leaves to the surfaces: writing each its own form of a refusal, the
 * MCP challenges, stopping decompression at `maxRequestBodyBytes`,
 * keeping the body of their own 401 within 1 KiB, running GraphQL
 * documents, and answering operations and their failures. GraphQL
 * runs any document a caller with a valid token sends, in every mode,
 * introspection included, so the host registers none and keeps no
 * document IDs. The runner holds every document to its limits before
 * it runs, and without a valid token none is parsed.
 *
 * @spec(partly: "framework-runtime:requirements.author.schema-and-handlers")
 * @spec(partly: "framework-runtime:requirements.auth.valid-token")
 * @spec(partly: "framework-runtime:requirements.auth.refused-before-body")
 * @spec(partly: "framework-runtime:requirements.limits.request-body")
 * @spec(partly: "framework-runtime:requirements.errors.no-internals")
 * @spec(partly: "framework-runtime:requirements.mcp.login-discovery")
 * @spec(partly: "framework-runtime:requirements.graphql.any-document-with-a-token")
 * @spec(partly: "framework-runtime:requirements.admin.generated-from-contract")
 * @spec(partly: "framework-runtime:requirements.mcp.skills-served")
 */
export interface RunningService {
  /** The HTTP/1.1 port it took, or `null` if it serves none. */
  readonly http1Port: number | null;
  /** The HTTP/2 port it took, or `null` if it serves none. */
  readonly http2Port: number | null;
  /**
   * Stops taking connections and calls, lets the calls in flight
   * finish, and closes the database pool. A call still open after 6
   * seconds is cut off, and its operation may still have committed.
   * Resolves once all of it is closed, within 8 seconds, and never
   * rejects. That leaves 2 of the 10 seconds Cloud Run gives a
   * container to stop. Calling it again gives the same promise.
   */
  close(): Promise<void>;
}
