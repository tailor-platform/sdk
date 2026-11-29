import * as c from "@toiroakr/chisel";
import type { SnapshotIndexConfig } from "./snapshot-types";

const RuleIndex = c.object({ unique: c.boolean(), fields: c.array(c.string()) });

type RuleIndex = c.Infer<typeof RuleIndex>;

const IndexChange = c.variants("kind", {
  added: c.object({ after: RuleIndex }),
  modified: c.object({ before: RuleIndex, after: RuleIndex }),
});

type IndexChange = c.Infer<typeof IndexChange>;

const IndexChangeOutcome = c.object({
  breaks: c.enum(["none", "uniqueAdded", "uniqueFieldsChanged"]),
  /** What the Pre-phase sends for the index: the target, nothing, or the previous definition. */
  relax: c.enum(["target", "withhold", "previous"]),
});

export type IndexChangeOutcome = c.Infer<typeof IndexChangeOutcome>;

type IndexTerm = c.TermOf<RuleIndex>;

// The same fields in any order: the fields of an index are distinct.
function sameFields(before: IndexTerm, after: IndexTerm) {
  return before.fields
    .$length()
    .$eq(after.fields.$length())
    .$and(before.fields.$all((field) => after.fields.$any((kept) => kept.$eq(field))));
}

/**
 * Index changes that rows stored under the previous schema can break, and what the Pre-phase
 * sends for the index so `migrate.ts` can run against those rows. Its `ensures` hold on every
 * answer.
 */
export const indexChange = c.behavior("index change", {
  input: IndexChange,
  result: IndexChangeOutcome,
  effects: c.variants("kind", {}),
  ensures: (clause) => [
    clause.always("the Pre-phase enforces no uniqueness stored rows may break", (change, outcome) =>
      outcome.relax
        .$ne("target")
        .$or(change.after.unique.$eq(false))
        .$or(
          change.kind
            .$eq("modified")
            .$and(change.before.unique.$eq(true))
            .$and(sameFields(change.before, change.after)),
        ),
    ),
  ],
});

/** The rules production code judges every index change by. */
export const indexChangeRules = c.implement(indexChange, {
  cases: {
    added: c.model("added index", ({ after }) => ({
      result: c.choose(
        after.unique.$eq(true),
        { breaks: "uniqueAdded" as const, relax: "withhold" as const },
        { breaks: "none" as const, relax: "target" as const },
      ),
      effects: [],
    })),
    modified: c.model("modified index", ({ before, after }) => ({
      result: c.choose(
        after.unique.$eq(false),
        { breaks: "none" as const, relax: "target" as const },
        c.choose(
          before.unique.$eq(false),
          { breaks: "uniqueAdded" as const, relax: "previous" as const },
          c.choose(
            sameFields(before, after),
            { breaks: "none" as const, relax: "target" as const },
            { breaks: "uniqueFieldsChanged" as const, relax: "previous" as const },
          ),
        ),
      ),
      effects: [],
    })),
  },
});

function ruleIndex(config: SnapshotIndexConfig): RuleIndex {
  return { unique: config.unique ?? false, fields: [...config.fields] };
}

/**
 * Whether an index change breaks stored rows and what the Pre-phase sends for it, as
 * `indexChange` answers.
 * @param before - Index before the change; undefined when the change adds it
 * @param after - Index after the change
 * @returns The verdict and the relaxation
 */
export function evaluateIndexChange(
  before: SnapshotIndexConfig | undefined,
  after: SnapshotIndexConfig,
): IndexChangeOutcome {
  const change: IndexChange =
    before === undefined
      ? { kind: "added", after: ruleIndex(after) }
      : { kind: "modified", before: ruleIndex(before), after: ruleIndex(after) };
  return c.performSync(indexChangeRules, change).result;
}
