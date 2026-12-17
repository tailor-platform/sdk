import * as c from "@toiroakr/chisel/full";

const Kind = c.enum(["none", "own", "other"]);

export const classifyTakenOverApplication = c.behavior("classify-taken-over-application", {
  input: c.variants("kind", {
    check: c.object({
      lockRecordsId: c.boolean(),
      onlyIdAmongApplications: c.boolean(),
      idKind: Kind,
      nameKind: Kind,
    }),
  }),
  result: c.enum(["own", "foreign"]),
  effects: c.variants("type", { none: c.object({}) }),
  ensures: (clause) => [
    clause.always("with a recorded id, the id alone decides", (i, a) =>
      c.and(
        c.implies(c.and(i.lockRecordsId.$eq(true), i.idKind.$eq("own")), a.$eq("own")),
        c.implies(c.and(i.lockRecordsId.$eq(true), i.idKind.$eq("other")), a.$eq("foreign")),
      ),
    ),
    clause.always(
      "an application judged by its name is own exactly when the name is this config's",
      (i, a) =>
        c.implies(
          c.or(
            i.idKind.$eq("none"),
            c.and(i.lockRecordsId.$eq(false), i.onlyIdAmongApplications.$eq(true)),
          ),
          c.iff(a.$eq("own"), i.nameKind.$eq("own")),
        ),
    ),
    clause.always("without a recorded id, one of several ids is never own", (i, a) =>
      c.implies(
        c.and(
          i.lockRecordsId.$eq(false),
          i.onlyIdAmongApplications.$eq(false),
          i.idKind.$ne("none"),
        ),
        a.$eq("foreign"),
      ),
    ),
  ],
});

export const classifyTakenOverApplicationImplementation = c.implement(
  classifyTakenOverApplication,
  {
    cases: {
      check: c.model("check", (i) => {
        const byName = c.or(
          i.idKind.$eq("none"),
          c.and(i.lockRecordsId.$eq(false), i.onlyIdAmongApplications.$eq(true)),
        );
        return {
          result: c.cond(
            [
              [c.and(byName, i.nameKind.$eq("own")), "own"],
              [c.and(byName.$not(), i.lockRecordsId.$eq(true), i.idKind.$eq("own")), "own"],
            ],
            "foreign",
          ),
          effects: [],
        };
      }),
    },
    controls: {},
  },
);
