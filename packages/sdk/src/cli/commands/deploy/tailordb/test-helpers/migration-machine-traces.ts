// oxlint-disable typescript/no-explicit-any, typescript/no-non-null-assertion -- A chisel expression over fields named at run time has no static type.
import { invariant, simulateMachine, specifyMachine } from "@toiroakr/chisel/verification";
import { assertDefined } from "#/utils/assert";
import {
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
};

const STEPS_PER_RUN = 12;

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

function stepOf(state: Record<string, any>): ModelState["step"] {
  const tag = state.step as ModelState["step"]["tag"];
  if (tag === "Script" || tag === "Commit") return { tag, value: state.idx as number };
  return { tag };
}

/**
 * Read a state of the deploy machine as a model state.
 * @param state - The machine's state
 * @returns The tables, records, restriction, and step it shows
 */
function modelStateOf(state: Record<string, any>): ModelState {
  const tables = new Map<string, ModelShape>();
  const records = new Map<string, ModelRecords>();
  for (const table of MODEL_TABLES) {
    if (state.tables[table].here) tables.set(table, shapeOf(state.tables[table]));
    if (state.tables[table].here) {
      records.set(
        table,
        state.records[table].rec
          ? { tag: "Holds", value: shapeOf(state.records[table]) }
          : { tag: "Empty" },
      );
    }
  }
  return { step: stepOf(state), tables, restricted: state.restricted as boolean, records };
}

/**
 * Read a simulated run of the deploy machine as a model trace.
 * @param start - The machine's state before the first step
 * @param states - The machine's state after each step, up to `Done`
 * @param file - What to call the trace in a failure message
 * @returns The trace
 */
function modelTraceOf(
  start: Record<string, any>,
  states: readonly Record<string, any>[],
  file: string,
): ModelTrace {
  const history = Array.from({ length: (start.n as number) + 1 }, (_, i) => {
    const schema = new Map<string, ModelShape>();
    for (const table of MODEL_TABLES) {
      const slot = start[`h${i}`][table] as { here: boolean; shape: string };
      if (slot.here) schema.set(table, shapeOf(bitsOfName(slot.shape)));
    }
    return schema;
  });
  const scripted = new Set(
    states.flatMap((state) => (state.step === "Script" ? [state.idx as number] : [])),
  );
  return {
    file,
    history,
    scripted,
    fresh: start.fresh as boolean,
    checkpoint: start.cp as number,
    maintenance: start.maintenance as ModelTrace["maintenance"],
    states: [start, ...states].map(modelStateOf),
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
  const reachesDone = specifyMachine(machine as never, {
    invariants: [invariant<any>("neverDone", (state) => state.step.$ne("Done"))],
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
      trace.start as Record<string, any>,
      trace.steps.map((step) => step.after as Record<string, any>),
      `run-${run}`,
    );
    const scenario = describeScenario(modelTrace);
    if (!traces.has(scenario)) traces.set(scenario, modelTrace);
  }
  return [...traces.values()];
}
