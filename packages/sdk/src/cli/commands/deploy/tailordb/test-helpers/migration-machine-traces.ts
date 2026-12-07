// oxlint-disable typescript/no-non-null-assertion -- Every table read comes from `MODEL_TABLES`, and a string iterated by code point has one at 0.
import { invariant, simulateMachine, specifyMachine } from "@toiroakr/chisel/verification";
import { assertDefined } from "#/utils/assert";
import {
  at,
  buildDeployMachine,
  type DeployMachineConfig,
  SHAPES,
  shapeName,
} from "./migration-deploy-machine";
import {
  describeScenario,
  type ModelRecords,
  type ModelShape,
  type ModelState,
  type ModelTrace,
} from "./migration-model";

const MODEL_TABLES = ["A", "B", "C"] as const;
const MODEL_MAX_MIGRATIONS = 4;
const MODEL_MAINTENANCE = ["DuringMigrations", "DuringDeploy", "Off"] as const;

/** The size every simulated deploy is drawn from: three tables, up to four pending migrations. */
const MODEL_CONFIG: DeployMachineConfig = {
  tables: MODEL_TABLES,
  maxMigrations: MODEL_MAX_MIGRATIONS,
  maintenance: MODEL_MAINTENANCE,
  slot: "pair",
  emptyRecords: true,
};

const STEPS_PER_RUN = 12;

/** A state of the machine as a value; the history and optional-script fields are named by number. */
interface MachineState {
  readonly n: number;
  readonly cp: number;
  readonly maintenance: string;
  readonly step: string;
  readonly idx: number;
  readonly restricted: boolean;
  readonly fresh: boolean;
  readonly tables: Record<string, Record<string, boolean>>;
  readonly records: Record<string, Record<string, boolean>>;
  readonly [field: string]: unknown;
}

function shapeOf(bits: Record<string, boolean>): ModelShape {
  const values = [bits.ex ? "X" : undefined, bits.ey ? "Y" : undefined].filter(
    (value): value is string => value !== undefined,
  );
  return {
    f: bits.fp
      ? { tag: "Present", value: { required: bits.fr === true, unique: bits.fu === true } }
      : { tag: "Absent" },
    e: values.length > 0 ? { tag: "Values", value: new Set(values) } : { tag: "NoEnum" },
  };
}

function bitsOfName(name: string): Record<string, boolean> {
  return assertDefined(
    SHAPES.find((candidate) => shapeName(candidate) === name),
    `${name} is a shape`,
  );
}

const describeShapeOf = (shape: ModelShape | undefined): string =>
  shape === undefined
    ? "absent"
    : JSON.stringify([shape.f, shape.e.tag === "Values" ? [...shape.e.value].toSorted() : null]);

function stepOf(state: MachineState): ModelState["step"] {
  const tag = state.step as ModelState["step"]["tag"];
  if (tag === "Script" || tag === "Commit" || tag === "RolledBack")
    return { tag, value: state.idx };
  return { tag };
}

/**
 * Read a state of the deploy machine as a model state.
 * @param state - The machine's state
 * @returns The tables, records, restriction, and step it shows
 */
function modelStateOf(state: MachineState): ModelState {
  const tables = new Map<string, ModelShape>();
  const records = new Map<string, ModelRecords>();
  const orphanRecords = new Map<string, ModelRecords>();
  for (const table of MODEL_TABLES) {
    const shown = state.tables[table]!;
    const held = state.records[table]!;
    if (shown.here) tables.set(table, shapeOf(shown));
    const kept: ModelRecords = held.rec ? { tag: "Holds", value: shapeOf(held) } : { tag: "Empty" };
    (shown.here ? records : orphanRecords).set(table, kept);
  }
  return { step: stepOf(state), tables, restricted: state.restricted, records, orphanRecords };
}

/**
 * Read a simulated run of the deploy machine as a model trace.
 * @param start - The machine's state before the first step
 * @param states - The machine's state after each step, up to `Done`
 * @param file - What to call the trace in a failure message
 * @param failedWrote - For a deploy that rolled back, whether the failing script wrote its records first
 * @returns The trace
 */
function modelTraceOf(
  start: MachineState,
  states: readonly MachineState[],
  file: string,
  failedWrote?: boolean,
): ModelTrace {
  const history = Array.from({ length: start.n + 1 }, (_, i) => {
    const schema = new Map<string, ModelShape>();
    for (const table of MODEL_TABLES) {
      const slot = (start[`h${i}`] as Record<string, { here: boolean; shape: string }>)[table]!;
      if (slot.here) schema.set(table, shapeOf(bitsOfName(slot.shape)));
    }
    return schema;
  });
  const scripted = new Set(states.flatMap((state) => (state.step === "Script" ? [state.idx] : [])));
  const modelStates = [start, ...states].map(modelStateOf);
  const rolledBack = modelStates.at(-1)!;
  const lastStep = rolledBack.step;
  if (failedWrote !== undefined && lastStep.tag === "RolledBack") {
    const before = assertDefined(history[lastStep.value - 1], "every migration has a schema");
    rolledBack.restrictedTables = new Set(
      [...rolledBack.tables]
        .filter(
          ([table, shape]) =>
            (start.fresh && lastStep.value === 1) ||
            describeShapeOf(before.get(table)) !== describeShapeOf(shape),
        )
        .map(([table]) => table),
    );
  }
  const emptied = new Map<number, ReadonlySet<string>>();
  modelStates.forEach((state, at) => {
    const next = modelStates[at + 1];
    if (state.step.tag !== "Script" || !next || next.step.tag === "RolledBack") return;
    const schema = assertDefined(history[state.step.value], "every script has a schema");
    const tables = [...state.tables.keys()].filter(
      (table) =>
        next.records.get(table)?.tag !== "Holds" &&
        (schema.has(table) || state.records.get(table)?.tag === "Holds"),
    );
    if (tables.length > 0) emptied.set(state.step.value, new Set(tables));
  });
  return {
    file,
    history,
    scripted,
    emptied,
    fresh: start.fresh,
    checkpoint: start.cp,
    maintenance: start.maintenance as ModelTrace["maintenance"],
    states: modelStates,
    ...(failedWrote === undefined
      ? {}
      : { failure: { number: states.at(-1)!.idx, wrote: failedWrote } }),
  };
}

function seedOf(modelSeed: string, run: number): number {
  let hash = 0x811c9dc5;
  for (const char of `${modelSeed}:${run}`) {
    hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
  }
  return hash;
}

/**
 * Draw deploys from the machine: each run starts from one random scenario and takes steps until
 * `Done`. `simulateMachine` only reports a violated invariant, so the invariant that `Done` is never
 * reached makes each run end with its trace.
 * @param count - Number of runs
 * @param modelSeed - The seed that decides which scenarios the runs draw
 * @returns One trace per distinct scenario the runs drew
 */
export function simulateMachineTraces(count: number, modelSeed: string): ModelTrace[] {
  const machine = buildDeployMachine(MODEL_CONFIG);
  const reachesDone = specifyMachine(machine, {
    invariants: [invariant<unknown>("neverDone", (state) => at(state, "step").$ne("Done"))],
  });
  const traces = new Map<string, ModelTrace>();
  for (let run = 0; run < count; run++) {
    const report = simulateMachine(reachesDone, {
      runs: 1,
      steps: STEPS_PER_RUN,
      seed: seedOf(modelSeed, run),
    });
    const trace = report.counterexample;
    if (report.status !== "broken" || !trace) continue;
    const modelTrace = modelTraceOf(
      trace.start as MachineState,
      trace.steps.map((step) => step.after as MachineState),
      `run-${run}`,
    );
    const scenario = describeScenario(modelTrace);
    if (!traces.has(scenario)) traces.set(scenario, modelTrace);
  }
  return [...traces.values()];
}

/** The size failing deploys are drawn from: the deploy machine with a script that can fail. */
const FAILURE_CONFIG: DeployMachineConfig = { ...MODEL_CONFIG, failure: true };

/**
 * Draw deploys that end in a rollback: each run starts from one random scenario and takes steps
 * until a script fails and the deploy rolls the migration back.
 * @param count - Number of runs
 * @param modelSeed - The seed that decides which scenarios the runs draw
 * @param mutation - A change to the machine that the replay is expected to catch
 * @returns One trace per distinct scenario the runs drew, each ending in `RolledBack`
 */
export function simulateFailureTraces(
  count: number,
  modelSeed: string,
  mutation?: DeployMachineConfig["mutation"],
): ModelTrace[] {
  const machine = buildDeployMachine({ ...FAILURE_CONFIG, mutation });
  const neverRolledBack = specifyMachine(machine, {
    invariants: [
      invariant<unknown>("neverRolledBack", (state) => at(state, "step").$ne("RolledBack")),
    ],
  });
  const traces = new Map<string, ModelTrace>();
  for (let run = 0; run < count; run++) {
    const report = simulateMachine(neverRolledBack, {
      runs: 1,
      steps: STEPS_PER_RUN,
      seed: seedOf(modelSeed, run),
    });
    const trace = report.counterexample;
    if (report.status !== "broken" || !trace) continue;
    const last = trace.steps.at(-1)!.command as { op: string; wrote?: boolean };
    const modelTrace = modelTraceOf(
      trace.start as MachineState,
      trace.steps.map((step) => step.after as MachineState),
      `rollback-${run}`,
      last.wrote === true,
    );
    const scenario = `${describeScenario(modelTrace)}, fails ${modelTrace.failure!.number} ${last.wrote ? "after" : "before"} writing`;
    if (!traces.has(scenario)) traces.set(scenario, modelTrace);
  }
  return [...traces.values()];
}
