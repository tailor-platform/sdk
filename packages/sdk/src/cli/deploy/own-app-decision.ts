import * as c from "@toiroakr/chisel/full";

const Kind = c.enum(["none", "own", "other"]);

const Facts = c.object({
  lockRecordsId: c.boolean(),
  onlyIdAmongApplications: c.boolean(),
  idKind: Kind,
  nameKind: Kind,
});

const is = c.is<c.Infer<typeof Facts>>;

const classifyTakenOverApplication = c.behavior("classify-taken-over-application", {
  input: c.variants("kind", { check: Facts }),
  result: c.enum(["own", "foreign"]),
  ensures: (clause) => [
    clause.never(
      "with a recorded id, an application with that id is never foreign",
      is({ lockRecordsId: true, idKind: "own" }),
      "foreign",
    ),
    clause.never(
      "with a recorded id, an application with another id is never own",
      is({ lockRecordsId: true, idKind: "other" }),
      "own",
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
    clause.never(
      "without a recorded id, one of several ids is never own",
      is({ lockRecordsId: false, onlyIdAmongApplications: false, idKind: c.not("none") }),
      "own",
    ),
  ],
});

export const classifyTakenOverApplicationImplementation = c.implement(
  classifyTakenOverApplication,
  {
    cases: {
      check: c.model("check", () => ({
        result: c.cond(
          [
            [is({ lockRecordsId: true, idKind: "own" }), "own"],
            [is({ lockRecordsId: true, idKind: "other" }), "foreign"],
            [is({ idKind: "none", nameKind: "own" }), "own"],
            [is({ lockRecordsId: false, onlyIdAmongApplications: true, nameKind: "own" }), "own"],
          ],
          "foreign",
        ),
      })),
    },
  },
);
