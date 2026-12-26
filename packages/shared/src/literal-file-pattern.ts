// Matches a comma, and no other printable character, without containing one, since `fs.globSync`
// expands `{a,b}` even in brackets.
const COMMA = "[! -+--\uffee]";

/**
 * Write a file path as a glob pattern that matches only that path. Each character a pattern reads
 * as syntax is put in a bracket, which matches it as it is; a backslash does not work here, since
 * pathe turns it into a slash.
 * @param filePath - File path, absolute or relative to the pattern's base directory
 * @returns The pattern
 */
export function literalFilePattern(filePath: string): string {
  return filePath.replace(/[*?[{}()]|(?<=\{.*),/g, (char) => (char === "," ? COMMA : `[${char}]`));
}
