import { readdirSync, realpathSync, statSync } from "node:fs";
import { arg } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { z } from "zod";
import { seededIdps } from "./entities";
import { namespaceEntityNames } from "./entity-names";
import { assertSeedDataDirectory } from "./jsonl";
import type { SeedContext } from "@tailor-platform/sdk/cli";

const DATASET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export const datasetArg = {
  dataset: arg(z.array(z.string()).default([]), {
    description:
      "Dataset to use on top of the base seed data: a directory under the seed data directory, or a name from the seedPlugin datasets option (repeatable, applied in order)",
    completion: { type: "none" },
  }),
};

export const allDatasetsArg = {
  "all-datasets": arg(z.boolean().default(false), {
    description:
      "Select every dataset directory in name order, including local gitignored datasets (cannot be combined with --dataset)",
  }),
};

export function assertDatasetSelection(requested: readonly string[], allDatasets: boolean): void {
  if (allDatasets && requested.length > 0) {
    throw new Error("--all-datasets cannot be combined with --dataset.");
  }
}

export const noBaseArg = {
  "no-base": arg(z.boolean().optional(), {
    description:
      "Leave out the base seed data, using only the selected datasets (default: the seedPlugin options; --no-base=false turns it off)",
  }),
};

/**
 * Datasets selected for a run, in the order their rows apply.
 */
export interface DatasetSelection {
  /** Dataset directory names */
  names: string[];
  /** Absolute dataset directory paths, matching `names` */
  dirs: string[];
}

export interface UpsertRun {
  dirs: string[];
  upsert: boolean;
}

export function resolveNoBase(
  flag: boolean | undefined,
  defaults: SeedContext["defaults"],
  selection: DatasetSelection,
  action: "apply" | "validate" | "open",
): boolean {
  const noBase = flag ?? defaults?.noBase ?? false;
  if (noBase && selection.dirs.length === 0) {
    throw new Error(
      `--no-base needs at least one --dataset or --all-datasets to ${action}. ` +
        "The same applies when defaults.noBase enables it; pass --no-base=false to include the base seed data.",
    );
  }
  return noBase;
}

function assertDatasetName(name: string): void {
  if (!DATASET_NAME_PATTERN.test(name)) {
    throw new Error(
      `"${name}" is not a valid dataset name. ` +
        "Use letters, digits, `-` and `_`, starting with a letter or digit.",
    );
  }
}

function datasetCombinations(context: SeedContext): Record<string, readonly string[]> {
  // An @tailor-platform/sdk older than this plugin's peer range loads no `datasets`.
  const { datasets } = context;
  if (!datasets) {
    throw new Error(
      "The installed @tailor-platform/sdk does not support seed datasets. " +
        "Update it to the version @tailor-platform/sdk-plugin-seed requires.",
    );
  }
  return datasets;
}

function isDirectory(entryPath: string): boolean {
  try {
    return statSync(entryPath).isDirectory();
  } catch {
    return false;
  }
}

export function listDatasetDirectories(dataDir: string): string[] {
  assertSeedDataDirectory(dataDir);
  return readdirSync(dataDir)
    .filter((entry) => DATASET_NAME_PATTERN.test(entry))
    .filter((entry) => isDirectory(path.join(dataDir, entry)))
    .toSorted();
}

function seededTables(context: SeedContext): Set<string> {
  return new Set([
    ...Object.values(namespaceEntityNames(context)).flat(),
    ...seededIdps(context).map(({ entityName }) => entityName),
  ]);
}

function assertDatasetTables(dirs: readonly string[], tables: Set<string>): void {
  const unknown = dirs.flatMap((dir) =>
    readdirSync(dir)
      .filter((entry) => entry.endsWith(".jsonl") && !tables.has(path.basename(entry, ".jsonl")))
      .map((entry) => path.join(dir, entry)),
  );
  if (unknown.length > 0) {
    throw new Error(
      `${unknown.map((file) => `${file} does not match a seeded table.`).join("\n")} ` +
        "A dataset file is named after the table it seeds, like the files in the seed data directory: `<namespace>.<Table>` for a table several namespaces define, and `<idp>._User` for the users of one of several IdPs.",
    );
  }
}

/**
 * Resolve the `--dataset` names of a run to dataset directories under
 * `<distPath>/data/`. A name configured in the seedPlugin `datasets` option
 * stands for the directories it lists; any other name is a directory itself.
 * A directory named more than once is read once, where it is first named.
 * @param context - Seed context of the project
 * @param requested - Dataset names in the order they were given
 * @param allDatasets - Select every dataset directory in name order
 * @returns The selected dataset directories
 */
export function selectDatasets(
  context: SeedContext,
  requested: readonly string[],
  allDatasets = false,
): DatasetSelection {
  assertDatasetSelection(requested, allDatasets);
  const dataDir = path.join(context.distPath, "data");
  const optionNames = Object.keys(context.directoryOptions ?? {});
  if (requested.length === 0 && !allDatasets && optionNames.length === 0) {
    return { names: [], dirs: [] };
  }
  const directories = listDatasetDirectories(dataDir);
  const missing = optionNames.find((name) => !directories.includes(name));
  if (missing) {
    throw new Error(
      `directoryOptions in seedPlugin options names "${missing}", ` +
        `but ${path.join(dataDir, missing)} is not a directory.`,
    );
  }
  if (requested.length === 0 && !allDatasets) {
    return { names: [], dirs: [] };
  }
  const combinations = datasetCombinations(context);
  if (allDatasets && directories.length === 0) {
    throw new Error(`No dataset directories found in ${dataDir}.`);
  }
  const collision = Object.keys(combinations).find((name) => directories.includes(name));
  if (collision) {
    throw new Error(
      `"${collision}" names both a dataset in seedPlugin options and the directory ` +
        `${path.join(dataDir, collision)}. Rename one of them.`,
    );
  }

  const names = (allDatasets ? directories : requested).flatMap((name) => {
    assertDatasetName(name);
    const combination = Object.hasOwn(combinations, name) ? combinations[name] : undefined;
    if (!combination) {
      if (directories.includes(name)) {
        return [name];
      }
      throw new Error(
        `Unknown dataset "${name}". ` +
          `Datasets in seedPlugin options: ${Object.keys(combinations).join(", ") || "(none)"}. ` +
          `Dataset directories in ${dataDir}: ${directories.join(", ") || "(none)"}.`,
      );
    }
    for (const entry of combination) {
      if (!directories.includes(entry)) {
        throw new Error(
          `Dataset "${name}" in seedPlugin options lists "${entry}", ` +
            `but ${path.join(dataDir, entry)} is not a directory.`,
        );
      }
    }
    return [...combination];
  });

  const selection: DatasetSelection = { names: [], dirs: [] };
  const realDataDir = realpathSync(dataDir);
  const seen = new Set<string>();
  for (const name of names) {
    const dir = path.join(dataDir, name);
    const realDir = realpathSync(dir);
    if (realDir === realDataDir) {
      throw new Error(`${dir} is the seed data directory itself, not a dataset.`);
    }
    if (seen.has(realDir)) continue;
    seen.add(realDir);
    selection.names.push(name);
    selection.dirs.push(dir);
  }
  assertDatasetTables(selection.dirs, seededTables(context));
  return selection;
}

/**
 * Directory `tailor seed dump --dataset <name>` writes into, which need not
 * exist yet.
 * @param context - Seed context of the project
 * @param name - Dataset directory name
 * @returns Absolute path of the dataset directory
 */
export function datasetDumpDirectory(context: SeedContext, name: string): string {
  assertDatasetName(name);
  if (Object.hasOwn(datasetCombinations(context), name)) {
    throw new Error(
      `"${name}" names a dataset in seedPlugin options, which may list several directories. ` +
        "Dump into a dataset directory name instead.",
    );
  }
  return path.join(context.distPath, "data", name);
}

/**
 * Decide per data directory whether its rows are seeded with `--upsert`. The command-line flag
 * wins, then the directory's `directoryOptions` entry, then `defaults.upsert`.
 * @param context - Seed context of the project
 * @param flag - Value of `--upsert`, or undefined when it was not given
 * @param selection - Datasets selected for the run
 * @returns Whether a data directory (the base seed data directory or a selected dataset) upserts
 */
export function upsertResolver(
  context: SeedContext,
  flag: boolean | undefined,
  selection: DatasetSelection,
): (dataDir: string) => boolean {
  if (flag !== undefined) return () => flag;
  const nameByDir = new Map(selection.dirs.map((dir, index) => [dir, selection.names[index]]));
  return (dataDir) => {
    const name = nameByDir.get(dataDir);
    const option = name === undefined ? undefined : context.directoryOptions?.[name]?.upsert;
    return option ?? context.defaults?.upsert ?? false;
  };
}

/**
 * Split data directories, in order, into runs of consecutive directories that share an upsert
 * setting. Rows apply in directory order, so each run is seeded before the next one starts.
 * @param dataDirs - Data directories in the order their rows apply
 * @param upsertIn - Decides whether a data directory upserts
 * @returns The runs, each with its directories and upsert setting
 */
export function groupByUpsert(
  dataDirs: readonly string[],
  upsertIn: (dataDir: string) => boolean,
): UpsertRun[] {
  const runs: UpsertRun[] = [];
  for (const dir of dataDirs) {
    const upsert = upsertIn(dir);
    const last = runs.at(-1);
    if (last?.upsert === upsert) {
      last.dirs.push(dir);
    } else {
      runs.push({ dirs: [dir], upsert });
    }
  }
  return runs;
}
