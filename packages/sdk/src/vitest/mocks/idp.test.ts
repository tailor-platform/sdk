/**
 * Tests for the users `mockIdp({ onUnhandled: "memory" })` keeps.
 */
import { aroundEach, describe, expect, test, vi } from "vitest";
import { injectMocks, mockIdp } from "#/vitest/mock";
import type { IdpClientInstance, ListUsersOptions } from "#/runtime/idp";

const clientOf = (namespace: string) => new globalThis.tailor.idp.Client({ namespace });

describe('mockIdp({ onUnhandled: "memory" })', () => {
  aroundEach(async (runTest) => {
    using _mocks = injectMocks(globalThis);
    await runTest();
  });

  test("finds a created user by ID, by name, and in the list of its namespace", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const client = clientOf("people");
    const before = Date.now();

    const alice = await client.createUser({ name: "alice", password: "secret-1" });
    const bob = await client.createUser({ name: "bob", disabled: true });

    expect(alice).toEqual({
      id: expect.any(String),
      name: "alice",
      disabled: false,
      createdAt: expect.any(String),
      mfaEnrolled: false,
      mfaFactorIds: [],
      passwordUpdatedAt: alice.createdAt,
    });
    expect(Date.parse(alice.createdAt!)).toBeGreaterThanOrEqual(before);
    expect(bob).toMatchObject({ disabled: true, passwordUpdatedAt: null });
    await expect(clientOf("people").user(alice.id)).resolves.toEqual(alice);
    await expect(client.userByName("bob")).resolves.toEqual(bob);
    // The order of the IDs, which is not the order of creation.
    const list = { users: [bob, alice], nextPageToken: null, totalCount: 2 };
    await expect(client.users()).resolves.toEqual(list);
    await expect(clientOf("partners").users()).resolves.toMatchObject({ totalCount: 0 });
    const { disabled, createdAt, passwordUpdatedAt } = alice;
    const stored = { name: "alice", password: "secret-1", disabled, createdAt, passwordUpdatedAt };
    expect(idp.stored("people").get(alice.id)).toEqual(stored);
  });

  test.each<[keyof IdpClientInstance, (client: IdpClientInstance) => Promise<unknown>]>([
    ["user", (client) => client.user("nobody")],
    ["userByName", (client) => client.userByName("ALICE")],
    ["updateUser", (client) => client.updateUser({ id: "nobody", disabled: true })],
    ["deleteUser", (client) => client.deleteUser("nobody")],
    [
      "sendPasswordResetEmail",
      (client) =>
        client.sendPasswordResetEmail({ userId: "nobody", redirectUri: "https://example.com" }),
    ],
    ["unenrollMfa", (client) => client.unenrollMfa({ userId: "nobody", mfaFactorId: "f-1" })],
  ])("%s answers permission denied for an unknown user", async (method, call) => {
    using idp = mockIdp({ onUnhandled: "memory" });
    idp.stored("people").set("u-1", { name: "alice" });
    await expect(call(clientOf("people"))).rejects.toThrow(
      `${method} failed: code: 'The caller does not have permission to execute the specified operation', message: "permission denied"`,
    );
  });

  test("refuses a name that exists, and tells capitals apart", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const users = idp.stored("people");
    users.set("u-1", { name: "alice" }).set("u-2", { name: "bob" });
    const client = clientOf("people");

    for (const call of [
      client.createUser({ name: "alice" }),
      client.updateUser({ id: "u-2", name: "alice" }),
    ]) {
      await expect(call).rejects.toThrow("user with the provided email already exists");
    }

    await client.createUser({ name: "ALICE" });
    await client.updateUser({ id: "u-2", name: "bob" });
    await client.updateUser({ id: "u-2", name: "BOB" });
    expect([...users.values()].map((user) => user.name)).toEqual(["alice", "BOB", "ALICE"]);
  });

  test("updateUser changes what it is given and leaves the rest", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const createdAt = "2026-01-01T00:00:00.000Z";
    const seed = { name: "alice", password: "secret-1", createdAt };
    const users = idp.stored("people").set("u-1", seed);
    const client = clientOf("people");
    const alice = await client.user("u-1");
    expect(alice).toMatchObject({ disabled: false, createdAt, passwordUpdatedAt: createdAt });
    expect(users.get("u-1")).toEqual({ ...seed, disabled: false });
    users.set("u-2", { name: "bob" });
    await expect(client.user("u-2")).resolves.toMatchObject({ passwordUpdatedAt: null });

    await client.updateUser({ id: "u-1", disabled: true });
    const renamed = await client.updateUser({ id: "u-1", name: "alice.new" });
    expect(renamed).toEqual({ ...alice, name: "alice.new", disabled: true });

    const changed = await client.updateUser({ id: "u-1", password: "secret-2", disabled: false });
    expect(changed).toMatchObject({ name: "alice.new", disabled: false, createdAt });
    expect(changed.passwordUpdatedAt! > createdAt).toBe(true);
    expect(users.get("u-1")?.password).toBe("secret-2");

    const cleared = await client.updateUser({ id: "u-1", clearPassword: true });
    expect(cleared).toEqual({ ...changed, passwordUpdatedAt: null });
    expect(users.get("u-1")?.password).toBeUndefined();
    expect(seed).toEqual({ name: "alice", password: "secret-1", createdAt });
  });

  test("takes a password of null as none given", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const users = idp.stored("people").set("u-1", { name: "alice", password: "secret-1" });
    const client = clientOf("people");
    const alice = await client.user("u-1");
    const password = null as unknown as string;

    const bob = await client.createUser({ name: "bob", password });
    const disabled = await client.updateUser({ id: "u-1", password, disabled: true });

    expect(bob.passwordUpdatedAt).toBeNull();
    expect(disabled).toEqual({ ...alice, disabled: true });
    expect(users.get("u-1")?.password).toBe("secret-1");
  });

  test("a new password has a later time than the one it replaces", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    idp.stored("people").set("u-1", { name: "alice", password: "secret-0" });
    const times = [(await clientOf("people").user("u-1")).passwordUpdatedAt!];
    for (let i = 1; i < 20; i++) {
      const input = { id: "u-1", password: `secret-${i}` };
      times.push((await clientOf("people").updateUser(input)).passwordUpdatedAt!);
    }
    expect([...new Set(times)].toSorted()).toEqual(times);
  });

  test("createUser passes over the IDs of the kept users", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const users = idp.stored("people");
    users.set("user-999999", { name: "alice" }).set("user-999998", { name: "bob" });

    const carol = await clientOf("people").createUser({ name: "carol" });
    const dave = await clientOf("partners").createUser({ name: "dave" });

    expect([...users.values()].map((user) => user.name)).toEqual(["alice", "bob", "carol"]);
    expect(dave.id < carol.id).toBe(true);
  });

  test("deleteUser frees the name", async () => {
    using _idp = mockIdp({ onUnhandled: "memory" });
    const client = clientOf("people");
    const { id } = await client.createUser({ name: "alice" });

    await expect(client.deleteUser(id)).resolves.toBe(true);
    await expect(client.user(id)).rejects.toThrow("permission denied");
    expect((await client.createUser({ name: "alice" })).id).not.toBe(id);
  });

  test("sendPasswordResetEmail and unenrollMfa answer for a known user", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    idp.stored("people").set("u-1", { name: "alice", mfaFactorIds: ["f-1", "f-2"] });
    const client = clientOf("people");
    const input = { userId: "u-1", redirectUri: "https://example.com" };

    await expect(client.sendPasswordResetEmail(input)).resolves.toBe(true);
    await expect(client.unenrollMfa({ userId: "u-1", mfaFactorId: "f-1" })).resolves.toBe(true);
    const mfa = { mfaEnrolled: true, mfaFactorIds: ["f-2"] };
    await expect(client.user("u-1")).resolves.toMatchObject({ name: "alice", ...mfa });
  });

  test("unenrollMfa fails for a factor the user does not have", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    idp.stored("people").set("u-1", { name: "alice", mfaFactorIds: ["f-1"] });
    const client = clientOf("people");

    await expect(client.unenrollMfa({ userId: "u-1", mfaFactorId: "f-2" })).rejects.toThrow(
      `unenrollMfa failed: code: 'Some requested entity was not found', message: "user or factor not found"`,
    );
    await expect(client.user("u-1")).resolves.toMatchObject({ mfaFactorIds: ["f-1"] });
  });

  test("updateUser refuses password together with clearPassword", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const users = idp.stored("people").set("u-1", { name: "alice", password: "secret-1" });
    const client = clientOf("people");
    const password = "secret-2";

    await expect(client.updateUser({ id: "u-1", password, clearPassword: true })).rejects.toThrow(
      "updateUser: cannot set password and clearPassword at the same time",
    );
    expect(users.get("u-1")?.password).toBe("secret-1");
    await client.updateUser({ id: "u-1", password, clearPassword: false });
    expect(users.get("u-1")?.password).toBe(password);
  });

  test("changing a returned user leaves the kept one alone", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    idp.stored("people").set("u-1", { name: "alice", mfaFactorIds: ["f-1"] });
    const client = clientOf("people");

    (await client.user("u-1")).mfaFactorIds.pop();

    await expect(client.user("u-1")).resolves.toMatchObject({ mfaFactorIds: ["f-1"] });
  });

  describe("users()", () => {
    function mockUsers(count: number) {
      const idp = mockIdp({ onUnhandled: "memory" });
      const users = idp.stored("people");
      for (let n = count; n > 0; n--) users.set(`id-${n}`, { name: `user ${n}` });
      return idp;
    }

    async function namesByPage(options: ListUsersOptions) {
      const pages: string[][] = [];
      let after: string | null = null;
      do {
        const page = await clientOf("people").users({ ...options, ...(after && { after }) });
        pages.push(page.users.map((user) => user.name));
        after = page.nextPageToken;
      } while (after !== null);
      return pages;
    }

    test("a nextPageToken loop sees every user once, in the order of the IDs", async () => {
      using _idp = mockUsers(5);
      const pages = [["user 1", "user 2"], ["user 3", "user 4"], ["user 5"]];
      await expect(namesByPage({ first: 2 })).resolves.toEqual(pages);
      // As on the Platform, a full last page has a token, and an empty page follows it.
      await expect(namesByPage({ first: 5 })).resolves.toEqual([pages.flat(), []]);
    });

    test("a nextPageToken loop over a query follows the query and ends without an empty page", async () => {
      using _idp = mockUsers(5);
      const query = { names: ["user 4", "user 1", "user 3"] };
      const pages = [["user 4"], ["user 1"], ["user 3"]];
      await expect(namesByPage({ first: 1, query })).resolves.toEqual(pages);
      await expect(namesByPage({ first: 3, query })).resolves.toEqual([pages.flat()]);
    });

    test("goes on after a deleted user", async () => {
      using idp = mockUsers(3);
      const client = clientOf("people");
      const after = (await client.users({ first: 2 })).nextPageToken!;
      idp.stored("people").delete("id-2");
      const list = await client.users({ after });
      expect(list.users.map((user) => user.name)).toEqual(["user 3"]);
    });

    test("does not go on after a deleted user in a query", async () => {
      using idp = mockUsers(3);
      const client = clientOf("people");
      const query = { names: ["user 2", "user 3"] };
      const after = (await client.users({ first: 1, query })).nextPageToken!;
      idp.stored("people").delete("id-2");
      await expect(client.users({ after, query })).resolves.toMatchObject({ users: [] });
    });

    test.each(["id-2", "nobody", "user-999999"])(
      "refuses %j as the page token of a query",
      async (after) => {
        using _idp = mockUsers(3);
        const query = { ids: ["id-2", "id-1"] };
        await expect(clientOf("people").users({ after, query })).rejects.toThrow(
          `users failed: code: 'Client specified an invalid argument', message: "invalid page token: invalid token format"`,
        );
      },
    );

    test("a query takes at most 100 IDs and names together, repeated ones included", async () => {
      using _idp = mockUsers(3);
      const client = clientOf("people");
      const ids = Array.from({ length: 60 }, () => "id-1");
      const names = Array.from({ length: 40 }, () => "user 2");
      await expect(client.users({ query: { ids, names } })).resolves.toMatchObject({
        totalCount: 2,
      });
      await expect(client.users({ query: { ids, names: [...names, "user 3"] } })).rejects.toThrow(
        "too many identifiers: 101 exceeds maximum of 100",
      );
    });

    test.each([
      [undefined, 100],
      [{ first: -1 }, 100],
      [{ first: 0.5 }, 100],
      [{ first: 2.5 }, 2],
    ])("users(%j) answers a page of %i users", async (options, size) => {
      using _idp = mockUsers(102);
      const page = await clientOf("people").users(options);
      expect(page.users).toHaveLength(size);
      expect(page.nextPageToken).not.toBeNull();
      expect(page.totalCount).toBe(102);
    });

    test.each([
      [{ names: ["user 3", "nobody", "user 2"] }, [3, 2]],
      [{ names: ["user 2", "user 1"], ids: ["id-3", "id-9", "id-1"] }, [3, 1, 2]],
      [{ names: ["nobody"] }, []],
      [{ ids: [], names: [] }, [1, 2, 3]],
    ])("query %j answers in the order it lists", async (query, expected) => {
      using _idp = mockUsers(3);
      const page = await clientOf("people").users({ query });
      const names = expected.map((n) => `user ${n}`);
      expect(page.users.map((user) => user.name)).toEqual(names);
      expect(page).toMatchObject({ nextPageToken: null, totalCount: names.length });
    });
  });

  test("a configured result comes before the kept users", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    idp.stored("people").set("u-1", { name: "alice" });
    const client = clientOf("people");
    idp.namespace("people").user.mockRejectedValueOnce(new Error("configured failure"));
    await expect(client.user("u-1")).rejects.toThrow("configured failure");

    idp.enqueueResult({ name: "queued" });
    idp.setResolver((method) => (method === "user" ? { name: "resolved" } : null));
    await expect(client.user("u-1")).resolves.toEqual({ name: "queued" });
    await expect(client.user("u-1")).resolves.toEqual({ name: "resolved" });
    await expect(client.userByName("alice")).resolves.toMatchObject({ id: "u-1" });
  });

  test("clear() keeps the users and reset() removes them", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const users = idp.stored("people").set("u-1", { name: "alice" });

    idp.clear();
    await expect(clientOf("people").user("u-1")).resolves.toMatchObject({ name: "alice" });

    idp.reset();
    expect(users.size).toBe(0);
    await expect(clientOf("people").users()).resolves.toMatchObject({ totalCount: 0 });
  });

  test("the kept users compare equal to a Map", () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const users = idp.stored("people");
    expect(users).toStrictEqual(new Map());
    users.set("u-1", { name: "alice" }).set("u-2", { name: "bob", disabled: true });
    expect(users).toStrictEqual(
      new Map([
        ["u-1", { name: "alice", disabled: false }],
        ["u-2", { name: "bob", disabled: true }],
      ]),
    );
  });

  test("a spy on the kept users sees the calls that write to them", async () => {
    using idp = mockIdp({ onUnhandled: "memory" });
    const set = vi.spyOn(idp.stored("people"), "set");
    const { id } = await clientOf("people").createUser({ name: "alice" });
    expect(set).toHaveBeenCalledExactlyOnceWith(id, expect.objectContaining({ name: "alice" }));
  });

  test("stored() throws when the mock keeps no users", () => {
    using idp = mockIdp();
    expect(() => idp.stored("people")).toThrow('onUnhandled: "memory"');
  });
});
