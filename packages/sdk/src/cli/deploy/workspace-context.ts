import { randomUUID } from "node:crypto";
import { readFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "pathe";
import { z } from "zod";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { invalidDataError } from "#/cli/errors/validation-errors";
import { hashValue } from "./secrets-state";

// strip unknown keys
const workspaceContextSchema = z.object({
  version: z.literal(1),
  platformUrl: z.url(),
  applicationId: z.string().min(1).optional(),
  workspaceId: z.uuid(),
});

export type WorkspaceContext = z.output<typeof workspaceContextSchema>;

function defaultConfigPath(): string {
  return resolve(process.cwd(), "tailor.config.ts");
}

function contextPath(configPath: string): string {
  const distDirectory = getDistDir();
  const configName = basename(configPath);
  const sharedAcrossConfigDirectories =
    isAbsolute(distDirectory) || normalize(distDirectory).split("/")[0] === "..";
  const name = sharedAcrossConfigDirectories
    ? `${configName}.${hashValue(configPath)}`
    : configName;
  return join(resolve(dirname(configPath), distDirectory), `${name}.context.json`);
}

/**
 * Load the project workspace context when it belongs to the current platform.
 * Missing, malformed, and cross-platform state is ignored.
 * @param platformUrl - Current Platform API base URL
 * @param configPath - Configuration file whose workspace selection is loaded
 * @param applicationId - Application identity that must match the saved context
 * @returns Valid context for the current platform, or undefined
 */
export async function loadWorkspaceContext(
  platformUrl: string,
  configPath = defaultConfigPath(),
  applicationId?: string,
): Promise<WorkspaceContext | undefined> {
  let contents: string;
  try {
    contents = await readFile(contextPath(configPath), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }

  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    return undefined;
  }

  const result = workspaceContextSchema.safeParse(value);
  if (
    !result.success ||
    result.data.platformUrl !== platformUrl ||
    (applicationId !== undefined && result.data.applicationId !== applicationId)
  ) {
    return undefined;
  }
  return result.data;
}

/**
 * Find the workspace saved for configs that are not loaded yet, whose application IDs are unknown.
 * @param platformUrl - Current Platform API base URL
 * @param configPaths - Configuration files deployed together
 * @returns The workspace, when the saved contexts name exactly one
 */
export async function findSavedWorkspaceId(
  platformUrl: string,
  configPaths: readonly string[],
): Promise<string | undefined> {
  const contexts = await Promise.all(
    configPaths.map((configPath) => loadWorkspaceContext(platformUrl, configPath)),
  );
  const [workspaceId, ...others] = new Set(
    contexts.flatMap((context) => (context ? [context.workspaceId] : [])),
  );
  return others.length === 0 ? workspaceId : undefined;
}

/**
 * Persist the selected workspace as project-local SDK state.
 * @param context - Workspace context to persist
 * @param configPath - Configuration file whose workspace selection is persisted
 * @param applicationId - Application identity stored with the workspace selection
 */
export async function saveWorkspaceContext(
  context: WorkspaceContext,
  configPath = defaultConfigPath(),
  applicationId?: string,
): Promise<void> {
  const result = workspaceContextSchema.safeParse({
    ...context,
    ...(applicationId === undefined ? {} : { applicationId }),
  });
  if (!result.success) {
    throw invalidDataError("workspace context", result.error);
  }
  const validated = result.data;
  const targetPath = contextPath(configPath);
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    if ((await readFile(targetPath, "utf8")) === serialized) return;
  } catch {
    // Missing or unreadable state should still fall through to the atomic replacement attempt.
  }
  const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(targetPath), { recursive: true });
  try {
    await writeFile(temporaryPath, serialized, { mode: 0o600 });
    await rename(temporaryPath, targetPath);
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
