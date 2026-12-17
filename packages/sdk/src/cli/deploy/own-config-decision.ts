import * as c from "@toiroakr/chisel/full";

const Kind = c.enum(["none", "own", "other"]);

const Slot = c.object({ present: c.boolean(), idKind: Kind, nameKind: Kind });

const Plan = c.object({
  lockRecordsId: c.boolean(),
  deletesForeignApplication: c.boolean(),
  sameId: c.boolean(),
  first: Slot,
  second: Slot,
});

const Verdict = c.enum(["absent", "own", "foreign"]);

type SlotTerm = c.TermOf<c.Infer<typeof Slot>>;
type PlanTerm = c.TermOf<c.Infer<typeof Plan>>;
type VerdictsTerm = { first: c.TermOf<string>; second: c.TermOf<string> };

// A takeover that names neither an id nor an owner is not an application at all.
const effective = (s: SlotTerm) =>
  c.and(s.present.$eq(true), c.or(s.idKind.$ne("none"), s.nameKind.$ne("none")));
const hasId = (s: SlotTerm) => c.and(effective(s), s.idKind.$ne("none"));

const merged = (i: PlanTerm) =>
  c.and(
    i.sameId.$eq(true),
    hasId(i.first),
    hasId(i.second),
    c.or(
      c.and(i.first.idKind.$eq("own"), i.second.idKind.$eq("own")),
      c.and(i.first.idKind.$eq("other"), i.second.idKind.$eq("other")),
    ),
  );

const classifyOwnConfig = c.behavior("classify-own-config-resources", {
  input: c.variants("kind", { check: Plan }),
  result: c.object({ first: Verdict, second: Verdict, deletes: c.enum(["none", "foreign"]) }),
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => {
    const eachSlot =
      (rule: (slot: SlotTerm, verdict: c.TermOf<string>, i: PlanTerm) => c.Rule) =>
      (i: PlanTerm, a: VerdictsTerm) =>
        c.and(rule(i.first, a.first, i), rule(i.second, a.second, i));
    return [
      clause.always(
        "with a recorded id, an application carrying another id is foreign whatever its name",
        eachSlot((s, v, i) =>
          c.implies(
            c.and(i.lockRecordsId.$eq(true), hasId(s), s.idKind.$eq("other")),
            v.$eq("foreign"),
          ),
        ),
      ),
      clause.always(
        "an application with the recorded id is never foreign, whatever its name",
        eachSlot((s, v, i) =>
          c.implies(
            c.and(i.lockRecordsId.$eq(true), effective(s), s.idKind.$eq("own")),
            v.$ne("foreign"),
          ),
        ),
      ),
      clause.always(
        "without a recorded id, two applications with different ids are both foreign",
        (i, a) =>
          c.implies(
            c.and(i.lockRecordsId.$eq(false), i.sameId.$eq(false), hasId(i.first), hasId(i.second)),
            c.and(a.first.$eq("foreign"), a.second.$eq("foreign")),
          ),
      ),
      clause.always(
        "an application without an id is judged by its name alone",
        eachSlot((s, v) =>
          c.implies(
            c.and(effective(s), s.idKind.$eq("none")),
            c.iff(v.$eq("foreign"), s.nameKind.$ne("own")),
          ),
        ),
      ),
      clause.always("deleting another application is always foreign", (i, a) =>
        c.implies(i.deletesForeignApplication.$eq(true), a.deletes.$eq("foreign")),
      ),
    ];
  },
});

const foreign = (self: SlotTerm, other: SlotTerm, i: PlanTerm) => {
  const singleId = c.and(
    i.lockRecordsId.$eq(false),
    hasId(self),
    c.or(hasId(other).$not(), merged(i)),
  );
  const byName = c.or(self.idKind.$eq("none"), singleId);
  return c.or(
    c.and(byName, self.nameKind.$ne("own")),
    c.and(byName.$not(), i.lockRecordsId.$eq(true), self.idKind.$ne("own")),
    c.and(byName.$not(), i.lockRecordsId.$eq(false)),
  );
};

const verdict = (self: SlotTerm, other: SlotTerm, i: PlanTerm) =>
  c.cond(
    [
      [effective(self).$not(), "absent" as const],
      [foreign(self, other, i), "foreign" as const],
    ],
    "own" as const,
  );

export const classifyOwnConfigImplementation = c.implement(classifyOwnConfig, {
  cases: {
    check: c.model("check", (i) => ({
      result: {
        first: verdict(i.first, i.second, i),
        second: c.choose(merged(i), verdict(i.first, i.second, i), verdict(i.second, i.first, i)),
        deletes: c.cond(
          [[i.deletesForeignApplication.$eq(true), "foreign" as const]],
          "none" as const,
        ),
      },
      effects: [],
    })),
  },
  controls: {},
});
