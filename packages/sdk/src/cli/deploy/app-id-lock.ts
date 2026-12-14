import * as fs from "node:fs";
import * as path from "pathe";
import { isCI } from "std-env";
import { readBooleanEnv } from "#/cli/args/env-vars";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { assertDefined } from "#/utils/assert";
import { removeConfigId, uuidRegex } from "./config-id-injector";

/** Lock file path, relative to the repository root. Created by `tailor setup`. */
export const TAILOR_LOCK_FILENAME = ".github/tailor.lock";

/**
 * Newest lock schema version this SDK reads. Version 2 added `appIds`, and version 3 added
 * `workspaces`; a lock carrying either must not be rewritten by a tool that would drop it.
 */
export const TAILOR_LOCK_VERSION = 3;

/** The part of a lock that decides the version it is written with. */
export type LockVersionInput = {
  workspaces?: readonly string[];
};

/**
 * The version to write a lock with: 3 when it records workspace configs, so an SDK that cannot
 * read them refuses the lock, and 2 otherwise, so such an SDK still reads it.
 * @param lock - The lock about to be written
 * @returns The lock version
 */
export function lockVersionFor(lock: LockVersionInput): number {
  return lock.workspaces !== undefined && lock.workspaces.length > 0 ? 3 : 2;
}

const restoreHint =
  "The lock file is machine-owned; restore it from git " +
  `(git checkout -- ${TAILOR_LOCK_FILENAME}) and re-run setup.`;

/** App ids recorded in the lock, keyed by repository-relative config path. */
export type AppIds = Readonly<Record<string, string>>;

/** The `appIds` section of a repository's lock file. */
export type AppIdLock = {
  /** Repository root: the directory that holds `.github/tailor.lock`. */
  root: string;
  appIds: AppIds;
};

type RawLock = { version: number; appIds?: unknown } & Record<string, unknown>;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRepositoryRelativeKey(key: string): boolean {
  if (key === "" || path.isAbsolute(key) || key.includes("\\")) return false;
  return key.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function assertSafeLockPath(root: string): void {
  for (const relativePath of [".github", TAILOR_LOCK_FILENAME]) {
    try {
      if (fs.lstatSync(path.join(root, relativePath)).isSymbolicLink()) {
        throw CLIError({
          code: "APP_ID_LOCK_INVALID",
          message: `Refusing to use ${TAILOR_LOCK_FILENAME}: "${relativePath}" is a symbolic link.`,
        });
      }
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
  }
}

/**
 * Validate the `workspaces` section of a lock file: the workspace configs `tailor setup`
 * recorded, as repository-relative config paths.
 * @param value - The raw `workspaces` value, or undefined when the lock has none
 * @returns The validated section (empty when absent)
 */
export function parseLockWorkspaces(value: unknown): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    !value.every((key) => typeof key === "string" && isRepositoryRelativeKey(key)) ||
    new Set(value).size !== value.length
  ) {
    throw CLIError({
      code: "APP_ID_LOCK_INVALID",
      message: `${TAILOR_LOCK_FILENAME} has an invalid 'workspaces' section: expected distinct repository-relative config paths (no absolute paths, "..", or backslashes).`,
      suggestion: restoreHint,
    });
  }
  return value as string[];
}

/**
 * Validate the `appIds` section of a lock file.
 *
 * Every key must be a repository-relative config path and every value a UUID.
 * Two configs must not share one id: that is the copied-config accident the
 * lock exists to prevent, so it is rejected instead of deployed.
 * @param value - The raw `appIds` value, or undefined when the lock has none
 * @returns The validated section (empty when absent)
 */
export function parseAppIds(value: unknown): AppIds {
  if (value === undefined) return {};
  if (!isPlainObject(value)) {
    throw CLIError({
      code: "APP_ID_LOCK_INVALID",
      message: `${TAILOR_LOCK_FILENAME} has an invalid 'appIds' section: expected an object mapping config paths to app ids.`,
      suggestion: restoreHint,
    });
  }
  const owners = new Map<string, string>();
  for (const [key, id] of Object.entries(value)) {
    if (!isRepositoryRelativeKey(key)) {
      throw CLIError({
        code: "APP_ID_LOCK_INVALID",
        message: `${TAILOR_LOCK_FILENAME} 'appIds' key "${key}" must be a repository-relative config path (no absolute paths, "..", or backslashes).`,
        suggestion: restoreHint,
      });
    }
    if (typeof id !== "string" || !uuidRegex.test(id)) {
      throw CLIError({
        code: "APP_ID_LOCK_INVALID",
        message: `${TAILOR_LOCK_FILENAME} 'appIds' entry for "${key}" must be a UUID.`,
        suggestion: restoreHint,
      });
    }
    const owner = owners.get(id.toLowerCase());
    if (owner !== undefined) {
      throw CLIError({
        code: "APP_ID_CONFLICT",
        message: `${TAILOR_LOCK_FILENAME} records the same app id "${id}" for "${owner}" and "${key}".`,
        suggestion:
          "Each config needs its own app id: delete the entry of the copied config so the next local deploy assigns a fresh one.",
      });
    }
    owners.set(id.toLowerCase(), key);
  }
  return value as AppIds;
}

function readRawLock(root: string): RawLock | null {
  assertSafeLockPath(root);
  const file = path.join(root, TAILOR_LOCK_FILENAME);
  if (!fs.existsSync(file)) return null;
  let text: string;
  try {
    text = fs.readFileSync(file, "utf-8");
  } catch (cause) {
    throw CLIError({
      code: "APP_ID_LOCK_UNREADABLE",
      message: `${TAILOR_LOCK_FILENAME} under ${root} could not be read.`,
      cause,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    throw CLIError({
      code: "APP_ID_LOCK_INVALID",
      message: `${TAILOR_LOCK_FILENAME} is not valid JSON.`,
      suggestion: restoreHint,
      cause,
    });
  }
  if (!isPlainObject(parsed) || typeof parsed.version !== "number") {
    throw CLIError({
      code: "APP_ID_LOCK_INVALID",
      message: `${TAILOR_LOCK_FILENAME} has no valid 'version' field.`,
      suggestion: restoreHint,
    });
  }
  if (parsed.version > TAILOR_LOCK_VERSION) {
    throw CLIError({
      code: "APP_ID_LOCK_VERSION_UNSUPPORTED",
      message: `${TAILOR_LOCK_FILENAME} was written by a newer SDK (lock version ${String(parsed.version)}).`,
      suggestion: "Update @tailor-platform/sdk and @tailor-platform/sdk-plugin-setup to continue.",
    });
  }
  return parsed as RawLock;
}

/**
 * Read the `appIds` section of the lock file under a repository root.
 * @param root - Directory that holds `.github/tailor.lock`
 * @returns The lock, or null when the repository has none
 */
export function readAppIdLock(root: string): AppIdLock | null {
  const raw = readRawLock(root);
  if (raw === null) return null;
  return { root, appIds: parseAppIds(raw.appIds) };
}

/**
 * Locate the lock file that governs a config: the nearest `.github/tailor.lock`
 * in the config's directory or one of its ancestors, without leaving the
 * repository the config belongs to. That is the root setup records against
 * when it runs from that directory.
 * @param configPath - Absolute path to the config file
 * @returns The lock, or null when no ancestor directory inside the repository has one
 */
export function findAppIdLock(configPath: string): AppIdLock | null {
  let dir = path.dirname(configPath);
  for (;;) {
    if (fs.existsSync(path.join(dir, TAILOR_LOCK_FILENAME))) return readAppIdLock(dir);
    const parent = path.dirname(dir);
    if (parent === dir || fs.existsSync(path.join(dir, ".git"))) return null;
    dir = parent;
  }
}

/**
 * The `appIds` key of a config: its path relative to the repository root, with
 * `/` separators.
 * @param root - Directory that holds `.github/tailor.lock`
 * @param configPath - Absolute path to the config file
 * @returns The lock key
 */
export function appIdLockKey(root: string, configPath: string): string {
  const key = path.relative(root, configPath);
  if (!isRepositoryRelativeKey(key)) {
    throw CLIError({
      code: "CONFIG_OUTSIDE_REPOSITORY",
      message: `${configPath} is outside the repository that holds ${TAILOR_LOCK_FILENAME} (${root}).`,
    });
  }
  return key;
}

/** Inputs to {@link resolveAppId}. */
export type ResolveAppIdParams = {
  configPath: string;
  configId: string | undefined;
};

/**
 * Resolve a config's app id for a plugin that only needs to read it: the same
 * lock-first precedence `deploy` applies (see {@link planAppIds}), scoped to
 * one config, with no lock write, config edit, or prompt. A config whose id
 * is not yet recorded anywhere resolves to undefined rather than warning —
 * unlike a deploy or remove run, a plugin resolving this has no ownership
 * decision riding on it, so the warning `planAppIds` raises for that case
 * would be misleading here. A config id that disagrees with the lock, or
 * that is already recorded for a different, still-existing config, is an
 * `APP_ID_CONFLICT` — the same ambiguous states `planAppIds` refuses to
 * resolve automatically, since a plugin trusting the wrong side would act on
 * another application's identity. A defined `configId` that is not itself a
 * UUID is a `CONFIG_ID_INVALID` error, regardless of whether a lock governs
 * the config, so a malformed value never comes back as a resolved id.
 * @param params - The config to resolve and the id its module evaluates to, if any
 * @returns The resolved id, or undefined when neither the lock nor the config carries one
 */
export function resolveAppId(params: ResolveAppIdParams): string | undefined {
  const { configPath, configId } = params;
  if (configId !== undefined && !uuidRegex.test(configId)) {
    throw configIdInvalid(configPath);
  }

  const lock = findAppIdLock(configPath);
  if (lock === null) return configId;

  const key = appIdLockKey(lock.root, configPath);
  const recorded = lock.appIds[key];
  if (recorded !== undefined) {
    if (configId !== undefined && configId.toLowerCase() !== recorded.toLowerCase()) {
      throw recordedIdConflict(key, recorded, configId);
    }
    return recorded;
  }

  if (configId === undefined) return undefined;
  const owner = Object.entries(lock.appIds).find(
    ([, id]) => id.toLowerCase() === configId.toLowerCase(),
  )?.[0];
  if (owner !== undefined && owner !== key && fs.existsSync(path.join(lock.root, owner))) {
    throw claimedIdConflict(configPath, owner);
  }
  return configId;
}

/**
 * How a command may treat a config whose id is not yet recorded.
 *
 * - `write`: local runs that may record, adopt, or generate ids
 * - `read`: local read-only runs; a missing id is a warning
 * - `require`: CI; a missing id is an error, since a fresh id per run would
 *   make every run a separate application
 */
export type AppIdPlanMode = "write" | "read" | "require";

/** One config to resolve: its path and the id its module evaluates to. */
export type AppIdEntryInput = {
  configPath: string;
  configId: string | undefined;
};

/** The resolved id of one config and where it came from. */
export type AppIdEntry = {
  configPath: string;
  key: string;
  id: string | undefined;
  source: "lock" | "config" | "generated" | "none";
  /** The config still carries the id; remove it once the lock is written. */
  removeConfigId: boolean;
};

/** The `appIds` section after resolving a batch of configs. */
export type AppIdPlan = {
  appIds: Record<string, string>;
  /** Whether `appIds` differs from the lock it was planned against. */
  changed: boolean;
  /** One entry per input, in input order. */
  entries: AppIdEntry[];
  /**
   * The ids this plan generates or moves, in the order it decided them: a generated id, or, with
   * `movedFrom`, the id recorded for the config at `movedFrom`, which no longer exists, now
   * recorded for `key` because `confirmMove` confirmed the move or the config carries that id. A
   * config's own id that no entry recorded is not listed. Empty outside `write` mode.
   */
  recorded: Array<{ key: string; id: string; movedFrom?: string | undefined }>;
};

/** A lock entry whose config no longer exists, and a config with no entry that may be it, moved. */
export type AppIdMove = {
  /** The key of the entry whose config no longer exists. */
  from: string;
  /** The key of the config that has no entry. */
  to: string;
};

/** Decides whether a config is another one moved: true keeps the moved config's app id. */
export type AppIdMoveConfirmation = (move: AppIdMove) => boolean | Promise<boolean>;

export type PlanAppIdsParams = {
  lock: AppIdLock;
  entries: readonly AppIdEntryInput[];
  mode: AppIdPlanMode;
  /**
   * Asks whether the one config left without an id in `write` mode is the config of the lock's
   * one entry whose file no longer exists. Without it, that case is an `APP_ID_NOT_RECORDED`
   * error.
   */
  confirmMove?: AppIdMoveConfirmation | undefined;
};

/**
 * The one error `resolveAppId` and `planAppIds` both raise when a config's
 * own id disagrees with the id its key already has recorded in the lock.
 * Shared so the two call sites cannot drift apart on wording or condition.
 * @param key - The config's lock key
 * @param recorded - The id already recorded for `key` in the lock
 * @param configId - The disagreeing id the config's module evaluates to
 * @returns The conflict error to throw
 */
function recordedIdConflict(key: string, recorded: string, configId: string): CLIError {
  return CLIError({
    code: "APP_ID_CONFLICT",
    message: `${TAILOR_LOCK_FILENAME} records app id "${recorded}" for ${key}, but the config's 'id' is "${configId}".`,
    suggestion:
      "Neither can be chosen automatically: remove the 'id' from the config to keep the recorded id, or replace the recorded value with the config's id.",
  });
}

/**
 * The one error `resolveAppId` and `planAppIds` both raise when a config's
 * own id is already recorded in the lock for a different config. Shared so
 * the two call sites cannot drift apart on wording or condition.
 * @param configPath - Absolute path to the config carrying the claimed id
 * @param owner - The lock key that already owns the id
 * @returns The conflict error to throw
 */
function claimedIdConflict(configPath: string, owner: string): CLIError {
  return CLIError({
    code: "APP_ID_CONFLICT",
    message: `${configPath} carries the app id already recorded for ${owner} in ${TAILOR_LOCK_FILENAME}.`,
    suggestion: "If this config was copied from that app, delete its 'id' so it gets a fresh one.",
  });
}

/**
 * The one error `resolveAppId` and `planAppIds` both raise when a config's
 * own id, not recorded anywhere yet, is not itself a UUID. Shared so the two
 * call sites cannot drift apart on wording or condition.
 * @param configPath - Absolute path to the config carrying the invalid id
 * @returns The validation error to throw
 */
function configIdInvalid(configPath: string): CLIError {
  return CLIError({
    code: "CONFIG_ID_INVALID",
    message: `'id' in ${configPath} must be a UUID.`,
    suggestion: "To use this config for a separate app, delete it.",
  });
}

function warnConfigStillCarriesId(key: string, configPath: string): void {
  reportWarning({
    type: "configIdAlsoInLock",
    message:
      `${key} still carries an 'id' that is also recorded in ${TAILOR_LOCK_FILENAME}. ` +
      "Remove it from the config, or run 'tailor deploy' locally to move it; " +
      "the lock is where the id lives now.",
    context: { lockKey: key, configPath },
  });
}

function warnUnrecordedConfigId(key: string, configPath: string): void {
  reportWarning({
    type: "configIdNotInLock",
    message:
      `The app id of ${key} is read from the config and not yet recorded in ${TAILOR_LOCK_FILENAME}. ` +
      `Run 'tailor deploy' locally and commit ${TAILOR_LOCK_FILENAME}.`,
    context: { lockKey: key, configPath },
  });
}

function warnMissingLockedAppId(key: string, configPath: string): void {
  reportWarning({
    type: "appIdMissing",
    message: `No app id is recorded for ${key} in ${TAILOR_LOCK_FILENAME}.`,
    suggestion:
      "Resources tagged with an id from an earlier deploy read as another " +
      "application's: deploy asks before taking them over, and remove leaves them in " +
      "place. Only resources carrying no id are matched by application name. 'tailor " +
      "deploy' records an id for you.",
    context: { lockKey: key, configPath },
  });
}

function rekeyInstructions(orphans: readonly string[]): string {
  return (
    `${TAILOR_LOCK_FILENAME} has entries whose config no longer exists: ${orphans.join(", ")}. ` +
    "If an app directory was moved, re-key its entry to the new path under 'appIds' so the " +
    "app keeps its id; delete the entries of removed apps."
  );
}

function missingInCIError(keys: readonly string[], orphans: readonly string[]): Error {
  let suggestion = `Run 'tailor deploy' locally and commit ${TAILOR_LOCK_FILENAME}.`;
  if (orphans.length > 0) suggestion += ` ${rekeyInstructions(orphans)}`;
  return CLIError({
    code: "CONFIG_ID_REQUIRED_IN_CI",
    message: `No app id is recorded for ${keys.join(", ")} in ${TAILOR_LOCK_FILENAME}, and the config has no 'id'.`,
    details:
      "CI does not generate one (each run would be treated as a separate app and break resource ownership).",
    suggestion,
  });
}

async function confirmMove(
  move: AppIdMove,
  confirm: AppIdMoveConfirmation | undefined,
): Promise<boolean> {
  if (confirm === undefined) {
    throw CLIError({
      code: "APP_ID_NOT_RECORDED",
      message: `No app id is recorded for ${move.to}.`,
      suggestion:
        `${rekeyInstructions([move.from])} ` +
        "A `deploy()` call can instead pass `confirmAppIdMove`, and a `planAppIds()` call `confirmMove`, to decide whether the app moved.",
    });
  }
  return await confirm(move);
}

/**
 * Decide the app id of every config in a batch against one lock file.
 *
 * Precedence per config: the lock entry, then the id the config evaluates to,
 * then a generated id. A config whose id disagrees with its lock entry is an
 * error, since neither value can be chosen mechanically. Reads nothing but the
 * lock passed in and the existence of the files its entries name; the caller
 * persists the returned `appIds`.
 * @param params - The lock, the configs to resolve, the mode, and how to confirm a moved config
 * @returns The resolved entries, the ids it recorded, and the `appIds` section to persist
 */
export async function planAppIds(params: PlanAppIdsParams): Promise<AppIdPlan> {
  const { lock, entries, mode } = params;
  const appIds: Record<string, string> = { ...lock.appIds };
  let changed = false;
  const recordedIds: AppIdPlan["recorded"] = [];
  const planned: Array<AppIdEntry | undefined> = entries.map(() => undefined);
  const unresolved: Array<{ index: number; configPath: string; key: string }> = [];
  // Every id in play, recorded or provisional, so two configs can never leave
  // this plan sharing one even when nothing is persisted.
  const claimed = new Map<string, string>(
    Object.entries(appIds).map(([key, id]) => [id.toLowerCase(), key]),
  );
  const exists = (key: string): boolean => fs.existsSync(path.join(lock.root, key));

  entries.forEach(({ configPath, configId }, index) => {
    const key = appIdLockKey(lock.root, configPath);
    const recorded = appIds[key];
    if (recorded !== undefined) {
      if (configId !== undefined && configId.toLowerCase() !== recorded.toLowerCase()) {
        throw recordedIdConflict(key, recorded, configId);
      }
      const removeConfigId = configId !== undefined && mode === "write";
      if (configId !== undefined && !removeConfigId) warnConfigStillCarriesId(key, configPath);
      planned[index] = { configPath, key, id: recorded, source: "lock", removeConfigId };
      return;
    }
    if (configId !== undefined) {
      if (!uuidRegex.test(configId)) {
        throw configIdInvalid(configPath);
      }
      const owner = claimed.get(configId.toLowerCase());
      const movedFrom = owner !== undefined && owner !== key && !exists(owner) ? owner : undefined;
      if (owner !== undefined && owner !== key && movedFrom === undefined) {
        throw claimedIdConflict(configPath, owner);
      }
      claimed.set(configId.toLowerCase(), key);
      const removeConfigId = mode === "write";
      if (removeConfigId) {
        if (movedFrom !== undefined) {
          delete appIds[movedFrom];
          recordedIds.push({ key, id: configId, movedFrom });
        }
        appIds[key] = configId;
        changed = true;
      } else {
        warnUnrecordedConfigId(key, configPath);
      }
      planned[index] = { configPath, key, id: configId, source: "config", removeConfigId };
      return;
    }
    unresolved.push({ index, configPath, key });
  });

  const finish = (): AppIdPlan => ({
    appIds,
    changed,
    entries: planned.map((entry) => assertDefined(entry, "app id entry missing")),
    recorded: recordedIds,
  });
  if (unresolved.length === 0) return finish();
  if (mode === "read") {
    for (const { index, configPath, key } of unresolved) {
      warnMissingLockedAppId(key, configPath);
      planned[index] = { configPath, key, id: undefined, source: "none", removeConfigId: false };
    }
    return finish();
  }

  const orphans = Object.keys(appIds).filter((key) => !exists(key));
  const keys = [...new Set(unresolved.map(({ key }) => key))];
  if (mode === "require") throw missingInCIError(keys, orphans);

  let moved: { from: string; key: string } | undefined;
  if (orphans.length === 1 && keys.length === 1) {
    const from = assertDefined(orphans[0], "orphan missing");
    const key = assertDefined(keys[0], "key missing");
    if (await confirmMove({ from, to: key }, params.confirmMove)) moved = { from, key };
  } else if (orphans.length > 0) {
    throw CLIError({
      code: "APP_ID_NOT_RECORDED",
      message: `No app id is recorded for ${keys.join(", ")}.`,
      suggestion: rekeyInstructions(orphans),
    });
  }

  for (const { index, configPath, key } of unresolved) {
    const alreadyPlanned = appIds[key];
    if (alreadyPlanned !== undefined) {
      planned[index] = {
        configPath,
        key,
        id: alreadyPlanned,
        source: "generated",
        removeConfigId: false,
      };
      continue;
    }
    let id: string;
    if (moved?.key === key) {
      id = assertDefined(appIds[moved.from], "orphaned app id missing");
      delete appIds[moved.from];
      recordedIds.push({ key, id, movedFrom: moved.from });
    } else {
      id = crypto.randomUUID();
      recordedIds.push({ key, id });
    }
    appIds[key] = id;
    changed = true;
    const source = moved?.key === key ? "lock" : "generated";
    planned[index] = { configPath, key, id, source, removeConfigId: false };
  }
  return finish();
}

export type WriteAppIdsParams = {
  lock: AppIdLock;
  appIds: AppIds;
};

/**
 * Write a planned `appIds` section into an existing lock file, leaving every
 * other field as it is. Only the entries the plan changed relative to the lock
 * it was planned against are applied, so a deploy of another app that wrote
 * the file in the meantime keeps its entry. Only `tailor setup` creates the
 * lock, so a missing file is an error rather than a reason to create one.
 * @param params - The lock the plan was made against and the planned section
 */
export function writeAppIds(params: WriteAppIdsParams): void {
  const { lock, appIds } = params;
  const raw = readRawLock(lock.root);
  if (raw === null) {
    throw CLIError({
      code: "APP_ID_LOCK_NOT_FOUND",
      message: `${TAILOR_LOCK_FILENAME} does not exist under ${lock.root}.`,
      suggestion: "Create it with 'tailor setup'.",
    });
  }
  const merged: Record<string, string> = { ...parseAppIds(raw.appIds) };
  for (const key of Object.keys(lock.appIds)) {
    if (!(key in appIds)) delete merged[key];
  }
  for (const [key, id] of Object.entries(appIds)) {
    if (lock.appIds[key] !== id) merged[key] = id;
  }
  const next = {
    ...raw,
    version: lockVersionFor({ workspaces: parseLockWorkspaces(raw.workspaces) }),
    appIds: merged,
  };
  fs.writeFileSync(
    path.join(lock.root, TAILOR_LOCK_FILENAME),
    `${JSON.stringify(next, null, 2)}\n`,
    "utf-8",
  );
}

/** Result of {@link removeAdoptedConfigIds}. */
export type RemoveAdoptedConfigIdsResult = {
  /** Whether at least one config file was edited. */
  configEdited: boolean;
  /** The keys of the configs whose `id` was removed, in plan order. */
  movedToLock: string[];
};

/**
 * Remove the `id` from every config whose id the plan moved into the lock.
 * Call it after the lock has been written, so the id is never held nowhere.
 * A config shape that cannot be edited is reported with a manual-edit hint.
 * @param plan - A plan produced in `write` mode
 * @returns Whether any config was edited, and the keys of the edited configs
 */
export async function removeAdoptedConfigIds(
  plan: AppIdPlan,
): Promise<RemoveAdoptedConfigIdsResult> {
  const movedToLock: string[] = [];
  const edited = new Set<string>();
  for (const entry of plan.entries) {
    if (!entry.removeConfigId || entry.id === undefined || edited.has(entry.configPath)) continue;
    edited.add(entry.configPath);
    if (await removeConfigId(entry.configPath, entry.id)) {
      movedToLock.push(entry.key);
    } else {
      reportWarning({
        type: "configIdNotRemoved",
        message:
          `The app id of ${entry.key} is recorded in ${TAILOR_LOCK_FILENAME}. Remove the 'id' from ` +
          "the object passed to defineConfig() by hand; the SDK could not edit " +
          `${entry.configPath} to do it.`,
        context: { lockKey: entry.key, configPath: entry.configPath },
      });
    }
  }
  return { configEdited: movedToLock.length > 0, movedToLock };
}

/**
 * Resolve the app ids of a batch of configs against their lock, and in `write`
 * mode persist the outcome: the lock first, then the config edits.
 * @param params - The lock, the configs to resolve, the mode, and how to confirm a moved config
 * @returns The plan, whose entries carry the id of every config in input order, and the keys of
 * the configs whose `id` was removed
 */
export async function resolveLockedAppIds(
  params: PlanAppIdsParams,
): Promise<AppIdPlan & Pick<RemoveAdoptedConfigIdsResult, "movedToLock">> {
  const plan = await planAppIds(params);
  if (params.mode !== "write") return { ...plan, movedToLock: [] };
  if (plan.changed) writeAppIds({ lock: params.lock, appIds: plan.appIds });
  const { movedToLock } = await removeAdoptedConfigIds(plan);
  return { ...plan, movedToLock };
}

/**
 * The plan mode for a deploy run: CI requires a recorded id unless
 * `TAILOR_CI_ALLOW_ID_INJECTION=true` opts into local behavior; local runs
 * write on a real deploy and only read on a dry-run.
 * @param dryRun - Whether this is a dry-run
 * @returns The mode to plan with
 */
export function appIdPlanModeForDeploy(dryRun: boolean): AppIdPlanMode {
  const allowCIInjection = readBooleanEnv("TAILOR_CI_ALLOW_ID_INJECTION");
  if (isCI && !allowCIInjection) return "require";
  return dryRun ? "read" : "write";
}
