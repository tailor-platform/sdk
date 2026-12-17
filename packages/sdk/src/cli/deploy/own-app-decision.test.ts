import * as c from "@toiroakr/chisel/full";
import "@toiroakr/chisel/vitest";
import { expect, test } from "vitest";
import { classifyTakenOverApplicationImplementation } from "./own-app-decision";
import { classifyOwnConfigImplementation } from "./own-config-decision";

test("the per-application model is verified", () => {
  expect(classifyTakenOverApplicationImplementation).toBeVerified();
});

test("the per-application model agrees with the two-slot model", () => {
  const absent = { present: false, idKind: "none", nameKind: "none" } as const;
  const report = c.compareWith(classifyTakenOverApplicationImplementation, {
    where: (input) => input.idKind !== "none" || input.nameKind !== "none",
    project: (result): string => result,
    reference: (input) =>
      c.performSync(classifyOwnConfigImplementation, {
        kind: "check",
        lockRecordsId: input.lockRecordsId,
        deletesForeignApplication: false,
        sameId: false,
        first: { present: true, idKind: input.idKind, nameKind: input.nameKind },
        second: input.onlyIdAmongApplications
          ? absent
          : { present: true, idKind: "other", nameKind: "other" },
      }).result.first,
  });
  expect(report.compared).toBeGreaterThan(0);
  expect(report.mismatches).toStrictEqual([]);
});
