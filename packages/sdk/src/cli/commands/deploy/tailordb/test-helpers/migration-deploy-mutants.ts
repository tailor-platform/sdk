import * as c from "@toiroakr/chisel/runtime";
import { internalError } from "../../../../shared/errors";
import {
  and,
  at,
  ite,
  not,
  relaxedShape,
  type Shape,
  SITES,
  type Slot,
} from "./migration-deploy-machine";

type Tables = Record<string, Slot>;
type Flags = Readonly<Record<string, c.Truth>>;

function must<T>(value: T | undefined): T {
  if (value === undefined) throw internalError("A mutant read a table the machine does not have");
  return value;
}

function recordsOf(records: unknown, table: string): Flags {
  return must((records as Record<string, Flags | undefined>)[table]);
}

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

interface FreshSite {
  state: c.LooseTerm;
}
interface RestoresSite {
  byTable: (f: (table: string) => unknown) => unknown;
}
interface RolledTablesSite {
  current: Tables;
}
interface RolledRecordsSite {
  before: Tables;
  current: Tables;
  held: Record<string, { rec: c.Truth }>;
  source: unknown;
  rolled: Tables;
  carry: (before: Tables, current: Tables, held: unknown, shown: Tables) => unknown;
  byTable: (f: (table: string) => unknown) => Record<string, unknown>;
  dropWhere: (records: unknown, when: (table: string) => c.Truth) => unknown;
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
  "rollback-ignores-conflict": {
    [SITES.restores]: ({ byTable }: RestoresSite) => byTable(() => true),
  },
  "rollback-never-restores": {
    [SITES.rolledTables]: ({ current }: RolledTablesSite) => current,
  },
  "rollback-keeps-dropped-records": {
    [SITES.rolledRecords]: ({
      before,
      current,
      source,
      rolled,
      carry,
      byTable,
    }: RolledRecordsSite) =>
      byTable((table) =>
        ite(
          must(before[table]).here,
          recordsOf(carry(before, current, source, rolled), table),
          recordsOf(source, table),
        ),
      ),
  },
  "rollback-empties-kept-records": {
    [SITES.rolledRecords]: ({
      before,
      current,
      source,
      rolled,
      carry,
      dropWhere,
    }: RolledRecordsSite) =>
      dropWhere(carry(before, current, source, rolled), (table) => must(before[table]).here),
  },
  "rollback-empties-written-records": {
    [SITES.rolledRecords]: ({
      before,
      current,
      held,
      source,
      rolled,
      carry,
      dropWhere,
    }: RolledRecordsSite) =>
      dropWhere(carry(before, current, source, rolled), (table) =>
        and(must(before[table]).here, not(must(held[table]).rec)),
      ),
  },
};
