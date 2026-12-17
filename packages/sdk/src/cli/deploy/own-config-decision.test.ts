import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as c from "@toiroakr/chisel/full";
import "@toiroakr/chisel/vitest";
import * as path from "pathe";
import { expect, test } from "vitest";
import { assertResourcesFromOwnConfig } from "./define-app-guard";
import { classifyOwnConfigImplementation } from "./own-config-decision";
import type { WorkspaceTakeover } from "./confirm";
import type { DeploymentSource } from "./deployment-target";

const SHOP = "8d6f1e2a-4b3c-4d5e-9f60-7a8b9c0d1e2f";
const OTHER = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81";
const OTHER_TOO = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82";

type Slot = {
  present: boolean;
  idKind: "none" | "own" | "other";
  nameKind: "none" | "own" | "other";
};
type Plan = {
  lockRecordsId: boolean;
  deletesForeignApplication: boolean;
  sameId: boolean;
  first: Slot;
  second: Slot;
};

const repo = (lock: boolean) => {
  const dir = tempDir("own-config-");
  fs.mkdirSync(path.join(dir.dir, ".git"));
  if (lock) {
    fs.mkdirSync(path.join(dir.dir, ".github"));
    fs.writeFileSync(
      path.join(dir.dir, ".github", "tailor.lock"),
      JSON.stringify({ version: 2, targets: [], appIds: { "tailor.config.ts": SHOP } }),
    );
  }
  return { dir, configPath: path.join(dir.dir, "tailor.config.ts") };
};

const consistent = ({ first, second, sameId }: Plan) => {
  const tidy = (s: Slot) => s.present || (s.idKind === "none" && s.nameKind === "none");
  const both = first.present && second.present && first.idKind === second.idKind;
  if (both && first.idKind === "other") return tidy(first) && tidy(second);
  return tidy(first) && tidy(second) && sameId === (both && first.idKind === "own");
};

test("the ownership of a config's resources is verified", () => {
  expect(classifyOwnConfigImplementation).toBeVerified();
});

test("the model answers as assertResourcesFromOwnConfig does", () => {
  const withLock = repo(true);
  const noLock = repo(false);
  const report = c.compareWith(classifyOwnConfigImplementation, {
    where: (check) => consistent(check),
    project: (result) => result,
    reference: (check) => {
      const idOf = (key: "first" | "second", slot: Slot) =>
        slot.idKind === "none"
          ? undefined
          : slot.idKind === "own"
            ? SHOP
            : check.sameId || key === "first"
              ? OTHER
              : OTHER_TOO;
      const nameOf = (key: "first" | "second", slot: Slot) =>
        slot.nameKind === "none" ? undefined : slot.nameKind === "own" ? "shop" : `other-${key}`;
      const takeovers = (["first", "second"] as const).flatMap((key): WorkspaceTakeover[] => {
        const slot = check[key];
        if (!slot.present) return [];
        const currentOwner = nameOf(key, slot);
        const currentAppId = idOf(key, slot);
        return [
          {
            resourceType: "pipeline.service" as const,
            resourceName: `r-${key}`,
            resourceLabel: "Resolver namespace",
            action: "delete" as const,
            ...(currentOwner && { currentOwner }),
            ...(currentAppId && { currentAppId }),
          },
        ];
      });
      let others: Array<{ id?: string; name?: string }> = [];
      let deleted: string[] = [];
      try {
        assertResourcesFromOwnConfig(
          {
            kind: "workspace",
            workspace: {
              path: (check.lockRecordsId ? withLock : noLock).configPath,
              definedBy: "defineApp",
            },
          } as DeploymentSource,
          {
            applications: [{ name: "shop" }],
            takeovers,
            applicationDeletes: check.deletesForeignApplication ? [{ name: "legacy" }] : [],
          },
        );
      } catch (error) {
        const context = (
          error as {
            context: { takenOverApplications: typeof others; deletedApplications: string[] };
          }
        ).context;
        others = context.takenOverApplications;
        deleted = context.deletedApplications;
      }
      const verdict = (key: "first" | "second") => {
        const slot = check[key];
        if (!slot.present || (slot.idKind === "none" && slot.nameKind === "none")) return "absent";
        const id = idOf(key, slot);
        const name = nameOf(key, slot);
        return others.some((o) =>
          id !== undefined ? o.id?.toLowerCase() === id : o.id === undefined && o.name === name,
        )
          ? "foreign"
          : "own";
      };
      return {
        first: verdict("first"),
        second: verdict("second"),
        deletes: deleted.length ? "foreign" : "none",
      };
    },
  });
  withLock.dir[Symbol.dispose]();
  noLock.dir[Symbol.dispose]();
  expect(report.compared).toBeGreaterThan(0);
  expect(report.mismatches).toStrictEqual([]);
});
