import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as c from "@toiroakr/chisel/full";
import * as path from "pathe";
import { expect, test } from "vitest";
import { assertResourcesFromOwnConfig } from "./define-app-guard";
import { classifyOwnConfigImplementation } from "./own-config-decision";
import type { WorkspaceTakeover } from "./confirm";
import type { DeploymentSource } from "./deployment-target";

const SHOP = "8d6f1e2a-4b3c-4d5e-9f60-7a8b9c0d1e2f";
const IDS = {
  first: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81",
  second: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82",
};
const NAMES = { first: "admin", second: "billing" };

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

test("the model answers as assertResourcesFromOwnConfig does", () => {
  const withLock = repo(true);
  const noLock = repo(false);
  const kinds = ["none", "own", "other"] as const;
  const slots = [{ present: false, idKind: "none", nameKind: "none" }] as Array<{
    present: boolean;
    idKind: (typeof kinds)[number];
    nameKind: (typeof kinds)[number];
  }>;
  for (const idKind of kinds)
    for (const nameKind of kinds) slots.push({ present: true, idKind, nameKind });
  const mismatches: string[] = [];
  for (const shared of [false, true])
    for (const lock of [true, false])
      for (const deletes of [false, true])
        for (const first of slots)
          for (const second of slots) {
            const { configPath } = lock ? withLock : noLock;
            const foreignId = (key: "first" | "second") => (shared ? IDS.first : IDS[key]);
            const idOf = (key: "first" | "second", slot: typeof first) =>
              slot.idKind === "none" ? undefined : slot.idKind === "own" ? SHOP : foreignId(key);
            const takeovers: WorkspaceTakeover[] = [];
            const effective: Record<string, boolean> = {};
            for (const [key, slot] of [
              ["first", first],
              ["second", second],
            ] as const) {
              effective[key] = slot.present && (slot.idKind !== "none" || slot.nameKind !== "none");
              if (!slot.present) continue;
              const id = idOf(key, slot);
              const name =
                slot.nameKind === "none"
                  ? undefined
                  : slot.nameKind === "own"
                    ? "shop"
                    : NAMES[key];
              takeovers.push({
                resourceType: "pipeline.service",
                resourceName: `r-${key}`,
                resourceLabel: "Resolver namespace",
                action: "delete",
                ...(name && { currentOwner: name }),
                ...(id && { currentAppId: id }),
              });
            }
            const source = {
              kind: "workspace",
              workspace: { path: configPath, definedBy: "defineApp" },
            } as DeploymentSource;
            let others: Array<{ id?: string; name?: string }> = [];
            let deleted: string[] = [];
            try {
              assertResourcesFromOwnConfig(source, {
                applications: [{ name: "shop" }],
                takeovers,
                applicationDeletes: deletes ? [{ name: "legacy" }] : [],
              });
            } catch (error) {
              const context = (
                error as {
                  context: { takenOverApplications: typeof others; deletedApplications: string[] };
                }
              ).context;
              others = context.takenOverApplications;
              deleted = context.deletedApplications;
            }
            const realVerdict = (key: "first" | "second", slot: typeof first) => {
              if (!effective[key]) return "absent";
              const id = idOf(key, slot);
              const name =
                slot.nameKind === "none"
                  ? undefined
                  : slot.nameKind === "own"
                    ? "shop"
                    : NAMES[key];
              const hit = others.some((o) =>
                id !== undefined
                  ? o.id?.toLowerCase() === id
                  : o.id === undefined && o.name === name,
              );
              return hit ? "foreign" : "own";
            };
            const model = c.performSync(classifyOwnConfigImplementation, {
              kind: "check",
              lockRecordsId: lock,
              deletesForeignApplication: deletes,
              sameId:
                first.present &&
                second.present &&
                idOf("first", first) !== undefined &&
                idOf("first", first) === idOf("second", second),
              first,
              second,
            }) as unknown as { result: { first: string; second: string; deletes: string } };
            const real = {
              first: realVerdict("first", first),
              second: realVerdict("second", second),
              deletes: deleted.length ? "foreign" : "none",
            };
            const { first: m1, second: m2, deletes: m3 } = model.result;
            if (JSON.stringify(real) !== JSON.stringify({ first: m1, second: m2, deletes: m3 }))
              mismatches.push(
                `lock=${lock} deletes=${deletes} first=${JSON.stringify(first)} second=${JSON.stringify(second)} real=${JSON.stringify(real)} model=${JSON.stringify(model.result)}`,
              );
          }
  withLock.dir[Symbol.dispose]();
  noLock.dir[Symbol.dispose]();
  expect(mismatches).toEqual([]);
});
