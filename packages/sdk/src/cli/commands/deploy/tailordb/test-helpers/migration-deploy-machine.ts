// oxlint-disable typescript/no-explicit-any, typescript/no-non-null-assertion -- A chisel expression over fields named at run time has no static type.
import * as c from "@toiroakr/chisel/runtime";

type Truth = boolean | any;
type Mutation =
  | "relax-required-or"
  | "no-relax"
  | "script-after-commit"
  | "relax-enum-before-only"
  | "script-keeps-records"
  | "fresh-ignored";

export type MaintenanceMode = "DuringMigrations" | "DuringDeploy" | "Off";

export interface DeployMachineConfig {
  tables: readonly string[];
  maxMigrations: number;
  maintenance: readonly MaintenanceMode[];
  /** `pair` draws whether a table exists and its shape separately, so absent tables are common. */
  slot?: "enum" | "pair";
  mutation?: Mutation;
}

const isConst = (value: Truth): value is boolean => typeof value === "boolean";

const and = (...values: Truth[]): Truth => {
  let acc: Truth = true;
  for (const value of values) {
    if (value === false || acc === false) return false;
    if (value === true) continue;
    acc = acc === true ? value : acc.$and(value);
  }
  return acc;
};
const or = (...values: Truth[]): Truth => {
  let acc: Truth = false;
  for (const value of values) {
    if (value === true || acc === true) return true;
    if (value === false) continue;
    acc = acc === false ? value : acc.$or(value);
  }
  return acc;
};
const not = (value: Truth): Truth => (isConst(value) ? !value : value.$not());
const implies = (a: Truth, b: Truth): Truth => or(not(a), b);
const iff = (a: Truth, b: Truth): Truth => and(implies(a, b), implies(b, a));
const ite = (condition: Truth, yes: Truth, no: Truth): Truth =>
  or(and(condition, yes), and(not(condition), no));
const emit = (value: Truth): any => (isConst(value) ? value : c.choose(value, true, false));

/** A shape as five booleans: field present, required, unique; enum value X, enum value Y. */
export const SHAPE_KEYS = ["fp", "fr", "fu", "ex", "ey"] as const;
type ShapeKey = (typeof SHAPE_KEYS)[number];
export type Shape = Record<ShapeKey, Truth>;
export type Slot = Shape & { here: Truth };
type Held = Shape & { rec: Truth };

const readShape = (state: any): Shape =>
  Object.fromEntries(SHAPE_KEYS.map((key) => [key, state[key].$eq(true)])) as Shape;
const mapShape = (f: (key: ShapeKey) => Truth): Shape =>
  Object.fromEntries(SHAPE_KEYS.map((key) => [key, f(key)])) as Shape;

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

const shapeOfName = (name: any): Shape =>
  Object.fromEntries(
    SHAPE_KEYS.map((key) => [
      key,
      or(...SHAPES.filter((shape) => shape[key]).map((shape) => name.$eq(shapeName(shape)))),
    ]),
  ) as Shape;

const decodeSlot = (state: any, slot: "enum" | "pair"): Slot =>
  slot === "pair"
    ? { here: state.here.$eq(true), ...shapeOfName(state.shape) }
    : { here: state.$ne("absent"), ...shapeOfName(state) };

const hasEnum = (shape: Shape) => or(shape.ex, shape.ey);
const subset = (a: Shape, b: Shape) => and(implies(a.ex, b.ex), implies(a.ey, b.ey));

export const keepsRecords = (s: Shape, d: Shape): Truth =>
  and(
    implies(s.fr, d.fr),
    implies(and(s.fu, d.fp), d.fu),
    implies(and(hasEnum(s), hasEnum(d)), subset(d, s)),
  );
export const keepsFields = (s: Shape, d: Shape): Truth =>
  and(implies(d.fp, s.fp), implies(hasEnum(d), hasEnum(s)));
export const takesValues = (s: Shape, d: Shape): Truth =>
  and(
    implies(d.fp, and(s.fp, implies(s.fr, d.fr), implies(s.fu, d.fu))),
    implies(hasEnum(d), and(hasEnum(s), subset(d, s))),
  );

/**
 * The shape a table a migration keeps has while its script runs.
 * @param mutation - A change that breaks the shape, to pin a test, or none
 * @returns The function from the shapes before and after the migration to the relaxed shape
 */
export function makeRelax(mutation?: Mutation) {
  return (before: Shape, after: Shape): Shape => {
    if (mutation === "no-relax") return after;
    return {
      fp: or(before.fp, after.fp),
      fr:
        mutation === "relax-required-or"
          ? or(before.fr, after.fr)
          : and(before.fr, or(not(after.fp), after.fr)),
      fu: ite(before.fp, and(before.fu, or(not(after.fp), after.fu)), after.fu),
      ex: mutation === "relax-enum-before-only" ? before.ex : or(before.ex, after.ex),
      ey: mutation === "relax-enum-before-only" ? before.ey : or(before.ey, after.ey),
    };
  };
}

/**
 * What one table holds while a migration's script runs: a table the migration removes keeps its
 * shape, one it adds takes its shape, and one it keeps takes the relaxed shape.
 * @param relax - Relaxed shape of a kept table
 * @param before - The table before the migration
 * @param after - The table after the migration
 * @returns The table while the script runs
 */
export function scriptSlot(
  relax: (before: Shape, after: Shape) => Shape,
  before: Slot,
  after: Slot,
): Slot {
  const relaxed = relax(before, after);
  return {
    here: or(before.here, after.here),
    ...mapShape((key) =>
      ite(not(after.here), before[key], ite(not(before.here), after[key], relaxed[key])),
    ),
  };
}

/**
 * The deploy flow of one TailorDB namespace as a chisel machine: what each table holds, whether it is
 * restricted, and which values its records expose, at each step of `tailor deploy`'s pending
 * migrations.
 * @param config - Tables, migration count, maintenance modes, and an optional mutation to pin a test
 * @returns The machine
 */
export function buildDeployMachine(config: DeployMachineConfig) {
  const { tables: TABLES, maxMigrations: N } = config;
  const slotMode = config.slot ?? "enum";
  const relax = makeRelax(config.mutation);
  const Bool = c.boolean();
  const SlotSchema = c.object({ here: Bool, fp: Bool, fr: Bool, fu: Bool, ex: Bool, ey: Bool });
  const HeldSchema = c.object({ rec: Bool, fp: Bool, fr: Bool, fu: Bool, ex: Bool, ey: Bool });
  const perTable = (schema: any) =>
    c.object(Object.fromEntries(TABLES.map((table) => [table, schema])) as Record<string, any>);
  const HistorySchema =
    slotMode === "pair"
      ? perTable(c.object({ here: Bool, shape: c.enum(SHAPE_NAMES) }))
      : perTable(c.enum(SLOT_NAMES));
  const historyFields = Object.fromEntries(
    Array.from({ length: N + 1 }, (_, i) => [`h${i}`, HistorySchema]),
  );
  const optionalFields = Object.fromEntries(
    Array.from({ length: N }, (_, i) => [`opt${i + 1}`, Bool]),
  );
  const StateSchema = c.object({
    n: c.int().min(1).max(N),
    cp: c
      .int()
      .min(0)
      .max(N - 1),
    maintenance: c.enum(["DuringMigrations", "DuringDeploy", "Off"] as const),
    step: c.enum(["Start", "Script", "Commit", "Held", "Done"] as const),
    idx: c.int().min(0).max(N),
    restricted: Bool,
    fresh: Bool,
    tables: perTable(SlotSchema),
    records: perTable(HeldSchema),
    ...historyFields,
    ...optionalFields,
  } as any);

  type Schema = Record<string, Slot>;
  type Records = Record<string, Held>;
  const readSchema = (state: any): Schema =>
    Object.fromEntries(
      TABLES.map((table) => [
        table,
        { here: state[table].here.$eq(true), ...readShape(state[table]) },
      ]),
    );
  const readHistory = (state: any): Schema =>
    Object.fromEntries(TABLES.map((table) => [table, decodeSlot(state[table], slotMode)]));
  const readRecords = (state: any): Records =>
    Object.fromEntries(
      TABLES.map((table) => [
        table,
        { rec: state[table].rec.$eq(true), ...readShape(state[table]) },
      ]),
    );

  const sameSchema = (before: Schema, after: Schema): Truth =>
    and(
      ...TABLES.flatMap((table) => [
        iff(before[table]!.here, after[table]!.here),
        ...SHAPE_KEYS.map((key) => iff(before[table]![key], after[table]![key])),
      ]),
    );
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
  const slotOf = (f: (key: ShapeKey) => Truth, here: Truth): Slot => ({ here, ...mapShape(f) });
  const duringScript = (before: Schema, after: Schema): Schema =>
    Object.fromEntries(
      TABLES.map((table) => [table, scriptSlot(relax, before[table]!, after[table]!)]),
    );
  const atCommit = (before: Schema, after: Schema): Schema =>
    Object.fromEntries(
      TABLES.map((table) => [
        table,
        slotOf(
          (key) => ite(after[table]!.here, after[table]![key], before[table]![key]),
          or(before[table]!.here, after[table]!.here),
        ),
      ]),
    );
  const carry = (before: Schema, current: Schema, held: Records, shown: Schema): Records =>
    Object.fromEntries(
      TABLES.map((table) => {
        const s = shown[table]!;
        const r = held[table]!;
        const rec = and(s.here, before[table]!.here, current[table]!.here, r.rec);
        return [
          table,
          {
            rec,
            fp: and(rec, s.fp, r.fp),
            fr: and(rec, s.fp, r.fr),
            fu: and(rec, s.fp, r.fu),
            ex: and(rec, hasEnum(s), r.ex),
            ey: and(rec, hasEnum(s), r.ey),
          },
        ];
      }),
    );

  const update = (state: any) => {
    const history: Schema[] = Array.from({ length: N + 1 }, (_, i) => readHistory(state[`h${i}`]));
    const current = readSchema(state.tables);
    const held = readRecords(state.records);
    const mode = (name: string) => state.maintenance.$eq(name);
    const stepIs = (name: string) => state.step.$eq(name);
    const scripted = (i: number): Truth =>
      or(
        state[`opt${i}`].$eq(true),
        sameSchema(history[i - 1]!, history[i]!),
        breaking(history[i - 1]!, history[i]!),
      );
    const lastOf = (): Schema => {
      let acc = history[N]!;
      for (let i = N - 1; i >= 1; i--) {
        const selected: Truth = state.n.$eq(i);
        acc = Object.fromEntries(
          TABLES.map((table) => [
            table,
            slotOf(
              (key) => ite(selected, history[i]![table]![key], acc[table]![key]),
              ite(selected, history[i]![table]!.here, acc[table]!.here),
            ),
          ]),
        );
      }
      return acc;
    };

    interface Next {
      step: string;
      idx: number | null;
      tables: Schema;
      restricted: Truth;
      records: Records;
    }
    const branches: { when: Truth; next: Next }[] = [];
    const enter = (guard: Truth, i: number) => {
      const before = history[i - 1]!;
      const after = history[i]!;
      const hasScript = scripted(i);
      const during =
        config.mutation === "script-after-commit"
          ? atCommit(before, after)
          : duringScript(before, after);
      const commit = atCommit(before, after);
      const restricted = not(mode("Off"));
      branches.push({
        when: and(guard, hasScript),
        next: {
          step: "Script",
          idx: i,
          tables: during,
          restricted,
          records: carry(before, current, held, during),
        },
      });
      branches.push({
        when: and(guard, not(hasScript)),
        next: {
          step: "Commit",
          idx: i,
          tables: commit,
          restricted,
          records: carry(before, current, held, commit),
        },
      });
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
      enter(and(stepIs("Start"), state.cp.$eq(i - 1)), i);
      const before = history[i - 1]!;
      const after = history[i]!;
      const shown = atCommit(before, after);
      const written: Records = Object.fromEntries(
        TABLES.map((table) => {
          const a = after[table]!;
          const r = held[table]!;
          return [
            table,
            { rec: or(a.here, r.rec), ...mapShape((key) => ite(a.here, a[key], r[key])) },
          ];
        }),
      );
      branches.push({
        when: and(stepIs("Script"), state.idx.$eq(i)),
        next: {
          step: "Commit",
          idx: null,
          tables: shown,
          restricted: state.restricted.$eq(true),
          records:
            config.mutation === "script-keeps-records" ? carry(after, shown, held, shown) : written,
        },
      });
      if (i < N) enter(and(stepIs("Commit"), state.idx.$eq(i), state.n.$gt(i)), i + 1);
      const isLast = and(stepIs("Commit"), state.idx.$eq(i), state.n.$eq(i));
      settle(and(isLast, mode("DuringDeploy")), "Held", true);
      settle(and(isLast, not(mode("DuringDeploy"))), "Done", false);
    }
    settle(stepIs("Held"), "Done", false);

    const pick = (leaf: (next: Next) => any, keep: any): any => {
      let out: any = keep;
      for (const branch of branches.toReversed()) {
        if (branch.when === false) continue;
        const value = leaf(branch.next);
        out = branch.when === true ? value : c.choose(branch.when, value, out);
      }
      return out;
    };
    const pickBool = (get: (next: Next) => Truth, keep: any) =>
      pick((next) => emit(get(next)), keep);
    const next: any = {
      n: state.n,
      cp: state.cp,
      maintenance: state.maintenance,
      step: pick((n) => n.step, state.step),
      idx: pick((n) => (n.idx === null ? state.idx : n.idx), state.idx),
      restricted: pickBool((n) => n.restricted, state.restricted),
      fresh: state.fresh,
      tables: Object.fromEntries(
        TABLES.map((table) => [
          table,
          Object.fromEntries(
            ["here", ...SHAPE_KEYS].map((key) => [
              key,
              pickBool((n) => (n.tables[table] as any)[key], state.tables[table][key]),
            ]),
          ),
        ]),
      ),
      records: Object.fromEntries(
        TABLES.map((table) => [
          table,
          Object.fromEntries(
            ["rec", ...SHAPE_KEYS].map((key) => [
              key,
              pickBool((n) => (n.records[table] as any)[key], state.records[table][key]),
            ]),
          ),
        ]),
      ),
    };
    for (let i = 0; i <= N; i++) next[`h${i}`] = state[`h${i}`];
    for (let i = 1; i <= N; i++) next[`opt${i}`] = state[`opt${i}`];
    return { state: next };
  };

  const literal = (value: boolean | number | string) => c.literal(value as never);
  const InitialSchema = c.object({
    n: c.int().min(1).max(N),
    cp: c
      .int()
      .min(0)
      .max(N - 1),
    maintenance: c.enum(config.maintenance as readonly [string, ...string[]]),
    step: literal("Start"),
    idx: literal(0),
    restricted: literal(false),
    fresh: Bool,
    tables: perTable(SlotSchema),
    records: perTable(HeldSchema),
    ...historyFields,
    ...optionalFields,
  } as any);
  const atCheckpoint = (state: any, pick: (history: any) => any, none: any) => {
    let acc: any = none;
    for (let i = N - 1; i >= 0; i--) acc = c.choose(state.cp.$eq(i), pick(state[`h${i}`]), acc);
    return acc;
  };
  const noSlot = Object.fromEntries(["here", ...SHAPE_KEYS].map((key) => [key, false]));
  const noHeld = Object.fromEntries(["rec", ...SHAPE_KEYS].map((key) => [key, false]));
  const viewOf = (slot: any, flag: string) => {
    const decoded = decodeSlot(slot, slotMode);
    return Object.fromEntries([
      [flag, emit(decoded.here)],
      ...SHAPE_KEYS.map((key) => [key, emit(decoded[key])]),
    ]);
  };
  const same = (value: any) => Object.fromEntries(TABLES.map((table) => [table, value]));
  const startsEmpty = (state: any) =>
    config.mutation === "fresh-ignored" ? state.n.$lt(0) : state.fresh.$eq(true);
  const derive = {
    tables: (state: any) =>
      c.choose(
        startsEmpty(state),
        same(noSlot),
        atCheckpoint(
          state,
          (history) =>
            Object.fromEntries(TABLES.map((table) => [table, viewOf(history[table], "here")])),
          same(noSlot),
        ),
      ),
    records: (state: any) =>
      c.choose(
        startsEmpty(state),
        same(noHeld),
        atCheckpoint(
          state,
          (history) =>
            Object.fromEntries(TABLES.map((table) => [table, viewOf(history[table], "rec")])),
          same(noHeld),
        ),
      ),
  };
  const where = (state: any): any => {
    const parts: any[] = [state.cp.$lt(state.n), state.fresh.$eq(false).$or(state.cp.$eq(0))];
    for (let i = 1; i <= N; i++) parts.push(state[`opt${i}`].$eq(false).$or(state.n.$gte(i)));
    return parts.reduce((a, b) => a.$and(b));
  };

  return c.machine("migration deploy", {
    state: StateSchema as any,
    command: c.enum(["advance"] as const),
    initialFrom: { schema: InitialSchema as any, derive: derive as any, where },
    update: update as any,
  });
}
