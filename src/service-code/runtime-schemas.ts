/** The schema of the runner's own tables, the same for every service. */
export const RUNTIME_SCHEMA = 'service_runtime';
/** The schema pg-record-history makes. */
export const HISTORY_SCHEMA = 'record_history';

/** A table that every tenant reads, with the roles that may change it. An empty list is nobody. */
export interface SharedTable {
  readonly name: string;
  readonly insert: readonly string[] | 'everyone';
  readonly update: readonly string[];
  readonly delete: readonly string[];
}
