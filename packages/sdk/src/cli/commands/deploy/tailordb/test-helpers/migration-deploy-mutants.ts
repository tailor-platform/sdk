// oxlint-disable typescript/no-non-null-assertion -- Every table name read comes from the tables of the machine.
import * as c from "@toiroakr/chisel/runtime";
import { at, relaxedShape, type Shape, SITES, type Slot } from "./migration-deploy-machine";

type Tables = Record<string, Slot>;

const RELAX_VARIANTS = {
  "no-relax": (_before: Shape, after: Shape): Shape => after,
  "relax-required-or": (before: Shape, after: Shape): Shape => ({
    ...relaxedShape(before, after),
    fr: c.or(before.fr, after.fr),
  }),
  "relax-enum-before-only": (before: Shape, after: Shape): Shape => ({
    ...relaxedShape(before, after),
    ex: before.ex,
    ey: before.ey,
  }),
};

export type RelaxMutation = keyof typeof RELAX_VARIANTS;
export const RELAX_MUTATIONS = Object.keys(RELAX_VARIANTS) as RelaxMutation[];

/**
 * The shape a table a migration keeps has while its script runs.
 * @param mutation - A change that breaks the shape, or none
 * @returns The function from the shapes before and after the migration to the relaxed shape
 */
export function makeRelax(mutation?: RelaxMutation) {
  return mutation ? RELAX_VARIANTS[mutation] : relaxedShape;
}

interface RelaxedSite {
  before: Shape;
  after: Shape;
}
interface ScriptSite {
  before: Tables;
  after: Tables;
  atCommit: (before: Tables, after: Tables) => Tables;
}
interface RecordsSite {
  after: Tables;
  shown: Tables;
  held: unknown;
  carry: (before: Tables, current: Tables, held: unknown, shown: Tables) => unknown;
}

interface EnteredSite {
  before: Tables;
  after: Tables;
  current: Tables;
  held: unknown;
  tables: Tables;
  carry: (before: Tables, current: Tables, held: unknown, shown: Tables) => unknown;
  dropWhere: (records: unknown, lose: (table: string) => c.Truth) => unknown;
}

interface FreshSite {
  state: c.LooseTerm;
}

/** Each way the deploy flow can break, as the places of the machine it replaces. */
export const DEPLOY_MUTANTS: Record<string, Record<string, unknown>> = {
  ...Object.fromEntries(
    RELAX_MUTATIONS.map((name) => [
      name,
      {
        [SITES.relaxed]: ({ before, after }: RelaxedSite) => ({
          ...RELAX_VARIANTS[name](before, after),
          here: true,
        }),
      },
    ]),
  ),
  "script-after-commit": {
    [SITES.script]: ({ before, after, atCommit }: ScriptSite) => atCommit(before, after),
  },
  "script-keeps-records": {
    [SITES.records]: ({ after, shown, held, carry }: RecordsSite) =>
      carry(after, shown, held, shown),
  },
  "fresh-ignored": {
    [SITES.fresh]: ({ state }: FreshSite) => at(state, "n").$lt(0),
  },
};

/** The way a script that empties records can break the flow, which only a machine with `emptyRecords` checks. */
export const EMPTYING_MUTANTS: Record<string, Record<string, unknown>> = {
  "recreate-survivors": {
    [SITES.entered]: ({ before, after, current, held, tables, carry, dropWhere }: EnteredSite) =>
      dropWhere(carry(before, current, held, tables), (table) =>
        c.and(before[table]!.here, after[table]!.here),
      ),
  },
};
