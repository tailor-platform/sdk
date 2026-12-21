const NO_ENABLE_SOURCE_MAPS = "--no-enable-source-maps";

function normalizeFlag(token: string): string {
  const unquoted = token.replace(/^"(.*)"$/, "$1");
  const equals = unquoted.indexOf("=");
  const name = equals === -1 ? unquoted : unquoted.slice(0, equals);
  return name.replaceAll("_", "-");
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
  const nodeOptionTokens = input.nodeOptions?.split(/\s+/).filter(Boolean) ?? [];
  return [...input.execArgv, ...nodeOptionTokens].some(
    (token) => normalizeFlag(token) === NO_ENABLE_SOURCE_MAPS,
  );
}
