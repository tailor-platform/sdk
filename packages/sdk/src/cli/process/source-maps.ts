const NO_ENABLE_SOURCE_MAPS = "--no-enable-source-maps";

function normalizeFlag(token: string): string {
  const equals = token.indexOf("=");
  const name = equals === -1 ? token : token.slice(0, equals);
  return name.replaceAll("_", "-");
}

function splitNodeOptions(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inString = false;
  for (let index = 0; index < value.length; index++) {
    let char = value.charAt(index);
    if (char === "\\" && inString) {
      index++;
      char = value.charAt(index);
    } else if (char === " " && !inString) {
      if (current) tokens.push(current);
      current = "";
      continue;
    } else if (char === '"') {
      inString = !inString;
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

type SourceMapsOptOutInput = {
  execArgv: readonly string[];
  nodeOptions?: string | undefined;
};

/**
 * Whether the user turned source maps off with Node's own flag, in the CLI arguments or `NODE_OPTIONS`.
 * Node accepts `_` for `-` in flag names and double-quoted tokens in `NODE_OPTIONS`.
 * @param input - Node's execution arguments and the `NODE_OPTIONS` value
 * @returns True when `--no-enable-source-maps` is in effect
 */
export function isSourceMapsOptedOut(input: SourceMapsOptOutInput): boolean {
  const nodeOptionTokens = splitNodeOptions(input.nodeOptions ?? "");
  return [...input.execArgv, ...nodeOptionTokens].some(
    (token) => normalizeFlag(token) === NO_ENABLE_SOURCE_MAPS,
  );
}
