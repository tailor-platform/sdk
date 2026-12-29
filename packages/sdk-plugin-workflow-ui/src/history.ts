import * as fs from "node:fs";
import * as path from "pathe";
import { applyRunEvent, type RunRecord } from "./run-model";

const DEFAULT_LIMIT = 50;

export interface History {
  load: () => RunRecord[];
  save: (run: RunRecord) => void;
}

interface HistoryOptions {
  /** Most runs kept */
  limit?: number;
}

/**
 * Keep the runs as one JSON file each, because the Platform forgets a run once its temporary
 * workflow is removed.
 * @param dir - Directory the files are written to
 * @param options - How many runs to keep
 * @returns The saved runs and a function that saves one
 */
export function createHistory(dir: string, options: HistoryOptions = {}): History {
  const limit = options.limit ?? DEFAULT_LIMIT;

  function readAll(): { file: string; run: RunRecord }[] {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith(".json"))
      .flatMap((name) => {
        const file = path.join(dir, name);
        try {
          return [{ file, run: JSON.parse(fs.readFileSync(file, "utf8")) as RunRecord }];
        } catch {
          return [];
        }
      })
      .toSorted((a, b) => b.run.startedAt.localeCompare(a.run.startedAt));
  }

  return {
    load: () =>
      readAll().map(({ run }) =>
        applyRunEvent(run, { type: "stopped", now: run.finishedAt ?? run.startedAt }),
      ),
    save: (run) => {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${run.id}.json`);
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify(run, null, 2)}\n`);
      fs.renameSync(temporary, file);
      for (const old of readAll().slice(limit)) fs.rmSync(old.file, { force: true });
    },
  };
}
