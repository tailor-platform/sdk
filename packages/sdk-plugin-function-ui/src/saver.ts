export type SaveField = "code" | "arg";

export interface SaverOptions {
  /** Write one field; reject when the server did not take it. */
  write: (field: SaveField, text: string) => Promise<void>;
  /** Called with why the newest write failed, and with undefined once nothing has failed. */
  onError?: (message: string | undefined) => void;
  /** How long to wait after the last edit before writing. */
  delayMs?: number;
}

const FIELDS: SaveField[] = ["code", "arg"];

/**
 * Keep what the editors hold on its way to the server: write an edit after a pause, remember
 * only what the server accepted, and let a caller write what is still waiting right now.
 * @param options - How to write and report
 * @returns The saver
 */
export function createSaver(options: SaverOptions) {
  const delayMs = options.delayMs ?? 400;
  const server: Record<SaveField, string | undefined> = { code: undefined, arg: undefined };
  const sources: Record<SaveField, string | undefined> = { code: undefined, arg: undefined };
  const latest: Record<SaveField, string | undefined> = { code: undefined, arg: undefined };
  const valid: Record<SaveField, boolean> = { code: true, arg: true };
  const failures: Record<SaveField, string | undefined> = { code: undefined, arg: undefined };
  const timers: Partial<Record<SaveField, ReturnType<typeof setTimeout>>> = {};
  let queue: Promise<unknown> = Promise.resolve();
  let reported: string | undefined;

  const failure = () => failures.code ?? failures.arg;
  const held = (field: SaveField) => latest[field] !== undefined && latest[field] !== server[field];
  const waiting = (field: SaveField) => held(field) && valid[field];

  function report() {
    const next = failure();
    if (next === reported) return;
    reported = next;
    options.onError?.(next);
  }

  function cancelTimer(field: SaveField) {
    clearTimeout(timers[field]);
    delete timers[field];
  }

  function schedule(field: SaveField) {
    cancelTimer(field);
    if (!waiting(field)) {
      failures[field] = undefined;
      report();
      return;
    }
    timers[field] = setTimeout(() => void save(field), delayMs);
  }

  function save(field: SaveField): Promise<void> {
    cancelTimer(field);
    const result = queue.then(async () => {
      const text = latest[field];
      if (text === undefined || text === server[field] || !valid[field]) return;
      try {
        await options.write(field, text);
      } catch (error) {
        failures[field] = error instanceof Error ? error.message : String(error);
        report();
        return;
      }
      server[field] = text;
      failures[field] = undefined;
      report();
      if (timers[field] === undefined && waiting(field)) schedule(field);
    });
    queue = result;
    return result;
  }

  return {
    /**
     * The text the server holds now, from the first state or a change made from outside, and
     * `source`, which file it is (the previous one when left out). With `keepEdit`, an edit that has not reached the server stays
     * when the server still holds the text it held before, from the same file, and the return
     * value says so, so the caller leaves its editor as it is. Otherwise the edit is dropped.
     */
    setServer(
      field: SaveField,
      text: string,
      { keepEdit = false, source = sources[field] }: { keepEdit?: boolean; source?: string } = {},
    ): boolean {
      const keep = keepEdit && held(field) && text === server[field] && source === sources[field];
      server[field] = text;
      sources[field] = source;
      if (keep) {
        schedule(field);
        return true;
      }
      latest[field] = undefined;
      cancelTimer(field);
      failures[field] = undefined;
      report();
      return false;
    },

    /** The editor now holds `text`; an invalid one is never written and replaces what waited. */
    edit(field: SaveField, text: string, isValid = true): void {
      latest[field] = text;
      valid[field] = isValid;
      schedule(field);
    },

    /** Write what is waiting now and wait for it; resolves with why a write failed, if one did. */
    async flush(): Promise<string | undefined> {
      for (const field of FIELDS) {
        await save(field);
      }
      return failure();
    },
  };
}
