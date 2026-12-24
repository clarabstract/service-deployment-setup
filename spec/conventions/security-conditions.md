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
