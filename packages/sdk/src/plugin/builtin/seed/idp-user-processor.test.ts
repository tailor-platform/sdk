import { aroundEach, describe, expect, test } from "vitest";
import {
  IDP_USER_CONCURRENCY,
  generateIdpListUsersScriptCode,
  generateIdpSeedScriptCode,
  generateIdpTruncateScriptCode,
  generateIdpUserSchemaFile,
  processIdpUsers,
} from "./idp-user-processor";
import type { GeneratorAuthInput } from "#/plugin/types";

type IdpUserRef = { id: string; name: string };

type ListUsersResult = { success: boolean; users: IdpUserRef[] };

type TruncateInput = { users?: IdpUserRef[]; offset?: number; total?: number };

type TruncateResult = {
  success: boolean;
  deleted: number;
  notFound: number;
  total: number;
  errors: string[];
};

type SeedResult = {
  success: boolean;
  processed: number;
  created: number;
  updated: number;
  skipped: number;
  errors: string[];
};

type SeedUser = { name: string; password?: string; initialPassword?: string };

type IdpUserPage = {
  users: Array<{ id: string; name: string }>;
  nextPageToken: string | null;
};

/**
 * Load the `main` function from a generated server-side script string. Uses a
 * data: URL, which the Node.js ESM loader supports, mirroring the deploy
 * integration tests.
 * @param code - Generated script source that exports `main`
 * @returns The exported `main` function
 */
async function loadGeneratedMain<Input, Result>(
  code: string,
): Promise<(input: Input) => Promise<Result>> {
  const url = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  const mod = (await import(/* @vite-ignore */ url)) as {
    main: (input: Input) => Promise<Result>;
  };
  return mod.main;
}

/**
 * Load the `main` function from a generated IdP seed script.
 * @param code - Generated script source that exports `main`
 * @returns The exported `main` function
 */
type SeedInput = { users: SeedUser[]; upsert?: boolean; offset?: number; total?: number };

async function loadSeedMain(code: string): Promise<(input: SeedInput) => Promise<SeedResult>> {
  const url = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
  const mod = (await import(/* @vite-ignore */ url)) as {
    main: (input: SeedInput) => Promise<SeedResult>;
  };
  return mod.main;
}

describe("processIdpUsers", () => {
  const authOf = (
    name: string,
    idp: string | undefined,
    userProfile?: GeneratorAuthInput["userProfile"],
  ): GeneratorAuthInput => ({
    name,
    ...(idp
      ? { idProvider: { name: idp, kind: "BuiltInIdP", namespace: idp, clientName: "default" } }
      : {}),
    ...(userProfile ? { userProfile } : {}),
  });
  const profile = (namespace: string, tableName = "User") => ({
    tableName,
    namespace,
    usernameField: "email",
  });

  test("returns nothing for an Auth service without a built-in IdP or a userProfile", () => {
    expect(
      processIdpUsers([
        authOf("no-idp", undefined, profile("main-db")),
        authOf("no-profile", "my-idp"),
      ]),
    ).toEqual([]);
  });

  test("names the users of the only IdP _User", () => {
    expect(processIdpUsers([authOf("main-auth", "my-idp", profile("main-db"))])).toEqual([
      {
        name: "_User",
        idpNamespace: "my-idp",
        userProfiles: [
          { usernameField: "email", userTableName: "User", userTableNamespace: "main-db" },
        ],
      },
    ]);
  });

  test("names the users of several IdPs after their IdP", () => {
    expect(
      processIdpUsers([
        authOf("shop-auth", "shop-idp", profile("shop-db")),
        authOf("crm-auth", "crm-idp", profile("crm-db")),
      ]),
    ).toMatchObject([
      { name: "shop-idp._User", idpNamespace: "shop-idp" },
      { name: "crm-idp._User", idpNamespace: "crm-idp" },
    ]);
  });

  test("returns an IdP that several Auth services use once, with each of their user tables", () => {
    expect(
      processIdpUsers([
        authOf("shop-auth", "corp-idp", profile("shop-db")),
        authOf("admin-auth", "corp-idp", profile("shop-db")),
        authOf("crm-auth", "corp-idp", profile("crm-db", "Staff")),
      ]),
    ).toMatchObject([
      {
        name: "_User",
        userProfiles: [
          { userTableName: "User", userTableNamespace: "shop-db" },
          { userTableName: "Staff", userTableNamespace: "crm-db" },
        ],
      },
    ]);
  });
});

describe("generateIdpUserSchemaFile", () => {
  test("emits a foreign key to the userProfile table", () => {
    const output = generateIdpUserSchemaFile({
      userProfile: { usernameField: "email", userTableName: "User" },
    });
    expect(output).toContain("foreignKeys: [");
    expect(output).toContain('table: "User"');
    expect(output).toContain('column: "email"');
  });

  test("omits the foreign key without a userProfile table", () => {
    const output = generateIdpUserSchemaFile({});
    expect(output).not.toContain("foreignKeys");
    expect(output).toContain('primaryKey: "name"');
    expect(output).toContain('"_user_name_unique_idx"');
  });

  test("names the index after the entity, so two IdPs do not share one", () => {
    expect(generateIdpUserSchemaFile({ entityName: "shop-idp._User" })).toContain(
      '"shop-idp._user_name_unique_idx"',
    );
  });
});

describe("generateIdpSeedScriptCode", () => {
  type UpdateUserCall = { id: string; password?: string };

  type IdpCalls = {
    created: SeedUser[];
    updated: UpdateUserCall[];
    lookups: string[];
    operations: string[];
  };

  const stubIdp = (existingByName: Record<string, { id: string }>): IdpCalls => {
    const calls: IdpCalls = { created: [], updated: [], lookups: [], operations: [] };
    (globalThis as { tailor?: unknown }).tailor = {
      idp: {
        Client: class {
          async createUser(input: SeedUser) {
            calls.operations.push(`create:${input.name}`);
            if (existingByName[input.name]) {
              throw new Error(`user already exists: ${input.name}`);
            }
            calls.created.push(input);
            return { id: `new-${input.name}` };
          }
          async userByName(name: string) {
            calls.operations.push(`lookup:${name}`);
            calls.lookups.push(name);
            const found = existingByName[name];
            if (!found) throw new Error(`not found: ${name}`);
            return found;
          }
          async updateUser(input: UpdateUserCall) {
            calls.operations.push(`update:${input.id}`);
            calls.updated.push(input);
            return { id: input.id };
          }
        },
      },
    };
    return calls;
  };

  aroundEach(async (runTest) => {
    await runTest();
    delete (globalThis as { tailor?: unknown }).tailor;
  });

  test("creates users and reports failure on duplicates when upsert is disabled", async () => {
    const calls = stubIdp({ existing: { id: "existing-id" } });
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    const result = await main({
      users: [
        { name: "fresh", password: "p1" },
        { name: "existing", password: "p2" },
      ],
    });

    expect(calls.created).toEqual([{ name: "fresh", password: "p1" }]);
    expect(calls.updated).toEqual([]);
    expect(result).toMatchObject({
      success: false,
      processed: 1,
      created: 1,
      updated: 0,
    });
    expect(result.errors).toHaveLength(1);
  });

  test("uses initialPassword only when creating a user, never to update an existing one", async () => {
    const calls = stubIdp({ existing: { id: "existing-id" } });
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    await main({
      upsert: true,
      users: [
        { name: "fresh", initialPassword: "env" },
        { name: "existing", initialPassword: "env" },
      ],
    });

    expect(calls.created).toEqual([{ name: "fresh", password: "env" }]);
    expect(calls.updated).toEqual([]);
  });

  test("keeps a password written in the row over initialPassword", async () => {
    const calls = stubIdp({});
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    await main({ users: [{ name: "fresh", password: "own", initialPassword: "env" }] });

    expect(calls.created).toEqual([{ name: "fresh", password: "own" }]);
  });

  test("reports row numbers relative to the chunk offset", async () => {
    stubIdp({ existing: { id: "existing-id" } });
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    const result = await main({
      users: [
        { name: "fresh", password: "p1" },
        { name: "existing", password: "p2" },
      ],
      offset: 25,
      total: 51,
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain("Row 27 (existing)");
  });

  test("defaults to one-based row numbers when no offset is provided", async () => {
    stubIdp({ existing: { id: "existing-id" } });
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    const result = await main({
      users: [
        { name: "fresh", password: "p1" },
        { name: "existing", password: "p2" },
      ],
    });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain("Row 2 (existing)");
  });

  test("looks users up before creating or updating them when upsert is enabled", async () => {
    const calls = stubIdp({ existing: { id: "existing-id" } });
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    const result = await main({
      users: [
        { name: "fresh", password: "p1" },
        { name: "existing", password: "p2" },
      ],
      upsert: true,
    });

    expect(calls.created).toEqual([{ name: "fresh", password: "p1" }]);
    expect(calls.updated).toEqual([{ id: "existing-id", password: "p2" }]);
    expect(calls.operations.indexOf("lookup:fresh")).toBeLessThan(
      calls.operations.indexOf("create:fresh"),
    );
    expect(calls.operations.indexOf("lookup:existing")).toBeLessThan(
      calls.operations.indexOf("update:existing-id"),
    );
    expect(result).toMatchObject({
      success: true,
      processed: 2,
      created: 1,
      updated: 1,
      errors: [],
    });
  });

  test("skips an existing user whose seed row has no attributes beyond name", async () => {
    const calls = stubIdp({ existing: { id: "existing-id" } });
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

    const result = await main({
      users: [{ name: "existing" }],
      upsert: true,
    });

    expect(calls.updated).toEqual([]);
    expect(calls.operations).toEqual(["lookup:existing"]);
    expect(result).toMatchObject({
      success: true,
      processed: 1,
      created: 0,
      updated: 0,
      skipped: 1,
      errors: [],
    });
  });

  test("reports a create-after-lookup race instead of overwriting the user", async () => {
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));
    const updated: UpdateUserCall[] = [];
    let createAttempted = false;
    (globalThis as { tailor?: unknown }).tailor = {
      idp: {
        Client: class {
          async createUser() {
            createAttempted = true;
            throw new Error("already exists");
          }
          async userByName() {
            if (!createAttempted) throw new Error("not found");
            return { id: "racing-user" };
          }
          async updateUser(input: UpdateUserCall) {
            updated.push(input);
          }
        },
      },
    };

    const result = await main({ users: [{ name: "ghost" }], upsert: true });

    expect(result.success).toBe(false);
    expect(result.processed).toBe(0);
    expect(result.created).toBe(0);
    expect(result.updated).toBe(0);
    expect(result.errors[0]).toContain("create failed (already exists)");
    expect(result.errors[0]).toContain("lookup failed (not found)");
    expect(updated).toEqual([]);
  });

  describe("concurrent processing", () => {
    const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    test("sends no row of a chunk to the IdP when a name repeats within it", async () => {
      const calls = stubIdp({});
      const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

      const result = await main({
        users: [{ name: "a" }, { name: "b" }, { name: "a" }],
        offset: 10,
        total: 13,
      });

      expect(calls.operations).toEqual([]);
      expect(result).toMatchObject({ success: false, processed: 0, created: 0 });
      expect(result.errors).toEqual(["Row 13 (a): duplicate of row 11"]);
    });

    test("does not look up or update any user when a name repeats and upsert is enabled", async () => {
      const calls = stubIdp({ a: { id: "a-id" } });
      const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

      const result = await main({
        users: [
          { name: "a", password: "p1" },
          { name: "a", password: "p2" },
        ],
        upsert: true,
      });

      expect(calls.operations).toEqual([]);
      expect(result.errors).toEqual(["Row 2 (a): duplicate of row 1"]);
    });

    test("reports a missing name on every row instead of calling it a duplicate", async () => {
      type CreateUserCall = { name?: string };
      (globalThis as { tailor?: unknown }).tailor = {
        idp: {
          Client: class {
            async createUser(input: CreateUserCall) {
              if (typeof input.name !== "string") throw new Error("name required");
              return { id: input.name };
            }
          },
        },
      };
      const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

      const result = await main({ users: [{ password: "p1" }, { password: "p2" }] as SeedUser[] });

      expect(result.errors).toEqual([
        "Row 1 (undefined): name required",
        "Row 2 (undefined): name required",
      ]);
    });

    test("runs up to the concurrency limit of createUser calls at once", async () => {
      let inFlight = 0;
      let maxInFlight = 0;
      (globalThis as { tailor?: unknown }).tailor = {
        idp: {
          Client: class {
            async createUser() {
              inFlight++;
              maxInFlight = Math.max(maxInFlight, inFlight);
              await settle(5);
              inFlight--;
              return { id: "id" };
            }
          },
        },
      };
      const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

      const result = await main({
        users: Array.from({ length: IDP_USER_CONCURRENCY * 3 }, (_, i) => ({ name: `u${i}` })),
      });

      expect(maxInFlight).toBe(IDP_USER_CONCURRENCY);
      expect(result).toMatchObject({ success: true, created: IDP_USER_CONCURRENCY * 3 });
    });

    test("reports errors in input order even when later rows finish first", async () => {
      (globalThis as { tailor?: unknown }).tailor = {
        idp: {
          Client: class {
            async createUser(input: SeedUser) {
              const row = Number(input.name.slice(1));
              await settle((5 - row) * 5);
              if (row === 1 || row === 4) throw new Error(`rejected ${input.name}`);
              return { id: input.name };
            }
          },
        },
      };
      const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));

      const result = await main({
        users: [0, 1, 2, 3, 4].map((i) => ({ name: `u${i}` })),
        offset: 20,
      });

      expect(result.errors).toEqual(["Row 22 (u1): rejected u1", "Row 25 (u4): rejected u4"]);
      expect(result).toMatchObject({ processed: 3, created: 3 });
    });
  });

  test("preserves the lookup failure reason alongside the create error", async () => {
    const main = await loadSeedMain(generateIdpSeedScriptCode("test-ns"));
    (globalThis as { tailor?: unknown }).tailor = {
      idp: {
        Client: class {
          async createUser() {
            throw new Error("duplicate name");
          }
          async userByName() {
            throw new Error("permission denied");
          }
          async updateUser() {
            throw new Error("should not be called");
          }
        },
      },
    };

    const result = await main({ users: [{ name: "ghost" }], upsert: true });

    expect(result.success).toBe(false);
    expect(result.errors[0]).toContain("create failed (duplicate name)");
    expect(result.errors[0]).toContain("lookup failed (permission denied)");
  });
});

/**
 * Install a fake `tailor.idp.Client` whose `users()` returns two pages (ids 1-2,
 * then 3-4) and whose `deleteUser()` records the ids it receives.
 * @returns The recorded `users()` requests and deleted ids
 */
function installPagedClient(): {
  requests: Array<{ after?: string } | undefined>;
  deleted: string[];
} {
  const requests: Array<{ after?: string } | undefined> = [];
  const deleted: string[] = [];
  const firstPage: IdpUserPage = {
    users: [
      { id: "1", name: "u1" },
      { id: "2", name: "u2" },
    ],
    nextPageToken: "page2",
  };
  const secondPage: IdpUserPage = {
    users: [
      { id: "3", name: "u3" },
      { id: "4", name: "u4" },
    ],
    nextPageToken: null,
  };
  type UsersOptions = { after?: string };
  (globalThis as { tailor?: unknown }).tailor = {
    idp: {
      Client: class {
        async users(options?: UsersOptions): Promise<IdpUserPage> {
          requests.push(options);
          return options?.after === "page2" ? secondPage : firstPage;
        }
        async deleteUser(id: string): Promise<boolean> {
          deleted.push(id);
          return true;
        }
      },
    },
  };
  return { requests, deleted };
}

describe("generateIdpListUsersScriptCode", () => {
  aroundEach(async (runTest) => {
    await runTest();
    delete (globalThis as { tailor?: unknown }).tailor;
  });

  test("lists every user across all pages, following the response page token", async () => {
    const { requests } = installPagedClient();

    const main = await loadGeneratedMain<undefined, ListUsersResult>(
      generateIdpListUsersScriptCode("test-ns"),
    );
    const result = await main(undefined);

    expect(result).toEqual({
      success: true,
      users: [
        { id: "1", name: "u1" },
        { id: "2", name: "u2" },
        { id: "3", name: "u3" },
        { id: "4", name: "u4" },
      ],
    });
    // The loop must request page 2 via `after`; the original bug stopped after
    // page 1 because it read a non-existent `nextToken` response field.
    expect(requests).toEqual([undefined, { after: "page2" }]);
  });

  test("uses the runtime pagination contract keys, not the legacy nextToken", () => {
    const code = generateIdpListUsersScriptCode("my-idp");
    expect(code).toContain("{ after }");
    expect(code).toContain("response.nextPageToken");
    expect(code).not.toContain("nextToken");
  });
});

describe("generateIdpTruncateScriptCode", () => {
  aroundEach(async (runTest) => {
    await runTest();
    delete (globalThis as { tailor?: unknown }).tailor;
  });

  function installDeleteClient(deleteUser: (id: string) => Promise<boolean>): string[] {
    const deleted: string[] = [];
    (globalThis as { tailor?: unknown }).tailor = {
      idp: {
        Client: class {
          async deleteUser(id: string): Promise<boolean> {
            deleted.push(id);
            return deleteUser(id);
          }
        },
      },
    };
    return deleted;
  }

  test("deletes only the users passed in the chunk and never lists", async () => {
    const deleted = installDeleteClient(async () => true);

    const main = await loadGeneratedMain<TruncateInput, TruncateResult>(
      generateIdpTruncateScriptCode("test-ns"),
    );
    const result = await main({
      users: [
        { id: "3", name: "u3" },
        { id: "4", name: "u4" },
      ],
      offset: 2,
      total: 4,
    });

    expect(deleted).toEqual(["3", "4"]);
    expect(result).toEqual({ success: true, deleted: 2, notFound: 0, total: 2, errors: [] });
  });

  test("lists and deletes every user itself when called without a chunk", async () => {
    const { requests, deleted } = installPagedClient();

    const main = await loadGeneratedMain<Record<string, never>, TruncateResult>(
      generateIdpTruncateScriptCode("test-ns"),
    );
    // Seed plugins released before the listing script send an empty input.
    const result = await main({});

    expect(requests).toEqual([undefined, { after: "page2" }]);
    expect(deleted).toEqual(["1", "2", "3", "4"]);
    expect(result).toEqual({ success: true, deleted: 4, notFound: 0, total: 4, errors: [] });
  });

  test("treats a listed user that is gone by delete time as already deleted", async () => {
    installDeleteClient(async (id) => {
      if (id === "ghost") {
        throw new Error(
          "deleteUser failed: code: 'Some requested entity was not found', message: \"user not found: ghost\"",
        );
      }
      return true;
    });

    const main = await loadGeneratedMain<TruncateInput, TruncateResult>(
      generateIdpTruncateScriptCode("test-ns"),
    );
    const result = await main({
      users: [
        { id: "1", name: "u1" },
        { id: "ghost", name: "ghost@example.com" },
      ],
    });

    expect(result).toEqual({ success: true, deleted: 1, notFound: 1, total: 2, errors: [] });
  });

  test("runs up to the concurrency limit of deleteUser calls at once", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    installDeleteClient(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return true;
    });
    const main = await loadGeneratedMain<TruncateInput, TruncateResult>(
      generateIdpTruncateScriptCode("test-ns"),
    );

    const users = Array.from({ length: IDP_USER_CONCURRENCY * 3 }, (_, i) => ({
      id: `${i}`,
      name: `u${i}`,
    }));
    const result = await main({ users });

    expect(maxInFlight).toBe(IDP_USER_CONCURRENCY);
    expect(result).toMatchObject({ success: true, deleted: users.length });
  });

  test("reports delete failures in input order even when later users finish first", async () => {
    installDeleteClient(async (id) => {
      await new Promise((resolve) => setTimeout(resolve, (5 - Number(id)) * 5));
      if (id === "1" || id === "4") throw new Error(`rejected ${id}`);
      return true;
    });
    const main = await loadGeneratedMain<TruncateInput, TruncateResult>(
      generateIdpTruncateScriptCode("test-ns"),
    );

    const result = await main({
      users: [0, 1, 2, 3, 4].map((i) => ({ id: `${i}`, name: `u${i}` })),
    });

    expect(result.errors).toEqual(["User 1 (u1): rejected 1", "User 4 (u4): rejected 4"]);
    expect(result).toMatchObject({ deleted: 3, total: 5 });
  });

  test("reports other delete failures with the user id and name", async () => {
    installDeleteClient(async (id) => {
      if (id === "2") {
        throw new Error("deleteUser failed: permission denied");
      }
      if (id === "3") {
        // Same gRPC code text as a missing user, but the user was not deleted.
        throw new Error(
          "deleteUser failed: code: 'Some requested entity was not found', message: \"namespace not found: test-ns\"",
        );
      }
      return true;
    });

    const main = await loadGeneratedMain<TruncateInput, TruncateResult>(
      generateIdpTruncateScriptCode("test-ns"),
    );
    const result = await main({
      users: [
        { id: "1", name: "u1" },
        { id: "2", name: "u2" },
        { id: "3", name: "u3" },
      ],
    });

    expect(result).toMatchObject({ success: false, deleted: 1, notFound: 0, total: 3 });
    expect(result.errors).toEqual([
      "User 2 (u2): deleteUser failed: permission denied",
      "User 3 (u3): deleteUser failed: code: 'Some requested entity was not found', message: \"namespace not found: test-ns\"",
    ]);
  });
});

describe("generateIdpUserSchemaFile password source", () => {
  test("hook fills the password from the environment", () => {
    const output = generateIdpUserSchemaFile({});
    expect(output).toContain(
      'import { defineSchema, fillIdpUserPassword } from "@tailor-platform/sdk-plugin-seed/schema"',
    );
    expect(output).toContain("fillIdpUserPassword(data)");
  });
});
