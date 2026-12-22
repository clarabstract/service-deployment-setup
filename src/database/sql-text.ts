/** An identifier, quoted whatever it holds. */
export function quoteIdentifier(name: string): string {
  if (name === '' || name.includes('\0')) throw new Error('Not an identifier.');
  return `"${name.replaceAll('"', '""')}"`;
}

/** A string literal that means the same whatever `standard_conforming_strings` says. */
export function quoteLiteral(value: string): string {
  if (value.includes('\0')) throw new Error('Not a string Postgres can hold.');
  const doubled = value.replaceAll("'", "''");
  return value.includes('\\') ? `E'${doubled.replaceAll('\\', '\\\\')}'` : `'${doubled}'`;
}
