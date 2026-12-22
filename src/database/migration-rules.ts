import { parse } from 'libpg-query';

type Node = Record<string, unknown>;

const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null;

/** SAVEPOINT and its two companions stay inside the file's transaction; every other kind begins or ends one. */
const INSIDE_A_TRANSACTION = new Set(['TRANS_STMT_SAVEPOINT', 'TRANS_STMT_RELEASE', 'TRANS_STMT_ROLLBACK_TO']);

const MEMBERSHIP_OPTIONS = new Set(['addroleto', 'rolemembers', 'adminmembers']);

function options(value: unknown): { name: unknown; arg: unknown }[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    const element = isNode(entry) ? entry['DefElem'] : undefined;
    return isNode(element) ? [{ name: element['defname'], arg: element['arg'] }] : [];
  });
}

const makesDefiner = (value: unknown): boolean =>
  options(value).some(({ name, arg }) => {
    if (name !== 'security') return false;
    const boolean = isNode(arg) ? arg['Boolean'] : undefined;
    // protobuf's JSON leaves a false out, so only a plain `true` is one.
    return isNode(boolean) && boolean['boolval'] === true;
  });

/** What one node of the parse tree does that a migration may not, or undefined. */
function ruleBroken(kind: string, node: Node): string | undefined {
  switch (kind) {
    case 'TransactionStmt':
      return INSIDE_A_TRANSACTION.has(String(node['kind']))
        ? undefined
        : 'begins or ends a transaction, and each file already runs in one of its own';
    case 'CreateFunctionStmt':
      return makesDefiner(node['options']) ? 'makes a SECURITY DEFINER function' : undefined;
    case 'AlterFunctionStmt':
      return makesDefiner(node['actions']) ? 'turns a function into a SECURITY DEFINER one' : undefined;
    case 'GrantStmt':
      return node['is_grant'] === true ? 'grants a right, and only the setup does that' : undefined;
    case 'GrantRoleStmt':
      return node['is_grant'] === true ? 'grants a role, and only the setup grants rights' : undefined;
    case 'AlterDefaultPrivilegesStmt':
      return 'changes default rights';
    case 'CreateRoleStmt':
    case 'AlterRoleStmt':
      return options(node['options']).some(({ name }) => MEMBERSHIP_OPTIONS.has(String(name)))
        ? 'grants a role, and only the setup grants rights'
        : undefined;
    case 'AlterExtensionContentsStmt':
      return 'changes what an extension owns, which the check of SECURITY DEFINER functions goes by';
    case 'CopyStmt':
      return node['filename'] === undefined && node['is_program'] !== true
        ? 'copies to or from the client, which sends nothing but the file itself'
        : undefined;
    default:
      return undefined;
  }
}

function walk(value: unknown, found: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) walk(entry, found);
    return;
  }
  if (!isNode(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    if (isNode(inner) && !Array.isArray(inner)) {
      const broken = ruleBroken(key, inner);
      if (broken !== undefined) found.add(broken);
    }
    walk(inner, found);
  }
}

/**
 * Why a migration's SQL can't be used, in the order found; empty when it can.
 * It sees what Postgres's own parser sees, so nothing inside a string or a
 * `DO` block's body: the database refuses a transaction statement there, and
 * the rights and functions are read back afterwards.
 */
export async function migrationProblems(sql: string): Promise<string[]> {
  // The parser refuses an empty text, which Postgres takes as nothing to do.
  if (sql.trim() === '') return [];
  let tree: unknown;
  try {
    tree = await parse(sql);
  } catch (error) {
    return [`doesn't parse as SQL: ${error instanceof Error ? error.message : 'unknown error'}`];
  }
  const found = new Set<string>();
  const statements = isNode(tree) && Array.isArray(tree['stmts']) ? (tree['stmts'] as unknown[]) : [];
  for (const statement of statements) walk(isNode(statement) ? statement['stmt'] : undefined, found);
  return [...found];
}
