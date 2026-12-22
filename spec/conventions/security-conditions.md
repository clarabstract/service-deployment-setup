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
- **D5. The billing stop has only the rights it needs:** unlink billing from its own project. Not Billing Account Administrator, which Google's example grants. Its trigger isn't public.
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
