import * as c from "@toiroakr/chisel";
import { internalError } from "#/cli/errors/errors";
import type { MigrationInProgress } from "./types";

const maintenanceRecords = {
  maintenance: c.enum(["none", "current", "other"]),
  cleanupPending: c.boolean(),
};
const recordedRun = { run: c.enum(["main", "steps"]), ...maintenanceRecords };

const MigrationRecords = c.variants("record", {
  none: c.object(maintenanceRecords),
  next: c.object(recordedRun),
  covered: c.object(recordedRun),
  detached: c.object(recordedRun),
  unreadable: c.object(maintenanceRecords),
});

const maintenanceAnswers = [
  "accepted",
  "inProgress",
  "notRecorded",
  "cleanupPending",
  "unreadable",
] as const;
const maintenanceWays = ["none", "resolve", "deploy", "deployOrSync"] as const;
type MaintenanceAnswer = (typeof maintenanceAnswers)[number];
type MaintenanceWay = (typeof maintenanceWays)[number];

const Recovery = c.object({
  deploy: c.enum(["accepted", "refused"]),
  sync: c.enum(["accepted", "refused"]),
  /** Also answers for `migration test`, which reads the namespace as a source. */
  rebaseline: c.enum(["accepted", "refused"]),
  settle: c.enum(["accepted", "notInProgress", "detached", "unreadable"]),
  maintenance: c.enum(maintenanceAnswers),
  recordWay: c.enum(["none", "resumeOrSettle", "settle", "deployOrSync", "restoreRecord"]),
  maintenanceWay: c.enum(maintenanceWays),
});

const decideRecovery = c.behavior("decide-migration-recovery", {
  input: MigrationRecords,
  result: Recovery,
  ensures: (clause) => {
    type Clause = Parameters<typeof clause.always>[1];
    type Records = Parameters<Clause>[0];
    const settled = (records: Records) =>
      c.or(c.eq(records.record, "none"), c.eq(records.record, "covered"));
    const takesDeploy = (records: Records) =>
      c.or(settled(records), c.and(c.eq(records.record, "next"), c.eq(records.run, "steps")));
    const takesMaintenance = (records: Records) =>
      c.and(
        settled(records),
        c.eq(records.maintenance, "current"),
        c.eq(records.cleanupPending, false),
      );
    return [
      clause.always("deploy goes on unless a run is unsettled or the record is broken", (r, a) =>
        c.iff(c.eq(a.deploy, "accepted"), takesDeploy(r)),
      ),
      clause.always("sync overwrites no migration in progress", (r, a) =>
        c.iff(c.eq(a.sync, "accepted"), settled(r)),
      ),
      clause.always("rebaseline and test need a namespace without an in-progress record", (r, a) =>
        c.iff(c.eq(a.rebaseline, "accepted"), c.eq(r.record, "none")),
      ),
      clause.always("resolve settles only the migration after the checkpoint", (r, a) =>
        c.iff(c.eq(a.settle, "accepted"), c.eq(r.record, "next")),
      ),
      clause.always("resolve --maintenance needs a finished checkpoint", (r, a) =>
        c.iff(c.eq(a.maintenance, "accepted"), takesMaintenance(r)),
      ),
      clause.always("a suggested deploy is accepted", (r, a) =>
        c.implies(
          c.or(
            c.eq(a.recordWay, "resumeOrSettle"),
            c.eq(a.recordWay, "deployOrSync"),
            c.eq(a.maintenanceWay, "deploy"),
            c.eq(a.maintenanceWay, "deployOrSync"),
          ),
          takesDeploy(r),
        ),
      ),
      clause.always("a suggested resolve --rollback or --complete is accepted", (r, a) =>
        c.implies(
          c.or(c.eq(a.recordWay, "resumeOrSettle"), c.eq(a.recordWay, "settle")),
          c.eq(r.record, "next"),
        ),
      ),
      clause.always("a suggested resolve --maintenance is accepted", (r, a) =>
        c.implies(c.eq(a.maintenanceWay, "resolve"), takesMaintenance(r)),
      ),
      clause.always("a suggested sync is accepted", (r, a) =>
        c.implies(
          c.or(c.eq(a.recordWay, "deployOrSync"), c.eq(a.maintenanceWay, "deployOrSync")),
          settled(r),
        ),
      ),
      clause.always("every in-progress record has a way out", (r, a) =>
        c.implies(c.ne(r.record, "none"), c.ne(a.recordWay, "none")),
      ),
      clause.always("every maintenance mode record has a way out", (r, a) =>
        c.implies(
          c.ne(r.maintenance, "none"),
          c.or(c.ne(a.maintenanceWay, "none"), c.ne(a.recordWay, "none")),
        ),
      ),
    ];
  },
});

type MaintenanceRecords = { maintenance: "none" | "current" | "other"; cleanupPending: boolean };
type MaintenanceRecordTerms = Parameters<
  Parameters<typeof c.model<MaintenanceRecords, unknown, never>>[1]
>[0];

const whileSettled = (records: MaintenanceRecordTerms) => ({
  deploy: "accepted" as const,
  sync: "accepted" as const,
  settle: "notInProgress" as const,
  maintenance: c.choose<MaintenanceAnswer>(
    c.ne(records.maintenance, "current"),
    "notRecorded",
    c.choose<MaintenanceAnswer>(c.eq(records.cleanupPending, true), "cleanupPending", "accepted"),
  ),
  maintenanceWay: c.choose<MaintenanceWay>(
    c.eq(records.maintenance, "none"),
    "none",
    c.choose<MaintenanceWay>(
      c.eq(records.cleanupPending, true),
      "deploy",
      c.choose<MaintenanceWay>(c.eq(records.maintenance, "current"), "resolve", "deployOrSync"),
    ),
  ),
});

const whileInProgress = {
  sync: "refused",
  rebaseline: "refused",
  maintenance: "inProgress",
  maintenanceWay: "none",
} as const;

export const migrationRecoveryImplementation = c.implement(decideRecovery, {
  cases: {
    none: c.model("nothing-in-progress", (records) => ({
      result: {
        ...whileSettled(records),
        rebaseline: "accepted",
        recordWay: "none",
      },
    })),
    covered: c.model("record-the-checkpoint-covers", (records) => ({
      result: {
        ...whileSettled(records),
        rebaseline: "refused",
        recordWay: "deployOrSync",
      },
    })),
    next: c.model("migration-in-progress", (records) => ({
      result: {
        ...whileInProgress,
        deploy: c.choose(c.eq(records.run, "steps"), "accepted", "refused"),
        settle: "accepted",
        recordWay: c.choose(c.eq(records.run, "steps"), "resumeOrSettle", "settle"),
      },
    })),
    detached: c.model("record-off-the-checkpoint", () => ({
      result: {
        ...whileInProgress,
        deploy: "refused",
        settle: "detached",
        recordWay: "restoreRecord",
      },
    })),
    unreadable: c.model("unreadable-record", () => ({
      result: {
        ...whileInProgress,
        maintenance: "unreadable",
        deploy: "refused",
        settle: "unreadable",
        recordWay: "restoreRecord",
      },
    })),
  },
});

/** What a namespace's labels record about its migrations. */
export interface NamespaceMigrationRecords {
  number: number | null;
  inProgress: MigrationInProgress | null;
  /** In-progress labels exist but cannot be read. */
  inProgressInvalid: boolean;
  /** Checkpoint whose tables a deploy left in maintenance mode after committing it. */
  maintenanceModeCheckpoint: number | null;
  /** Checkpoint whose migration's table deletions a deploy did not finish. */
  cleanupCheckpoint: number | null;
}

/**
 * Whether the in-progress record names a migration the checkpoint already
 * covers, so it no longer describes the namespace.
 * @param state - Checkpoint and in-progress record of the namespace
 * @returns True for a leftover record
 */
export function isStaleMigrationInProgress(
  state: Pick<NamespaceMigrationRecords, "number" | "inProgress">,
): boolean {
  return (
    state.inProgress !== null && state.number !== null && state.inProgress.number <= state.number
  );
}

function classifyRecords(state: NamespaceMigrationRecords) {
  const checkpoint = state.number ?? 0;
  const maintenance =
    state.maintenanceModeCheckpoint === null
      ? ("none" as const)
      : state.maintenanceModeCheckpoint === checkpoint
        ? ("current" as const)
        : ("other" as const);
  const records = { maintenance, cleanupPending: state.cleanupCheckpoint === checkpoint };
  if (state.inProgressInvalid) return { record: "unreadable" as const, ...records };
  if (state.inProgress === null) return { record: "none" as const, ...records };
  const { number, kind: run } = state.inProgress;
  if (isStaleMigrationInProgress(state)) {
    return { record: "covered" as const, run, ...records };
  }
  return number === checkpoint + 1
    ? { record: "next" as const, run, ...records }
    : { record: "detached" as const, run, ...records };
}

/**
 * Decide which migration commands a namespace's records let through, and which to suggest.
 *
 * Every suggested command is one the records let through. What the records cannot tell — the
 * migration history, the tables themselves, and whether `migrate.ts` still exports `steps` — is
 * left to each command.
 * @param state - Checkpoint, in-progress, maintenance mode, and cleanup records of the namespace
 * @returns Whether each command goes on, and the way out of each record
 */
export function decideMigrationRecovery(state: NamespaceMigrationRecords) {
  try {
    return c.performSync(migrationRecoveryImplementation, classifyRecords(state));
  } catch (error) {
    throw internalError(
      `The migration recovery model rejected the namespace's records: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
