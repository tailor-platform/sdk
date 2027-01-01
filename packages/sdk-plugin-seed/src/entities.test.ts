import { describe, expect, test } from "vitest";
import { isIdpUserEntity, seededIdps, selectEntities } from "./entities";

const namespaceTables = {
  "main-db": ["User", "Order"],
  "sub-db": ["Event"],
};

describe("selectEntities", () => {
  test("processes everything when no filter is given", () => {
    const selection = selectEntities({
      namespaceTables,
      idpEntities: ["_User"],
      entities: [],
      skipIdp: false,
    });
    expect(selection.entitiesToProcess).toBeNull();
    expect(selection.hasEntitiesToProcess).toBe(true);
    expect(selection.warnings).toEqual([]);
  });

  test("reports when the resolved selection has no seed targets", () => {
    const empty = selectEntities({
      namespaceTables: {},
      idpEntities: [],
      entities: [],
      skipIdp: false,
    });
    expect(empty.hasEntitiesToProcess).toBe(false);

    const skippedIdp = selectEntities({
      namespaceTables: {},
      idpEntities: ["_User"],
      entities: [],
      skipIdp: true,
    });
    expect(skippedIdp.hasEntitiesToProcess).toBe(false);
  });

  test("rejects combining --namespace with entity names", () => {
    expect(() =>
      selectEntities({
        namespaceTables,
        idpEntities: [],
        namespace: "main-db",
        entities: ["User"],
        skipIdp: false,
      }),
    ).toThrow(/mutually exclusive/);
  });

  test("selects all tables of the given namespace", () => {
    const selection = selectEntities({
      namespaceTables,
      idpEntities: ["_User"],
      namespace: "main-db",
      entities: [],
      skipIdp: false,
    });
    expect(selection.entitiesToProcess).toEqual(["User", "Order"]);
  });

  test("rejects an unknown namespace with available names", () => {
    expect(() =>
      selectEntities({
        namespaceTables,
        idpEntities: [],
        namespace: "nope",
        entities: [],
        skipIdp: false,
      }),
    ).toThrow(/Available namespaces: main-db, sub-db/);
  });

  test("accepts _User as an entity only when the config has an IdP user", () => {
    const selection = selectEntities({
      namespaceTables,
      idpEntities: ["_User"],
      entities: ["_User", "User"],
      skipIdp: false,
    });
    expect(selection.entitiesToProcess).toEqual(["_User", "User"]);

    expect(() =>
      selectEntities({
        namespaceTables,
        idpEntities: [],
        entities: ["_User"],
        skipIdp: false,
      }),
    ).toThrow(/entities were not found: _User/);
  });

  test("--skip-idp removes _User from the selection", () => {
    const explicit = selectEntities({
      namespaceTables,
      idpEntities: ["_User"],
      entities: ["_User", "User"],
      skipIdp: true,
    });
    expect(explicit.entitiesToProcess).toEqual(["User"]);

    const all = selectEntities({
      namespaceTables,
      idpEntities: ["_User"],
      entities: [],
      skipIdp: true,
    });
    expect(all.entitiesToProcess).toEqual(["User", "Order", "Event"]);
  });

  test("warns that --skip-idp is redundant with --namespace", () => {
    const selection = selectEntities({
      namespaceTables,
      idpEntities: ["_User"],
      namespace: "main-db",
      entities: [],
      skipIdp: true,
      skipIdpWasExplicit: true,
    });
    expect(selection.warnings).toEqual([
      expect.stringContaining("--skip-idp is redundant with --namespace"),
    ]);
    expect(selection.entitiesToProcess).toEqual(["User", "Order"]);
  });

  test("selects and skips the users of each of several IdPs by name", () => {
    const options = { namespaceTables, idpEntities: ["shop-idp._User", "crm-idp._User"] };

    expect(
      selectEntities({ ...options, entities: ["crm-idp._User"], skipIdp: false }).entitiesToProcess,
    ).toEqual(["crm-idp._User"]);
    expect(selectEntities({ ...options, entities: [], skipIdp: true }).entitiesToProcess).toEqual([
      "User",
      "Order",
      "Event",
    ]);
    expect(() => selectEntities({ ...options, entities: ["_User"], skipIdp: false })).toThrow(
      "Available entities: User, Order, Event, shop-idp._User, crm-idp._User",
    );
  });
});

describe("seededIdps", () => {
  const idp = {
    idpNamespace: "idp",
    seedScriptCode: "",
    listScriptCode: "",
    truncateScriptCode: "",
  };

  test("calls the users of a context without entity names _User", () => {
    expect(seededIdps({ idpUser: idp })).toEqual([{ ...idp, entityName: "_User" }]);
    expect(seededIdps({ idpUser: null })).toEqual([]);
  });

  test("returns every IdP when there are several", () => {
    const idpUsers = [
      { ...idp, entityName: "a._User" },
      { ...idp, entityName: "b._User" },
    ];
    expect(seededIdps({ idpUser: null, idpUsers })).toEqual(idpUsers);
  });
});

test("isIdpUserEntity tells IdP users from tables", () => {
  expect(["_User", "shop-idp._User", "User", "shop-db.User"].filter(isIdpUserEntity)).toEqual([
    "_User",
    "shop-idp._User",
  ]);
});
