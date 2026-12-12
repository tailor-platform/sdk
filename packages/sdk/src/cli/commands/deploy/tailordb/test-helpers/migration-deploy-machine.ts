// oxlint-disable typescript/no-non-null-assertion -- Every table name read comes from `config.tables`.
import * as c from "@toiroakr/chisel/runtime";

export type Truth = c.Truth;
export const { and, iff, implies, ite, at, or, not } = c;
const emit = (value: Truth) => c.choose(value, true, false);

/** The places of the machine a mutant written in `migration-deploy-mutants.ts` replaces. */
export const SITES = {
  relaxed: "relaxed shape",
  script: "tables while a script runs",
  records: "records after a script",
  fresh: "start with no tables",
  restores: "tables a rollback restores",
  rolledTables: "tables after a rollback",
  rolledRecords: "records after a rollback",
} as const;

/** What the machine's state and command are to the types: their fields are named at run time. */
type DeployState = Record<string, unknown>;
type DeployCommand = Record<string, unknown>;

const STEP_LABELS: Record<string, string> = {
  Start: "start",
  Script: "script running",
  Commit: "committed",
  Held: "waiting for the deploy to end",
  Done: "done",
  RolledBack: "rolled back",
  Refused: "refused",
};

export type MaintenanceMode = "DuringMigrations" | "DuringDeploy" | "Off";

export interface DeployMachineConfig {
  tables: readonly string[];
  maxMigrations: number;
  maintenance: readonly MaintenanceMode[];
  /** `pair` draws whether a table exists and its shape separately, so absent tables are common. */
  slot?: "enum" | "pair";
  /** Lets a script fail, which rolls the migration back. */
  failure?: boolean;
  /** Holds a rollback to `keepsRecords` too, which the Platform does not enforce for an enum. */
  strictRollback?: boolean;
}

/** A shape as five booleans: field present, required, unique; enum value X, enum value Y. */
const SHAPE_KEYS = ["fp", "fr", "fu", "ex", "ey"] as const;
type ShapeKey = (typeof SHAPE_KEYS)[number];
export type Shape = Record<ShapeKey, Truth>;
export type Slot = Shape & { here: Truth };
type Held = Shape & { rec: Truth };

export const mapShape = (f: (key: ShapeKey) => Truth): Shape =>
  Object.fromEntries(SHAPE_KEYS.map((key) => [key, f(key)])) as Shape;
const readShape = (state: c.LooseTerm): Shape => mapShape((key) => at(state, key).$eq(true));

const bits = (shape: Record<ShapeKey, boolean>) =>
  SHAPE_KEYS.map((key) => (shape[key] ? 1 : 0)).join("");

/** The 20 shapes: required and unique only on a present field, and the enum values in any combination. */
export const SHAPES: readonly Record<ShapeKey, boolean>[] = [false, true].flatMap((fp) =>
  (fp ? [false, true] : [false]).flatMap((fr) =>
    (fp ? [false, true] : [false]).flatMap((fu) =>
      [false, true].flatMap((ex) => [false, true].map((ey) => ({ fp, fr, fu, ex, ey }))),
    ),
  ),
);
export const shapeName = (shape: Record<ShapeKey, boolean>) => `s${bits(shape)}`;
const SHAPE_NAMES = SHAPES.map(shapeName) as [string, ...string[]];
const SLOT_NAMES = ["absent", ...SHAPE_NAMES] as [string, ...string[]];

const shapeLabel = (shape: Record<ShapeKey, boolean>) => {
  const field = shape.fp
    ? `field${shape.fr || shape.fu ? ` (${[shape.fr && "required", shape.fu && "unique"].filter(Boolean).join(", ")})` : ""}`
    : "no field";
  const values = [shape.ex && "X", shape.ey && "Y"].filter(Boolean);
  return values.length > 0 ? `${field}, enum ${values.join("+")}` : field;
};
const SHAPE_LABELS = Object.fromEntries(
  SHAPES.map((shape) => [shapeName(shape), shapeLabel(shape)]),
);
const SLOT_LABELS = { absent: "table absent", ...SHAPE_LABELS };

const shapeOfName = (name: c.LooseTerm): Shape =>
  Object.fromEntries(
    SHAPE_KEYS.map((key) => [
      key,
      or(...SHAPES.filter((shape) => shape[key]).map((shape) => name.$eq(shapeName(shape)))),
    ]),
  ) as Shape;

export const decodeSlot = (state: c.LooseTerm, slot: "enum" | "pair"): Slot =>
  slot === "pair"
    ? { here: at(state, "here").$eq(true), ...shapeOfName(at(state, "shape")) }
    : { here: state.$ne("absent"), ...shapeOfName(state) };

const hasEnum = (shape: Shape) => or(shape.ex, shape.ey);
const subset = (a: Shape, b: Shape) => and(implies(a.ex, b.ex), implies(a.ey, b.ey));

export const keepsRecords = (s: Shape, d: Shape): Truth =>
  and(
    implies(s.fr, d.fr),
    implies(and(s.fu, d.fp), d.fu),
    implies(and(hasEnum(s), hasEnum(d)), subset(d, s)),
  );
export const platformAcceptsRestore = (s: Shape, d: Shape): Truth =>
  and(implies(s.fr, d.fr), implies(and(s.fu, d.fp), d.fu));
export const keepsFields = (s: Shape, d: Shape): Truth =>
  and(implies(d.fp, s.fp), implies(hasEnum(d), hasEnum(s)));
export const takesValues = (s: Shape, d: Shape): Truth =>
  and(
    implies(d.fp, and(s.fp, implies(s.fr, d.fr), implies(s.fu, d.fu))),
    implies(hasEnum(d), and(hasEnum(s), subset(d, s))),
  );

export const relaxedShape = (before: Shape, after: Shape): Shape => ({
  fp: or(before.fp, after.fp),
  fr: and(before.fr, or(not(after.fp), after.fr)),
  fu: ite(before.fp, and(before.fu, or(not(after.fp), after.fu)), after.fu),
  ex: or(before.ex, after.ex),
  ey: or(before.ey, after.ey),
});

/**
 * What one table holds while a migration's script runs: a table the migration removes keeps its
 * shape, one it adds takes its shape, and one it keeps takes the relaxed shape.
 * @param relax - Relaxed shape of a kept table, named as a mutation site
 * @param before - The table before the migration
 * @param after - The table after the migration
 * @returns The table while the script runs
 */
export function scriptSlot(
  relax: (before: Shape, after: Shape) => Shape,
  before: Slot,
  after: Slot,
): Slot {
  const kept = c.mutationSite(
    SITES.relaxed,
    { ...relax(before, after), here: true },
    { before, after },
  );
  return ite(not(after.here), before, ite(not(before.here), after, kept));
}

/**
 * The deploy flow of one TailorDB namespace as a chisel machine: what each table holds, whether it is
 * restricted, and which values its records expose, at each step of `tailor deploy`'s pending
 * migrations.
 * @param config - Tables, migration count, and maintenance modes
 * @returns The machine
 */
export function buildDeployMachine(config: DeployMachineConfig) {
  const { tables: TABLES, maxMigrations: N } = config;
  const slotMode = config.slot ?? "enum";
  const Bool = c.boolean();
  const flagged = (lead: "here" | "rec") =>
    c.object({ [lead]: Bool, ...Object.fromEntries(SHAPE_KEYS.map((key) => [key, Bool])) });
  const byTable = <T>(of: (table: string) => T): Record<string, T> =>
    Object.fromEntries(TABLES.map((table) => [table, of(table)]));
  const perTable = (schema: c.Schema<unknown>) => c.fields(byTable(() => schema));
  const historyOf = (i: number) => {
    const meaning = `the table shape at checkpoint ${i}`;
    return perTable(
      slotMode === "pair"
        ? c
            .object({ here: Bool, shape: c.enum(SHAPE_NAMES, { labels: SHAPE_LABELS }) })
            .describe(meaning)
        : c.enum(SLOT_NAMES, { labels: SLOT_LABELS }).describe(meaning),
    );
  };
  const historyFields = Object.fromEntries(
    Array.from({ length: N + 1 }, (_, i) => [`h${i}`, historyOf(i)]),
  );
  const optionalFields = Object.fromEntries(
    Array.from({ length: N }, (_, i) => [
      `opt${i + 1}`,
      Bool.describe(`migration ${i + 1} ships a script`),
    ]),
  );
  const stepNames = [
    "Start",
    "Script",
    "Commit",
    "Held",
    "Done",
    "Refused",
    ...(config.failure ? ["RolledBack"] : []),
  ] as [string, ...string[]];
  const stateOf = (own: Record<string, c.Schema<unknown>>) =>
    c.fields({
      n: c.int().min(1).max(N).describe("how many migrations are pending"),
      cp: c
        .int()
        .min(0)
        .max(N - 1)
        .describe("how many migrations are already applied"),
      maintenance: c
        .enum(["DuringMigrations", "DuringDeploy", "Off"] as const, {
          labels: {
            DuringMigrations: "restricted while migrations run",
            DuringDeploy: "restricted until the deploy ends",
            Off: "not restricted",
          },
        })
        .describe("how long the namespace is restricted"),
      step: c
        .enum(stepNames, {
          labels: Object.fromEntries(stepNames.map((name) => [name, STEP_LABELS[name]])),
        })
        .describe("the step of the deploy"),
      idx: c.int().min(0).max(N).describe("the migration in progress"),
      restricted: Bool.describe("whether the namespace is restricted now"),
      fresh: Bool.describe("whether the workspace started with no tables"),
      tables: perTable(flagged("here")),
      records: perTable(flagged("rec")),
      ...historyFields,
      ...optionalFields,
      ...own,
    });
  const StateSchema = stateOf(config.failure ? { prev: perTable(Bool) } : {});

  type Schema = Record<string, Slot>;
  type Records = Record<string, Held>;
  const readFlagged = (lead: "here" | "rec", state: c.LooseTerm) =>
    byTable((table) => ({
      [lead]: at(state, table, lead).$eq(true),
      ...readShape(at(state, table)),
    }));
  const readSchema = (state: c.LooseTerm) => readFlagged("here", state) as Schema;
  const readHistory = (state: c.LooseTerm): Schema =>
    byTable((table) => decodeSlot(at(state, table), slotMode));
  const readRecords = (state: c.LooseTerm) => readFlagged("rec", state) as Records;

  const breaking = (before: Schema, after: Schema): Truth =>
    or(
      ...TABLES.map((table) =>
        and(
          before[table]!.here,
          after[table]!.here,
          not(keepsRecords(after[table]!, before[table]!)),
        ),
      ),
    );
  const duringScript = (before: Schema, after: Schema): Schema =>
    byTable((table) => scriptSlot(relaxedShape, before[table]!, after[table]!));
  const atCommit = (before: Schema, after: Schema): Schema =>
    byTable((table) => {
      const [b, a] = [before[table]!, after[table]!];
      return { ...ite(a.here, a, b), here: or(b.here, a.here) };
    });
  const carry = (before: Schema, current: Schema, held: Records, shown: Schema): Records =>
    byTable((table) => {
      const s = shown[table]!;
      const r = held[table]!;
      const rec = and(s.here, before[table]!.here, current[table]!.here, r.rec);
      const scope = (key: ShapeKey) => (key === "ex" || key === "ey" ? hasEnum(s) : s.fp);
      return { rec, ...mapShape((key) => and(rec, scope(key), r[key])) };
    });

  const dropWhere = (records: Records, when: (table: string) => Truth): Records =>
    byTable((table) => {
      const r = records[table]!;
      const keep = not(when(table));
      return { rec: and(keep, r.rec), ...mapShape((key) => and(keep, r[key])) };
    });

  const update = (state: c.LooseTerm, command: c.LooseTerm) => {
    const history: Schema[] = Array.from({ length: N + 1 }, (_, i) =>
      readHistory(at(state, `h${i}`)),
    );
    const current = readSchema(at(state, "tables"));
    const held = readRecords(at(state, "records"));
    const failing: Truth = config.failure ? at(command, "op").$eq("fail") : false;
    const mode = (name: string) => at(state, "maintenance").$eq(name);
    const stepIs = (name: string) => at(state, "step").$eq(name);
    const scripted = (i: number): Truth => at(state, `opt${i}`).$eq(true);
    const missingScript = (i: number): Truth =>
      and(
        at(state, "n").$gte(i),
        at(state, "cp").$lt(i),
        not(scripted(i)),
        breaking(history[i - 1]!, history[i]!),
      );
    const refusedAtStart = and(
      stepIs("Start"),
      or(...Array.from({ length: N }, (_, i) => missingScript(i + 1))),
    );
    const lastOf = (): Schema =>
      c.select(
        history.slice(1, N).map((entry, i) => [at(state, "n").$eq(i + 1), entry] as const),
        history[N]!,
      );

    interface Next {
      step: string;
      idx: number | null;
      tables: Schema;
      restricted: Truth;
      records: Records;
      prev?: Records;
    }
    const branches: { when: Truth; next: Next; rollback?: true }[] = [];
    const enter = (guard: Truth, i: number) => {
      const before = history[i - 1]!;
      const after = history[i]!;
      const hasScript = scripted(i);
      const during = c.mutationSite(SITES.script, duringScript(before, after), {
        before,
        after,
        atCommit,
      });
      const commit = atCommit(before, after);
      const restricted = not(mode("Off"));
      const entered: [Truth, string, Schema][] = [
        [hasScript, "Script", during],
        [not(hasScript), "Commit", commit],
      ];
      for (const [when, step, tables] of entered) {
        branches.push({
          when: and(guard, when),
          next: { step, idx: i, tables, restricted, records: carry(before, current, held, tables) },
        });
      }
    };
    const settle = (guard: Truth, step: string, restricted: Truth) => {
      const last = lastOf();
      branches.push({
        when: guard,
        next: {
          step,
          idx: null,
          tables: last,
          restricted,
          records: carry(last, current, held, last),
        },
      });
    };

    for (let i = 1; i <= N; i++) {
      enter(and(stepIs("Start"), not(refusedAtStart), at(state, "cp").$eq(i - 1)), i);
      const before = history[i - 1]!;
      const after = history[i]!;
      const shown = atCommit(before, after);
      const written: Records = c.mutationSite(
        SITES.records,
        byTable((table) => {
          const a = after[table]!;
          const r = held[table]!;
          return { rec: or(a.here, r.rec), ...mapShape((key) => ite(a.here, a[key], r[key])) };
        }),
        { after, shown, held, carry },
      );
      branches.push({
        when: and(stepIs("Script"), at(state, "idx").$eq(i)),
        next: {
          step: "Commit",
          idx: null,
          tables: shown,
          restricted: at(state, "restricted").$eq(true),
          records: written,
        },
      });
      if (config.failure) {
        const wrote = and(failing, at(command, "wrote").$eq(true));
        const scriptAccepts = and(
          ...TABLES.map((table) =>
            or(not(written[table]!.rec), keepsRecords(current[table]!, written[table]!)),
          ),
        );
        const source: Records = byTable(
          (table) => ite(wrote, written[table]!, held[table]!) as Held,
        );
        const restoring = c.mutationSite(
          SITES.restores,
          byTable((table) =>
            or(
              not(source[table]!.rec),
              not(before[table]!.here),
              platformAcceptsRestore(before[table]!, source[table]!),
            ),
          ),
          { byTable },
        ) as unknown as Record<string, Truth>;
        const restores = (table: string): Truth => restoring[table]!;
        const rolled = c.mutationSite(
          SITES.rolledTables,
          byTable((table) => ite(restores(table), before[table]!, current[table]!) as Slot),
          { current },
        );
        branches.push({
          rollback: true,
          when: and(
            failing,
            stepIs("Script"),
            at(state, "idx").$eq(i),
            or(not(wrote), scriptAccepts),
          ),
          next: {
            step: "RolledBack",
            idx: null,
            prev: source,
            tables: rolled,
            restricted: and(
              not(mode("Off")),
              or(
                ...(i === 1 ? [at(state, "fresh").$eq(true)] : []),
                ...TABLES.map((table) => not(restores(table))),
              ),
            ),
            records: c.mutationSite(SITES.rolledRecords, carry(before, current, source, rolled), {
              before,
              current,
              held,
              source,
              rolled,
              carry,
              byTable,
              dropWhere,
            }),
          },
        });
      }
      if (i < N) {
        enter(and(stepIs("Commit"), at(state, "idx").$eq(i), at(state, "n").$gt(i)), i + 1);
      }
      const isLast = and(stepIs("Commit"), at(state, "idx").$eq(i), at(state, "n").$eq(i));
      settle(and(isLast, mode("DuringDeploy")), "Held", true);
      settle(and(isLast, not(mode("DuringDeploy"))), "Done", false);
    }
    settle(stepIs("Held"), "Done", false);
    branches.push({
      when: refusedAtStart,
      next: {
        step: "Refused",
        idx: null,
        tables: current,
        restricted: at(state, "restricted").$eq(true),
        records: held,
      },
    });

    const flags = (keys: readonly string[], of: Record<string, Truth>) =>
      Object.fromEntries(keys.map((key) => [key, emit(of[key]!)]));
    const unchanged = Object.fromEntries(
      [
        "n",
        "cp",
        "maintenance",
        "fresh",
        ...Array.from({ length: N + 1 }, (_, i) => `h${i}`),
        ...Array.from({ length: N }, (_, i) => `opt${i + 1}`),
      ].map((key) => [key, at(state, key)]),
    );
    const stateAfter = (after: Next): unknown => ({
      ...unchanged,
      step: after.step,
      idx: after.idx === null ? at(state, "idx") : after.idx,
      restricted: emit(after.restricted),
      tables: byTable((table) => flags(["here", ...SHAPE_KEYS], after.tables[table]!)),
      records: byTable((table) => flags(["rec", ...SHAPE_KEYS], after.records[table]!)),
      ...(config.failure
        ? { prev: byTable((table) => emit((after.prev ?? held)[table]!.rec)) }
        : {}),
    });
    const next = c.cond(
      branches.map(
        ({ when, next: after, rollback }) =>
          [rollback ? when : and(not(failing), when), stateAfter(after)] as const,
      ),
      state,
    );
    return { state: next } as unknown as c.MachineCommand<DeployState, DeployCommand>;
  };

  const literal = (value: boolean | number | string) => c.literal(value as never);
  const InitialSchema = stateOf({
    maintenance: c.enum(config.maintenance as readonly [string, ...string[]]),
    step: literal("Start"),
    idx: literal(0),
    restricted: literal(false),
    ...(config.failure ? { prev: perTable(Bool) } : {}),
  });
  const atCheckpoint = (
    state: c.LooseTerm,
    pick: (history: c.LooseTerm) => unknown,
    none: unknown,
  ) =>
    c.cond(
      Array.from(
        { length: N },
        (_, i) => [at(state, "cp").$eq(i), pick(at(state, `h${i}`))] as const,
      ),
      none,
    );
  const viewOf = (slot: c.LooseTerm, flag: string) => {
    const decoded = decodeSlot(slot, slotMode);
    return Object.fromEntries([
      [flag, emit(decoded.here)],
      ...SHAPE_KEYS.map((key) => [key, emit(decoded[key])]),
    ]);
  };
  const startsEmpty = (state: c.LooseTerm) =>
    c.mutationSite(SITES.fresh, at(state, "fresh").$eq(true), { state });
  const startingView = (flag: "here" | "rec") => (state: c.LooseTerm) => {
    const none = byTable(() =>
      Object.fromEntries([flag, ...SHAPE_KEYS].map((key) => [key, false])),
    );
    return c.choose(
      startsEmpty(state),
      none,
      atCheckpoint(state, (history) => byTable((table) => viewOf(at(history, table), flag)), none),
    );
  };
  const derive: Record<string, (state: c.LooseTerm) => unknown> = {
    tables: startingView("here"),
    records: startingView("rec"),
  };
  if (config.failure) {
    const noRecords = byTable(() => false);
    derive.prev = (state) =>
      c.choose(
        startsEmpty(state),
        noRecords,
        atCheckpoint(
          state,
          (history) => byTable((table) => emit(decodeSlot(at(history, table), slotMode).here)),
          noRecords,
        ),
      );
  }
  const where = (state: c.LooseTerm) =>
    and(
      at(state, "cp").$lt(at(state, "n")),
      or(at(state, "fresh").$eq(false), at(state, "cp").$eq(0)),
      ...Array.from({ length: N }, (_, i) =>
        or(at(state, `opt${i + 1}`).$eq(false), at(state, "n").$gte(i + 1)),
      ),
    );

  const command = (config.failure
    ? c.variants("op", {
        advance: c.object({}),
        fail: c.object({ wrote: Bool }),
      })
    : c.enum(["advance"] as const)) as unknown as c.Schema<DeployCommand>;
  return c.machine<DeployState, DeployCommand>("migration deploy", {
    state: StateSchema,
    command,
    initialFrom: {
      schema: InitialSchema,
      derive: Object.fromEntries(Object.entries(derive).map(([key, from]) => [key, from])),
      where,
    },
    update: (state, drawn) => update(state, drawn),
  });
}
