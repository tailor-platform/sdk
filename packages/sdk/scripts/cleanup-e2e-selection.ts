// Naming and selection of e2e workspaces, kept apart from the cleanup script's
// CLI entrypoint so importing it (from e2e suites and tests) starts no platform work.
import { timestampDate } from "@bufbuild/protobuf/wkt";
import type { Timestamp } from "@bufbuild/protobuf/wkt";

/**
 * Name prefix of the workspaces e2e tests create.
 * Keep in sync with .github/workflows/deploy-drift-check.yml and
 * .agents/skills/e2e-test/scripts/cleanup-e2e-workspaces.mjs.
 */
export const E2E_TEST_WORKSPACE_PREFIX = "e2e-ws-";

/**
 * Name prefixes of the workspaces CI creates, longest first so
 * `sdk-ci-migration-` wins over `sdk-ci-`.
 * Keep in sync with .github/workflows/cleanup-e2e-workspaces.yml: its candidate filter,
 * run-id regex, and prune `--name` pattern.
 */
export const E2E_WORKSPACE_PREFIXES = [
  E2E_TEST_WORKSPACE_PREFIX,
  "template-e2e-",
  "sdk-ci-migration-",
  "sdk-ci-",
] as const;

/** The numeric run id right after a recognized prefix. */
const RUN_ID_PATTERN = new RegExp(`^(?:${E2E_WORKSPACE_PREFIXES.join("|")})(\\d+)`);

/**
 * Name an e2e test workspace so the cleanup selects it by the CI run that created it.
 * @param testRunId - Identifies the test file's run
 * @param options - Naming options
 * @param options.suffix - Distinguishes workspaces that share a test run id
 * @returns Workspace name
 */
export function e2eWorkspaceName(testRunId: string, options: { suffix?: string } = {}): string {
  const runId = process.env.TAILOR_PLATFORM_E2E_RUN_ID ?? process.env.GITHUB_RUN_ID ?? "";
  const name = `${E2E_TEST_WORKSPACE_PREFIX}${runId ? `${runId}-` : ""}${testRunId}`;
  return options.suffix ? `${name}-${options.suffix}` : name;
}

export interface CleanupWorkspace {
  id?: string;
  name?: string;
  createTime?: Timestamp;
}

export interface SelectionOptions {
  /** CI run id the workspaces must belong to. */
  runId?: string | undefined;
  /** Restrict to workspaces whose name carries no run id. */
  localOrphans?: boolean;
  /** Minimum age in hours, used with `localOrphans`. */
  minAgeHours?: number;
}

/**
 * The recognized prefix a name starts with, if any.
 * @param name - Workspace name
 * @returns The matching prefix, or undefined
 */
function matchedPrefix(name: string): string | undefined {
  return E2E_WORKSPACE_PREFIXES.find((prefix) => name.startsWith(prefix));
}

/**
 * Whether a name carries this run id as a whole segment right after its prefix.
 * A substring test would let run id "123" match run "1234"'s workspaces, so the
 * segment must end at a hyphen or at the end of the name.
 * @param name - Workspace name
 * @param runId - Run id to match
 * @returns Whether the name belongs to that run
 */
function belongsToRun(name: string, runId: string): boolean {
  const prefix = matchedPrefix(name);
  if (!prefix) return false;
  const rest = name.slice(prefix.length);
  return rest === runId || rest.startsWith(`${runId}-`);
}

/**
 * Pick the workspaces to delete out of every workspace the caller can see.
 * @param workspaces - Workspaces to filter
 * @param options - Selection options
 * @param now - Reference time for the local-orphan age check
 * @returns The workspaces to delete, in input order
 */
export function selectWorkspacesToDelete(
  workspaces: readonly CleanupWorkspace[],
  options: SelectionOptions,
  now: Date,
): CleanupWorkspace[] {
  return workspaces.filter((ws) => {
    const name = ws.name;
    if (!name || !matchedPrefix(name)) return false;
    if (options.localOrphans) {
      if (RUN_ID_PATTERN.test(name)) return false;
      const createdAt = ws.createTime ? timestampDate(ws.createTime) : undefined;
      if (!createdAt) return false;
      return (now.getTime() - createdAt.getTime()) / 3_600_000 >= (options.minAgeHours ?? 0);
    }
    if (options.runId) return belongsToRun(name, options.runId);
    return true;
  });
}
