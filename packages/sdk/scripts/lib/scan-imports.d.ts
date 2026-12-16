/**
 * Extract module specifiers from import / export-from / require / dynamic-import
 * statements, ignoring anything inside comments or string/template literals.
 *
 * @returns The module specifiers found in the source.
 */
export function extractImportSpecifiers(source: string): string[];
