import { describe, expect, test } from "vitest";
import { builtSdkDiagnostics } from "#/cli/shared/test-helpers/consumer-project";

const documentedReads = `
import { createResolver, db, t, type TailorPrincipal } from "@tailor-platform/sdk";

export const resolver = createResolver({
  name: "attributeIds",
  operation: "query",
  output: t.string(),
  body: (context) => {
    if (context.caller?.type === "machine_user") {
      const [organizationId, teamId] = context.caller.attributeList;
      return organizationId ?? teamId ?? "";
    }
    return "";
  },
});

export const member = db.table("Member", {
  organizationId: db.uuid({ optional: true }).hooks({
    create: ({ invoker }) =>
      invoker?.type === "machine_user" ? (invoker.attributeList[0] ?? null) : null,
  }),
});

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
export const isStringArray: Equals<TailorPrincipal["attributeList"], string[]> = true;
`;

const earlierGeneratedAugmentation = `
declare module "@tailor-platform/sdk" {
  interface AttributeList {
    __tuple?: [string, string];
  }
}

export {};
`;

// Each case compiles the SDK entry through the TypeScript API, which takes seconds under load.
describe(
  "TailorPrincipal attributeList through the public package entry",
  { timeout: 60_000 },
  () => {
    test.each<{ name: string; files: Record<string, string> }>([
      { name: "without a generated file", files: {} },
      {
        name: "with the AttributeList augmentation an earlier version generated",
        // A .ts file, so skipLibCheck does not hide a conflicting declaration.
        files: { "tailor-earlier.ts": earlierGeneratedAugmentation },
      },
    ])("types attributeList as string[] $name", ({ files }) => {
      expect(builtSdkDiagnostics({ ...files, "probe.ts": documentedReads })).toEqual([]);
    });
  },
);
