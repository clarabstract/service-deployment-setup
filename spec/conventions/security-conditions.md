# Security conditions on service-deployment-setup

Copied as written from the security review of 2026-12-10, whose decisions are final. Ones marked [plan] are already in the plan. A4 and A7 to A9 are from the review of 2026-12-14. Not to be edited.

## Runner question: can the wall check pass wrongly through a pooler?

Yes, in three ways. The plan already has the right shape (check on a direct connection, then check the login and database of the handlers' pool), but doesn't say how the two are matched.

1. **Wrong target.** A pooler can map a client to another user or database than the one it asked for, and a direct address can simply be set to another database. The check then passes on a database the handlers don't use. Comparing names isn't enough: two Neon branches of one project have the same database and role names.
2. **Leftover state.** Neon's pooler runs in transaction mode and doesn't reset a server connection between clients, so a `SET ROLE` or `search_path` left by someone else applies to the check. `current_user` can then name a safe role while the login is privileged, and an unqualified table name can resolve to another table.
3. **A wall that's right in the catalogue but walked around at run time.** A temporary table is searched before every other schema. If a handler commits `CREATE TEMP TABLE` under a tenant table's name, it stays on that pooled connection and has no policy. The next tenant's queries read it. No startup check can see this. It is a handler mistake, not hostile SQL, so the no-go doesn't exclude it.

Conditions:

- **R1.** The check runs in one transaction, refers to objects by schema or OID, and refuses if `session_user` differs from `current_user`. It checks the attributes and memberships of `session_user`, including roles it could `SET ROLE` to.
- **R2.** The runner proves both connections reach the same live database. While the direct connection holds a transaction-level advisory lock on a random 64-bit key, the pool must fail to take the same key in a transaction. If the pool gets the lock, startup is refused. Advisory locks belong to one database on one server, so this tells branches and replicas apart. It also needs the same `session_user` on both.
- **R3.** The startup check refuses a login that has `TEMPORARY` on the database or `CREATE` on any schema. `PUBLIC` has `TEMPORARY` by default, so the setup must revoke it (D2).
- **R4.** Every transaction sets tenant, user, role and `search_path` locally at its start, so leftovers from an earlier client never apply.

Remaining risk, accepted: a pooler spreading one address over several databases could show the proof one and the handlers another. The setup rules this out by taking both addresses from one Neon endpoint (D3).

Runner notes 1 and 2 are consistent with the plan. They weren't checked against code, because the bundle has none. Note 2 doesn't make describing safe to run beside admin credentials: see D1.

## solution-spec.components.service-deployment-setup

**Approve with conditions.** The ownership split is sound, especially keeping the migration login from the service and making the service's login without a way past the wall.

- **D1. Describe without credentials.** Describing a service loads its code and dependencies, whose top-level code runs. It must run in a child process whose environment holds none of the setup's credentials. Otherwise one bad dependency gets the Auth0, Google and Neon admin credentials.
- **D2. The service's login is made with SQL,** not Neon's API, console or provider role resource. Roles made those ways join `neon_superuser`, which has `BYPASSRLS`. The login isn't a member of any other role, has no `BYPASSRLS`, `CREATEROLE`, `CREATEDB`, `TEMPORARY` or schema `CREATE`, and gets only the table rights it needs. The setup revokes `TEMPORARY` from `PUBLIC`.
- **D3. [plan] The direct address given to the service carries the service's login,** never the migration login. Both addresses come from one endpoint. The plan's "the direct one for migrations and the startup wall check" can be read as one shared secret. Reword: "the pooled and direct database addresses for the service's login, and a direct one for migrations".
- **D4. Own identity on Google Cloud.** The service runs as its own service account, with no project roles and read access only to its own secrets.
- **D5.** Retired on 2026-12-22 and replaced by D8 (see below): there is no billing stop any more.
- **D6. Migrate, then start a new revision,** so the wall check runs against the migrated tables before it serves. If the check fails, the run fails and the earlier revision isn't called good.
- **D7. The service starts in production mode.** The setup never sets a development or testing setting, and deploys the image by digest.

## solution-spec.connections.setup-configures-auth0

**Approve with conditions.** Auth0's defaults are looser than the plan's intent: a new API lets every first-party app get a token for a signed-in user.

- **A1. Set both access policies explicitly** on each service's API: user access and client access are both `require_client_grant`. Only the owner's app and the script's app get a grant, with named scopes. Third-party apps get no default permission.
- **A2. Dynamic client registration stays off.** See O1.
- **A3. The membership Action matches the owner by Auth0 user ID,** never by email. Anyone may sign up, so anyone could sign up with the owner's address. Anyone it doesn't recognise gets no user ID and no tenants. If the Action fails, login is denied.
- **A4.** The API has RBAC off (`enforce_policies` false) and a token dialect that adds no `permissions` claim (not one ending in `_authz`), both set explicitly. The setup creates no Auth0 roles and assigns no Auth0 permissions. The tenant's default audience is left empty.
- **A5. Least grant types.** The owner's app: authorization code with PKCE and refresh tokens, exact redirect addresses. The script's app: client credentials only. No password or implicit grant, including for the check.
- **A6. Short tokens.** Access tokens last one hour by default, because there is no revocation. Refresh tokens rotate. The setup's own Management API credential lists only the scopes it uses.
- **A7.** Every grant lists its scopes by name. `allow_all_scopes` is never used, and no grant or default permission is made for third-party apps. The setup reads the API's access policies, RBAC setting and dialect, and every grant on the API, back from Auth0. The run fails if any differs, or if a grant exists that it didn't make.
- **A8.** "Allow Skipping User Consent" is set explicitly, and off by default. It is turned on only when the owner says in the setup's input that every first-party app in the Auth0 tenant is theirs. The setup never infers this. It lists the tenant's first-party apps in its output so the owner can check.
- **A9.** No Action the setup installs changes a token's scopes. For MCP sign-in, the setup turns on only what the owner's own app needs, such as the resource parameter compatibility profile. It doesn't make any connection domain-level, turn on RBAC or add the `permissions` claim, whatever Auth0's MCP guide shows.

Tenant settings are shared by every service on the tenant. The setup must refuse, not overwrite, if a tenant setting already differs from what it needs.

## requirements.deploy.no-credential-kept

**Approve with conditions.** It can be met with current tools, but contradicts another requirement.

- **C1. [plan] Fix the contradiction.** It says the credentials the setup makes are readable only by the service or Auth0's Actions. The script's credential (only-intended-callers) and the migration login fit neither. The safe reading: each credential is readable only by the party that uses it and the owner's own vendor accounts. Proposed second sentence:

  > Each credential the setup makes is readable only by what uses it (the service, Auth0's Actions or the service's script) and through the owner's own vendor accounts; the ones the setup runs with are handed to it for one run and not kept.

  The script's credential stays in Auth0 or Secret Manager for the owner to fetch. The migration login's password is fetched per run. Neither is ever printed.
- **C2. No secret enters state or a plan file.** `sensitive` isn't enough: it still stores the value. Use write-only arguments and ephemeral resources: `secrets_wo` on Auth0 Actions, `client_secret_wo` on Auth0 client credentials, and Neon's ephemeral role and connection resources from the official provider. Don't grant `read:client_keys` or `read:client_credentials`, because the provider then reads the secret back into state. If one has no such route, handle it outside OpenTofu.
- **C3. State encryption is extra, never the reason a secret may be in state.** Its passphrase would be one more kept credential.
- **C4. Run credentials come through the environment or a short-lived login,** not arguments or files. Debug logging is off, and SQL errors don't echo a statement that sets a password. A test searches state, backup, plan and output for every secret made in the run.

## requirements.deploy.only-intended-callers

**Approve with conditions.** One gap: "register a client ... none of that gets them a token" fails if registration is open. A stranger registers a client and sends the owner its consent page. If the owner agrees, the stranger holds a token with the owner's rights.

- **O1. Dynamic client registration is off.** MCP clients use the owner's app, registered by the setup. The statement may stay as it is: it then holds because registering fails.
- **O2. The outside check tests refusals, not only success:** an unknown user or client, a scope that wasn't granted, a token for another API, and registration. A check that can't run counts as failed. It deletes whatever it creates, and never prints a token.
- **O3. Automatic checks use the script's credential.** A stranger's sign-in can't be tested without a browser, so the run asserts the Auth0 settings behind it (A1 to A5) by reading them back.


Copied as written from the security review of 2026-12-15, whose decisions are final. Ones marked [plan] change the plan's text. Not to be edited.

## solution-spec.connections.setup-configures-auth0 (conditions A10 to A14, security decisions of 2026-12-15)

Plan, connection `setup-configures-auth0`. Add these conditions:

> - **A10. One source for shared values.** The setup takes the claim namespace and the service's audience once each, and gives the same strings to the service's token check, to the API's identifier in Auth0 and to both stub Actions. It also gives the household ID to both Actions from one value. No one types any of these twice.
> - **A11. Nothing else in the token path.** The setup reads the Actions bound to `post-login` and `credentials-exchange`, and any enabled Rules and Hooks, back from Auth0. The run fails if it finds one it didn't install, or if it can't read any of these lists. The one exception is an item the owner names by its ID in the setup's input. Naming it is the owner's statement that the item writes no claim in the namespace, adds no scope, links no accounts and doesn't change a login's primary user. The setup never infers this, and lists every named item in its output. It never removes, replaces or reorders a binding it didn't make.
> - **A12. The installed stub is the reviewed stub.** The post-login Action is bound to `post-login` and the credentials-exchange Action to `credentials-exchange`, each once. The setup reads both back. The run fails unless each one's deployed code is exactly the package's file, its runtime and trigger version are the ones the stub's contract gives, all its changes are deployed, and every secret its handler needs is listed by name.

Reasons and limits:

- A11 refuses unknown Actions rather than inspecting them, because reading code can't prove what it writes. An Action can also add scopes in a way that "bypasses RBAC, application access policies, and consent" ([login trigger](https://auth0.com/docs/customize/actions/explore-triggers/signup-and-login-triggers/login-trigger), **[vendor]**), which would undo A1 and A7.
- Rules and Hooks count because they still run on older tenants: Rules until 2028-01-31 and Hooks until 2027-04-30. Tenants created since 2023-10-16 can't have them ([Rules](https://auth0.com/docs/customize/rules), [Hooks](https://auth0.com/docs/customize/hooks), **[vendor]**).
- Another service's copy of the stub on the same tenant also has to be named. Its secrets can't be read, so the setup can't tell which service it is for.
- A12 checks secrets by name only, because Auth0 never returns their values ([bindings](https://auth0.com/docs/api/management/v2/actions/patch-bindings), **[vendor]**). A14 covers wrong values.
- These checks hold only when the setup runs. An Action added by hand later goes unnoticed until the next run. That is accepted, because adding one takes administrator access to the tenant.

Plan, connection `setup-configures-auth0`. Add:

> - **A13. One API per refresh token.** The owner's app has no multi-resource refresh token policy. The setup reads this back, and the run fails if there is one.
> - **A14. Prove the stub on the real tenant before relying on it.** On every run, the automatic check gets a token with the script's credential and fails unless the service's own token check finds the script's user ID, the household as default tenant and the role `SCRIPT` alone. Once at first install, and again whenever the owner's login ID, the owner's internal user ID, the household ID, the owner's app, the namespace, the audience or the stub's code changes, the owner signs in through their app and then refreshes the token. The service's own token check must find in both tokens the owner's user ID, the household as default tenant and the role `CHAT` alone, for this service's audience. The same check includes a sign-in with a second login that isn't the owner's, whose token must have no claim in the namespace. Until all of this has passed, the setup reports the stub as unproven. No token is printed or kept.

The owner's part needs a browser, so it is a manual step. This fits O3, which already says a sign-in can't be tested automatically.

Plan. A11 already bars Actions, Rules and Hooks that link accounts. Add to A14:

> At the same time, the owner confirms in Auth0 that their user has no linked identity they don't control, and that nothing links accounts automatically.


Copied as written from the security review of 2026-12-16, whose decisions are final. Ones marked [plan] are already in the plan. Not to be edited. The review of 2026-12-22, further down, amends V1, keeps V8 in a new form as T4, and replaces L3 to L5 with K3 and K4.

## Answers to the two questions

**1. No, "as the least" isn't enough: the plan should name D2's other rules.** They belong in the setup's own `owns` line, because most of them are the setup's and not pg-tenant-guard's. The startup wall check lets through a login that breaks D2. It doesn't look at `CREATEROLE`, at `CREATEDB` or at most table rights. It also accepts membership of any role that isn't a superuser, has no `BYPASSRLS` and owns no tenant table. L1 and L2 give the wording.

**2. Yes, it's fine, and the token check runs in the setup's own process.**

- **D1 isn't touched.** D1 keeps the *service's* code away from the setup's credentials. jwt-tenant-auth is here the setup's own dependency, loaded from the setup's own install (V1). The child process that describes the service has ended by then, and never gets a token.
- **A real token is a credential, but using one in a run isn't keeping it.** Until it expires, whoever holds it can call the service as that caller. The no-credential-kept rule therefore covers it. Holding it in memory for the check is allowed. Writing it anywhere isn't (V5, V6).

## solution-spec.connections.setup-proves-tokens

**Approved with conditions.** Using the real check, and not a copy of its rules, is right. But its result alone can't prove everything A14 asks for (V4).

- **V1. The setup uses its own copy of jwt-tenant-auth,** pinned in its own lock file. It never loads the copy in the service's folder, which would run the service's dependencies beside the setup's credentials. The setup reads the version the service's lock file names, as data. If the two versions differ, the stub stays reported as unproven and the output names both.
- **V2. [plan] Use the setup's own values.** A bad dependency could make the description name another issuer, other keys or development mode. So the audience, issuer, key address and namespace come from what the setup itself configured, and the description can't replace them. The setup gives the service the same values. It passes no `mode` and none of the test hooks (`now`, `elapsed`, `fetch`).
- **V3. The settings are checked early.** `createTokenCheck` runs on them before the setup creates anything, so a bad namespace or issuer stops the run while nothing exists.
- **V4. [plan] Check the claims too, not only the result.** The token check can't show two things A14 requires:
  - *The household is marked as default.* With one tenant listed and no default marked, `authenticate` still gives that tenant.
  - *A second login's token has no claim in the namespace.* `unauthenticated` is also the result for a token that is expired, meant for another service or badly signed.

  So the setup also decodes the payload of each token it got directly from Auth0 over TLS:
  - **The script's token, and both of the owner's (from the sign-in and from the refresh):** the check must return the expected caller, with no `Tenant-Id` header sent. The claims in the namespace must be exactly the three expected, with the expected values.
  - **Second login's token:** `iss`, `aud` and `exp` must be right for this service, the result must be `unauthenticated`, and no claim's name may start with the namespace. If Auth0 gives no token, this part is unproven, not passed.

  Decoding only adds to the check and never replaces it. An `IssuerKeysUnavailableError` proves nothing: retry, then leave the stub unproven.
- **V5. Tokens stay in memory.** No token, client secret, authorization code or PKCE verifier goes into a file, command argument, environment variable, OpenTofu value, log, error text or output. A failed check names the claim that was wrong and prints no token. The test in C4 searches for these too.
- **V6. The owner's latest refresh token is revoked when the check ends,** whether it passed or failed, and also if the refresh step itself failed. It outlives the access token, and after a failure nobody would know it exists. If revoking fails, the run says so and tells the owner where to do it. With one Auth0 tenant setting on, revoking also ends every other refresh token the owner has for the same app and service, so their working chat connection would have to sign in again. The setup says this before the sign-in starts. Access tokens can't be revoked, so they end by expiry (one hour, A6).
- **V7. The script's credential is read where the script itself reads it,** on each run and into memory only. The setup makes no second copy, and OpenTofu doesn't read it back (C2).
- **V8. The sign-ins for the check are locked down.** They use the authorization code flow with PKCE and a fresh `state` that is checked on return. The redirect goes to one exact address on `127.0.0.1` (A5), where the setup listens only while it waits. That address is added to the app for the check and removed when it ends, failed or not. The second login's sign-in asks for no refresh token.

**[plan]** The `uses` become:

> - set up the token check in production mode, with the same settings the setup gives the service
> - authenticate a request's headers
> - the names and shapes of the claims, and the forms of an ID and of the claims' namespace

**[plan]** In service-deployment-setup's `does-not`, replace "keep a credential past a run, or write one into its state" with:

> keep past a run a credential it runs with or a token it gets for its checks, or write any credential into its state

## solution-spec.connections.setup-follows-login-rules

**Approved with conditions.** Taking pg-tenant-guard's list as a minimum is right: a login it refuses would stop the service from starting.

- **L1. [plan] Name the setup's own rules in its `owns`.** Replace "the service's login, made without a way past the wall or the right to make tables, temporary ones included" with:

  > the service's login, made with SQL and a member of no other role, with no way past the wall, no right to make roles, databases, schemas or tables, temporary ones included, and only the table rights the service needs

- **L2. [plan] Reword the connection's `uses`:**

  > what the startup wall check refuses in a service's login, which the setup's login must pass as well as meeting the setup's own rules

- **L3. Least rights.** On tables, the login gets no more than `SELECT`, `INSERT`, `UPDATE` and `DELETE`, only on the service's own tables. It never gets `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN`, the right to grant, or any right on the table that records migrations. Besides those it has only `CONNECT` on its database, `USAGE` on the service's schemas, and the use of sequences its tables need. If the contract gives a service a way to ask for fewer table rights, the setup grants only those.
- **L4. Read the login back on every run,** after the migrations and before the new revision starts, because a migration can grant rights too. The run fails if the catalogue shows a role membership, `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB`, `REPLICATION`, or a right beyond L3 on the database, a schema, a table or a sequence, including one given through `PUBLIC`. Postgres's own catalogue schemas, and functions, are outside this comparison (L5 covers functions). The service's own startup check still runs (D6) and doesn't replace this.
- **L5. No function that walks round the wall.** The same step fails the run if the database has a `SECURITY DEFINER` function owned by a superuser or a `BYPASSRLS` role, unless Postgres or an extension put it there. pg-tenant-guard's contract says it doesn't check these, and that such a function gets round the forced policy. The setup makes this likely: if the role that runs the migrations is made through Neon's API, it has `BYPASSRLS` through `neon_superuser`, and any function its migrations make is open to every login by default.

Why the gap matters: on Postgres 15, a login with `CREATEROLE` can grant itself the role that owns the tables. Postgres also has built-in roles, such as `pg_execute_server_program`, that aren't superusers but can be used to become one. The startup check would accept a login with either.


Copied as written from the security review of 2026-12-22, whose decisions are final. Ones marked [plan] are already in the plan, and ones marked [contract] change this package's contract. Not to be edited.

| Item | Decision | Conditions |
| --- | --- | --- |
| Question 1: does D5 still apply? Who may lift or raise the cap, and what rights setting it needs | D5 retired, replaced by D8 | D8 |
| billing-stop-differs-from-d5 | Settled by D8. The draft at eb2c669 already says no unlink identity is made | D8 |
| secret-access-ops-uncapped | No change to how secrets are delivered. The cost is a stays-free matter for Clara | B1 |
| spend-cap-coverage-unverified | Agreed, and met by the draft at eb2c669, except for one check | B2 |
| Plan: the setup's `owns` lines on the role, login, migrations, key table and grants | Approved with conditions | K1 to K7 |
| Plan: connections.setup-makes-key-table | Approved with conditions | K1, K2 |
| The three key-table questions | Answered below | K1 to K7 |
| Credentials made once, remade only when missing or broken | Approved with conditions | R1 |
| D6 when a rerun starts no new revision | Holds, with one condition | D6a |
| Migrations recorded in `applied_migrations` | Approved with conditions | K5 |
| Added: the service's own token check | Approved with conditions. V1 amended | T1 to T3 |
| Added: the sign-in check's loopback address | V8 kept in a new form | T4 |

## D5, the spend cap and the rights around it

**D5 is retired, not met.** D5 limited an identity that unlinks billing, and kept its trigger from being public. The setup now makes neither, so D5 has nothing to bind. Its purpose carries over to the cap:

> **D8. The spend cap replaces the billing stop.**
> - The setup makes no identity, function or trigger with any billing or budget permission.
> - It sets the cap with the owner's own run credential, and never lifts a tripped cap or raises one.
> - Nothing it makes can raise or remove the cap. The service's account has no role on the project (D4), and the setup reads that back on every run.
> - Setting the cap needs only the project-level budget permissions Google lists: `resourcemanager.projects.get`, `billing.resourcebudgets.read`, `billing.resourcebudgets.write` and `billing.resourcebudgets.configureSpendCap`. The contract names these as the least the owner's credential needs, and never asks for Billing Account Administrator.
>
> D5 no longer applies.

**Accepted, and the contract should say it in its cap entry.** Anyone can trip the cap with traffic, and then every service in the project stops answering until the next month. requirements.deploy.stays-free asks for exactly this, and the owner accepted the cap alone on 2026-12-22. That the cap covers only Cloud Run, acts after a delay and sets no limit on overage are stays-free matters for Clara.

## secret-access-ops-uncapped

The finding's first suggestion wouldn't help. Google says an environment-variable secret is read at instance start, and a mounted one each time the file is read. Either way, every new instance reads it at least once.

- **B1.** The database addresses stay in Secret Manager. They are never written into the service's settings to save reads, because such a value lands in OpenTofu's state (against C2) and in the revision's configuration, which project viewers can read. Mounted files and pinned environment variables are equally acceptable.

The draft at eb2c669 now names this third possible charge. Accepting it, or bounding it some other way, is Clara's decision.

## spend-cap-coverage-unverified

The draft at eb2c669 already says Google compares the cap with estimated list prices without credits, and lists what can still be charged. The remaining condition:

- **B2.** The check from outside also measures the body of the refusal to a request with no token. It fails if the body is over 1 KiB. This bounds the egress strangers can cause whether or not the cap counts it. Keeping that body small is the runtime host's job, and this check is how the setup holds the host to it.

## The key table, grants and migrations

### Question: must the key table's SQL come from the setup's own pinned copy of the runner?

**No.** Either copy is acceptable, and the contract may choose.

- **K1.** The SQL is taken as a file and never by importing the runner's code. Wherever it comes from, it runs as the table owner, so it is trusted exactly as the service's migrations are. The contract says this outright. The key table gets at most what K2 allows, whatever the runner's file names.

### Question: does every table get SELECT, INSERT, UPDATE and DELETE?

**No.** The draft at eb2c669 grants all four on "every table" in the named schemas. That has to change.

- **K2. Grants by kind of object, in the schemas the description names:**
  - **Tenant tables** (ordinary or partitioned tables with `tenant_id`): `SELECT`, `INSERT`, `UPDATE` and `DELETE`, and the use of their sequences.
  - **Other ordinary or partitioned tables:** `SELECT` only, since a write there is seen by every household.
  - **Views:** `SELECT` only, and only on views with `security_invoker` on. A view without it runs as its owner, and that owner may bypass the wall.
  - **The key table:** what the runner names, at most `SELECT` and `INSERT`, since keys are never changed or forgotten.
  - **Materialized views, foreign tables and the migrations' record:** nothing.

  Besides those, the login has only `CONNECT` on the database and `USAGE` on the named schemas, plus what `PUBLIC` has by default on Postgres's own catalogues and built-in functions. It never gets `TRUNCATE`, `REFERENCES`, `TRIGGER`, `MAINTAIN` or the right to grant.

**[plan]** Replace the key-table line in the setup's `owns` with:

> making the runner's key table, and making every grant to the service's login, so that no migration grants anything. The grants are: select, insert, update and delete on tenant tables in the schemas the service names, and use of their sequences; select only on those schemas' other tables and invoker-rights views; on the key table what the runner states, at most select and insert; nothing on the migrations' own record

**[contract]** The draft's entry for the service's login says the same in place of "may select, insert, update and delete in every table, and may use every sequence".

### Question: may a service's SQL files run as the role that owns the tables?

**Yes, and that doesn't contradict tenant-wall.** That constraint says the service connects as a role that owns no tables and migrations run as *another*. The table owner is that other role, and the draft keeps its credential from the running service. The draft at eb2c669 also no longer runs any service code to migrate, which settles D1 for that step.

- **K3. Revoke, re-grant, read back.** After the migrations, the setup revokes everything from the login in the named schemas, grants K2, and reads the result back. The read-back covers the database, the named schemas and every object in them. The run ends with code `5` if the login:
  - owns any object;
  - is a member of any role;
  - has `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB` or `REPLICATION`; or
  - holds a right beyond K2, including through `PUBLIC`.

  A grant takes effect at once for the revision already serving, so code `5` ("must not be relied on") is the right outcome, not `4`. This replaces L3 and L4.
- **K4. No `SECURITY DEFINER` function.** The run fails if the database holds a `SECURITY DEFINER` function that no extension owns, judged by its `pg_depend` entry. The contract tells service authors that no migration and no runner SQL may make one. The role that runs them is, or can become, a `BYPASSRLS` role, so such a function would get round the wall, and pg-tenant-guard doesn't check them. This replaces L5.
- **K5. The migrations' record.**
  - The `service_deployment_setup` schema is never one the description names. If the description names it, the run is refused.
  - The login has no right on that schema or anything in it.
  - If an applied file's hash differs from the one recorded, the run stops before any file runs, and that file is neither run again nor skipped.
  - A file that is recorded but missing from the folder also stops the run.
- **K6.** The migration files are read only from the one folder the plan names, as data, in name order. A name that leaves the folder, through a link or otherwise, is refused.
- **K7.** The startup wall check still runs before the new revision serves (D6), and it doesn't replace K3 or K4.

## Credentials made once, remade only when missing or broken

**Approved with conditions.** For one owner, no routine rotation is acceptable. A suspected leak still has to be answerable.

- **R1. The owner can force a remake** of each of the three credentials, by an option of `apply`. A remake voids the old credential at once: a new password on the service's login, a new Auth0 client secret, and the old Secret Manager version destroyed. A new revision then starts, so the running service stops using the old one.

## D6 when a rerun starts no new revision

**It holds when nothing in the database changed.** The draft at eb2c669 starts a new revision only when the image, a setting or a credential differs.

- **D6a.** A run that applies any migration, or changes the key table or any grant, also starts a new revision, even with the same image. Only a new revision runs the startup wall check against the changed tables.

## Added: the service's own token check

The draft runs the service's own copy of jwt-tenant-auth in a child process that gets the token and none of the setup's credentials. **V1 is amended to allow this.** In such a child, D1's worry doesn't arise. A dependency that lied there could fake a pass only if the service's code were already compromised, and then no check of the setup's would help.

- **T1.** The child gets only access tokens, through standard input. It never gets a refresh token or a secret, and it ends when the check ends. It gets the issuer, audience and namespace from the setup (A10, V2), never from the description.
- **T2. [contract]** The draft says that with no `Tenant-Id` header "the tenant it finds is the default". That's not so: with one tenant listed and no default marked, the check still finds that tenant. A14 asks for the default to be marked. Replace "Decoding a token never counts as finding a caller." with:

  > Decoding a token never replaces the token check. For the script's token and both of the owner's, after the check finds the caller, the setup decodes the token and sees that the household is marked as the default tenant. The second login's token, received straight from Auth0 in this run, must give `unauthenticated` from the check. The setup also decodes it and sees that its issuer is the tenant's, its audience includes the service's, it hasn't expired, its subject isn't `owner.auth0-user-id`, and no claim's name starts with the namespace.

- **T3.** Before `confirm-sign-in` revokes the refresh tokens, it tells the owner one thing. With Auth0's "Refresh Token Revocation Deletes Grant" setting on, revoking also ends the owner's other refresh tokens for the same app and audience, such as a working chat sign-in.

## Added: the sign-in check's loopback address

The draft keeps `http://127.0.0.1:8976/callback` registered on the owner's app for good. The app is public and has no secret. A stranger can start a sign-in with its client ID, this address and their own PKCE challenge, and send the owner the link. Whatever program holds port 8976 on the owner's machine then gets a code the stranger can redeem. That program may belong to another user of the same machine. With consent skipped there is no prompt. The setup is a public package, so this can't be dismissed as a single-user PC.

- **T4.** `apply` registers the address only while the stub is unproven, and the next `apply` after a sign-in record exists removes it. `confirm-sign-in` listens on `127.0.0.1` only, and only while it waits. It fails if it can't bind the port. It sends a fresh `state` and checks it. The second login asks for no refresh token.

## Addendum: the 2026-12-21 choices in the draft at 58a8b3f

The draft asked whether "earlier conditions stand" covers these choices. Each is ruled on here.

| Choice | Ruling |
| --- | --- |
| Namespace derived from the address (the address followed by `/`) | Approved. It is unique per service and meets jwt-tenant-auth's namespace rules. Each of these changes the namespace, so each triggers a new sign-in check: a change of address under `--new-api`, or adding or removing a custom domain. The sign-in record already includes the namespace |
| The setup's Auth0 credential with exactly the scopes it uses | Approved. It goes beyond A6, which asked only for no more than it uses. It keeps C2's refusal of `read:client_keys` and `read:client_credentials` |
| The script's secret made by the setup and kept in Secret Manager | Approved. C1 allows it. The service's account can't read it (D4). It is set through a write-only route (C2). R1's forced remake covers it |
| The resource parameter compatibility profile turned on from Auth0's default, while a tenant with dynamic registration on or a default audience is refused | Approved. A9 names the profile, and A2 and A4 call for the two refusals. The profile is tenant-wide, so stdout says the setup changed it, and the setup never turns it off again |
| `apply` ending `0` while the stub is unproven | Approved, as A14 decided: the script's path is proven on every run, and stdout puts "unproven" first. Code `0` means only that the service is online |
| A failed check leaving the service running | **Change required: F1** |
| Refresh tokens ending after 15 days idle, 30 in all | Approved. They rotate (A6), and access tokens still last one hour |
| Cloud Run's request logs not stored | Approved as an accepted risk. Refused requests leave no trace in the project, apart from what the service itself logs. That record is kept for stays-free |

- **F1. A check that finds a stranger getting in closes the service.** It applies when a part of the check from outside that should be refused gets through. That covers a token for an app with no grant, an ungranted scope, a token for another API, and a registered client. It also applies when the read-back finds a grant, Action, Rule or Hook that isn't the setup's and isn't named. In those cases the run sets the Cloud Run service to take no traffic from the internet before it ends with code `5`. The next `apply` whose checks all pass opens it again. A check that merely couldn't run, such as when a vendor's API is down, still ends with code `5` and leaves the service running. Code `5` alone leaves open the very door the check found, and Auth0's settings are shared, so rolling back to the previous revision wouldn't close it.

## Addendum: the key table conflict with the runner's contract

The runner's contract (in the service-surfaces-host bundle) says `IDEMPOTENCY_KEY_TABLE_SQL` is an exported string. It also says the login needs `SELECT`, `INSERT` and `UPDATE` on the table, and fails `key_table_unusable` otherwise. Both conflict with K1 and K2 above, which are amended here:

- **K1, amended. Where the key table's SQL comes from.** The setup takes the string from one of two places:
  - from its own pinned copy of graphql-command-runner, imported in the setup's process, which is the setup's own dependency like any other; or
  - from the description, printed by the child process that has none of the setup's credentials (D1).

  It never imports the copy in the service's folder into a process that holds credentials. "Read as a file" is withdrawn. The SQL runs as the table owner with `search_path` set to the first schema the description names, and is trusted exactly as the service's migrations are. If the setup's copy and the service's copy differ, the service's startup check refuses the table (`key_table_unusable`), so the mismatch fails closed.
- **K2, amended. The key table gets `SELECT`, `INSERT` and `UPDATE`,** as the runner's contract states, and never `DELETE`, `TRUNCATE` or anything else in K2's "never" list. `UPDATE` stays inside the tenant wall, since the table is a tenant table with the forced policy, so it reaches only the calling household's keys. The plan wording in K2 becomes "on the key table what the runner states, never delete", in place of "at most select and insert".
- **K3** compares the login against K2 as amended.

The runner's own text, "Running it, and the grant, are the service's migrations'", conflicts with the plan line that the setup makes the key table and every grant "so that no migration has to". The runner's contract should follow the plan. That is a note for the runner's thread, not a security condition.

## Addendum: F1 in the draft at 5c780dd

- **(1) Opening the service only for the checks that call it: acceptable, with an order.**
  - If the service was closed by an earlier F1, the run opens it only after every check that doesn't call the service has passed: the Auth0 read-back, and the token refusals that need only Auth0.
  - It opens for the calls alone, and closes again before ending if any F1 failure is found, in those calls or earlier.
  - A service that was open at the start is never closed and reopened just to run the checks.
- **(2) `confirm-sign-in` closes the service too.** A stranger's token carrying claims in the namespace means someone else holds the household's rights. Telling the owner isn't enough, because the service would stay open to that stranger until the owner acts.
  - `confirm-sign-in` takes `GOOGLE_OAUTH_ACCESS_TOKEN` from the environment, as `apply` does, used for this run and not kept. It uses it for one thing only: on this failure, to set the service to take no internet traffic.
  - It also writes a failed-check record in `state-dir`, holding no token. While that record is newer than the last passed sign-in check, `apply` keeps the service closed and reports why.
  - The service opens again only after a later `confirm-sign-in` passes, followed by an `apply`.
  - If the token is missing or can't close the service, `confirm-sign-in` still ends with code `5`, says plainly that the service is open to a stranger, and tells the owner to close it.

## Addendum: PUBLIC's default rights on new functions and types (draft 80400dc)

**Allowed, these two only.** Postgres gives `PUBLIC` `EXECUTE` on every new function and procedure, and `USAGE` on every new type and domain, so as K3 is worded an enum or a trigger function ends the run with code `5`. Neither right gives the login anything:

- A function without `SECURITY DEFINER` runs with the caller's rights, so the login can do through it only what K2 already lets it do, inside the wall. K4 already bars `SECURITY DEFINER` functions that no extension owns, and allows the extension-owned ones; `PUBLIC`'s `EXECUTE` on those is part of what K4 accepts.
- `USAGE` on a type holds no data.

K3's last bullet becomes:

> holds a right beyond K2, including through `PUBLIC`, other than `PUBLIC`'s default `EXECUTE` on functions and procedures and `USAGE` on types and domains in the named schemas. Any other right through `PUBLIC`, on a table, view, sequence, schema or the database, still ends the run with code `5`.

**[plan]** Where the plan lists what the login may hold, add: "and `PUBLIC`'s default rights to call functions and use types in those schemas".

**[contract]** In the draft's entry for the service's login, after "It has no other right, so no `TRUNCATE`", add: "`PUBLIC`'s default rights to call functions and use types in those schemas are left as they are; a function that runs with its owner's rights is refused (K4)."

**For information, both accepted:** remaking the database password now also ends the sessions open under the old one, which is what a remake is for. The database is marked changed before any change is made, and the mark stays until a new revision starts, which fails safe: an interrupted run is never taken for an unchanged one (D6a).

## Addendum: the four questions from the attention pass (draft 22a7612)

The earlier questions in QUESTIONS.md were answered above. D5 is replaced by D8; for the key table, grants and migrations, see K1, K2 and the question under them.

### 1. A permanent http loopback address in `owner.redirect-urls`

**Allowed when the owner names it, with conditions.** T4's risk applies to any http loopback address that stays registered on the owner's app, not only to 8976. The app is public, consent is skipped, and whatever program holds that port on the owner's machine receives a code that a stranger who started the sign-in can redeem. But some clients the owner may use, such as a desktop chat client, can only take a loopback redirect. So the risk is the owner's to take, knowingly:

- **T5.** `init` writes no http address into `owner.redirect-urls`.
- `http://127.0.0.1:8976/callback` can't be listed there: the run is refused, since T4 keeps that address only while the stub is unproven.
- For each http loopback address listed, `apply` says in stdout that any program on that machine that can listen on that port, including one run by another user, could receive a sign-in code without a prompt.
- Each address gives an exact port. That is already required, since wildcards are refused.

**[contract]** Add to `owner.redirect-urls`: "`http://127.0.0.1:8976/callback` can't be listed. For each http address listed, `apply` warns that a program on that machine listening on its port could receive a sign-in code without a prompt."

### 2. `script.access`, its default and the owner's scopes

**Approved as drafted.** The script's app gets only the read scope unless the owner asks for more, which is the least it needs by default. The owner's app always gets both scopes. That gives nothing beyond what the owner's role already allows, because roles, not scopes, decide what each operation lets a caller do. The script's credential is its client secret, made and kept as V7 and R1 say.

### 3. The login's two addresses and V7

**Yes, V7 covers them too.** The addresses hold the login's password. **V7, amended:**

> The script's credential and the login's two addresses are read from Secret Manager on each run, into memory only. The setup makes no second copy of them: not on disk, not in OpenTofu's state, not in stdout and not in any record. It tests the addresses with `sslmode=verify-full` and closes the connections before the run ends. From a driver error while testing them, it keeps only the error's code, since the message can quote the address. Neither credential is given to a child process other than the one that needs it.

### 4. The check from outside

**All three accepted, with conditions.**

- **`GET /` answered with an empty `404` as proof of being let in: accepted.** The host answers an unserved path only after the token check, with no body (H4), so an empty `404` means the token passed. In the same run, the call with no token must get a `401`. Otherwise the `404` proves nothing and the check fails, as drafted. The claims are proved separately, by the service's own token check.
- **A token without the asked-for scope counts as refused: accepted, with one more check.** A token Auth0 gives in that case must hold no scope beyond what the app was granted. A scope beyond the grant fails the check (code `5`), since Auth0 then grants more than the grants say. Add after "or one without that scope": "and any token it gives holds no scope beyond the app's grant, or the check fails".
- **Calls go to run.app while a custom domain isn't ready: accepted.** It is the same service, and tokens have the same audience. Once the domain is ready, the check runs through it. stdout says which address was checked.

## Addendum: `localhost` in `owner.redirect-urls` (2026-12-23)

**Allowed, with the warning.** `localhost`, in lower case with an exact port, is taken as well as a loopback address, for apps that return to nothing else, such as Claude Code. It adds little to the risk accepted above. The name is both `127.0.0.1` and `[::1]`, so a program can take the port on the one the app isn't listening on, and a browser that looks the name up depends on that machine's settings. `apply` says both. No other name is taken, and `http://localhost:8976/callback` is refused as the IP form is. Listing the address is the owner's opt-in, so no other is needed.

## Addendum: `apply --adopt` (draft 7dc26f8)

### 1. Taking things over by exact name

**Accepted, on two conditions.** Taking something over by name doesn't prove the setup made it. What makes adopting safe is that nothing adopted is trusted. After the typed `yes`, every adopted thing is brought to what Writes says, and every check runs: the Auth0 read-back of grants, Actions, Rules, Hooks and settings, K3's read-back of the login, the service account's roles, the API's audience, and the check from outside. A lookalike made by someone else ends up either corrected or failing with code `5`. Refusing duplicates and requiring a typed `yes` stop the wrong thing being picked by accident.

- **W1.** The list shown before `yes` gives, for each thing, its account, its ID and, where the provider records one, when it was made. That way the owner can spot something they didn't make.
- **W2.** An adopted thing is rewritten in full to what Writes says. "Whatever differs from Writes is put right" covers every setting the setup sets, and every one is read back. No setting found on an adopted thing is kept just because the setup's state never recorded it.

### 2. The credentials found in Secret Manager

**Adopting remakes all three: the login's password, which is in both addresses, and the script's credential.** A lost state folder leaks nothing, since V7 keeps no copy there. But the setup can't tell who put a secret there or who else knows it. The setup can't know that from what it adopts. Remaking is cheap, and it settles the question. The cost is that the service fails its calls until the new revision serves, and the owner has to fetch the script's new credential, which is acceptable for a recovery step.

**[contract]** Add to `--adopt`: "It makes all three credentials again, as `--remake database --remake script` would."

### 3. A stranger was found, but the service couldn't be closed, and then the state was lost

**Accepted, with one condition.** Without a record, adopting can't know about an earlier failed sign-in check, so it leaves the stub unproven. That is the state of a first deployment. The run that found the stranger told the owner plainly that the service was open and that they had to close it. Adopting runs the check from outside and the Auth0 read-back again. If the cause is still there, those checks find it again and close the service. Closing every adopted service until a new sign-in check passes would make every recovery an outage, to cover a case the owner was already warned about.

- **W3.** When `--adopt` finds no sign-in record and the service is open, `apply` says in stdout that any earlier failed sign-in result was lost with the state folder. It also says the stub stays unproven, and anything a stranger could do stays possible, until `confirm-sign-in` passes, and that the owner should run it now.

### Labels, and a service found closed

The three conditions above were first labelled A1 to A3. Those labels already belong to older Auth0 conditions in security-conditions.md, so the new ones are W1, W2 and W3: A1 became W1, A2 became W2, and A3 became W3. A1 to A3 in security-conditions.md keep their old meaning.

**A service that `--adopt` finds closed: confirmed as the draft now says.** It stays closed. `apply` writes a new failed sign-in record in the state folder, and the service opens only after `confirm-sign-in` passes and an `apply` follows. A closed service may be why the state was lost, and this is the same rule as for a failed sign-in record (the F1 addendum at 5c780dd). W3 applies only to a service that was open when adopted.


Copied as written from the security review of graphql-command-runner, addendum of 2026-12-22, point 1 only.

### 1. A held connection keeps its transaction open

**Put a server-side backstop in the contract.** It needs no runner code. Add to the runner's requirements, after the PostgreSQL 15 line:

```
 * The service's login should have `idle_in_transaction_session_timeout`
 * set, for example `ALTER ROLE <login> SET
 * idle_in_transaction_session_timeout = '60s'`, so that the server
 * ends a connection the runner couldn't, together with its locks and
 * any claim of an idempotency key that it holds.
```

This is passed to the deployment setup's thread as a condition. The setup sets this on the login it makes, and K3's read-back accepts that one role setting. pg-tenant-guard's wall check refuses only `app.*` defaults, so this setting passes it.


Copied as written from the same review, close-out addendum of 2026-12-22, point 2 only.

### 2. A slow `COPY TO STDOUT` that nobody reads: accepted as a stated limit, with a server-side backstop

Don't bound it with another postgres.js internal. Use the same kind of server setting as the idle-in-transaction timeout, which needs no runner code. Add to the runner's requirements, next to that line:

```
 * The login should also have `statement_timeout` set, for example
 * `ALTER ROLE <login> SET statement_timeout = '60s'`, at least the
 * service's request timeout. It ends a statement the runner can't
 * see the end of, such as a `COPY` a handler started and left unread.
```

The README states the limit itself: an unread `COPY TO STDOUT` that the server produces slowly isn't bounded by the 5-second limit, only by `statement_timeout`. This goes to the deployment setup's thread with the idle-in-transaction timeout. The setup sets both on the login it makes, and K3's read-back accepts both role settings. Both apply only to the login, not to the role that runs migrations.

Copied as written from the security review of 2026-12-23, whose decisions are final. Not to be edited. The new A1 replaces the one of 2026-12-10 above. The others add to the conditions they name, which still hold.

## solution-spec.connections.setup-configures-auth0 (the admin UI's app)

**A1 (replaces A1 of 2026-12-10).**
> A1. Set both access policies explicitly on each service's API: user access and client access are both `require_client_grant`. Only apps the setup makes get a grant, each with named scopes: the owner's app, the script's app and, only while the service has its admin UI on, the admin UI's app. The admin UI's app's grant is for users only and lists the service's read scope and its write scope, and nothing else. Third-party apps get no default permission.

**A5 (adds to A5; the old A5 still holds for the owner's and the script's app).**
> A5-admin. The admin UI's app is a public single-page app with no secret, used by the service's admin page and nothing else. It is never the owner's app or the script's. Its one grant type is authorization code, used with PKCE: no refresh token, implicit, password, client credentials or device code grant. Its one callback address and its one logout address are the service's address followed by `/admin/`, written out in full, with no wildcard. Its allowed web origins and its allowed origins for CORS are empty. Either may hold that page's own origin, and nothing else, only if a sign-in on a real tenant fails without it, and the setup then says so in its output. The one connection it is enabled on is Google sign-in. The setup reads all of this back on every run, and the run fails if any differs.

**A7 (adds to A7; the old A7 still holds).**
> A7-admin. While the service has its admin UI on, the admin UI's app's grant is one the setup made, and is read back like the others: for users only, the two scopes by name. The setup tells the stub that app's ID only after the app's settings (A5-admin, A13-admin) have been read back as required. When the admin UI is off, the setup first stops telling the stub the app and the declared roles, then deletes the grant, then the app. With the admin UI off, the run fails if a grant to that app, the app itself, or either of the stub's two secrets for it is still there, or if this can't be read.

**A13 (adds to A13; the old A13 still holds for the owner's app).**
> A13-admin. The admin UI's app has no multi-resource refresh token policy and no refresh token grant. The setup reads both back, and the run fails if there is either.

**A14 (adds to A14; the old A14 still holds).**
> A14-admin. While the service has its admin UI on, the check of A14 is made with the stub already told the admin UI's app and the declared roles, so that `CHAT` alone in the owner's two tokens also shows those roles don't reach the owner's app. The setup never gets a token through the admin UI's app. That app gets no callback address for a check, and the page never shows or hands over its token. Instead, in the same check and in this order: the second login signs in on the admin page and must be refused; then the owner signs in there and must be let in. The owner types what the page did each time, and any answer but the expected one fails the check. If the second login was let in, the setup closes the service and records the failure. No refresh through the admin UI's app is checked, because it has no refresh grant (A5-admin, read back on every run); if it ever had one, a refresh through it would have to be checked with the service's own token check first. Besides what A14 lists, the proof is stale when the admin UI's app changes, when the admin UI goes from off to on, and when the roles the service declares change.

Copied as written from the security review of 2026-12-24, except the last sentence of F1-R5, which the setup's thread added so that a second failed check doesn't undo the owner's decision.

## Addendum: opening again after a failed sign-in check (2026-12-24)

Replaces, in "Addendum: F1 in the draft at 5c780dd", point (2): "It uses it for one thing only" and "The service opens again only after a later `confirm-sign-in` passes, followed by an `apply`". With the admin UI on, `confirm-sign-in` needs the admin page, so that order could never be met. The owner decided the replacement on 2026-12-24, accepting that the service is public during the admin page steps and that a killed command leaves it open until the next `apply` or `confirm-sign-in`.

- **F1-R1.** While a failed sign-in record is newer than the sign-in record, `apply` keeps the service closed and makes no call to it. Only `confirm-sign-in` opens it, and only while such a record stands.
- **F1-R2.** Such a `confirm-sign-in` needs a `GOOGLE_OAUTH_ACCESS_TOKEN` that works, or ends with code `2`. It uses the token only to read, close and open the service. It closes the service first if it is open.
- **F1-R3.** It opens the service only after the service's own token check has given `unauthenticated` for the second login's token and the token holds no claim in the namespace. With the admin UI on it opens for the admin page steps. With it off it opens after the whole check has passed.
- **F1-R4.** If any part fails or can't run, or the owner stops the command, it closes the service before ending. If that close fails, it says plainly that the service is open and ends with code `5`.
- **F1-R5.** If every part passes, the service stays open with no `apply`, but only when the standing record says the service was open when it was written. Otherwise (written by `apply` after `--adopt`, or while the service was already closed or unread) it closes the service again, and an `apply` opens it for its check from outside. A record written while another stands says what that one says.
- **F1-R6.** `confirm-sign-in` never opens a closed service that has no standing failed sign-in record. An `apply` that finds a way in for a stranger removes the record of the last passing `apply` before it closes the service, so `confirm-sign-in` ends with code `2` until an `apply` passes those checks again.
- **F1-R7.** After a pass that leaves the service open, stdout says that `apply`'s check from outside hasn't called the service since it was closed, and that the owner should run `apply`.

The adopt addendum's rule for a service found closed is unchanged and is what F1-R5 enforces.

Copied as written from the two security reviews of 2026-12-24 on MCP clients that connect by address, whose decisions are final. Where the second changed a condition of the first, both stand here and the second one holds. Not to be edited.

## MCP clients that connect by address: first review (services on the stub)

> **N1. Naming.** The owner names a client in the service's settings by
> the full address of its description. Patterns, bare hosts and wildcards
> are refused. The setup names no client by itself, and registers a named
> one only through Auth0's manual registration. It refuses a description
> whose `token_endpoint_auth_method` isn't `none`, saying that Auth0's
> free plan can't take it. The contract says what naming means: whoever
> controls that address is trusted with what the owner may do through
> chat, and with giving a sign-in only to the person who started it.

> **N2. The description is pinned.** The setup previews a description
> before registering it, and records its name, redirect addresses,
> application type, grant types and authentication method. stdout lists
> them, and marks each redirect address that is a loopback address or on
> another host than the description. The setup calls Auth0's registration
> for an address only when the preview shows no client for it in the
> tenant, or under the option of `apply` that names that client, because
> registering a known address updates its client in place. If the preview
> shows a client that this service has no record of, the setup takes it on
> without registering it: it must have been registered by an administrator
> and equal the fresh preview in every recorded field, or the run is
> refused. If a description has changed since it was recorded, stdout shows
> the old and the new, the registered one stays in use, and only that
> option takes the change. After any registration, the client read back
> must equal what stdout showed, or it gets no grant. On every run, a
> client in Auth0 that differs from the record fails the run (A7-named).

> **N3. A named client's settings.** The setup sets what Auth0 lets it
> set, reads all of this back on every run, and fails the run if any
> differs:
> - It is a third-party app in strict mode, registered by an
>   administrator, and its external client ID is exactly the named
>   address.
> - It is a public client. Its grant types are authorization code and, if
>   its description asks for it, refresh token, and nothing else.
> - Its callback addresses are exactly the recorded ones. Its web origins
>   and CORS origins are empty.
> - Refresh tokens rotate, set explicitly, with the lifetimes of the
>   owner's app. It has no multi-resource refresh token policy (A13).
> - Open redirect protection is on.
> - Its own `skip_non_verifiable_callback_uri_confirmation_prompt` isn't on.
> - OpenID Connect is off. It may be on with no profile scopes only if
>   the client can't connect without it, and stdout then says so.
> - It is none of the owner's app, the script's app and the admin UI's
>   app, and the stub is never told its ID.

> **N4. Loopback addresses.** A named client may return to a loopback
> address if its description says so. Then:
> - Neither the tenant's
>   `skip_non_verifiable_callback_uri_confirmation_prompt` nor the
>   client's own may be on. The app's setting overrides the tenant's. The
>   setup reads both before it grants such a client anything and on every
>   run, and refuses or fails if either is on. It changes neither.
> - `apply` warns that any program on the owner's machine that can listen
>   on any port the client may use could receive a sign-in code if the
>   owner confirms a sign-in they didn't start.
> - The setup never adds an address, a port or a wildcard to a named
>   client. If Auth0 refuses the client's port, that client uses the
>   owner's app.
>
> T4 and T5 still hold for the owner's app.

> **N5. Consent is the owner's own act.** The setup never makes, copies or
> skips a consent. When it registers a client, stdout tells the owner to
> agree only to a sign-in they started themself, after checking the
> client's name and the callback domain on the page, and says where in
> Auth0 to take the consent back.

> **N6. Two things are seen once by hand.** On the first sign-in through a
> newly registered client, or after an accepted change, the owner checks
> that the consent page shows the host the client returns to. For a client
> with a loopback address, the owner then signs in through it a second
> time, and the confirmation page must appear. The owner tells the setup
> what Auth0 showed. Until then stdout reports that client as unproven,
> and any other answer fails the check and removes the client's grant. No
> token is taken or printed. Taking on a client another service registered
> counts as newly registered.

> **A1 (replaces A1 of 2026-12-23).** Set both access policies explicitly
> on each service's API: user access and client access are both
> `require_client_grant`. Only these get a grant, each its own and with
> named scopes: the owner's app, the script's app, the admin UI's app
> only while the service has its admin UI on, and each client the owner
> has named (N1). The grant of the admin UI's app and of a named client is
> for users only and lists the service's read scope and its write scope,
> and nothing else. No grant is made with `default_for`, so a third-party
> app the owner didn't name has no permission.

> **A2 (replaces A2).** `enable_dynamic_client_registration` and
> `client_id_metadata_document_dynamic_registration_supported` are off,
> or absent where the tenant doesn't have them. The setup reads both back
> and the run fails if either is on. It also fails if any app in the
> tenant has `external_metadata_created_by` set to `client`, because such
> an app keeps working after the setting is turned off. stdout lists every
> third-party app in the tenant that this service's settings don't name.

> **A7-named (adds to A7; A7 and A7-admin still hold, except that A7's
> "no grant ... for third-party apps" now means none but a named
> client's).** A named client gets its grant only after its settings (N3)
> have been read back as required. Grants are read by the API's audience
> and not app by app, so that a `default_for` grant shows. One that is
> found counts under F1 as a grant that isn't the setup's.
>
> On a later run, if a named client differs from its record (N2) or from
> N3, the setup deletes its grant on this API and every user's consent to
> it for this API, then ends with code `5`. It makes the grant again only
> after the read-back passes. If it can't delete them, F1 applies.
>
> When the owner stops naming a client, the setup deletes its grant on
> this API, then every user's consent to it for this API, which ends the
> refresh tokens issued under it. The run fails if either is still there
> when read back. stdout says that access tokens already issued last up to
> one hour. The setup deletes the client too if no other API in the tenant
> has a grant for it.

> **O1 (replaces O1).** Nobody registers a client from outside: dynamic
> client registration is off, and so is taking an unknown client's
> description when it first shows up (A2). An MCP client signs the owner
> in through the owner's app, by its client ID, or as a client the owner
> named by address (N1). The requirement holds because every other client
> is unknown to Auth0 or has no grant.

> **O2 (adds to O2).** For a client that shows a description nobody
> named, the reported result comes from reading the settings and apps in
> A2 back. A refusal seen from outside isn't enough, because Auth0 also
> refuses an address it can't read.

Its A9 is left out, since the second review replaces it whole. Tenant settings: "A client is one app for the whole tenant, so two services that name the same address share its settings. The rule for tenant settings applies: a setup that finds other values than it needs refuses and doesn't overwrite."

## MCP clients that connect by address: second review (joined with the membership plan)

> **N7 (service-deployment-setup). Not the membership service.** A service's
> settings say when it is the membership service, and the setup then refuses
> to name a client for it, whether or not the Action is installed. On every
> run for a service that names a membership service, the setup also reads the
> grants on the membership service's own API, by audience, and the run fails
> if one belongs to a third-party app. Services that merely use the membership
> service may name clients.

> **A9 (replaces A9 of the first review).** No Action the setup installs
> changes a token's scopes. For MCP sign-in, the setup turns on the resource
> parameter compatibility profile, and never turns it off. Only when this
> service names a client does it also turn on
> `client_id_metadata_document_supported`, and domain level on the connections
> this service's people sign in with: Google on a service with the stub; on a
> service that uses the membership Action, each of Google, Discord and password
> sign-in that the service offers. Password sign-in means the one database
> connection the setup configured. While the tenant holds a client that an
> administrator registered by address, the setup accepts as found
> `client_id_metadata_document_supported` and domain level on Google and, only
> if the membership Action is installed in the tenant, on Discord and password
> sign-in. When this service stops naming its last client and the tenant then
> holds no such client, the setup turns off
> `client_id_metadata_document_supported` and domain level on all three;
> otherwise it leaves them. No other connection is domain-level: the run fails
> if one is, unless the owner names it in the setup's input as A11 describes.
> The setup turns on nothing else for MCP sign-in, and doesn't turn on RBAC or
> add the `permissions` claim, whatever Auth0's MCP guide shows. stdout says
> which of these tenant-wide settings it changed, and which connections are
> domain-level.

> **19 (replaces 19).** No client registers itself (A2). On every run the setup
> reads back that each client the owner named is a third-party app (N3), so
> that Auth0 asks each person to agree the first time they connect it to a
> service, and again once their consent is deleted. "Allow Skipping User
> Consent" (A8) doesn't reach such an app.

> **N1, last sentence, becomes:** The contract says what naming means: whoever
> controls that address is trusted with what every person let into the service
> may do there through chat, and with giving a sign-in only to the person who
> started it.

> **N2, added. Taking a changed description.** If the client in Auth0 doesn't
> yet match the description the owner accepts, the setup works in this order:
> 1. It deletes the client's grant on every API in the tenant that has one.
> 2. It deletes every person's consent to the client, for every API, through
>    every page of results, and reads back until none is listed. If some
>    are still listed after a time the contract states, the step has failed.
> 3. Only then does it register the change and read the client back (N2, N3).
> 4. It makes this service's grant again, and no other service's.
>
> If a step before the third fails, the change isn't registered, the run ends
> with code `5`, and stdout names the APIs where the client is now cut off. If
> the client in Auth0 already matches, because another service's run took the
> change, the setup only updates this service's record and makes its grant,
> and deletes nothing.

> **N3, last bullet, becomes:** It is none of the owner's app, the script's
> app and the admin UI's app, and neither the stub nor the membership Action
> is told its ID. Added to the OpenID Connect bullet: it may be on only if the
> service's stub or Action adds no claim to ID tokens.

> **N4, second bullet, becomes:** `apply` warns that, on the machine of anyone
> who connects through this client, any program that can listen on a port the
> client may use could receive a sign-in code if that person confirms a
> sign-in they didn't start.

> **N5 becomes: Consent is each person's own act.** The setup never makes,
> copies or skips a consent, the owner's or anyone's. When it registers a
> client, stdout tells the owner to agree only to a sign-in they started
> themself, after checking the client's name and the callback domain on the
> page. On a service that uses the membership Action, it also prints that
> advice as a short text the owner can pass on, with the name and domain to
> expect. For a client with a loopback address, the text adds that another
> program on their computer could receive a sign-in they confirm but didn't
> start. stdout says where in Auth0 the owner takes back their own consent or,
> when asked, another person's, since people have no page for it.

> **N6, added.** On a service that uses the membership Action, stdout says that
> everyone let into the service can already use the client, so the owner should
> prove it at once. The owner's proof covers the consent page, and the
> confirmation page when the Action shows no screen of its own.

> **A1, changed.** "each client the owner has named (N1)" becomes "each client
> the owner has named for this service (N1, N7)".

> **A7-named, added.** Consents are listed by client and API through every
> page of results, for all people and not only the owner. The client's grant
> is deleted before the consents, so that nobody can agree again in between.

> **O1, second sentence, becomes:** An MCP client signs a person in through
> the owner's app, by its client ID, or as a client the owner named by address
> (N1).

## MCP clients that connect by address: decisions on the draft contract (services on the stub)

Copied as written from the security review of the draft contract, 2026-12-24. Numbers in brackets are its sources, listed at the end. Where it differs from the two reviews above, this one holds.

"Agreement" is a person's consent to a client for one API (Auth0's user grant). "Grant" is the client's own permission on an API (Auth0's client grant). "Take access away" is A7-named's order: the grant, then every agreement for this API, both read back.

Four rules run through most of these:

- **A client is unproven whenever its grant is made**, for whatever reason:
  registered, taken on, accepted, given back, or granted on a new API.
- **No old agreement survives a new grant.** Before the setup makes a grant
  for a client on this API, it reads that nobody's agreement to that client
  for this API is left, and deletes any it finds.
- **"Must be accepted" is a mark of its own in the record**, beside the
  client's state, with its reason: it failed `confirm-client`, or `--adopt`
  held it back (S3). No change of state clears it. Only `--accept-client`
  does, or a removal that has finished (S12). While it stands, no `apply`
  makes the client a grant.
- **Taking access away covers the old API too** while a run with `--new-api`
  hasn't yet deleted it, for whatever reason the access is taken away. The
  old API is deleted only at the end, so a run that fails would otherwise
  leave the client its access there.

### 1. client-check-fails-after-earlier-consent: upheld, with additions

Auth0 doesn't show the consent page again until the agreement is revoked
[1], so the finding is right. Deleting the owner's own agreement is within
N5, which bars making, copying or skipping one.

**S1. The first sign-in.**
- Before anything else, `confirm-client` reads the client, its settings, its
  grant and, for a client with a loopback address, the tenant's confirmation
  setting. If any isn't as the record and Writes have it, it ends with code
  `2`: an `apply` has to come first. This comes before "already proven", so
  a client without a grant never gets code `0`. For a client that must be
  accepted, stderr names `--accept-client` instead, since a plain `apply`
  wouldn't help.
- It then does as proposed: sees the `401`, says that it ends the owner's
  sign-in through this client here, deletes the owner's agreement and reads
  back that it's gone.
- It finds that agreement by the owner's Auth0 user, the client and this
  API together, and deletes it by its own ID. It never uses Auth0's
  delete-by-user call, whose only parameter is the user [2], so it would
  reach the owner's agreements to every other app.
- The owner removes the connection in the client and makes it again. An
  access token from before still works for up to an hour, so a client that
  only reconnects may never go to Auth0.
- **"The page showed another host" always fails the check**, whether or not
  the owner agreed. N5 tells them not to agree to such a page, so there may
  be no agreement to find.
- For the other answers the setup reads the owner's agreements again, for up
  to 60 seconds. With a new one there, "the page showed the right host"
  passes and "no page was shown" fails. With none, neither is a result: the
  owner hasn't signed in here through this client, and is asked again.
- "Nothing is changed" when nobody answers becomes "nothing else is
  changed".

**S2. The second sign-in, for a loopback address (changes N6).** The same
trap is here, and neither reviewer found it. Auth0 shows the confirmation
only if the person saw no other screen in that sign-in. It names the
consent and MFA screens as examples, and doesn't say whether its login page
counts [3]. An owner who has to sign in again may therefore truthfully
report no confirmation.
- The owner makes the second sign-in right after the first, in the same
  browser, again by removing and remaking the connection. The setup doesn't
  delete the agreement in between.
- The choices keep four cases apart: Auth0 asked for confirmation (passes);
  a browser opened and went straight back to the client with no page to act
  on (fails); another page came first, such as the sign-in page or Google's
  account list, and no confirmation followed (no result); no browser opened,
  as when the client used a token it still had (no result). After no result
  the owner does it again.
- If no result ever comes, the client stays unproven and the run ends with
  code `5`. That isn't a failed check, and no access is taken away.

### 2. failed-client-mark-can-be-lost: (a) and (c) upheld, (b) otherwise

**S3.**
- **(a) As proposed, and wider.** A failed check sets the "must be accepted"
  mark. It holds whether the client is gone from Auth0, still there, or
  registered again by another service.
- **(b) With `--adopt`, the missing grant is the evidence.** A failed check
  takes the grant away, so a named client that is in the tenant but has no
  grant on this API may have failed. `--adopt` doesn't give it one, and sets
  the mark, so that a later plain `apply` doesn't either. It writes that
  record right after the owner's `yes`, before it takes in or changes
  anything, so that a run that stops can't lose it. stdout says that the
  client has no access, that a failed check lost with the folder may be why,
  and that `--accept-client` gives it access. Both options may be given in
  one run. This is the rule for a service `--adopt` finds closed. A named
  client that still has its grant, or isn't in the tenant, is taken on or
  registered as unproven, with the warning proposed.
- **(c) As proposed.** Naming is the owner's statement of trust (N1), and
  this takes two edits with an `apply` between. When a failed client's
  record goes, stdout says that the failure is forgotten with it.

A failed check also says something about the other services, since the
client is one app for the whole tenant. On a failure, `confirm-client`
names the other APIs that have a grant for it and says to check it there.
It changes nothing there.

### 3. accept-client-other-cases-undefined: upheld otherwise

One procedure is right, and so is what is shown before the `yes`. Two parts
of the proposal need changing.

**S4. The short path clears this API first (changes N2's last sentence).**
"Nothing is deleted" is safe only if another service's run took the change,
since that run had already deleted everything. An administrator can also
refresh a client's description in Auth0's dashboard [4]. Then the client
matches today's description while this service's grant, and agreements given
to the *old* description, still stand. The requirement says everyone is
asked again.

> There is nothing to accept, and nothing is done, if the client equals its
> record and today's description, has every setting and its grant, and isn't
> marked "must be accepted". Otherwise, if the client in Auth0 already
> equals today's description and has every setting, the setup takes away
> this service's access if any is left, then makes this service's record and
> grant. It deletes nothing on another API.

**S5. Settings it can't put right are refused first.** `--accept-client`
ends with code `3` in step 3, before the question and with nothing changed,
if the client:
- registered itself;
- isn't in strict mode, which Auth0 fixes when the app is made [5];
- may return to a loopback address, by its registered or its new
  description, while the tenant's
  `skip_non_verifiable_callback_uri_confirmation_prompt` is on; or
- has its own setting of that name on. The setup never changes either (N4),
  so it would cut the client off everywhere and then couldn't grant it.

stderr names the setting. For the first two the owner deletes the client in
Auth0, and for the others turns the setting off there.

In every other case where something differs, N2's four steps run in full,
as proposed. A wrong setting, such as an added return address, can have let
someone in just as a changed description can.

### 4. preview-before-setting-is-on: upheld, with limits

I found no document that settles it either. Neither the preview's nor the
registration's listed errors mention the setting [6][7]. Turning it on for a
moment is low risk: what lets strangers in is the *other* setting,
`client_id_metadata_document_dynamic_registration_supported`.

**S6.** The way out may be used only so:
- only when Auth0's answer says that the setting is the reason. Any other
  failure is code `2` or `1` as usual;
- only after the run has read that both kinds of dynamic registration are
  off, and has ruled out every other refusal;
- only after the record of S8 is written, so that a killed run is cleaned up
  by the next one;
- never for domain level, which stays in step 4;
- if the run is then refused, the setting is turned off again only if this
  run turned it on and the tenant has no client registered by address. If
  that fails, the code is `5` and stderr names the setting.

"Nothing was changed" gets this one exception, and stderr says when it was
used. If the try on a real tenant shows that the preview works with the
setting off, the way out leaves the contract.

### 5. loopback-access-has-no-way-back: upheld, with additions

**S7.**
- As proposed: once everything reads back as it should, a plain `apply`
  makes the grant again. This never applies to a client marked "must be
  accepted".
- The record is set to unproven *before* the grant is deleted, so a run that
  stops in between can't leave a proven client without access. The mark, if
  there is one, stays.
- While the confirmation is still off, later runs are refused with code `3`,
  as drafted for a client with no grant yet. The owner's ways out are to
  turn it on again or to stop naming the client. stderr gives both.

### 6. half-done-first-client-blocks-runs: upheld, with additions

**S8.**
- The first record holds the address, which of the two tenant settings this
  run is about to turn on, and the state "started". It has no Auth0 ID yet,
  and holds the description only once one has been previewed and shown,
  which under S6 comes later.
- A started record is not an accepted description. The next run shows
  today's description afresh. If the tenant then has the client, the rules
  for one without a record apply.
- If the owner has removed the name, the next `apply` finishes it as for any
  dropped client (S12), which turns the settings off if the tenant has no
  client registered by address.
- When another service's run is refused, stderr names the two settings and
  says to run the `apply` of the service that names a client. It adds that
  if no service does, the owner can turn both off in Auth0, and where. That
  covers a state folder lost at this point.

### 7. unnamed-client-without-record: upheld, with one addition

**S9.**
- As proposed. The list shown before `yes` says of each such client that it
  has access now, that the config doesn't name it, that its access will be
  taken away, and whether the client itself will be deleted.
- This covers only a client an administrator registered by address. Any
  other unknown grant stays under F1, with `--adopt` too.
- Right after the `yes`, before anything is taken in, each such client gets
  a record with the state "being removed" (S12). Otherwise a run that stops
  leaves a grant with no record, and the next plain `apply` would take it
  for a stranger's and close the service.

### 8. accept-unusable-description: upheld, with an ending for a later refusal

**S10.**
- Code `2` in step 3, as proposed. Auth0 can answer the preview with success
  and still report the problem inside it [6]. So a description is usable
  only if the answer has no `errors`, `validation.valid` is true and the
  authentication method is `none`.
- **A good preview doesn't promise a registration.** Users report documents
  that previewed as valid and were then refused, and a reply on the forum
  says the preview misses at least one check [8]. By then N2's first two
  steps are done. So: if the registering itself fails, the run ends with
  code `5`, the old record stays, and stdout names every API where the
  client is now cut off. The old description is still the registered one, so
  a later plain `apply` of each service gives the client its access back
  under it, unproven, if it reads back as recorded and isn't marked "must be
  accepted".
- The question before the `yes` says that this can happen.

### 9. named-client-marked-as-setups-app: upheld, with one exception

**S11.** As proposed. "Isn't one of the apps the setup makes" must not take
it out of two places: the count against the free plan's ten apps, and the
read-back of its own settings (N3).

### 10. dropped-client-left-behind: upheld, with one addition

**S12.** The record goes last, as proposed. While it stands:
- its state is "being removed", and it counts as a record for code `3`;
- if the owner names the client again before the removal has finished, a
  "must be accepted" mark in it still holds.

### 11. self-registered-app-exit-code: upheld, except with a grant

**S13.** Code `3` when found in step 3 and code `5` on reading back, as
proposed. "It has no grant" has to be read, not assumed. If an app that
registered itself has a grant on this service's API, or a default permission
for third-party apps is found there, that is a way in for a stranger. F1
then applies, in step 3 as well: the service is closed and the run ends with
code `5`. A refusal with code `3` would leave it open.

### What else the items need

- **`writes.the client check`.** Its own command, the list whose first
  choice is no result, asking a failing answer twice, the `401` first, and
  recording a failure before acting on it are all approved. It needs no
  Google credential: if it can't take the access away, it says so and the
  next `apply` does, or closes the service.
- **S14. `service.is-membership-service` has no default once a client is
  named.** With an entry in `service.named-clients` and this key missing,
  the run ends with code `2`. With no client named it may be left out and
  counts as `false`. `init` writes the key commented out, so that the
  starter file doesn't answer for the owner. It costs one line, and a
  forgotten `true` would open the service that decides who gets in
  everywhere.
- **`reads.the named clients' descriptions`.** Carrying on when a registered
  client's description can't be read is approved. Auth0 describes fetching
  by itself only for clients that registered themselves [4], and the
  read-back against the record would catch a change.
- **`writes.the client records`.** It holds the address, what counts of the
  description, the date, Auth0's ID, one state (started, unproven, proven or
  being removed) and, apart from the state, the mark "must be accepted" with
  its reason. It holds no token or credential. A client with the same
  address but another Auth0 ID is not the recorded one: it is handled as one
  gone from Auth0 and registered again.
- **`writes.Auth0: the named clients`.** Registering a deleted client again
  while its description is unchanged is approved, since the config still
  names it. stdout says that it was gone, and that removing the name is how
  to end its access. OpenID Connect always off is approved. The exception in
  N3 stays unused, and a client that can't connect without it uses the
  owner's app.
- **`writes.a named client's access taken away`.** Taking it away when the
  loopback confirmation is found off is approved. It is stricter than N4 and
  in line with it.
- **S15. `exit-codes.5`.**
  - A client that is marked "must be accepted", is still named, and reads
    back with no grant and no agreement doesn't fail an `apply`: code `0`,
    with the client, the reason and `--accept-client` near the top of
    stdout. With code `5` every later deployment would be blocked, and the
    quick way out would be to accept a client that failed. For the same
    reason, code `3` for a loopback client without a grant while the
    confirmation is off doesn't apply to a marked one.
  - A client that differs from its record or settings does fail every run
    until it's put right or no longer named (N2, N3).
  - Code `5`'s list gains: the owner's agreement couldn't be deleted (S1),
    the registering failed after access was removed (S10), and the setting
    couldn't be turned off again (S6).

**Rules.** No condition changes, and refusing early is approved. Auth0
documents an error when a strict third-party app starts a sign-in while a
Rule is active [5]. The refusal holds for a Rule listed in
`auth0.known-items` too, and stderr should say so, since that list otherwise
allows it. For a Rule turned on later, no access is taken away: new sign-ins
through the client fail, and a Rule nobody listed already closes the service
(A11, F1). Auth0's page doesn't say what happens to refresh tokens already
issued.

### Earlier conditions this changes

- **N2**, last sentence: S4. Also added: S10, for a registering that fails.
- **N6**: S1 and S2 say when an answer is a result. "Any other answer fails
  the check" holds only for those.
- **N7**, first sentence: S14 adds that the settings must say it, one way or
  the other, once a client is named.
- **A5-admin**: one sentence, binding only in the later pass.

### Sources

1. [User consent and third-party applications](https://auth0.com/docs/get-started/applications/confidential-and-public-applications/user-consent-and-third-party-applications)
2. [Delete a user's grants](https://auth0.com/docs/api/management/v2/grants/delete-grants-by-user-id), [get grants](https://auth0.com/docs/api/management/v2/grants/get-grants), [delete a grant by ID](https://auth0.com/docs/api/management/v2/grants/delete-grants-by-id)
3. [Measures against app impersonation](https://auth0.com/docs/secure/security-guidance/measures-against-app-impersonation)
4. [Register applications with CIMD](https://auth0.com/docs/get-started/auth0-overview/create-applications/register-applications-with-cimd)
5. [Security controls for third-party applications](https://auth0.com/docs/get-started/applications/third-party-applications/security-controls). The reviewer below confirmed there that the security mode is fixed when the app is made
6. [Preview a client ID metadata document](https://auth0.com/docs/api/management/v2/clients/post-clients-cimd-preview)
7. [Register a client ID metadata document](https://auth0.com/docs/api/management/v2/clients/post-clients-cimd-register)
8. [Forum thread on preview and registration](https://community.auth0.com/t/auth0-cimd-registration-appears-incompatible-with-the-current-chatgpt-client-id-metadata-document/203817), user reports and a forum reply, not documentation

Not settled by any page, so to be tried on a real tenant with the owner:
- whether the preview works while the setting is off (S6);
- whether Auth0's login page counts as "another screen" (S2);
- that deleting an agreement through the API ends its refresh tokens.


## MCP clients that connect by address: decisions on the follow-up findings (services on the stub)

Copied as written from the second security review of the draft contract, 2026-12-24. Line numbers are of the draft it read. "Marked" is short for "must be accepted". It decides seven findings of the follow-up review. Where it differs from S1 to S15, this one holds.

### The follow-up findings

#### 1. accept-mark-cleared-when-unspecified: upheld as drafted, one addition

Clearing the mark after the read-back and before the grant is right. Auth0
can refuse a registering after a good preview, and then the mark still
stands.

**Addition.** The mark, the accepted description, the client's ID and the
state "unproven" have to change in one write. As two writes, a run killed
between them leaves an unmarked record that still holds the old description,
the one that failed. An administrator who puts the old description back, or
a client that never changed, would then get a grant from a plain `apply`
without the acceptance being on record.

#### 2. held-client-still-fails-runs: upheld otherwise

The direction is right: S15's first sentence wins over its second. A client
with no grant gets no token for this API, whatever the API's access policy
is [1][2]. But "ends no run with code `2`, `3` or `5`, whatever else about
it differs" is too wide in some places and too narrow in others.

**Too wide.** Read literally, it cancels:
- the refusal to name a client for the membership service, or without
  saying whether this is that service (N7, S14);
- the refusals over the whole tenant. `QUESTIONS.md` says these stay, but
  the contract doesn't;
- the `2` and `3` that `--accept-client` gives for this same client (S5,
  S10), and the `2` of `confirm-client` (S1).

**Too narrow.** The exception holds only for a client with no access here.
A client that `--adopt` holds back can still have an old agreement, when a
failed check was cut short after it deleted the grant. If its description
can't be read, line 411 ends the run with `2` in step 3, and step 4 never
takes away what is left. No `apply` needs a marked client's description, so
it should never stop one.

**Rule.** For a marked client that is still named, nothing about its own
description, settings, record or absence from Auth0 ends an `apply` with
`2`, `3` or `5`. Access left here is taken away in step 4, and only failing
to do that fails the run. Everything else keeps its code.

**Rules in Auth0.** The refusal while a Rule is on exists because Auth0 then
refuses sign-ins through a third-party app. A marked client signs nobody in,
so a service whose named clients are all marked isn't refused for it. A Rule
that isn't in `auth0.known-items` still closes the service (A11, F1).

#### 3. held-client-gone-blocks-other-services: upheld as drafted, one clause

This is a sound extension of A9: a client that no `apply` may register is no
reason to keep a tenant-wide setting on. Turning both off happens only when
no client registered by an administrator is left, so no service loses a
working client.

**One clause.** The "turn off" sentence needs the same `--accept-client`
exception as the "turn on" sentence. Without it both hold in the run that
accepts the client.

#### 4. renamed-during-removal-undefined: upheld otherwise

"Only an unproven or a proven record holds an accepted description" is
right, and so are the states of the records `--adopt` writes. Two parts need
changing.

**Order.** The draft says the run "first takes away what access is left,
then goes on as for a client without a record". But a client without a
record is judged in step 3, and access is taken away in step 4. So a client
named again whose settings or description changed is refused with `2` or `3`,
and keeps its old access on every run. A7-named takes the access of a client
that differs. The rule: codes `2` and `3` don't stop a run over that client
while it still has access here. Step 4 takes the access away, and then the
client is taken on in the same run, or the run ends with `5`. The next run,
with no access left, gives `2` or `3` as usual.

**The record mustn't be promoted.** Line 730 sets the record to "unproven"
before the grant is deleted. For a started or a being-removed record that
would turn a description nobody accepted into an accepted one. Such a record
keeps its state.

#### 5. gone-client-unreadable-description: upheld as drafted

Code `2` in step 3. Both ways are equally safe, since a client that is gone
has no access. Refusing before anything changes is the easier one to undo,
and it matches a client that was never registered. If the client's site
stays down, the owner's way out is to stop naming it. A marked client is the
exception, as in finding 2.

#### 6. marked-client-leftover-access-not-removed: upheld otherwise

The rule is right, including no failure once the access reads back as gone,
and closing the service if it can't be taken away.

**One clash.** Lines 723 to 731 also cover a marked client: one that may
return to a loopback address, still has a grant, and meets a tenant that
doesn't ask for the confirmation. They say `5`; lines 732 to 735 say it
doesn't fail the run. The rule for marked clients wins, and the record keeps
its state.

#### 7. new-api-loopback-which-grant: upheld otherwise, one addition

A grant on either API counts, the access goes on both, and the run ends with
`5`. That follows "taking access away covers the old API too".

**Addition.** The same run must not make the client its grant on the new
API. The draft doesn't say so. The confirmation setting is the tenant's and
not one of the client's own settings, so the general rule about reading a
client back before its grant doesn't cover it.

### The items

#### `writes.the client records`: approved with T1, T2 and T7

- Not registering a marked client that is gone from Auth0: approved. It
  follows from S3 (a).
- The second finding: approved as changed above.
- **A gap neither reader found.** "Started, written before the setup turns
  on a tenant setting for the client or registers it" has no exception for a
  client that already has a record. Take a recorded client that is gone from
  Auth0 and is registered again, or whose preview needs the setting turned
  on. Writing "started" over its record drops the accepted description. If
  that run is killed, the next one treats the client as having no record and
  takes on today's description, changed or not, without `--accept-client`.
  That breaks the requirement `connects-by-address`: a change has no effect
  until the owner accepts it. So only a client without a record, or one
  handled as such, gets a started record. Any other record keeps its state,
  description and mark, and only notes the settings.

#### `writes.clients registered by address, with --adopt`: approved with T8

It is what S3 (b) and S9 meant. Two things are added:
- what the two records hold: the address, the client's ID, the date and the
  reason, and no description, since the owner has accepted none;
- that a client held back counts as marked from the moment step 3 finds it.
  Its record is written only after the `yes`, so step 3 could otherwise
  refuse the run with `3` over settings that differ, and never get there.

### The texts

**T1. Client records, lines 516 to 519 and 537 to 540.** Replace "started,
written before the setup turns on a tenant setting for the client or
registers it, with which of the two settings it is about to turn on;" with:

> started, written for a client without a record before the setup turns on a
> tenant setting for it or registers it, with which of the two settings it
> is about to turn on;

After "Only an unproven or a proven record holds an accepted description."
add:

> Before the setup turns on a setting for a client that has such a record,
> or registers it again, the record notes the settings and otherwise stays
> as it is, so that a run that stops can't lose what the owner accepted.

After "...or a removal that has finished: when the record of a client that
failed goes, stdout says that the failure is forgotten with it." add:

> With `--accept-client`, one write ends the need and makes the record
> unproven, with the accepted description and the client's ID.

**T2. Client records, lines 534 to 537.** Replace the sentence "A client
that must be accepted, is still named and has no grant and no agreement here
ends no run with code `2`, `3` or `5`, whatever else about it differs, since
it can reach nothing." with:

> While a client that must be accepted is still named, nothing about its own
> description, settings or record, or its being gone from Auth0, ends an
> `apply` with code `2`, `3` or `5`, since it gets no access. What access it
> still has here is taken away in step 4, and the run fails only if that
> can't be done. Its record keeps its state. This changes nothing about what
> is refused in the config, such as a client named for the membership
> service, about what holds for every app in the tenant, such as one that
> registered itself, or about a run given `--accept-client` for the client.

**T3. The named clients' descriptions, lines 409 to 416.** Replace from "For
a client this service has accepted no description of" to the end of the item
with:

> With `--accept-client`, the run ends with code `2` if that client's
> description can't be read or used. So it does for a client this service
> has accepted no description of, registered in Auth0 or not, and for one
> that is gone from Auth0, unless the client must be accepted, or was named
> again and still has access to lose, as the client records say. For any
> other, a description that can't be read or used changes nothing, and
> stdout says that the setup couldn't see whether it has changed, or what is
> wrong with it.

**T4. A named client's access taken away, lines 723 to 731.** After "...as
Auth0: tenant settings says." and before "That run ends with code `5`" add:

> A run with `--new-api` then makes it no grant on the new API either.

Replace "In these two cases the record is set to unproven before the grant
is deleted." with:

> In these two cases a proven record is set to unproven before the grant is
> deleted, and any other keeps its state. Neither case is for a client that
> must be accepted, which the end of this item covers.

**T5. Exit code `3`, the Rule.** Replace "a client is named and a Rule is
on" with:

> a client that needn't be accepted is named, or `--accept-client` is given,
> and a Rule is on

**T6. Auth0: tenant settings, lines 796 to 798.** Replace "or every one it
still names must be accepted and is gone from Auth0," with:

> or every one it still names must be accepted, is gone from Auth0 and isn't
> given with `--accept-client`,

**T7. Client records, lines 525 to 527, with exit codes `3` and `5`.**
Replace "With one being removed whose client is named again, the next run
first takes away what access is left, then goes on as for a client without a
record." with:

> With one being removed whose client is named again, the next run goes on
> as for a client without a record, but the need to be accepted stays if
> there is one. While such a client still has access here, codes `2` and `3`
> don't refuse a run over it, unless `--accept-client` is given for it. Step
> 4 takes that access away first. Then the client is taken on if one without
> a record could be, and if not the run ends with code `5`.

In exit code `3`, replace "a client this service has no accepted description
of isn't as Writes has it and needn't be accepted;" with:

> a client this service has no accepted description of isn't as Writes has
> it, needn't be accepted, and wasn't named again with access still to lose,
> as the client records say;

In exit code `5`, after "or a client has access it should have lost," add:

> or one named again during its removal lost what access it had left and
> can't be taken on,

**T8. Clients registered by address, with `--adopt`, lines 557 to 560.**
Replace "The records of these two kinds, one started that must be accepted
and one being removed, are written right after the `yes`," with:

> The records of these two kinds, one started that must be accepted and one
> being removed, hold the client's address, its ID in Auth0, the date and
> the reason, and no description. A client held back counts as one that must
> be accepted from the moment step 3 finds it. The records are written right
> after the `yes`,

### Its sources

- On Auth0's pages, read today:
  1. Third-party apps always need an explicit client grant, whatever the
     API's policy:
     [API access policies](https://auth0.com/docs/get-started/apis/api-access-policies-for-applications).
  2. The same rule, and that the security mode can't change after an app is
     made:
     [security controls](https://auth0.com/docs/get-started/applications/third-party-applications/security-controls).
  3. The consent page doesn't come back until the consent is revoked:
     [user consent](https://auth0.com/docs/get-started/applications/confidential-and-public-applications/user-consent-and-third-party-applications).
  4. Registering an address an administrator already registered updates that
     client, and gives `409` if the client registered itself. An
     administrator can also refresh a description by hand:
     [registering with CIMD](https://auth0.com/docs/get-started/auth0-overview/create-applications/register-applications-with-cimd),
     [the call](https://auth0.com/docs/api/management/v2/clients/post-clients-cimd-register).
  5. The app's own confirmation setting overrides the tenant's:
     [app impersonation](https://auth0.com/docs/secure/security-guidance/measures-against-app-impersonation).

## MCP clients that connect by address: `--adopt` and a client that no longer matches

Copied as written from the last security answer on the draft contract, 2026-12-24.

**Decision: upheld, with one replacement text.** Holding back is right for a
client seen to be wrong. Code `2` is right only where nothing wrong was seen.

- **Can't be read: code `2` stands.** The site being down says nothing about
  the client, the run gives it nothing it didn't have, and the owner is there
  to type `yes`. But a fault that Auth0 alone shows, such as a secret or a
  client outside strict mode, needs no description to judge. It must win, or a
  client could keep its access by taking its description down.
- **Read, but can't be used: held back, not code `2`.** It was read, and it is
  no longer what a client may be here. No outage looks like this, so the reason
  for refusing doesn't apply. Auth0's preview separates the two: `errors` is
  filled when the document couldn't be fetched, and `validation` is then left
  out; `validation.valid` is `false` when it was fetched and failed
  ([Auth0, preview endpoint](https://auth0.com/docs/api/management/v2/clients/post-clients-cimd-preview)).
  The page doesn't say which one bad JSON gives. An answer with neither counts
  as not read.

**Text.** In `clients registered by address, with --adopt`, replace from "One
that has its grant but isn't as Writes has it" to "as for any client without a
record." with:

> One that has its grant is held back instead if it isn't as Writes has it, no
> longer equals its description of today, or has a description that can be read
> but not used: it loses its access and must be accepted, and stdout says what
> differs or what is wrong. The list shown before the `yes` says so too. If its
> description can't be read, it is still held back for whatever Auth0 alone
> shows to be wrong with it. If that shows nothing, the run ends with code `2`,
> and stderr says that the owner can run it again later, or stop naming the
> client, which takes its access away. A description can't be read when Auth0's
> answer lists a retrieval error, or doesn't say whether the description is
> valid.

**No change needed elsewhere.** Reads and codes `2` and `3` already leave out a
client that must be accepted, and one held back counts as that from step 3.
With `--accept-client`, a description that can't be read or used still ends
the run with code `2`, which is right.

**Exit code `3`, "and isn't given with `--accept-client`" in two clauses:
upheld.** The option still needs the owner's `yes`, and what it can't put right
is still refused by its own clause.

**Not tested:** what a live tenant answers for a 404 or for bad JSON. The
builder should try both. If bad JSON comes back as `errors`, it ends with code
`2`, which is acceptable.

Copied as written from the second security review of the membership plan, 2026-12-24, the conditions on this package only. They bind once the setup installs the membership Action. 19 is replaced above.

## MCP clients that connect by address: decisions on what the build found

From the security review of the build's findings, 2026-12-24. The quoted texts and the "must not" lists are as written, and each text stands in the contract. Where this differs from the sections above, this one holds.

**A client whose registering was cut short.** `--accept-client` stays the only way to finish one, because the record can't prove that this setup registered the client. Must not: "Give a grant or write settings on a plain `apply` for a client found not as Writes has it. Treat a started record or its `clientId` as proof of who registered it. Overwrite an accepted description."

**A client whose record is lost (adds to S3).**

> A client must be accepted once it has failed `confirm-client`, when `--adopt` holds it back, or when an `apply` without `--adopt` finds it in the tenant with no record and no grant on this service's API while the config of the last `apply` in `state-dir` names it, since a failed check may have been lost with its record.

Must not: "Hold back every client that has no grant, since taking on another service's client is approved. End the run with 2, 3 or 5 over such a client."

**Closing over a client's access (narrows A7-named and T2).**

> If a run has seen a grant or an agreement of a client whose access has to go, in step 3 or later, and can't take it away or can't read back that it is gone, `apply` closes the service. If it has seen neither and Auth0 doesn't answer when it looks, the run ends with code `5`, stderr says that it couldn't see whether the client still has access here, and the service is left as it was.

Must not: "End with code 0 when the read failed. Say that the client has no access when that wasn't read. Skip looking because an earlier run found the access gone."

**`confirm-client` before any `apply` has passed (adds to S1).** The refusal with code `2` stays, and stderr says that the client may already have access. Must not: "Write the last-apply record earlier, or keep it after a way in was found. `confirm-sign-in` relies on it not to open a closed service."

**A named client enabled by name on a connection (adds to N3).**

> If one that this run connects or accepts is found enabled by name on a connection, step 4 takes it off, before any grant is made, and stdout says so. That needs no `--accept-client`, and the client keeps its access and its record.

Must not: "Touch any other app's place on a connection, or a connection's domain level or options. Take off third-party apps this config doesn't name. Loosen the step 3 refusal over Google sign-in."

**Unknown Rules, Hooks and Actions (adds to A11, F1 and S13).** They close the service in step 3 already. Closing wins over any other refusal there, and must not destroy the evidence that a client may have failed its check.

> A grant of an app that registered itself, such a default permission, or an enabled Rule, an enabled Hook or an Action bound to `post-login` or `credentials-exchange` that is neither the setup's nor in `auth0.known-items`, closes the service in step 3 already. The run then ends with code `5`, whatever else step 3 would refuse with code `2` or `3`, so that no other refusal can leave the service open. Only a changed `service.name`, `google.project`, `neon.organization` or `auth0.domain` is refused before that, since the setup would be looking in the wrong accounts. In step 3 an Action counts as the setup's if `state-dir` records it or it has the name the setup gives its own, and the read-back judges it in full. All this comes before a setting is turned on for a preview and, with `--adopt`, before the question. Step 4 doesn't run then, and stderr says so: that access this run was to take away may still be in Auth0, that the next `apply` that gets to step 4 takes it away before the service can open, and that an option such as `--remake` or `--accept-client` has to be given again.

Of the config of the last `apply`:

> which an `apply` that finds a way in for a stranger takes away before it closes the service, all but the addresses of the clients it names, which stay until an `apply` writes that config again and count only for what the client records say of the last `apply`, never for `confirm-sign-in` or `confirm-client`

The condition above on a client whose record is lost then reads "while the config of the last `apply` in `state-dir`, or the addresses kept from it, names it". Unknown grants, other than those S13 names, stay at the read-back.

**A named client whose grant here was changed or is gone.** The client equals what the owner accepted and the grant's right form is fixed, so there is nothing for the owner to decide.

> If the client is as it should be and only its grant here is missing or isn't as Auth0: the grants has it, as after an edit in Auth0's dashboard, `apply` takes the access away in the same way, a proven record set to unproven first, and makes the grant afresh in the same run, with `--new-api` on the new API only. That doesn't fail the run. It isn't done for a client that must be accepted, nor for one that may return to a loopback address while Auth0 is set not to ask for the confirmation: those get no grant, and what this item says of them holds.

## MCP clients that connect by address: decisions on the follow-up review of the build

From the security review of 2026-12-24. Quoted texts and "must not" lists are as written. Where this differs from the sections above, this one holds.

**`confirm-client` for a client the last `apply` didn't name.** It ends with code `2` if the config of the last `apply` that passed doesn't name the client. A failed check can then exist only for a client that the rule on lost records covers. Must not: "Write the last-apply record earlier. Let the kept addresses satisfy `confirm-client`. Take access away on this refusal."

**A client without a record whose access is taken away.**

> A client without a record that the last `apply` names gets one once its access is read back as gone: it must then be accepted, since a failed check may have been lost, and this run still ends with code `5`.

Must not: "Mark the client before its access is gone, since that would turn the `5` into a `0`. Mark a client that has a record, or one the last `apply` doesn't name. Give the grant back without `--accept-client`."

**The record written before an old grant goes (changes T1).**

> started, written for a client without a record before the setup takes away a grant it has here, turns on a tenant setting for it or registers it,

Must not: "Leave an `unproven` record beside a grant that this plain `apply` was to clear. Overwrite an existing record here. Write any record before the warning is out."

**A client without an accepted description that isn't as it should be.** A grant it has here is taken away first and the run ends with code `5`. Without one the run is refused with code `3`. A description that only can't be read stays at `2`. Must not: "Cut off a client only because its description couldn't be read."

**Accepted limit.** "If `--adopt` holds a client, that run fails before it passes, and clients.json is then lost again, a later `apply` can miss the hold. That takes two separate losses, so I add no rule for it."

**Withdrawn on 2026-12-24: when a client that is cut off is marked.** Under "A client without a record whose access is taken away" above, the quoted text no longer holds, nor do two of its must-nots: "Mark the client before its access is gone, since that would turn the `5` into a `0`" and "Mark a client that has a record, or one the last `apply` doesn't name". "Give the grant back without `--accept-client`" still holds. In their place:

> A client without an accepted description, unless it was named again during its removal, first gets a started record that it must be accepted, since a failed check may have been lost. This run still ends with code `5`.

The setup always writes an unproven record before it makes a grant. So a grant beside no record, or beside only a started one, already shows that the earlier record was lost or that somebody else made the grant, whether or not the last `apply` names the client. Must not: "Mark a client that has an accepted description, or one being removed. Mark a client that is to be connected or accepted because the setup took its old grant. End the run that cuts a client off with anything but `5`. Take access away before the marked record is written, or write that record before the warning is out. Treat the `yes` to `--adopt` as accepting a client that is cut off."

## The membership Action (for the pass that adds it)

13. The setup turns off Auth0's verification-link email on signup, or the Action ignores its result. The setup owns the password rules, brute-force protection and each connection's scopes.
18. The Discord connection maps email_verified from Discord's verified field and never defaults it to true. GitHub and Discord ask for the email scope.
19. Dynamically registered clients always show consent.
20. The admin app's sign-out return address is registered, so sign-out ends the Auth0 session.
21. Cap verification messages per address if Auth0 offers it at no cost.
27. (service-deployment-setup) The check from outside removes the accounts and clients it made, and its report holds no token or password.

"GitHub sign-in left the plan on 2026-12-24 [...]. Condition 18 now concerns Discord only, and applies to GitHub again when it is added."

**A5-admin.** On the stub nothing changes. For the later pass the spec
thread's proposal is right: people the owner made admins may have only a
Discord or a password sign-in, and the Action, not the connection, decides
who gets a role. A5-admin's "The one connection it is enabled on is Google
sign-in" becomes:

> On a service with the stub, the one connection it is enabled on is Google
> sign-in. On a service that uses the membership Action, it is enabled on
> exactly the ways of signing in that service's settings offer, and on no
> other connection. A way the settings stop offering is taken off in the
> same run. It is enabled on password sign-in only once the password rules
> and brute-force protection of condition 13 have been read back.

The sentence after it, that all of this is read back on every run, stands.

**Password reset mail.** Leaving it to the later pass is right, and nothing
needs deciding now. Auth0 confirms that the callback domain is missing from
these mails while open redirect protection is on [5]. For that pass: the
fallback is fixed text or an address the setup writes, and open redirect
protection is never turned off to get the domain back (N3).
