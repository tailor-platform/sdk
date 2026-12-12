// oxlint-disable typescript/no-deprecated -- Cover the deprecated attributeList until it is removed.
import { randomUUID } from "node:crypto";
import { assertType, describe, expect, test, expectTypeOf } from "vitest";
import { t } from "#/configure/types/type";
import { db } from "../tailordb/schema";
import { defineAuth, type IdProviderConfig, type SAML } from "./index";
import type {
  AuthConfig,
  BeforeLoginHook,
  BeforeLoginHookArgs,
  FederatedIdentity,
  UserAttributeListKey,
  UserTenantIdFieldKey,
} from "#/configure/services/auth/types";
import type { JsonObject } from "type-fest";

const userType = db.table("User", {
  email: db.string().unique(),
  role: db.string(),
  isActive: db.bool(),
  tags: db.string({ array: true }),
  externalId: db.uuid(),
  roleIds: db.uuid({ array: true }),
});

type Attributes = {
  role: true;
  isActive: true;
  tags: true;
  externalId: true;
};

type AttributeList = ["roleIds"];

const attributeMapConfig: Attributes = {
  role: true,
  isActive: true,
  tags: true,
  externalId: true,
};

const attributeListConfig: AttributeList = ["roleIds"];
const machineUserAttributeList: string[] = [randomUUID()];
const basicUserProfile = { type: userType, usernameField: "email" } as const;

describe("defineAuth", () => {
  test("creates auth configuration with userProfile and machineUsers", () => {
    const authConfig = defineAuth("test", {
      userProfile: {
        type: userType,
        usernameField: "email",
        attributes: attributeMapConfig,
        attributeList: attributeListConfig,
      },
      machineUsers: {
        admin: {
          attributes: {
            role: "ADMIN",
            isActive: true,
            tags: ["root"],
            externalId: "admin-external-id",
          },
          attributeList: machineUserAttributeList,
        },
      },
    });

    expect(authConfig.name).toBe("test");
    expect(authConfig.userProfile.type).toBe(userType);
    expect(authConfig.userProfile.usernameField).toBe("email");
    expect(authConfig.machineUsers?.admin.attributes?.role).toBe("ADMIN");
  });

  test("creates minimal auth configuration", () => {
    const authConfig = defineAuth("minimal", {
      userProfile: basicUserProfile,
    });

    expect(authConfig.name).toBe("minimal");
    expect(authConfig.userProfile.type).toBe(userType);
    expect(authConfig.machineUsers).toBeUndefined();
    expect(authConfig).not.toHaveProperty("getConnectionToken");
    expectTypeOf(authConfig).not.toHaveProperty("getConnectionToken");
  });

  test("creates auth configuration with machineUsers only", () => {
    const authConfig = defineAuth("machine-only", {
      machineUserAttributes: {
        role: t.enum(["ADMIN", "WORKER"]),
        isActive: t.bool(),
        tags: t.string({ array: true }),
        externalId: t.uuid(),
      },
      machineUsers: {
        admin: {
          attributes: {
            role: "ADMIN",
            isActive: true,
            tags: ["root"],
            externalId: "admin-external-id",
          },
          attributeList: machineUserAttributeList,
        },
        worker: {
          attributes: {
            role: "WORKER",
            isActive: false,
            tags: [],
            externalId: "worker-external-id",
          },
        },
      },
    });

    expect(authConfig.name).toBe("machine-only");
    expect(authConfig.userProfile).toBeUndefined();
    expect(authConfig.machineUsers!.admin.attributes.role).toBe("ADMIN");
    expectTypeOf(authConfig.machineUsers!.admin.attributes.role).toEqualTypeOf<
      "ADMIN" | "WORKER"
    >();
  });

  test("accepts a SAML idProvider without enableSignRequest", () => {
    assertType(
      defineAuth("saml", {
        machineUserAttributes: {},
        idProvider: {
          name: "okta-saml",
          kind: "SAML",
          metadataURL: "https://example.okta.com/app/abc123/sso/saml/metadata",
        },
      }),
    );
  });

  test("exports SAML types whose enableSignRequest reads as boolean", () => {
    type SamlProviderConfig = Extract<IdProviderConfig, { kind: "SAML" }>;

    expectTypeOf<SAML["enableSignRequest"]>().toEqualTypeOf<boolean>();
    expectTypeOf<SamlProviderConfig["enableSignRequest"]>().toEqualTypeOf<boolean>();
  });

  test("rejects invalid machine user attributes when machineUsers-only", () => {
    assertType(
      defineAuth("machine-only-invalid", {
        machineUserAttributes: {
          role: t.enum(["ADMIN", "WORKER"]),
        },
        machineUsers: {
          admin: {
            attributes: {
              role: "ADMIN",
            },
          },
          worker: {
            attributes: {
              // @ts-expect-error - role only allows "ADMIN" | "WORKER"
              role: "OWNER",
            },
          },
        },
      }),
    );
  });

  test("mirrors user field optionality in userProfile-derived machine user attributes", () => {
    const mirrorUserType = db.table("MirrorUser", {
      email: db.string().unique(),
      role: db.string(),
      nickname: db.string({ optional: true }),
    });

    const authConfig = defineAuth("mirror-optional", {
      userProfile: {
        type: mirrorUserType,
        usernameField: "email",
        attributes: { role: true, nickname: true },
      },
      machineUsers: {
        omitted: { attributes: { role: "ADMIN" } },
        nullified: { attributes: { role: "ADMIN", nickname: null } },
      },
    });

    expect(authConfig.machineUsers?.omitted.attributes.role).toBe("ADMIN");
    expect(authConfig.machineUsers?.nullified.attributes.nickname).toBeNull();

    // role derives from a required field and must be set
    // (structural check — overload resolution differs in tsrs)
    expectTypeOf<{ attributes: { nickname: string } }>().not.toExtend<
      NonNullable<typeof authConfig.machineUsers>["omitted"]
    >();
  });

  test("mirrors machineUserAttributes field optionality", () => {
    const authConfig = defineAuth("machine-only-optional", {
      machineUserAttributes: {
        role: t.string(),
        note: t.string({ optional: true }),
      },
      machineUsers: {
        worker: { attributes: { role: "WORKER" } },
      },
    });

    expect(authConfig.machineUsers?.worker.attributes.role).toBe("WORKER");

    defineAuth("machine-only-missing-role", {
      machineUserAttributes: {
        role: t.string(),
        note: t.string({ optional: true }),
      },
      machineUsers: {
        worker: {
          // @ts-expect-error - role is required
          attributes: { note: "note" },
        },
      },
    });
  });

  test("rejects a machineUserAttributes field whose value is not a string, boolean, or array of them", () => {
    // @ts-expect-error - a datetime field yields string | Date, which is not an attribute value
    defineAuth("machine-datetime", { machineUserAttributes: { at: t.datetime() } });

    const unionFields = Math.random() > 0.5 ? { at: t.string() } : { at: t.datetime() };
    // @ts-expect-error - a union of field maps is rejected when any member has an invalid field
    defineAuth("machine-union", { machineUserAttributes: unionFields });

    // @ts-expect-error - a numeric property key is checked like any other key
    defineAuth("machine-numeric-key", { machineUserAttributes: { 0: t.int() } });

    const roleField = t.string();
    const activeField = t.bool();
    const validUnion: { role: typeof roleField } | { active: typeof activeField } =
      Math.random() > 0.5 ? { role: roleField } : { active: activeField };
    defineAuth("machine-valid-union", { machineUserAttributes: validUnion });

    const withStringDatetime = defineAuth("machine-datetime-as-string", {
      machineUserAttributes: {
        loggedInAt: t.datetime({ as: "string" }),
      },
      machineUsers: { worker: { attributes: { loggedInAt: "2026-01-01T00:00:00Z" } } },
    });

    expect(withStringDatetime.machineUsers?.worker.attributes.loggedInAt).toBe(
      "2026-01-01T00:00:00Z",
    );
  });

  test("allows omitting attributes entirely when all machineUserAttributes fields are optional", () => {
    const authConfig = defineAuth("machine-only-all-optional", {
      machineUserAttributes: {
        note: t.string({ optional: true }),
      },
      machineUsers: {
        worker: {},
      },
    });

    expect(authConfig.machineUsers?.worker.attributes).toBeUndefined();
  });

  describe("userProfile.attributeList", () => {
    const memberType = db.table("Member", {
      email: db.string().unique(),
      orgIds: db.uuid({ array: true }),
      optionalOrgIds: db.uuid({ array: true, optional: true }),
      teamId: db.uuid(),
      tagIds: db.string({ array: true }),
    });

    test("selects only UUID array fields, optional or not", () => {
      expectTypeOf<UserAttributeListKey<typeof memberType>>().toEqualTypeOf<
        "orgIds" | "optionalOrgIds"
      >();

      const authConfig = defineAuth("member-auth", {
        userProfile: {
          type: memberType,
          usernameField: "email",
          attributeList: ["orgIds", "optionalOrgIds"],
        },
      });

      expect(authConfig.userProfile.attributeList).toEqual(["orgIds", "optionalOrgIds"]);
    });

    test("rejects a scalar UUID field", () => {
      const userProfile = {
        type: memberType,
        usernameField: "email" as const,
        attributeList: ["teamId" as const],
      };
      // @ts-expect-error - the Platform reads no value from a non-array field
      assertType(defineAuth("member-auth", { userProfile }));
    });

    test("lets a machine user list UUIDs when userProfile selects no field", () => {
      const authConfig = defineAuth("member-auth", {
        userProfile: { type: memberType, usernameField: "email" },
        machineUsers: { admin: { attributeList: [randomUUID(), randomUUID()] } },
      });

      expect(authConfig.machineUsers?.admin.attributeList).toHaveLength(2);
    });
  });

  describe("userProfile.tenantIdField", () => {
    const memberType = db.table("Member", {
      email: db.string().unique(),
      tenantId: db.uuid(),
      optionalTenantId: db.uuid({ optional: true }),
      orgIds: db.uuid({ array: true }),
      name: db.string(),
    });

    test("accepts any field name when the user table type is any", () => {
      // oxlint-disable-next-line typescript/no-explicit-any -- AuthOwnConfig instantiates the field key with any.
      expectTypeOf<UserTenantIdFieldKey<any>>().toEqualTypeOf<string>();
    });

    test("selects only required, non-array UUID fields", () => {
      expectTypeOf<UserTenantIdFieldKey<typeof memberType>>().toEqualTypeOf<"tenantId">();

      const authConfig = defineAuth("member-auth", {
        userProfile: { type: memberType, usernameField: "email", tenantIdField: "tenantId" },
      });

      expect(authConfig.userProfile.tenantIdField).toBe("tenantId");
    });

    test.each([
      ["the id field", "id" as const],
      ["an optional UUID field", "optionalTenantId" as const],
      ["a UUID array field", "orgIds" as const],
      ["a string field", "name" as const],
    ])("rejects %s", (_label, tenantIdField) => {
      const userProfile = { type: memberType, usernameField: "email" as const, tenantIdField };
      // @ts-expect-error - the tenant ID field must be a required, non-array UUID field
      assertType(defineAuth("member-auth", { userProfile }));
    });
  });

  describe("asExternal", () => {
    const coreAuth = defineAuth("core-auth", {
      userProfile: basicUserProfile,
      machineUsers: { portal: {}, batch: {} },
      oauth2Clients: { web: { redirectURIs: ["https://example.com/callback"] } },
    });

    test("returns an external reference carrying the name and machine users", () => {
      expect(coreAuth.asExternal()).toEqual({
        name: "core-auth",
        external: true,
        machineUsers: { portal: {}, batch: {} },
      });
    });

    test("does not add asExternal to the keys of the definition itself", () => {
      expect(Object.keys(coreAuth)).not.toContain("asExternal");
    });

    test("keeps the name and machine user names as literal types", () => {
      const external = coreAuth.asExternal();

      expectTypeOf(external.name).toEqualTypeOf<"core-auth">();
      expectTypeOf(external.external).toEqualTypeOf<true>();
      expectTypeOf<keyof typeof external.machineUsers>().toEqualTypeOf<"portal" | "batch">();
    });

    test("carries an empty machine user record when the definition has none", () => {
      const noMachineUsers = defineAuth("lonely-auth", { userProfile: basicUserProfile });

      expect(noMachineUsers.asExternal().machineUsers).toEqual({});
    });

    test("keeps narrowing an auth config by `in machineUsers`", () => {
      const oauth2ClientsOf = (auth: AuthConfig) =>
        "machineUsers" in auth ? auth.oauth2Clients : undefined;

      expect(oauth2ClientsOf(coreAuth)).toBeDefined();
      expect(oauth2ClientsOf(coreAuth.asExternal())).toBeUndefined();
    });

    test("is accepted wherever an auth config is", () => {
      const _config: AuthConfig = coreAuth.asExternal();
      expect(_config.name).toBe("core-auth");
    });
  });

  describe("name literal type inference", () => {
    test("infers name as literal type", () => {
      const authConfig = defineAuth("my-auth-service", {
        userProfile: basicUserProfile,
      });

      expectTypeOf(authConfig.name).toEqualTypeOf<"my-auth-service">();
    });

    test("preserves name literal in readonly object", () => {
      const _authConfig = defineAuth("production-auth", {
        userProfile: basicUserProfile,
        machineUsers: {
          admin: {},
        },
      });

      // The entire config should be readonly
      type AuthConfigType = typeof _authConfig;
      expectTypeOf<AuthConfigType>().toMatchObjectType<{
        name: "production-auth";
      }>();
    });

    test("name type is available for type extraction", () => {
      const _authConfig = defineAuth("typed-auth", {
        userProfile: basicUserProfile,
      });

      type ExtractedName = typeof _authConfig.name;
      expectTypeOf<ExtractedName>().toEqualTypeOf<"typed-auth">();
    });
  });

  describe("beforeLogin hook", () => {
    test("includes beforeLogin in auth config when provided", () => {
      type HandlerArgs = { claims: JsonObject; idpConfigName: string };
      const handler = async (_args: HandlerArgs) => {
        // no return value
      };
      const authConfig = defineAuth("hook-auth", {
        userProfile: basicUserProfile,
        machineUsers: {
          "hook-invoker": {},
        },
        hooks: {
          beforeLogin: {
            handler,
            invoker: "hook-invoker",
          },
        },
      });

      expect(authConfig.hooks!.beforeLogin).toBeDefined();
      expect(authConfig.hooks!.beforeLogin!.handler).toBe(handler);
      expect(authConfig.hooks!.beforeLogin!.invoker).toBe("hook-invoker");
    });

    test("constrains invoker to machine user names at the type level", () => {
      // BeforeLoginHook<MachineUserNames> constrains invoker to MachineUserNames.
      // We verify this structurally rather than via overload resolution (which differs in tsrs).
      type Hook = BeforeLoginHook<"admin" | "worker">;
      expectTypeOf<Hook["invoker"]>().toEqualTypeOf<"admin" | "worker">();
    });

    test("works with multiple machine users without narrowing MachineUserNames", () => {
      const authConfig = defineAuth("multi-mu-hook", {
        userProfile: basicUserProfile,
        machineUsers: {
          admin: {},
          worker: {},
        },
        hooks: {
          beforeLogin: {
            handler: async ({ claims, idpConfigName }) => {
              void claims;
              void idpConfigName;
            },
            invoker: "admin",
          },
        },
      });

      expect(authConfig.hooks!.beforeLogin!.invoker).toBe("admin");
    });

    test("typed claims expose federated_identity while keeping arbitrary claims", () => {
      type Claims = BeforeLoginHookArgs["claims"];

      // federated_identity is optional and shaped as { provider, claims }
      expectTypeOf<Claims["federated_identity"]>().toEqualTypeOf<FederatedIdentity | undefined>();

      // arbitrary IdP claims remain reachable through the JsonObject index signature
      expectTypeOf<Claims["sub"]>().not.toBeNever();

      const claims: Claims = { federated_identity: { provider: "google", claims: {} } };
      expectTypeOf(claims.federated_identity?.provider).toEqualTypeOf<
        "google" | "microsoft" | undefined
      >();
      expectTypeOf(claims.federated_identity?.claims.picture).toEqualTypeOf<string | undefined>();
    });

    test("typed claims expose password_updated_at as epoch seconds", () => {
      type Claims = BeforeLoginHookArgs["claims"];

      expectTypeOf<Claims["password_updated_at"]>().toEqualTypeOf<number | undefined>();
    });

    test("is optional — existing tests continue to pass without it", () => {
      const authConfig = defineAuth("no-hook", {
        userProfile: basicUserProfile,
      });

      expect(authConfig.hooks).toBeUndefined();
    });
  });
});
