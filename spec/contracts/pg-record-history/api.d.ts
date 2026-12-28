// https://github.com/clarabstract/spec-component/blob/v0.3/references/library.md

import type { Sql } from 'postgres';

/**
 * The Postgres schema that holds everything this library makes:
 * the history's tables `record_version` and `shared_record_version`,
 * its types and its functions. The name is fixed. Everything in it
 * is reached by its schema-qualified name, whatever the session's
 * `search_path`.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * The rest is said at `installHistorySql` and `keepHistorySql`.
 */
export declare const HISTORY_SCHEMA: 'record_history';

/**
 * The transaction-local setting that names the change a
 * transaction is making. Set it to a UUID before changing anything:
 *
 *     select set_config('record_history.change_id', $1, true)
 *
 * Every version kept after that in the same transaction carries it
 * as its `change_id`. While it's unset or `''`, as it is for a
 * change made straight in the database, `change_id` is null. Any
 * other value that isn't a UUID fails the change to the row.
 *
 * What the UUID stands for, such as a row that says which operation
 * ran and who ran it, is the caller's. It isn't checked against
 * anything.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * The rest is the caller's: setting it for every operation, and
 * keeping what it stands for.
 */
export declare const CHANGE_ID_SETTING: 'record_history.change_id';

/** Who uses the history, and how its tenant wall is told a tenant. */
export interface HistoryInstallOptions {
  /**
   * The role the service connects as. It must exist. It gets the
   * rights `installHistorySql` lists and no others.
   */
  readonly login: string;
  /**
   * The setting that holds the UUID of the tenant a transaction is
   * for, such as `app.tenant_id`: two or more names joined by dots,
   * each made of ASCII letters, digits and underscores and not
   * starting with a digit.
   */
  readonly tenantSetting: string;
}

/**
 * Gives the SQL that makes the history's schema, tables, types and
 * functions, and grants `login` its rights on them. Put it in a
 * migration, in one transaction, before any `countVersionsSql` or
 * `keepHistorySql`. It needs PostgreSQL 15 or later.
 *
 * Run it as the role that owns the tables that will keep history:
 * whoever runs it owns the history. Running it again with the same
 * `tenantSetting` changes nothing but to grant `login` its rights, so
 * a second login is added by running it again. It fails, changing
 * nothing, with another `tenantSetting`, over a history that
 * `readTrackedTables` calls `other_version`, or when `login`, or a
 * role it's a member of, directly or not and whether or not it
 * inherits that role's rights, is a superuser, has `BYPASSRLS`, or is
 * the history's owner, the role that runs it or `pg_write_all_data`.
 * On PostgreSQL 15 it also fails when one of them has `CREATEROLE`,
 * which there can make itself a member of any role that isn't a
 * superuser.
 * `HISTORY_SETUP_ERRORS` has the SQLSTATE of each.
 *
 * **Rights.** `login` may use the schema, read its tables, add to
 * `record_version` and `shared_record_version`, and run the
 * functions its changes and reads need. It may not add to any other
 * table there, change, remove or truncate anything, add a trigger
 * or make anything in the schema. `PUBLIC` gets nothing, not even to
 * run a function. So a mistake in the service's own SQL can add a
 * wrong version, but can't change or remove one.
 *
 * Every function runs with its caller's rights (`SECURITY
 * INVOKER`), with `search_path` fixed to `pg_catalog,
 * record_history, pg_temp`.
 *
 * **The tenant wall.** `record_version` has `tenant_id uuid not
 * null` in its primary key and in every unique index, row-level
 * security enabled and forced, and exactly these policies:
 *
 * - restrictive, for all commands, to `PUBLIC`:
 *   `using (tenant_id = current_setting('<tenantSetting>')::uuid)`;
 * - permissive, for select, to `PUBLIC`: `using (true)`;
 * - permissive, for insert, to `PUBLIC`: `with check (true)`;
 * - permissive, for delete, to the history's owner: `using (true)`.
 *
 * While the setting is unset or empty, nothing is matched or added.
 * Adding always fails with Postgres's own error: 42704 when it was
 * never set, 22P02 when it's empty. A superuser or a role with
 * `BYPASSRLS` isn't held by the wall. A finer policy on a table
 * doesn't cover that table's history: whoever in a tenant can run
 * SQL as `login` can read all of the tenant's history.
 *
 * **Rows with no tenant.** What a table keeps goes to
 * `record_version`, or for a table whose rows have no tenant
 * (`sharedRows`) to `shared_record_version`, which has no tenant
 * column. Which one was settled when the table's history began, and
 * nothing in a row, a setting or a call changes it. Every tenant
 * reads all of `shared_record_version`, and so does a transaction
 * with no tenant set. Row-level security is enabled and forced on
 * it, with exactly these policies, all permissive:
 *
 * - for select, to `PUBLIC`: `using (true)`;
 * - for insert, to `PUBLIC`: `with check (pg_trigger_depth() > 0)`;
 * - for delete, to the history's owner: `using (true)`.
 *
 * So a version is added to it only from inside a trigger. That
 * stops a single statement from adding one directly. It doesn't
 * stop a role that can make a temporary table with a trigger of its
 * own. A wrong version added there is read by every tenant, and can
 * make that record's next change fail until the owner removes its
 * history.
 *
 * Any other table the history makes says nothing about a record or
 * a tenant. It has row-level security enabled and forced, with
 * exactly two policies, both permissive: for select to `PUBLIC` and
 * for all commands to the history's owner, each with `true`.
 *
 * **What is stored.** One row for each version kept. Its primary
 * key is the tenant, the name the table's history is kept as, the
 * record and the version, or the last three where there is no
 * tenant. A version is stored as what changed since the version
 * kept before it, and names that version, or as a full copy. It's a
 * full copy when it's the first, when what changed would take as
 * much room as a copy, and at least once in every 100 versions of a
 * record. At most one version of a record begins a history
 * (`CREATED`, or the first `BASELINE`), held by a unique index on
 * the name and the record, with the tenant first in
 * `record_version`. These columns can be relied on; the others
 * can't:
 *
 * - `tenant_id uuid`, in `record_version` alone;
 * - `record_id uuid`, `version integer`;
 * - `change record_history.record_change`, an enum of the
 *   `RecordChange` labels, 4 bytes a row;
 * - `changed_at timestamptz`;
 * - `change_id uuid`, null when the change had no name.
 *
 * The others hold the name the history is kept as and what the
 * record held, and nothing else: no tenant in
 * `shared_record_version`, and in neither table a user, a role, a
 * transaction, a connection, or the name or arguments of what made
 * the change. That goes for the columns this library makes.
 * Postgres's own system columns, such as `xmin`, still show which
 * versions one transaction added, and roughly the order of
 * transactions. They name nobody. So all that
 * `shared_record_version` says of that is the `change_id`, which
 * every tenant can read. A `change_id` used on a table whose rows
 * have no tenant must name nobody: not be made from a user, a tenant
 * or anything private.
 *
 * **Removing a history.** Only the history's owner can, with
 *
 *     record_history.forget_record(kept_as text, record_id uuid)
 *       returns bigint
 *
 * which gives how many versions it removed. Which history it
 * removes from is read from what the name was registered as, never
 * from a setting or an argument:
 *
 * - for a table whose rows have a tenant, it removes every version
 *   kept of that record in the tenant the setting names, and fails
 *   when none is set, whoever runs it;
 * - for a table whose rows have none, it removes the record's one
 *   history, for everybody, whatever tenant is set or none;
 * - a name nothing is kept as is treated as a table whose rows have
 *   a tenant.
 *
 * No other record's history depends on what it removes. If the record
 * still exists, its history begins again at its next change. It runs
 * only at read committed, the default. At any other level it fails
 * with Postgres's 25001 and removes nothing, because at repeatable
 * read or serializable it could miss a version added meanwhile.
 *
 * **Backing up.** The history's owner is held by the row-level
 * security too, so a dump taken as the owner fails, unless the owner
 * is a superuser or has `BYPASSRLS`. Take it as a superuser, or as a
 * role with `BYPASSRLS` that may read the history, such as a member
 * of the owner.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * @spec(partly: "framework-runtime:requirements.tenancy.shared-by-every-tenant")
 * The rest is the caller's: running it, saying which operation made
 * a change, and deciding who may read the history.
 *
 * @throws {InvalidHistoryOptionsError} An option isn't as
 *   `HistoryInstallOptions` says.
 */
export declare function installHistorySql(
  options: HistoryInstallOptions,
): string;

/**
 * The two SQL functions that read the history. They take the name
 * given as `keptAs` and the record's ID. Both read only the tenant
 * the setting names, even for a role the wall doesn't hold, and
 * fail when none is set. For a table whose rows have no tenant
 * (`sharedRows`) they read the record's one history, whatever
 * tenant is set or none. Which of the two tables is read comes only
 * from what the name was registered as when its history began, and
 * a row under that name in the other is never given.
 *
 * A record with no history there gives no rows, and so does a name
 * nothing is kept as. Such a name is treated as a table whose rows
 * have a tenant, so it fails when no tenant is set.
 *
 *     record_history.versions(kept_as text, record_id uuid)
 *       returns table (version integer,
 *         change record_history.record_change,
 *         changed_at timestamptz, change_id uuid)
 *
 * gives every version kept of the record, newest first.
 *
 *     record_history.version_at(
 *         kept_as text, record_id uuid, version integer)
 *       returns table (version integer,
 *         change record_history.record_change,
 *         changed_at timestamptz, change_id uuid,
 *         held jsonb, held_before jsonb)
 *
 * gives the newest version kept that is no later than `version`,
 * or no rows when there is none. A record's version also goes up
 * for changes to columns that aren't kept, so the version given
 * can be lower than the one asked for. The record then held the
 * same at both, in every property kept. A version the record
 * hasn't reached gives its newest.
 *
 * It never fills in for a time when the table had stopped keeping
 * history. Asked for a version later than the last one kept before
 * a stop, and earlier than the next one kept, it raises
 * `HISTORY_ERRORS.notKept` and gives nothing, also while the table
 * is stopped and when the record didn't change in that time. After
 * `REMOVED` there is nothing to miss, so that is given as usual.
 * An ID that has history only in another tenant gives no rows,
 * exactly as an unused one does.
 *
 * - `held` is an object with each property kept at the time, by
 *   the name given for it, and a null for one that was null. For
 *   `REMOVED` it's what the record last held, or null when the
 *   table had stopped keeping history by then.
 * - `held_before` is null unless the version before this one
 *   doesn't say what the record held just before this change,
 *   because a property was first kept in between, or the row was
 *   changed while its triggers were off. Then it's what the record
 *   held just before.
 *
 * Each value is what Postgres's `to_jsonb` gives for it with
 * `TimeZone` `UTC`, `DateStyle` `ISO`, `IntervalStyle` `iso_8601`,
 * `extra_float_digits` 1 and `bytea_output` `hex`, so it doesn't
 * depend on the session. Digits are kept: `1.00` isn't given as
 * `1.0`. A `real` or `double precision` negative zero, which
 * `to_jsonb` would give as `0`, is the string `"-0"`, in an array
 * or a composite too, as `to_jsonb` itself gives `"NaN"` and
 * `"Infinity"`.
 *
 * `version_at` checks what it rebuilt against what was recorded
 * when the version was kept, and that each difference builds on the
 * version it names. If either fails it raises
 * `HISTORY_ERRORS.notExact` and gives nothing. It reads at most 100
 * of the versions kept.
 *
 * @spec(framework-runtime:requirements.changes.history-kept)
 * @spec(partly: "framework-runtime:requirements.tenancy.shared-by-every-tenant")
 * Who may read, add to or change the shared table itself is the
 * caller's.
 */
export declare const HISTORY_FUNCTIONS: {
  readonly versions: 'record_history.versions';
  readonly versionAt: 'record_history.version_at';
};

/**
 * What made a version. The labels of the enum
 * `record_history.record_change`.
 *
 * - `CREATED`: the record was added. Always version 1.
 * - `CHANGED`: something kept of it changed.
 * - `REMOVED`: it was removed. Its version is one more than the
 *   record's last.
 * - `BASELINE`: what a record older than its history held just
 *   before its first change or its removal, at the version it had
 *   then. Always the first version kept, or the first since the
 *   table began to keep history again after a stop. The second kind
 *   says that changes before it may not have been kept. It has no
 *   `change_id`. Its
 *   `changed_at` is when it was kept, not when the record came to
 *   hold that.
 *
 * `changed_at` is the clock's time when the row was changed, not
 * when its transaction began or committed.
 *
 * @spec(framework-runtime:requirements.changes.history-kept)
 */
export type RecordChange =
  | 'CREATED'
  | 'CHANGED'
  | 'REMOVED'
  | 'BASELINE';

/**
 * The SQLSTATE of each error the history raises by itself once it's
 * set up. An error
 * raised while a row is being changed fails that change, as does
 * any other failure to keep a version: a row never changes without
 * its history. No message holds a value that was kept.
 *
 * - `notExact`: `version_at` can't rebuild the version exactly.
 * - `notKept`: the version asked of `version_at` may be from a time
 *   when the table had stopped keeping history.
 * - `idUsedBefore`: a row was added to a table that keeps history,
 *   or once did, with an ID that already has history under the
 *   table's name. Such an ID can't be used again there, in the
 *   transaction that removed the record or in another, at any
 *   isolation level. It's held by a unique index on the history,
 *   not by reading it, so two records' histories are never
 *   overwritten or mixed. Two transactions at once get the same
 *   refusal. At repeatable read or serializable the one that loses
 *   may get Postgres's 40001 instead, and RH002 when it tries
 *   again. It never gets 23505 for this. It holds until the owner
 *   removes that record's history: within the tenant, or for every
 *   tenant when the table's rows have none. An ID whose record had
 *   no history when it was removed isn't caught. Nothing is mixed
 *   then, as there is no history to mix with. Nor is
 *   a row added while the table's triggers were off, or to a
 *   rebuilt table before `keepHistorySql` was run for it. The next
 *   change or removal of that row then fails: with `idUsedBefore`
 *   when the newest version kept of the ID is `REMOVED`, and
 *   otherwise with `versionNotAbove`, unless the row's new version
 *   is above the newest kept.
 * - `keyChanged`: an update changed a row's `tenant_id` or `id`.
 * - `truncated`: the table was truncated, which would remove
 *   records without keeping what they held. Delete the rows
 *   instead.
 * - `versionNotAbove`: a row was changed or removed, and its new
 *   version isn't above the newest kept of that record, as when a
 *   rebuilt table's rows were copied without their `version`. When
 *   the newest kept is `REMOVED` it's `idUsedBefore` instead,
 *   whatever the versions are. Both are checked at every update
 *   that raises the version and at every removal, also when no kept
 *   column changed and while the table has stopped.
 *
 * A statement that changes several rows can also fail with
 * `versionNotAbove`, when an `AFTER` trigger fired for one of them
 * changes a kept column of another of them again, and Postgres
 * reports that row's first change only afterwards. It's
 * `idUsedBefore` when the statement adds the rows or the trigger
 * removes the other row. Whether it fails depends on the order in
 * which Postgres reaches the rows, so rely on neither outcome. A
 * `BEFORE` trigger that does the same can fail with either of them,
 * or with Postgres's 27000. A foreign key's cascade doesn't cause
 * it. Nor does a trigger that changes a row the statement doesn't
 * touch, or an `AFTER` trigger that changes its own row again,
 * unless its name sorts before `!record_history_keep`.
 *
 * @spec(framework-runtime:requirements.changes.history-kept)
 */
export declare const HISTORY_ERRORS: {
  readonly notExact: 'RH001';
  readonly idUsedBefore: 'RH002';
  readonly keyChanged: 'RH003';
  readonly truncated: 'RH004';
  readonly notKept: 'RH005';
  readonly versionNotAbove: 'RH006';
};

/**
 * The SQLSTATE each piece of SQL this library gives raises when it
 * refuses to run. It then changes nothing. Any other SQLSTATE is
 * Postgres's own, such as 42704 for a `login` that doesn't exist, or
 * 3F000 when `installHistorySql` hasn't been run.
 *
 * From `installHistorySql`:
 *
 * - `otherVersion`: the history is one that `readTrackedTables`
 *   calls `other_version`;
 * - `otherTenantSetting`: the history has another `tenantSetting`;
 * - `loginNotHeld`: `login`, or a role it's a member of, directly
 *   or not and whether or not it inherits that role's rights, is a
 *   superuser, has `BYPASSRLS`, or is the history's owner, the role
 *   that runs the SQL or `pg_write_all_data`, or on PostgreSQL 15 has
 *   `CREATEROLE`.
 *
 * From `countVersionsSql` and `keepHistorySql`:
 *
 * - `tableUnusable`: the table doesn't exist, or is partitioned,
 *   foreign or an inheritance parent or child.
 *
 * From `countVersionsSql`:
 *
 * - `versionColumnUnusable`: its `version` column has another type
 *   or can be null.
 *
 * From `keepHistorySql`:
 *
 * - `versionsNotCounted`: `countVersionsSql` hasn't been run for it;
 * - `ownersDiffer`: the table and the history have other owners;
 * - `tenantColumnUnusable`: `tenant_id` isn't as it has to be with
 *   the `sharedRows` given;
 * - `idColumnUnusable`: `id` isn't as it has to be;
 * - `sharedRowsChanged`: `sharedRows` isn't what it was when the
 *   table's history began. A stop doesn't begin it again, and nor
 *   does rebuilding the table;
 * - `columnUnusable`: a column doesn't exist or can't be kept;
 * - `nameTaken`: `keptAs` is another table's, or this table's
 *   history is kept as another name. A name stays its table's,
 *   with its `sharedRows`, for as long as any version is kept under
 *   it, also after the table is dropped. `keepHistorySql` says
 *   which table that is.
 *
 * When several apply, it's the first of them in this order.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * The rest is the caller's: running the SQL, and what to do when it
 * refuses.
 */
export declare const HISTORY_SETUP_ERRORS: {
  readonly otherVersion: 'RH101';
  readonly otherTenantSetting: 'RH102';
  readonly loginNotHeld: 'RH103';
  readonly tableUnusable: 'RH104';
  readonly versionColumnUnusable: 'RH105';
  readonly versionsNotCounted: 'RH106';
  readonly ownersDiffer: 'RH107';
  readonly tenantColumnUnusable: 'RH108';
  readonly idColumnUnusable: 'RH109';
  readonly sharedRowsChanged: 'RH110';
  readonly columnUnusable: 'RH111';
  readonly nameTaken: 'RH112';
};

/** An ordinary table, by its exact names, unquoted. */
export interface TableName {
  /** Default `'public'`. */
  readonly schema?: string;
  readonly name: string;
}

/**
 * Gives the SQL that makes a table count its rows' versions, in a
 * column `version integer not null`. It adds the column if the
 * table lacks it, with every existing row at 1. Running it again
 * changes nothing. Run it after `installHistorySql`, as the table's
 * owner.
 *
 * From then on, whoever changes a row and however:
 *
 * - a row that is added gets version 1;
 * - an update that changes any stored column adds 1. A value that
 *   Postgres calls equal but is stored differently, such as `1.0`
 *   and `1.00`, is a change;
 * - an update that leaves every column as it was adds nothing;
 * - whatever the statement itself gives for `version` is ignored.
 *
 * Generated columns don't count as changes by themselves. Versions
 * never go down or repeat while the row exists. A row at version
 * 2147483647 can't be changed, and once its table keeps history it
 * can't be removed either: both fail with Postgres's 22003.
 *
 * To refuse an outdated edit, compare in the update itself, such as
 * `update ... where id = $1 and version = $2`. Of two edits based on
 * the same version at once, one goes through. At read committed, the
 * default, the other changes no row. At repeatable read and
 * serializable it fails with Postgres's 40001.
 *
 * The SQL fails, changing nothing, when the table doesn't exist, is
 * partitioned, foreign or an inheritance parent or child, or has a
 * `version` column of another type or that can be null.
 * `HISTORY_SETUP_ERRORS` has the SQLSTATE of each.
 *
 * @spec(partly: "framework-runtime:requirements.changes.outdated-edit-refused")
 * The rest is the caller's: requiring the version an edit is based
 * on, refusing the edit, and refusing to start.
 *
 * @throws {InvalidHistoryOptionsError} A name is empty, has a NUL
 *   character or is longer than Postgres keeps (63 bytes).
 */
export declare function countVersionsSql(table: TableName): string;

/** What a table keeps of each row. */
export interface KeepHistoryOptions {
  readonly table: TableName;
  /**
   * The name the table's history is kept as, such as `Booking`.
   * It's what `versions` and `version_at` take. 1 to 63 characters,
   * and no other table's. It can't be changed later. It stays this
   * table's, with its `sharedRows`, for as long as any version is
   * kept under it, also after the table is dropped. See
   * `keepHistorySql` for a table that is renamed or rebuilt.
   */
  readonly keptAs: string;
  /**
   * The columns to keep, each with the name its value is kept
   * under: `{ starts_at: 'startsAt' }`. Names are 1 to 63
   * characters and no two are the same. Any column can be kept but
   * `version` and one whose value can't be read back exactly: a
   * virtual generated column, the type `json`, `money` or one of
   * the `reg` types, a type with a cast of its own to `json` or
   * `jsonb`, such as PostGIS's `geometry` or `hstore`, or an array,
   * domain, range, multirange or composite of one. An empty object
   * stops keeping history for the table.
   */
  readonly columns: Readonly<Record<string, string>>;
  /**
   * Say `true` for a table with no `tenant_id`, whose rows every
   * tenant can read. Each record then has one history, which every
   * tenant can read too. It can't be changed later. See
   * `keepHistorySql` for what every tenant then reads. Default
   * `false`.
   */
  readonly sharedRows?: boolean;
}

/**
 * Gives the SQL that makes a table keep its rows' history, for the
 * columns named and no others. Run it after `countVersionsSql` for
 * the same table, as the table's owner, who must own the history
 * too. Nothing is kept of existing rows until each is next changed
 * or removed.
 *
 * From then on, each change to a row keeps versions in the same
 * transaction, whoever makes it, cascades from a foreign key
 * included:
 *
 * - adding a row keeps `CREATED`;
 * - an update that changes a named column keeps `CHANGED`, at the
 *   row's new version. One that changes none of them keeps nothing;
 * - removing a row keeps `REMOVED`;
 * - before a `CHANGED` or `REMOVED` that would be the record's
 *   first, `BASELINE` is kept. So it is before the first since the
 *   table began to keep history again after a stop, if the row's
 *   version before this change is higher than the last one kept,
 *   whether it went up during the stop or after.
 *
 * A version's tenant is the row's own `tenant_id`. With
 * `sharedRows` it has none, and a change needs no tenant set.
 *
 * With `sharedRows`, everything written to a kept column, and when,
 * can be read by every tenant for good, also once it's corrected or
 * the row is removed, until the owner removes that record's history.
 * The same goes for the `change_id` of each change, and all of it is
 * read with no tenant set too. So don't change such a row as a side
 * effect of something private, and leave out any column that says who
 * changed it unless everybody may know.
 *
 * Versions are read and added only after the row has changed, in an
 * `AFTER` row trigger that can't be deferred, with the rights of
 * the role that ran the statement. From PostgreSQL 18, in a cascade
 * from a foreign key, it's with the rights of the changed table's
 * owner instead. Either way the tenant wall is checked. A change to
 * a row that has a tenant fails when that isn't the one the setting
 * names, unless the role is one the wall doesn't hold.
 *
 * The work to store a change is bounded however long a text is:
 * past 100 changed words, or a changed stretch of 5,000 words, the
 * new text is stored whole.
 *
 * Running it again replaces the columns kept, and with the same
 * options changes nothing. Leaving a column out, or stopping, keeps
 * no more of it and doesn't remove what is already kept: that stays
 * readable in the old versions. A table that has stopped still
 * keeps `REMOVED` for a record that has history, holding nothing,
 * and still refuses an ID that was used before.
 *
 * The table a history belongs to is the one that keeps it now or
 * has stopped, also when it has been renamed since. Once that is
 * dropped, a table with the schema and name it had when
 * `keepHistorySql` was last run for it goes on with the same
 * history, when `keepHistorySql` is run for it with the same
 * `keptAs` and `sharedRows`. Run for it with a `keptAs` that no
 * history has, it begins a history of its own.
 *
 * So a table can be rebuilt: make a new one, copy the rows with
 * their `version`, drop the old one, give the new one its name, and
 * then run `countVersionsSql` and `keepHistorySql` for it. Copy the
 * rows first, as a row added after `countVersionsSql` gets version
 * 1. The time from the drop until `keepHistorySql` is run counts as
 * a stop, for `BASELINE` and for `version_at`.
 *
 * An ID that was removed before still can't be used again: a row
 * added with one before `keepHistorySql` is run fails at its next
 * change. A row copied without its `version` can fail at its next
 * change too, with `HISTORY_ERRORS.versionNotAbove`. Either can't be
 * changed or removed until the owner removes that record's history.
 *
 * The SQL fails, changing nothing, with the SQLSTATE that
 * `HISTORY_SETUP_ERRORS` gives, when:
 *
 * - the table can't be used, as `countVersionsSql` says;
 * - `countVersionsSql` hasn't been run for the table, or the table
 *   and the history have different owners;
 * - the table has `tenant_id` but not as `uuid not null`, lacks it
 *   without `sharedRows`, or has it with `sharedRows`;
 * - it lacks `id uuid` that is not null and unique by itself, or
 *   together with `tenant_id` when it has one;
 * - `sharedRows` isn't what it was when the table's history began;
 * - a column doesn't exist or can't be kept, as `columns` says;
 * - `keptAs` is another table's, or the table's history is already
 *   kept as another name.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * @spec(partly: "framework-runtime:requirements.tenancy.shared-by-every-tenant")
 * The rest is the caller's: deciding which tables and columns have
 * history and which are shared, running this for each, and who may
 * read, add to or change a shared table.
 *
 * @throws {InvalidHistoryOptionsError} An option isn't as
 *   `KeepHistoryOptions` says, as far as can be told without the
 *   database.
 */
export declare function keepHistorySql(
  options: KeepHistoryOptions,
): string;

/**
 * Thrown by the functions that give SQL, and by
 * `readTrackedTables`, which rejects with it, when an option can't
 * be used. The message names the option. A NUL character is refused
 * in all of them. Every name and value that is accepted is quoted in
 * the SQL, whatever `standard_conforming_strings` is, so none can
 * add to it.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * Giving valid options is the caller's.
 */
export declare class InvalidHistoryOptionsError extends Error {
  constructor(message: string);
  readonly name: 'InvalidHistoryOptionsError';
}

/** A table that counts versions, and what it keeps. */
export interface TrackedTable {
  readonly schema: string;
  readonly name: string;
  /**
   * The history the table keeps, or `null` when it only counts
   * versions or has stopped. `columns` is each column kept, with
   * the name it's kept under.
   */
  readonly history: {
    readonly keptAs: string;
    readonly columns: Readonly<Record<string, string>>;
    readonly sharedRows: boolean;
  } | null;
}

/**
 * Reads, from the catalog, which tables count versions and what
 * each keeps, sorted by schema and then name as JavaScript's default
 * sort does. A table that isn't in the list doesn't count versions.
 * With no history installed the list is empty.
 *
 * It first checks that every table in the list really does what the
 * list says, and that the login can't change or skip what is kept,
 * as `HistoryFaultKind` lists, and rejects when something is wrong.
 * The login is the role `sql` connects as
 * (`session_user`). Run it at startup, as the login the service
 * serves with. It reads in one read-only transaction and doesn't
 * depend on the session's `search_path`. `tenantSetting` is the one
 * given to `installHistorySql`.
 *
 * It doesn't check the function bodies, or that what is already
 * kept can be rebuilt.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * @spec(partly: "framework-runtime:requirements.changes.outdated-edit-refused")
 * The rest is the caller's: comparing the list with what it asks
 * for, and refusing to start when they differ or this rejects.
 *
 * @throws {InvalidHistoryOptionsError} `tenantSetting` isn't as
 *   `HistoryInstallOptions` says. Nothing is read.
 * @throws {HistoryUnsoundError} At least one thing is wrong, as
 *   `HistoryFault` lists.
 */
export declare function readTrackedTables(
  sql: Sql,
  options: { readonly tenantSetting: string },
): Promise<readonly TrackedTable[]>;

/**
 * What can be wrong with an installed history. "The table" is one
 * that has any of this library's triggers. The login's roles are
 * itself and every role it's a member of, directly or not, whether
 * or not it inherits that role's rights. A role also holds what is
 * granted to `PUBLIC`.
 *
 * - `other_version`: the history was installed by SQL from a version
 *   of this library that this one can't work with. Nothing else is
 *   checked. Object: that version.
 * - `tenant_wall_missing`: `record_version` lacks forced row-level
 *   security, or its policies aren't exactly the four that
 *   `installHistorySql` describes, reading this `tenantSetting`; or
 *   `shared_record_version` lacks forced row-level security, has a
 *   tenant column, or its policies aren't exactly the three
 *   described; or either lacks a unique index described for it; or
 *   another table there lacks forced row-level security or its
 *   policies aren't exactly the two described. Object: the table.
 * - `login_not_held_by_wall`: one of the login's roles is a
 *   superuser or has `BYPASSRLS`. Object: the role.
 * - `login_can_change_history`: one of the login's roles owns the
 *   history's schema or something in it, can create in it, can update
 *   (any column), delete from, truncate, reference or add a trigger
 *   to a table there, or can add to one that isn't `record_version`
 *   or `shared_record_version`. Object: it.
 * - `login_can_turn_history_off`: one of the login's roles owns the
 *   table or can add a trigger to it, or may set
 *   `session_replication_role`, or that setting isn't `origin` now,
 *   or on PostgreSQL 15 has `CREATEROLE`. Object: the table,
 *   `session_replication_role`, or the role.
 * - `login_cannot_keep_history`: the login lacks a right that
 *   `installHistorySql` gives. Object: what it's on.
 * - `function_rights_changed`: a function in the history's schema
 *   is `SECURITY DEFINER`, lacks its fixed `search_path` or isn't
 *   the history's owner's, or one of this library's triggers runs
 *   another function. Object: the function.
 * - `triggers_off`: some of the table's triggers are missing,
 *   disabled or not as this library makes them. Object: the table.
 * - `later_trigger`: another `BEFORE` row trigger runs after the
 *   one that counts versions, so what it changes isn't counted.
 *   Triggers run in order of name, and this library's is named to
 *   come late. Object: `<table>.<trigger>`.
 * - `table_changed`: a column the table's versions or history need
 *   is gone, can be null or has a type that can't be used, or the
 *   key on its ID is gone, or a table whose history is shared has a
 *   `tenant_id`. Object: `<table>.<column>`.
 * - `table_owner_changed`: the table's owner isn't the history's.
 *   Object: the table.
 */
export type HistoryFaultKind =
  | 'other_version'
  | 'tenant_wall_missing'
  | 'login_not_held_by_wall'
  | 'login_can_change_history'
  | 'login_can_turn_history_off'
  | 'login_cannot_keep_history'
  | 'function_rights_changed'
  | 'triggers_off'
  | 'later_trigger'
  | 'table_changed'
  | 'table_owner_changed';

/** One thing wrong with an installed history. */
export interface HistoryFault {
  readonly kind: HistoryFaultKind;
  /**
   * What it's about, as `HistoryFaultKind` says. Tables and
   * functions are schema-qualified, each part quoted only where
   * Postgres would quote it.
   */
  readonly object: string;
  /** For people, and may change. Match on `kind`. */
  readonly message: string;
}

/**
 * Rejected by `readTrackedTables`. Its message names the login and
 * then gives each fault's `message` on a line of its own.
 *
 * @spec(partly: "framework-runtime:requirements.changes.history-kept")
 * @spec(partly: "framework-runtime:requirements.changes.outdated-edit-refused")
 * Refusing to start, and showing the message, is the caller's.
 */
export declare class HistoryUnsoundError extends Error {
  constructor(login: string, faults: readonly HistoryFault[]);
  readonly name: 'HistoryUnsoundError';
  readonly login: string;
  /**
   * At least one, sorted by `kind` and then `object` as JavaScript's
   * default sort does.
   */
  readonly faults: readonly HistoryFault[];
}
