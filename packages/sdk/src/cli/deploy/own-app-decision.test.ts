import * as c from "@toiroakr/chisel/full";
import { expect, test } from "vitest";
import {
  classifyTakenOverApplicationImplementation,
  classifyTakenOverApplication,
} from "./own-app-decision";
import { classifyOwnConfigImplementation } from "./own-config-decision";

test("verify the per-application model", () => {
  expect(c.verify(classifyTakenOverApplicationImplementation).status).toBe("verified");
  void classifyTakenOverApplication;
});

test("the per-application model agrees with the two-slot model", () => {
  const kinds = ["none", "own", "other"] as const;
  const slots: Array<{
    present: boolean;
    idKind: (typeof kinds)[number];
    nameKind: (typeof kinds)[number];
  }> = [{ present: false, idKind: "none", nameKind: "none" }];
  for (const idKind of kinds)
    for (const nameKind of kinds) slots.push({ present: true, idKind, nameKind });
  const isApp = (s: (typeof slots)[number]) =>
    s.present && (s.idKind !== "none" || s.nameKind !== "none");
  const per = (lock: boolean, only: boolean, s: (typeof slots)[number]) =>
    (
      c.performSync(classifyTakenOverApplicationImplementation, {
        kind: "check",
        lockRecordsId: lock,
        onlyIdAmongApplications: only,
        idKind: s.idKind,
        nameKind: s.nameKind,
      }) as unknown as { result: string }
    ).result;
  const mismatches: string[] = [];
  for (const lock of [true, false])
    for (const first of slots)
      for (const second of slots) {
        const sameId =
          first.idKind === second.idKind &&
          first.idKind !== "none" &&
          isApp(first) &&
          isApp(second) &&
          first.idKind === "own";
        const two = (
          c.performSync(classifyOwnConfigImplementation, {
            kind: "check",
            lockRecordsId: lock,
            deletesForeignApplication: false,
            sameId,
            first,
            second,
          }) as unknown as { result: { first: string; second: string } }
        ).result;
        const merged = sameId;
        const idApps =
          [first, second].filter((s) => isApp(s) && s.idKind !== "none").length - (merged ? 1 : 0);
        const only = idApps === 1;
        const expectFirst = isApp(first) ? per(lock, only, first) : "absent";
        const expectSecond = !isApp(second)
          ? "absent"
          : merged
            ? expectFirst
            : per(lock, only, second);
        if (two.first !== expectFirst || two.second !== expectSecond)
          mismatches.push(JSON.stringify({ lock, first, second, two, expectFirst, expectSecond }));
      }
  expect(mismatches).toEqual([]);
});
