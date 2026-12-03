import { describe, expectTypeOf, expect, test } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { t } from "#/configure/types/type";
import { brandValue } from "#/utils/brand";
import {
  AuthConfigSchema,
  AuthInvokerSchema,
  BuiltinIdPSchema,
  OAuth2ClientSchema,
} from "./schema";
import type { AuthServiceInput } from "#/configure/services/auth/types";
import type { TailorDBInstance } from "#/configure/services/tailordb/types";
import type { OptionalKeysOf } from "type-fest";
import type { z } from "zod";

// Define userType for type inference
const userType = db.table("User", {
  email: db.string().unique(),
  role: db.string(),
  isActive: db.bool(),
  tags: db.string({ array: true }),
  externalId: db.uuid(),
});

type Attributes = {
  role: true;
  isActive: true;
  tags: true;
  externalId: true;
};

type AttributeList = ["externalId"];

type AuthInput = AuthServiceInput<typeof userType, Attributes, AttributeList, "admin">;

type MachineUserConfig = NonNullable<AuthInput["machineUsers"]>["admin"];
type AuthSchemaInput = Omit<z.input<typeof AuthConfigSchema>, "name">;
type IsUnknown<T> = unknown extends T ? ([keyof T] extends [never] ? true : false) : false;

describe("AuthServiceInput and AuthConfigSchema type alignment", () => {
  test("aligns top-level keys and optionality with the schema", () => {
    type ServiceOptionalKeys = OptionalKeysOf<AuthInput>;
    type SchemaOptionalKeys = OptionalKeysOf<AuthSchemaInput>;

    expectTypeOf<ServiceOptionalKeys>().toEqualTypeOf<SchemaOptionalKeys>();

    type ServiceRequiredKeys = Exclude<keyof AuthInput, ServiceOptionalKeys>;
    type SchemaRequiredKeys = Exclude<keyof AuthSchemaInput, SchemaOptionalKeys>;

    expectTypeOf<ServiceRequiredKeys>().toEqualTypeOf<SchemaRequiredKeys>();
    expectTypeOf<keyof AuthInput>().toEqualTypeOf<keyof AuthSchemaInput>();
  });

  test("aligns AuthServiceInput and schema (except userProfile and machineUsers)", () => {
    type FunctionInput = Omit<AuthInput, "userProfile" | "machineUsers">;
    type SchemaInput = Omit<AuthSchemaInput, "userProfile" | "machineUsers">;

    expectTypeOf<FunctionInput>().toExtend<SchemaInput>();
  });

  test("accepts every schema input except fields with config-specific types", () => {
    type ConfigSpecificKeys = "userProfile" | "machineUsers" | "hooks" | "machineUserAttributes";

    expectTypeOf<Omit<AuthSchemaInput, ConfigSpecificKeys>>().toExtend<
      Omit<AuthInput, ConfigSpecificKeys>
    >();
  });

  test("aligns particular userProfile with the schema", () => {
    type ServiceUserProfile = NonNullable<AuthInput["userProfile"]>;
    type SchemaUserProfile = NonNullable<AuthSchemaInput["userProfile"]>;

    type ServiceAttributes = NonNullable<ServiceUserProfile["attributes"]>;
    type SchemaAttributes = NonNullable<SchemaUserProfile["attributes"]>;

    type AlignedSchemaAttributes = Pick<SchemaAttributes, keyof ServiceAttributes>;

    expectTypeOf<ServiceAttributes>().toMatchObjectType<AlignedSchemaAttributes>();
    expectTypeOf<IsUnknown<SchemaUserProfile["type"]>>().toEqualTypeOf<false>();
    expectTypeOf<SchemaUserProfile["type"]>().toExtend<TailorDBInstance>();
    expectTypeOf<ServiceUserProfile["type"]>().toExtend<SchemaUserProfile["type"]>();
    expectTypeOf<ServiceUserProfile["usernameField"]>().toExtend<
      SchemaUserProfile["usernameField"]
    >();
    expectTypeOf<ServiceUserProfile["attributeList"]>().toExtend<
      SchemaUserProfile["attributeList"]
    >();
  });

  test("aligns particular machineUsers with the schema", () => {
    type SchemaMachineUser = NonNullable<AuthSchemaInput["machineUsers"]>[string];
    type SchemaAttributes = NonNullable<SchemaMachineUser["attributes"]>;
    type SchemaAttributeValue = SchemaAttributes[keyof SchemaAttributes];
    type SchemaAttributeList = SchemaMachineUser["attributeList"];

    type FunctionMachineUser = MachineUserConfig;
    type FunctionAttributeKeys = keyof Attributes;
    type FunctionAttributeValues = FunctionMachineUser["attributes"][FunctionAttributeKeys];
    type FunctionAttributeList = FunctionMachineUser["attributeList"];

    expectTypeOf<FunctionAttributeValues>().toExtend<SchemaAttributeValue>();
    expectTypeOf<FunctionAttributeList>().toExtend<SchemaAttributeList>();
    expectTypeOf<undefined>().not.toExtend<FunctionMachineUser["attributes"]>();
  });

  test("machineUsers reflects userProfile attribute typing", () => {
    expectTypeOf<MachineUserConfig["attributes"]>().toMatchObjectType<{
      role: string;
      isActive: boolean;
      tags: string[];
      externalId: string;
    }>();

    expectTypeOf<MachineUserConfig>().toMatchObjectType<{
      attributeList: [string];
    }>();
  });

  test("rejects attributes not declared in userProfile", () => {
    expectTypeOf<MachineUserConfig["attributes"] & { email: string }>().toBeNever();
  });

  test("rejects attributeList value mismatches", () => {
    expectTypeOf<MachineUserConfig["attributeList"] & [string, boolean]>().toBeNever();
  });
});

// Fixture with an optional user field to cover optionality mirroring
const mixedUserType = db.table("MixedUser", {
  email: db.string().unique(),
  role: db.string(),
  nickname: db.string({ optional: true }),
});

type MixedAuthInput = AuthServiceInput<
  typeof mixedUserType,
  { role: true; nickname: true },
  [],
  "worker"
>;
type MixedMachineUser = NonNullable<MixedAuthInput["machineUsers"]>["worker"];

describe("machine user attributes mirror user field optionality", () => {
  test("allows omitting or nullifying keys for optional fields", () => {
    expectTypeOf<{ attributes: { role: string } }>().toExtend<MixedMachineUser>();
    expectTypeOf<{
      attributes: { role: string; nickname: string | null };
    }>().toExtend<MixedMachineUser>();
  });

  test("keeps keys for required fields mandatory", () => {
    expectTypeOf<{ attributes: { nickname: string } }>().not.toExtend<MixedMachineUser>();
    expectTypeOf<Record<never, never>>().not.toExtend<MixedMachineUser>();
  });

  test("makes attributes itself optional when no required keys remain", () => {
    type AllOptionalInput = AuthServiceInput<
      typeof mixedUserType,
      { nickname: true },
      [],
      "worker"
    >;
    type AllOptionalMachineUser = NonNullable<AllOptionalInput["machineUsers"]>["worker"];

    expectTypeOf<Record<never, never>>().toExtend<AllOptionalMachineUser>();
  });

  test("still rejects attributes not declared in userProfile", () => {
    expectTypeOf<NonNullable<MixedMachineUser["attributes"]> & { email: string }>().toBeNever();
  });
});

describe("AuthConfigSchema machine user attribute normalization", () => {
  test("drops null/undefined attribute values on parse", () => {
    const config = {
      name: "my-auth",
      userProfile: {
        type: userType,
        usernameField: "email",
        attributes: { role: true, isActive: true, tags: true },
      },
      machineUsers: {
        admin: { attributes: { role: "ADMIN", isActive: null, tags: undefined } },
      },
    };

    const result = AuthConfigSchema.parse(config);
    expect(result.machineUsers?.admin?.attributes).toEqual({ role: "ADMIN" });
  });

  test("accepts machine users without attributes", () => {
    const config = {
      name: "my-auth",
      userProfile: { type: userType, usernameField: "email" },
      machineUsers: { admin: {} },
    };

    const result = AuthConfigSchema.parse(config);
    expect(result.machineUsers?.admin?.attributes).toBeUndefined();
  });

  test("accepts any UUID the Platform accepts in a machine user's attributeList", () => {
    const config = {
      name: "my-auth",
      userProfile: { type: userType, usernameField: "email" },
      machineUsers: { admin: { attributeList: ["00000000-0000-0000-0000-000000000001"] } },
    };

    expect(AuthConfigSchema.safeParse(config).error?.issues).toBeUndefined();
  });

  test("rejects a machine user attributeList entry that is not a UUID", () => {
    const config = {
      name: "my-auth",
      userProfile: { type: userType, usernameField: "email" },
      machineUsers: { admin: { attributeList: ["not-a-uuid"] } },
    };

    expect(AuthConfigSchema.safeParse(config).success).toBe(false);
  });

  test("accepts TailorDB fields as machineUserAttributes", () => {
    const result = AuthConfigSchema.safeParse({
      name: "my-auth",
      machineUserAttributes: {
        code: db.string().unique(),
        seq: db.int().serial({ start: 1 }),
      },
    });

    expect(result.error?.issues).toBeUndefined();
  });
});

describe("OAuth2ClientSchema validation", () => {
  test("accepts valid OAuth2 client configuration", () => {
    const validClient = {
      redirectURIs: ["https://example.com/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
      description: "Test client",
      clientType: "confidential",
    };

    expect(() => OAuth2ClientSchema.parse(validClient)).not.toThrow();
  });

  test.each([
    ["minimum", 60, 60],
    ["maximum", 86400, 604800],
  ])(
    "accepts %s token lifetime values and transforms to Duration",
    (_label, accessTokenLifetimeSeconds, refreshTokenLifetimeSeconds) => {
      const client = {
        redirectURIs: ["https://example.com/callback"],
        accessTokenLifetimeSeconds,
        refreshTokenLifetimeSeconds,
      };

      const result = OAuth2ClientSchema.parse(client);
      expect(result.accessTokenLifetimeSeconds).toEqual({
        seconds: BigInt(accessTokenLifetimeSeconds),
        nanos: 0,
      });
      expect(result.refreshTokenLifetimeSeconds).toEqual({
        seconds: BigInt(refreshTokenLifetimeSeconds),
        nanos: 0,
      });
    },
  );

  test.each([
    ["access", "accessTokenLifetimeSeconds", 0, 86400],
    ["access", "accessTokenLifetimeSeconds", 59, 86400],
    ["access", "accessTokenLifetimeSeconds", 86401, 86400],
    ["refresh", "refreshTokenLifetimeSeconds", 0, 7776000],
    ["refresh", "refreshTokenLifetimeSeconds", 59, 7776000],
    ["refresh", "refreshTokenLifetimeSeconds", 7776001, 7776000],
    ["refresh idle", "refreshTokenIdleLifetimeSeconds", 59, 2592000],
    ["refresh idle", "refreshTokenIdleLifetimeSeconds", 2592001, 2592000],
  ] as const)("rejects %s token lifetime out of bounds (%s = %d)", (_kind, field, value, max) => {
    const result = OAuth2ClientSchema.safeParse({
      redirectURIs: ["https://example.com/callback"],
      [field]: value,
    });

    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({
        path: [field],
        message: `must be greater than or equal to 60s and less than or equal to ${max}s`,
      }),
    );
  });

  test.each([
    [
      "the idle lifetime",
      { refreshTokenLifetimeSeconds: 7776000, refreshTokenIdleLifetimeSeconds: 2592001 },
      "must be greater than or equal to 60s and less than or equal to 2592000s",
    ],
    [
      "the refresh token lifetime",
      { refreshTokenLifetimeSeconds: 7776001, refreshTokenIdleLifetimeSeconds: 2592000 },
      "must be greater than or equal to 60s and less than or equal to 7776000s",
    ],
  ])("reports only the bound error when %s is out of bounds", (_name, lifetimes, message) => {
    const result = OAuth2ClientSchema.safeParse({
      redirectURIs: ["https://example.com/callback"],
      ...lifetimes,
    });

    expect(result.error?.issues.map((issue) => issue.message)).toEqual([message]);
  });

  test.each([
    ["with the default lifetimes", {}, 86400],
    [
      "at its maximum with the maximum refresh token lifetime",
      { refreshTokenLifetimeSeconds: 7776000 },
      2592000,
    ],
    ["at the refresh token lifetime", { refreshTokenLifetimeSeconds: 1209600 }, 1209600],
    [
      "at the access token lifetime",
      { accessTokenLifetimeSeconds: 60, refreshTokenLifetimeSeconds: 3600 },
      60,
    ],
  ])(
    "accepts a refresh token idle lifetime %s and transforms to Duration",
    (_label, lifetimes, refreshTokenIdleLifetimeSeconds) => {
      const result = OAuth2ClientSchema.safeParse({
        redirectURIs: ["https://example.com/callback"],
        ...lifetimes,
        refreshTokenIdleLifetimeSeconds,
      });

      expect(result.error?.issues).toBeUndefined();
      expect(result.data?.refreshTokenIdleLifetimeSeconds).toEqual({
        seconds: BigInt(refreshTokenIdleLifetimeSeconds),
        nanos: 0,
      });
    },
  );

  test.each([
    [
      "a refresh token lifetime above 7 days without an idle lifetime",
      { refreshTokenLifetimeSeconds: 604801 },
      /refreshTokenLifetimeSeconds above 7 days requires refreshTokenIdleLifetimeSeconds/,
    ],
    [
      "an idle lifetime above the refresh token lifetime",
      { refreshTokenLifetimeSeconds: 7200, refreshTokenIdleLifetimeSeconds: 86400 },
      /must be less than or equal to refreshTokenLifetimeSeconds/,
    ],
    [
      "an idle lifetime above the default refresh token lifetime",
      { refreshTokenIdleLifetimeSeconds: 604801 },
      /must be less than or equal to refreshTokenLifetimeSeconds/,
    ],
    [
      "an idle lifetime below the access token lifetime",
      { accessTokenLifetimeSeconds: 7200, refreshTokenIdleLifetimeSeconds: 3600 },
      /must be greater than or equal to accessTokenLifetimeSeconds/,
    ],
    [
      "an idle lifetime below the default access token lifetime",
      { refreshTokenIdleLifetimeSeconds: 3600 },
      /must be greater than or equal to accessTokenLifetimeSeconds/,
    ],
  ])("rejects %s", (_label, lifetimes, error) => {
    expect(() =>
      OAuth2ClientSchema.parse({ redirectURIs: ["https://example.com/callback"], ...lifetimes }),
    ).toThrow(error);
  });

  test("rejects non-integer token lifetime values", () => {
    const invalidClient = {
      redirectURIs: ["https://example.com/callback"],
      accessTokenLifetimeSeconds: 3600.5,
    };

    expect(() => OAuth2ClientSchema.parse(invalidClient)).toThrow(/Invalid input/);
  });

  test("accepts client without token lifetime fields", () => {
    const clientWithoutLifetimes = {
      redirectURIs: ["https://example.com/callback"],
      grantTypes: ["authorization_code", "refresh_token"],
    };

    const result = OAuth2ClientSchema.parse(clientWithoutLifetimes);
    expect(result.accessTokenLifetimeSeconds).toBeUndefined();
    expect(result.refreshTokenLifetimeSeconds).toBeUndefined();
    expect(result.refreshTokenIdleLifetimeSeconds).toBeUndefined();
  });

  test.each([
    ["true", true, true],
    ["false", false, false],
    ["unset", undefined, undefined],
  ] as const)("accepts requireDpop set to %s", (_label, input, expected) => {
    const client = {
      redirectURIs: ["https://example.com/callback"],
      ...(input === undefined ? {} : { requireDpop: input }),
    };

    const result = OAuth2ClientSchema.parse(client);
    expect(result.requireDpop).toBe(expected);
  });

  test("rejects requireDpop=true for browser client type", () => {
    const browserClientWithDpop = {
      redirectURIs: ["https://example.com/callback"],
      clientType: "browser",
      requireDpop: true,
    };

    expect(() => OAuth2ClientSchema.parse(browserClientWithDpop)).toThrow(
      /requireDpop cannot be set to true for browser clients/,
    );
  });

  test.each([
    [false, "browser"],
    [true, "confidential"],
    [true, "public"],
  ] as const)("accepts requireDpop=%s for %s client type", (requireDpop, clientType) => {
    const client = {
      redirectURIs: ["https://example.com/callback"],
      clientType,
      requireDpop,
    };

    const result = OAuth2ClientSchema.parse(client);
    expect(result.clientType).toBe(clientType);
    expect(result.requireDpop).toBe(requireDpop);
  });
});

describe("AuthConfigSchema publishSessionEvents validation", () => {
  test.each([
    ["true", true, true],
    ["false", false, false],
    ["unset", undefined, undefined],
  ] as const)("accepts publishSessionEvents set to %s", (_label, input, expected) => {
    const config = {
      name: "my-auth",
      ...(input === undefined ? {} : { publishSessionEvents: input }),
    };

    const result = AuthConfigSchema.parse(config);
    expect(result.publishSessionEvents).toBe(expected);
  });
});

describe("AuthConfigSchema built-in IdP client name validation", () => {
  const configWithClient = (clientName: string) => ({
    name: "my-auth",
    idProvider: {
      name: "my-provider",
      kind: "BuiltInIdP",
      namespace: "my-idp",
      clientName,
    },
  });

  test("accepts a valid client name", () => {
    const result = AuthConfigSchema.parse(configWithClient("default-client"));
    expect(result.idProvider).toMatchObject({ clientName: "default-client" });
  });

  test.each([
    ["a two-character name", "c1"],
    ["an uppercase name", "Client"],
  ])("rejects %s", (_label, clientName) => {
    expect(() => AuthConfigSchema.parse(configWithClient(clientName))).toThrow(
      "3-63 lowercase letters, digits, or hyphens",
    );
  });
});

describe("AuthConfigSchema SAML idProvider", () => {
  test("defaults enableSignRequest to false", () => {
    const result = AuthConfigSchema.parse({
      name: "my-auth",
      idProvider: {
        name: "okta-saml",
        kind: "SAML",
        metadataURL: "https://example.okta.com/app/abc123/sso/saml/metadata",
      },
    });

    expect(result.idProvider).toMatchObject({ enableSignRequest: false });
  });
});

describe("AuthConfigSchema userProfile/machineUserAttributes validation", () => {
  const bothKeysMessage = "Specify either `userProfile` or `machineUserAttributes`, not both.";

  test("rejects configs that include both userProfile and machineUserAttributes", () => {
    const config = {
      name: "my-auth",
      userProfile: {
        type: userType,
        usernameField: "email",
      },
      machineUserAttributes: {
        role: t.string(),
      },
    };

    expect(() => AuthConfigSchema.parse(config)).toThrow(bothKeysMessage);
  });

  test("preserves an explicit userProfile.namespace", () => {
    const config = {
      name: "my-auth",
      userProfile: {
        namespace: "external-ns",
        type: userType,
        usernameField: "email",
      },
    };

    const result = AuthConfigSchema.parse(config);
    expect(result.userProfile?.namespace).toBe("external-ns");
  });

  test("strips TailorDB table builder helpers from userProfile.type", () => {
    const result = AuthConfigSchema.parse({
      name: "my-auth",
      userProfile: {
        type: userType,
        usernameField: "email",
      },
    });

    expect(result.userProfile?.type).toMatchObject({
      name: "User",
      fields: expect.any(Object),
    });
    expect(result.userProfile?.type).not.toHaveProperty("hooks");
    expect(result.userProfile?.type).not.toHaveProperty("_output");
  });

  test("rejects unbranded userProfile.type copies with unknown keys", () => {
    const result = AuthConfigSchema.safeParse({
      name: "my-auth",
      userProfile: {
        type: { ...userType, unknownOption: true },
        usernameField: "email",
      },
    });

    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected AuthConfigSchema parsing to fail");
    }
    expect(JSON.stringify(result.error.issues)).toContain("unknownOption");
    expect(result.error.issues.map((issue) => issue.message)).not.toContain(bothKeysMessage);
  });

  test("omits unknown outer userProfile.type keys with TailorDB builder helpers", () => {
    const typeWithUnknownKey = brandValue(
      {
        ...userType,
        unknownOption: true,
      },
      "tailordb-type",
    );

    const result = AuthConfigSchema.parse({
      name: "my-auth",
      userProfile: {
        type: typeWithUnknownKey,
        usernameField: "email",
      },
    });

    expect(result.userProfile?.type).not.toHaveProperty("unknownOption");
  });

  test("rejects invalid TailorDB fields in userProfile.type", () => {
    const typeWithInvalidField = brandValue(
      {
        ...userType,
        fields: {
          ...userType.fields,
          unsupported: {
            type: "unsupported",
            metadata: {},
          },
        },
      },
      "tailordb-type",
    );

    const result = AuthConfigSchema.safeParse({
      name: "my-auth",
      userProfile: {
        type: typeWithInvalidField,
        usernameField: "email",
      },
    });

    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected AuthConfigSchema parsing to fail");
    }
    expect(JSON.stringify(result.error.issues)).toContain("unsupported");
  });
});

describe("AuthInvokerSchema", () => {
  test("accepts a machine user name or an object naming its Auth namespace", () => {
    expect(AuthInvokerSchema.safeParse("admin").success).toBe(true);
    expect(
      AuthInvokerSchema.safeParse({ namespace: "other-auth", machineUserName: "admin" }).success,
    ).toBe(true);
  });

  test.for([
    { namespace: "", machineUserName: "admin" },
    { namespace: "Other_Auth", machineUserName: "admin" },
    { namespace: "other-auth", machineUserName: "" },
  ])("rejects the object form $namespace / $machineUserName", (invoker) => {
    expect(AuthInvokerSchema.safeParse(invoker).success).toBe(false);
  });
});

describe("OAuth2ClientSchema reports each client rule at the setting it is about", () => {
  test.each([
    [
      { clientType: "browser", requireDpop: true },
      { path: ["requireDpop"], message: "requireDpop cannot be set to true for browser clients" },
    ],
    [
      { refreshTokenLifetimeSeconds: 604801 },
      {
        path: ["refreshTokenIdleLifetimeSeconds"],
        message:
          "refreshTokenLifetimeSeconds above 7 days requires refreshTokenIdleLifetimeSeconds",
      },
    ],
    [
      { refreshTokenIdleLifetimeSeconds: 604801 },
      {
        path: ["refreshTokenIdleLifetimeSeconds"],
        message:
          "refreshTokenIdleLifetimeSeconds must be less than or equal to refreshTokenLifetimeSeconds (604800 seconds when not set)",
      },
    ],
    [
      { refreshTokenIdleLifetimeSeconds: 3600 },
      {
        path: ["refreshTokenIdleLifetimeSeconds"],
        message:
          "refreshTokenIdleLifetimeSeconds must be greater than or equal to accessTokenLifetimeSeconds (86400 seconds when not set)",
      },
    ],
  ])("%o", (client, issue) => {
    const result = OAuth2ClientSchema.safeParse({
      redirectURIs: ["https://example.com/callback"],
      ...client,
    });

    expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([issue]);
  });
});

describe("BuiltinIdPSchema", () => {
  test("rejects a client name the IdP cannot look up", () => {
    const result = BuiltinIdPSchema.safeParse({
      name: "corp-idp",
      kind: "BuiltInIdP",
      namespace: "corp-idp",
      clientName: "Web_Client",
    });

    expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([
      {
        path: ["clientName"],
        message:
          "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
      },
    ]);
  });
});
