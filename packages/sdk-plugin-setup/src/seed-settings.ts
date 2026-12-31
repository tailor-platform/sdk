import * as fs from "node:fs";
import { loadConfigFile } from "@tailor-platform/sdk/cli";
import * as path from "pathe";

/** The seedPlugin settings a seeding workflow depends on. */
export type SeedSettings = {
  machineUserName?: string;
  /** Names of the dataset combinations in the seedPlugin `datasets` option. */
  datasets: Record<string, unknown>;
  /** Absolute path of `<distPath>/data`, resolved against the app directory; unset without distPath. */
  dataDir?: string;
};

/** Dataset names `--seed-dataset` accepts; they need no shell quoting in the generated step. */
export const SEED_DATASET_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Read the seedPlugin settings of an app's config.
 * @param configPath - Absolute path to the app's tailor.config.ts
 * @returns The settings, or null when the config does not use seedPlugin
 */
export async function defaultLoadSeedSettings(configPath: string): Promise<SeedSettings | null> {
  const { plugins } = await loadConfigFile(configPath);
  const seedPlugin = plugins.find((p) => p.id === "@tailor-platform/seed");
  if (!seedPlugin) return null;
  const options = (seedPlugin.pluginConfig ?? {}) as {
    distPath?: unknown;
    machineUserName?: unknown;
    datasets?: unknown;
  };
  return {
    machineUserName: machineUserValue(options.machineUserName),
    datasets:
      typeof options.datasets === "object" && options.datasets !== null
        ? (options.datasets as Record<string, unknown>)
        : {},
    dataDir:
      typeof options.distPath === "string" && options.distPath !== ""
        ? path.resolve(path.dirname(configPath), options.distPath, "data")
        : undefined,
  };
}

function machineUserValue(machineUser: unknown): string | undefined {
  if (typeof machineUser === "string") return machineUser;
  if (typeof machineUser !== "object" || machineUser === null) return undefined;
  const { namespace, machineUserName } = machineUser as Record<string, unknown>;
  return typeof namespace === "string" && typeof machineUserName === "string"
    ? `${namespace}/${machineUserName}`
    : undefined;
}

function isDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// Exact names, as `tailor seed` matches them, so a case-insensitive file system cannot pass a misspelling.
function datasetDirectories(dataDir: string): Set<string> {
  try {
    return new Set(
      fs.readdirSync(dataDir).filter((entry) => isDirectory(path.join(dataDir, entry))),
    );
  } catch {
    return new Set();
  }
}

/**
 * Explain why a workflow cannot find the seed data.
 * @param option - The option that needs the data, as the message names it
 * @param settings - The app's seedPlugin settings, or null without seedPlugin
 * @returns The reason, or undefined when the data directory exists
 */
export function seedDataProblem(option: string, settings: SeedSettings | null): string | undefined {
  if (!settings) {
    return `${option} needs seedPlugin from @tailor-platform/sdk/plugin/seed in tailor.config.ts.`;
  }
  const { dataDir } = settings;
  if (dataDir === undefined) {
    return `${option} needs the distPath option of seedPlugin to find the seed data.`;
  }
  if (!isDirectory(dataDir)) {
    return `Seed data directory not found: ${dataDir}. Run \`tailor generate\` before enabling ${option}.`;
  }
  return undefined;
}

/**
 * Explain why a workflow cannot seed with these settings.
 * @param datasets - The `--seed-dataset` names
 * @param settings - The app's seedPlugin settings, or null without seedPlugin
 * @returns The reason, or undefined when seeding can run
 */
export function seedSettingsProblem(
  datasets: readonly string[],
  settings: SeedSettings | null,
): string | undefined {
  if (settings && !settings.machineUserName) {
    return (
      "--seed needs the machineUserName option of seedPlugin to know which machine user " +
      "seeds the workspace."
    );
  }
  const problem = seedDataProblem("--seed", settings);
  if (problem !== undefined || !settings?.dataDir) return problem;
  const { dataDir } = settings;
  const directories = datasetDirectories(dataDir);
  for (const dataset of datasets) {
    if (!Object.hasOwn(settings.datasets, dataset)) {
      if (directories.has(dataset)) continue;
      return (
        `Unknown seed dataset "${dataset}". ` +
        `Datasets in seedPlugin options: ${Object.keys(settings.datasets).join(", ") || "(none)"}. ` +
        `It is not a directory in ${dataDir} either.`
      );
    }
    const entries = settings.datasets[dataset];
    const missing = (Array.isArray(entries) ? entries : []).find(
      (entry) => typeof entry !== "string" || !directories.has(entry),
    );
    if (missing !== undefined) {
      return (
        `Dataset "${dataset}" in seedPlugin options lists "${String(missing)}", ` +
        `but ${path.join(dataDir, String(missing))} is not a directory.`
      );
    }
  }
  return undefined;
}
