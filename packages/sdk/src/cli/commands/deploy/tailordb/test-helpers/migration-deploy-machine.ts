// oxlint-disable typescript/no-non-null-assertion -- Every table name read comes from `config.tables`.
import * as c from "@toiroakr/chisel/runtime";

type Condition = ReturnType<c.TermOf<boolean>["$eq"]>;
export type Truth = boolean | Condition;

/** A part of the machine's state as an expression, whose fields are named at run time. */
export interface StateNode {
  $eq(other: boolean | number | string): Condition;
  $ne(other: boolean | number | string): Condition;
  $lt(other: number | StateNode): Condition;
  $gt(other: number | StateNode): Condition;
  $gte(other: number | StateNode): Condition;
}

/**
 * Read a state or command that chisel hands over as an expression.
 * @param term - The expression
 * @returns The same expression, typed by what the machine reads of it
 */
export const asNode = (term: unknown) => term as StateNode;

/**
 * Follow field names down a state expression.
 * @param node - The expression to start from
 * @param keys - The field names to follow, outermost first
 * @returns The expression of the field
 */
export const at = (node: StateNode, ...keys: readonly string[]) =>
  keys.reduce((here, key) => (here as unknown as Record<string, StateNode>)[key]!, node);
const FLOW_MUTATIONS = ["script-after-commit", "script-keeps-records", "fresh-ignored"] as const;

/** What the machine's state and command are to the types: their fields are named at run time. */
type DeployState = Record<string, unknown>;
type DeployCommand = Record<string, unknown>;

export type MaintenanceMode = "DuringMigrations" | "DuringDeploy" | "Off";

export interface DeployMachineConfig {
  tables: readonly string[];
  maxMigrations: number;
  maintenance: readonly MaintenanceMode[];
  /** `pair` draws whether a table exists and its shape separately, so absent tables are common. */
  slot?: "enum" | "pair";
  /** Lets a script empty the records of a table it chooses, and tracks the step before to say when records may vanish. */
  emptyRecords?: boolean;
  /** Lets a script fail, which rolls the migration back; the checks on `prev` need `emptyRecords` too. */
  failure?: boolean;
  /** Holds a rollback to `keepsRecords` too, which the Platform does not enforce for an enum. */
  strictRollback?: boolean;
  mutation?: Mutation;
}

const isConst = (value: Truth): value is boolean => typeof value === "boolean";

const join =
  (absorbing: boolean, op: "$and" | "$or") =>
  (...values: Truth[]): Truth => {
    const rest = values.filter((value) => value !== !absorbing);
    if (rest.includes(absorbing)) return absorbing;
    return rest.length === 0 ? !absorbing : (rest as Condition[]).reduce((a, b) => a[op](b));
  };
export const and = join(false, "$and");
export const or = join(true, "$or");
export const not = (value: Truth): Truth => (isConst(value) ? !value : value.$not());
export const implies = (a: Truth, b: Truth): Truth => or(not(a), b);
export const iff = (a: Truth, b: Truth): Truth => and(implies(a, b), implies(b, a));
export const ite = (condition: Truth, yes: Truth, no: Truth): Truth =>
  or(and(condition, yes), and(not(condition), no));
const pick = <K extends string>(
  when: Truth,
  yes: Record<K, Truth>,
  no: Record<K, Truth>,
): Record<K, Truth> =>
  Object.fromEntries(
    (Object.keys(yes) as K[]).map((key) => [key, ite(when, yes[key], no[key])]),
  ) as Record<K, Truth>;
const emit = (value: Truth) => (isConst(value) ? value : c.choose(value, true, false));

/** A shape as five booleans: field present, required, unique; enum value X, enum value Y. */
export const SHAPE_KEYS = ["fp", "fr", "fu", "ex", "ey"] as const;
type ShapeKey = (typeof SHAPE_KEYS)[number];
export type Shape = Record<ShapeKey, Truth>;
export type Slot = Shape & { here: Truth };
type Held = Shape & { rec: Truth };

const readShape = (state: StateNode): Shape =>
  Object.fromEntries(SHAPE_KEYS.map((key) => [key, at(state, key).$eq(true)])) as Shape;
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

const shapeOfName = (name: StateNode): Shape =>
  Object.fromEntries(
    SHAPE_KEYS.map((key) => [
      key,
      or(...SHAPES.filter((shape) => shape[key]).map((shape) => name.$eq(shapeName(shape)))),
    ]),
  ) as Shape;

export const decodeSlot = (state: StateNode, slot: "enum" | "pair"): Slot =>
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

const relaxedShape = (before: Shape, after: Shape): Shape => ({
  fp: or(before.fp, after.fp),
  fr: and(before.fr, or(not(after.fp), after.fr)),
  fu: ite(before.fp, and(before.fu, or(not(after.fp), after.fu)), after.fu),
  ex: or(before.ex, after.ex),
  ey: or(before.ey, after.ey),
});

/** The ways to break the relaxed shape, each a change to `relaxedShape` that a test pins. */
const RELAX_VARIANTS = {
  "no-relax": (_before: Shape, after: Shape): Shape => after,
  "relax-required-or": (before: Shape, after: Shape): Shape => ({
    ...relaxedShape(before, after),
    fr: or(before.fr, after.fr),
  }),
  "relax-enum-before-only": (before: Shape, after: Shape): Shape => ({
    ...relaxedShape(before, after),
    ex: before.ex,
    ey: before.ey,
  }),
};

export type RelaxMutation = keyof typeof RELAX_VARIANTS;
export const RELAX_MUTATIONS = Object.keys(RELAX_VARIANTS) as RelaxMutation[];
export const MUTATIONS = [...RELAX_MUTATIONS, ...FLOW_MUTATIONS] as const;
export const EMPTYING_MUTATIONS = ["recreate-survivors"] as const;
export const FAILURE_MUTATIONS = [
  "rollback-ignores-conflict",
  "rollback-never-restores",
  "rollback-keeps-dropped-records",
] as const;
export type Mutation =
  | (typeof MUTATIONS)[number]
  | (typeof EMPTYING_MUTATIONS)[number]
  | (typeof FAILURE_MUTATIONS)[number];

/**
 * The shape a table a migration keeps has while its script runs.
 * @param mutation - A change that breaks the shape, to pin a test, or none
 * @returns The function from the shapes before and after the migration to the relaxed shape
 */
export function makeRelax(mutation?: Mutation) {
  return mutation && mutation in RELAX_VARIANTS
    ? RELAX_VARIANTS[mutation as RelaxMutation]
    : relaxedShape;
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
  const kept = { ...relax(before, after), here: true };
  return pick(not(after.here), before, pick(not(before.here), after, kept));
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
  const byTable = <T>(of: (table: string) => T): Record<string, T> =>
    Object.fromEntries(TABLES.map((table) => [table, of(table)]));
  const perTable = (schema: c.Schema<unknown>) => c.object(byTable(() => schema));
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
  const stepNames = [
    "Start",
    "Script",
    "Commit",
    "Held",
    "Done",
    ...(config.failure ? ["RolledBack"] : []),
  ] as [string, ...string[]];
  const stateOf = (own: Record<string, c.Schema<unknown>>) =>
    c.object({
      n: c.int().min(1).max(N),
      cp: c
        .int()
        .min(0)
        .max(N - 1),
      maintenance: c.enum(["DuringMigrations", "DuringDeploy", "Off"] as const),
      step: c.enum(stepNames),
      idx: c.int().min(0).max(N),
      restricted: Bool,
      fresh: Bool,
      tables: perTable(SlotSchema),
      records: perTable(HeldSchema),
      ...historyFields,
      ...optionalFields,
      ...own,
    }) as unknown as c.Schema<DeployState>;
  const StateSchema = stateOf(
    config.emptyRecords
      ? {
          prev: perTable(Bool),
          prevStep: c.enum(["Start", "Script", "Commit", "Held", "Done"] as const),
        }
      : {},
  );

  type Schema = Record<string, Slot>;
  type Records = Record<string, Held>;
  const readSchema = (state: StateNode): Schema =>
    byTable((table) => ({
      here: at(state, table, "here").$eq(true),
      ...readShape(at(state, table)),
    }));
  const readHistory = (state: StateNode): Schema =>
    byTable((table) => decodeSlot(at(state, table), slotMode));
  const readRecords = (state: StateNode): Records =>
    byTable((table) => ({
      rec: at(state, table, "rec").$eq(true),
      ...readShape(at(state, table)),
    }));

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
  const duringScript = (before: Schema, after: Schema): Schema =>
    byTable((table) => scriptSlot(relax, before[table]!, after[table]!));
  const atCommit = (before: Schema, after: Schema): Schema =>
    byTable((table) => {
      const [b, a] = [before[table]!, after[table]!];
      return { ...pick(a.here, a, b), here: or(b.here, a.here) };
    });
  const carry = (before: Schema, current: Schema, held: Records, shown: Schema): Records =>
    byTable((table) => {
      const s = shown[table]!;
      const r = held[table]!;
      const rec = and(s.here, before[table]!.here, current[table]!.here, r.rec);
      return {
        rec,
        fp: and(rec, s.fp, r.fp),
        fr: and(rec, s.fp, r.fr),
        fu: and(rec, s.fp, r.fu),
        ex: and(rec, hasEnum(s), r.ex),
        ey: and(rec, hasEnum(s), r.ey),
      };
    });

  const dropWhere = (records: Records, lose: (table: string) => Truth): Records =>
    byTable((table) => {
      const r = records[table]!;
      const keep = not(lose(table));
      return { rec: and(r.rec, keep), ...mapShape((key) => and(r[key], keep)) };
    });

  const update = (state: StateNode, command: StateNode) => {
    const emptied = (table: string): Truth =>
      config.emptyRecords
        ? and(at(command, "op").$eq("empty"), at(command, "table").$eq(table))
        : false;
    const history: Schema[] = Array.from({ length: N + 1 }, (_, i) =>
      readHistory(at(state, `h${i}`)),
    );
    const current = readSchema(at(state, "tables"));
    const held = readRecords(at(state, "records"));
    const failing: Truth = config.failure ? at(command, "op").$eq("fail") : false;
    const mode = (name: string) => at(state, "maintenance").$eq(name);
    const stepIs = (name: string) => at(state, "step").$eq(name);
    const scripted = (i: number): Truth =>
      or(
        at(state, `opt${i}`).$eq(true),
        sameSchema(history[i - 1]!, history[i]!),
        breaking(history[i - 1]!, history[i]!),
      );
    const lastOf = (): Schema => {
      let acc = history[N]!;
      for (let i = N - 1; i >= 1; i--) {
        const selected: Truth = at(state, "n").$eq(i);
        const [chosen, rest] = [history[i]!, acc];
        acc = byTable((table) => pick(selected, chosen[table]!, rest[table]!));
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
    const branches: { when: Truth; next: Next; rollback?: true }[] = [];
    const recreate = (records: Records, before: Schema, after: Schema): Records =>
      config.mutation === "recreate-survivors"
        ? dropWhere(records, (table) => and(before[table]!.here, after[table]!.here))
        : records;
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
      const entered: [Truth, string, Schema][] = [
        [hasScript, "Script", during],
        [not(hasScript), "Commit", commit],
      ];
      for (const [when, step, tables] of entered) {
        branches.push({
          when: and(guard, when),
          next: {
            step,
            idx: i,
            tables,
            restricted,
            records: recreate(carry(before, current, held, tables), before, after),
          },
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
      enter(and(stepIs("Start"), at(state, "cp").$eq(i - 1)), i);
      const before = history[i - 1]!;
      const after = history[i]!;
      const shown = atCommit(before, after);
      const written: Records = byTable((table) => {
        const a = after[table]!;
        const r = held[table]!;
        return { rec: or(a.here, r.rec), ...mapShape((key) => ite(a.here, a[key], r[key])) };
      });
      branches.push({
        when: and(stepIs("Script"), at(state, "idx").$eq(i)),
        next: {
          step: "Commit",
          idx: null,
          tables: shown,
          restricted: at(state, "restricted").$eq(true),
          records: dropWhere(
            config.mutation === "script-keeps-records" ? carry(after, shown, held, shown) : written,
            emptied,
          ),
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
          (table) => pick(wrote, written[table]!, held[table]!) as Held,
        );
        const restores = (table: string): Truth =>
          config.mutation === "rollback-ignores-conflict"
            ? true
            : or(
                not(source[table]!.rec),
                not(before[table]!.here),
                platformAcceptsRestore(before[table]!, source[table]!),
              );
        const rolled = byTable((table) =>
          config.mutation === "rollback-never-restores"
            ? current[table]!
            : (pick(restores(table), before[table]!, current[table]!) as Slot),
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
            tables: rolled,
            restricted: and(
              not(mode("Off")),
              or(
                ...(i === 1 ? [at(state, "fresh").$eq(true)] : []),
                ...TABLES.map((table) => not(restores(table))),
              ),
            ),
            records:
              config.mutation === "rollback-keeps-dropped-records"
                ? source
                : carry(before, current, source, rolled),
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
      ...(config.emptyRecords
        ? {
            prev: byTable((table) => emit(held[table]!.rec)),
            prevStep: at(state, "step"),
          }
        : {}),
    });
    const next = branches
      .toReversed()
      .reduce<unknown>((otherwise, { when: branchWhen, next: after, rollback }) => {
        const when = rollback ? branchWhen : and(not(failing), branchWhen);
        return when === false
          ? otherwise
          : when === true
            ? stateAfter(after)
            : c.choose(when, stateAfter(after), otherwise);
      }, state);
    return { state: next } as unknown as c.MachineCommand<DeployState, DeployCommand>;
  };

  const literal = (value: boolean | number | string) => c.literal(value as never);
  const InitialSchema = stateOf({
    maintenance: c.enum(config.maintenance as readonly [string, ...string[]]),
    step: literal("Start"),
    idx: literal(0),
    restricted: literal(false),
    ...(config.emptyRecords ? { prev: perTable(Bool), prevStep: literal("Start") } : {}),
  });
  const atCheckpoint = (
    state: StateNode,
    pick: (history: StateNode) => unknown,
    none: unknown,
  ): unknown => {
    let acc = none;
    for (let i = N - 1; i >= 0; i--) {
      acc = c.choose(at(state, "cp").$eq(i), pick(at(state, `h${i}`)), acc);
    }
    return acc;
  };
  const viewOf = (slot: StateNode, flag: string) => {
    const decoded = decodeSlot(slot, slotMode);
    return Object.fromEntries([
      [flag, emit(decoded.here)],
      ...SHAPE_KEYS.map((key) => [key, emit(decoded[key])]),
    ]);
  };
  const startsEmpty = (state: StateNode) =>
    config.mutation === "fresh-ignored" ? at(state, "n").$lt(0) : at(state, "fresh").$eq(true);
  const startingView = (flag: "here" | "rec") => (state: StateNode) => {
    const none = byTable(() =>
      Object.fromEntries([flag, ...SHAPE_KEYS].map((key) => [key, false])),
    );
    return c.choose(
      startsEmpty(state),
      none,
      atCheckpoint(state, (history) => byTable((table) => viewOf(at(history, table), flag)), none),
    );
  };
  const derive: Record<string, (state: StateNode) => unknown> = {
    tables: startingView("here"),
    records: startingView("rec"),
  };
  if (config.emptyRecords) {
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
    derive.prevStep = () => "Start";
  }
  const where = (state: StateNode) => {
    const parts = [
      at(state, "cp").$lt(at(state, "n")),
      at(state, "fresh").$eq(false).$or(at(state, "cp").$eq(0)),
    ];
    for (let i = 1; i <= N; i++) {
      parts.push(at(state, `opt${i}`).$eq(false).$or(at(state, "n").$gte(i)));
    }
    return parts.reduce((a, b) => a.$and(b));
  };

  const command = (config.emptyRecords || config.failure
    ? c.variants("op", {
        advance: c.object({}),
        ...(config.emptyRecords
          ? { empty: c.object({ table: c.enum(TABLES as unknown as [string, ...string[]]) }) }
          : {}),
        ...(config.failure ? { fail: c.object({ wrote: Bool }) } : {}),
      })
    : c.enum(["advance"] as const)) as unknown as c.Schema<DeployCommand>;
  return c.machine<DeployState, DeployCommand>("migration deploy", {
    state: StateSchema,
    command,
    initialFrom: {
      schema: InitialSchema,
      derive: Object.fromEntries(
        Object.entries(derive).map(([key, from]) => [key, (drawn: unknown) => from(asNode(drawn))]),
      ),
      where: (drawn) => where(asNode(drawn)),
    },
    update: (state, command) => update(asNode(state), asNode(command)),
  });
}
