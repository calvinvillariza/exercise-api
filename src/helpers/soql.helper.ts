/** Escapes user text for use inside a SOQL `LIKE '%...%'` literal.
 *
 * The REST query endpoint has no bind parameters (unlike most SQL drivers), so
 * escaping is what stops a quote from ending the string and injecting SOQL.
 * `%` and `_` are LIKE wildcards, so they're escaped to match literally. */
export const escapeSoqlLike = (value: string): string =>
  value.replace(/[\\'%_]/g, (c) => `\\${c}`);
