import {
  CreateAuthOAuth2ClientRequestSchema,
  CreateAuthMachineUserRequestSchema,
  CreateAuthServiceRequestSchema,
  GetAuthOAuth2ClientRequestSchema,
  ListAuthMachineUsersRequestSchema,
} from "@tailor-platform/tailor-proto/auth_pb";
import {
  AuthConnectionSchema,
  AuthIDPConfigSchema,
} from "@tailor-platform/tailor-proto/auth_resource_pb";
import { GetIdPClientRequestSchema } from "@tailor-platform/tailor-proto/idp_pb";
import { z } from "zod";
import { addRequestFieldIssues, withRequestFieldRules } from "#/parser/proto-rules";
import { AuthConnectionConfigSchema } from "#/parser/service/auth-connection/index";
import { requestStringSchema, omitNullishValues } from "#/parser/service/common";
import { TailorFieldSchema } from "#/parser/service/field/schema";
import { stripTailorDBTypeBuilderHelpers } from "#/parser/service/tailordb/builder-helpers";
import { TailorDBTypeSchema } from "#/parser/service/tailordb/index";
import { oauth2ClientMessage } from "./oauth2-client";
import type { ValueOperand } from "#/configure/services/auth/types";
import type { TailorDBInstance } from "#/configure/services/tailordb/types";

const idProviderNameSchema = requestStringSchema(AuthIDPConfigSchema.field.name);

// Creating a client checks no name rule, but reading it back does.
const oauth2ClientNameSchema = requestStringSchema(GetAuthOAuth2ClientRequestSchema.field.name);

export const AuthInvokerObjectSchema = z.strictObject({
  namespace: requestStringSchema(ListAuthMachineUsersRequestSchema.field.authNamespace).describe(
    "Auth namespace",
  ),
  machineUserName: z.string().min(1).describe("Machine user name for authentication"),
});

export const AuthInvokerSchema = z.union([
  z.string().describe("Machine user name (namespace auto-resolved from auth service)"),
  AuthInvokerObjectSchema,
]);

const secretValueSchema = z.strictObject({
  vaultName: z.string().describe("Vault name containing the secret"),
  secretKey: z.string().describe("Key of the secret in the vault"),
});

export const OIDCSchema = z.strictObject({
  name: idProviderNameSchema.describe(
    "Identity provider name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  kind: z.literal("OIDC"),
  clientID: z.string().describe("OAuth2 client ID"),
  clientSecret: secretValueSchema.describe("OAuth2 client secret"),
  providerURL: z.string().describe("OIDC provider URL"),
  issuerURL: z.string().optional().describe("OIDC issuer URL (defaults to providerURL)"),
  usernameClaim: z.string().optional().describe("JWT claim to use as username"),
});

export const SAMLSchema = z
  .strictObject({
    name: idProviderNameSchema.describe(
      "Identity provider name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
    ),
    kind: z.literal("SAML"),
    enableSignRequest: z
      .boolean()
      .default(false)
      .describe("Enable signing of SAML requests (defaults to false)"),
    metadataURL: z
      .string()
      .optional()
      .describe("URL to fetch SAML metadata (mutually exclusive with rawMetadata)"),
    rawMetadata: z
      .string()
      .optional()
      .describe("Raw SAML metadata XML (mutually exclusive with metadataURL)"),
    defaultRedirectURL: z
      .string()
      .optional()
      .describe("URL to redirect to when SAML ACS receives a response with an empty RelayState."),
  })

  .refine((value) => {
    const hasMetadata = value.metadataURL !== undefined;
    const hasRaw = value.rawMetadata !== undefined;
    return hasMetadata !== hasRaw;
  }, "Provide either metadataURL or rawMetadata");

export const IDTokenSchema = z.strictObject({
  name: idProviderNameSchema.describe(
    "Identity provider name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  kind: z.literal("IDToken"),
  providerURL: z.string().describe("ID token provider URL"),
  issuerURL: z.string().optional().describe("ID token issuer URL"),
  clientID: z.string().describe("Client ID for ID token validation"),
  usernameClaim: z.string().optional().describe("JWT claim to use as username"),
});

export const BuiltinIdPSchema = z.strictObject({
  name: idProviderNameSchema.describe(
    "Identity provider name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  kind: z.literal("BuiltInIdP"),
  namespace: z.string().describe("IdP namespace"),
  clientName: requestStringSchema(GetIdPClientRequestSchema.field.name).describe(
    "OAuth2 client name in the IdP",
  ),
});

export const IdProviderSchema = z.discriminatedUnion("kind", [
  OIDCSchema,
  SAMLSchema,
  IDTokenSchema,
  BuiltinIdPSchema,
]);

export const OAuth2ClientGrantTypeSchema = z
  .union([z.literal("authorization_code"), z.literal("refresh_token")])
  .describe("OAuth2 grant type");

function toDuration(seconds: number | undefined) {
  return seconds ? { seconds: BigInt(seconds), nanos: 0 } : undefined;
}

export const DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS = 86400;
export const DEFAULT_REFRESH_TOKEN_LIFETIME_SECONDS = 604800;

// Unlike toDuration, keeps 0 so the Platform's lower bound rejects it.
function lifetime(seconds: number | undefined) {
  return seconds === undefined ? undefined : { seconds: BigInt(seconds), nanos: 0 };
}

const OAUTH2_CLIENT_CONFIG_KEYS: Readonly<Record<string, string>> = {
  accessTokenLifetime: "accessTokenLifetimeSeconds",
  refreshTokenLifetime: "refreshTokenLifetimeSeconds",
  refreshTokenIdleLifetime: "refreshTokenIdleLifetimeSeconds",
};

const OAUTH2_CLIENT_RULE_KEYS: Readonly<Record<string, string>> = {
  browser_client_cannot_require_dpop: "requireDpop",
  long_refresh_token_lifetime_requires_idle_lifetime: "refreshTokenIdleLifetimeSeconds",
  refresh_token_idle_lifetime_lte_refresh_token_lifetime: "refreshTokenIdleLifetimeSeconds",
  refresh_token_idle_lifetime_gte_access_token_lifetime: "refreshTokenIdleLifetimeSeconds",
};

const OAUTH2_CLIENT_RULE_HINTS: Readonly<Record<string, string>> = {
  refresh_token_idle_lifetime_lte_refresh_token_lifetime: `${DEFAULT_REFRESH_TOKEN_LIFETIME_SECONDS} seconds when not set`,
  refresh_token_idle_lifetime_gte_access_token_lifetime: `${DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS} seconds when not set`,
};

export const OAuth2ClientSchema = z
  .strictObject({
    description: z.string().optional().describe("Client description"),
    grantTypes: z
      .array(OAuth2ClientGrantTypeSchema)
      .default(["authorization_code", "refresh_token"])
      .describe("Allowed OAuth2 grant types"),
    redirectURIs: z
      .array(
        z.union([
          z.templateLiteral(["https://", z.string()]),
          z.templateLiteral(["http://", z.string()]),
          z.templateLiteral([z.string(), ":url"]),
          z.templateLiteral([z.string(), ":url/", z.string()]),
        ]),
      )
      .describe("Allowed redirect URIs"),
    clientType: z
      .union([z.literal("confidential"), z.literal("public"), z.literal("browser")])
      .optional()
      .describe("OAuth2 client type"),
    accessTokenLifetimeSeconds: z
      .number()
      .int()
      .optional()
      .describe("Access token lifetime in seconds (60-86400)"),
    refreshTokenLifetimeSeconds: z
      .number()
      .int()
      .optional()
      .describe(
        "Refresh token lifetime in seconds (60-7776000), counted from the first authorization. A value above 604800 requires refreshTokenIdleLifetimeSeconds",
      ),
    refreshTokenIdleLifetimeSeconds: z
      .number()
      .int()
      .optional()
      .describe(
        "Refresh token idle lifetime in seconds (60-2592000). A refresh token also expires once it has not been used for this long",
      ),
    requireDpop: z
      .boolean()
      .optional()
      .describe("Require DPoP (Demonstrating Proof-of-Possession) for token requests"),
  })
  .superRefine((client, ctx) => {
    addRequestFieldIssues(ctx, client, {
      field: [CreateAuthOAuth2ClientRequestSchema.field.oauth2Client],
      toFieldValue: (value) =>
        oauth2ClientMessage("", {
          ...value,
          accessTokenLifetimeSeconds: lifetime(value.accessTokenLifetimeSeconds),
          refreshTokenLifetimeSeconds: lifetime(value.refreshTokenLifetimeSeconds),
          refreshTokenIdleLifetimeSeconds: lifetime(value.refreshTokenIdleLifetimeSeconds),
        }),
      configKeys: OAUTH2_CLIENT_CONFIG_KEYS,
      ruleKeys: OAUTH2_CLIENT_RULE_KEYS,
      hints: OAUTH2_CLIENT_RULE_HINTS,
    });
  })
  // Not per field: the object-level check reads the lifetimes in seconds.
  .transform((data) => ({
    ...data,
    accessTokenLifetimeSeconds: toDuration(data.accessTokenLifetimeSeconds),
    refreshTokenLifetimeSeconds: toDuration(data.refreshTokenLifetimeSeconds),
    refreshTokenIdleLifetimeSeconds: toDuration(data.refreshTokenIdleLifetimeSeconds),
  }));

export const SCIMAuthorizationSchema = z.strictObject({
  type: z.union([z.literal("oauth2"), z.literal("bearer")]).describe("SCIM authorization type"),
  bearerSecret: secretValueSchema
    .optional()
    .describe("Bearer token secret (required for bearer type)"),
});

export const SCIMAttributeTypeSchema = z
  .union([
    z.literal("string"),
    z.literal("number"),
    z.literal("boolean"),
    z.literal("datetime"),
    z.literal("complex"),
  ])
  .describe("SCIM attribute data type");

export const SCIMAttributeSchema = z.strictObject({
  type: SCIMAttributeTypeSchema.describe("Attribute data type"),
  name: z.string().describe("Attribute name"),
  description: z.string().optional().describe("Attribute description"),
  mutability: z
    .union([z.literal("readOnly"), z.literal("readWrite"), z.literal("writeOnly")])
    .optional()
    .describe("Attribute mutability"),
  required: z.boolean().optional().describe("Whether the attribute is required"),
  multiValued: z.boolean().optional().describe("Whether the attribute can have multiple values"),
  uniqueness: z
    .union([z.literal("none"), z.literal("server"), z.literal("global")])
    .optional()
    .describe("Uniqueness constraint"),
  canonicalValues: z.array(z.string()).nullable().optional().describe("List of canonical values"),
  get subAttributes() {
    return z.array(SCIMAttributeSchema).nullable().optional();
  },
});

const SCIMSchemaSchema = z.strictObject({
  name: z.string().describe("SCIM schema name"),
  attributes: z.array(SCIMAttributeSchema).describe("Schema attributes"),
});

export const SCIMAttributeMappingSchema = z.strictObject({
  tailorDBField: z.string().describe("TailorDB field name to map to"),
  scimPath: z.string().describe("SCIM attribute path"),
});

export const SCIMResourceSchema = z.strictObject({
  name: z.string().describe("SCIM resource name"),
  tailorDBNamespace: z.string().describe("TailorDB namespace for the resource"),
  tailorDBType: z.string().describe("TailorDB table name for the resource"),
  coreSchema: SCIMSchemaSchema.describe("Core SCIM schema definition"),
  attributeMapping: z.array(SCIMAttributeMappingSchema).describe("Attribute mapping configuration"),
});

export const SCIMSchema = z.strictObject({
  machineUserName: z
    .string()
    .describe("Machine user for SCIM operations, one of this Auth service's machineUsers"),
  authorization: SCIMAuthorizationSchema.describe("SCIM authorization configuration"),
  resources: z.array(SCIMResourceSchema).describe("SCIM resource definitions"),
});

export const TenantProviderSchema = z.strictObject({
  namespace: z.string().describe("TailorDB namespace for the tenant table"),
  type: z.string().describe("TailorDB table name for tenants"),
  signatureField: z.string().describe("Field used as the tenant signature"),
});

const UserProfileSchema = z.strictObject({
  namespace: z.string().optional().describe("TailorDB namespace where the user table is defined"),
  type: z
    .custom<TailorDBInstance>()
    .transform(stripTailorDBTypeBuilderHelpers)
    .pipe(TailorDBTypeSchema),
  usernameField: z.string(),
  attributes: z.record(z.string(), z.literal(true)).optional(),
  attributeList: z.array(z.string()).optional(),
});

const ValueOperandSchema: z.ZodType<ValueOperand> = z.union([
  z.string(),
  z.boolean(),
  z.array(z.string()),
  z.array(z.boolean()),
]);

const MachineUserSchema = z.strictObject({
  // null/undefined values mean "attribute not set" and are dropped so
  // downstream (deploy, drift diff) only ever sees concrete values.
  attributes: z
    .record(z.string(), ValueOperandSchema.nullish())
    .transform((attributes) => omitNullishValues(attributes))
    .optional(),
  attributeList: withRequestFieldRules(z.array(z.string()), [
    CreateAuthMachineUserRequestSchema.field.attributes,
  ]).optional(),
});

const BeforeLoginHookSchema = z.strictObject({
  handler: z.function(),
  invoker: z.string(),
});

const AuthConfigBaseSchema = z.strictObject({
  name: requestStringSchema(CreateAuthServiceRequestSchema.field.namespaceName).describe(
    "Auth service name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  hooks: z
    .strictObject({
      beforeLogin: BeforeLoginHookSchema.optional().describe("Before login auth hook"),
    })
    .optional()
    .describe("Auth hooks"),
  machineUsers: z
    .record(requestStringSchema(CreateAuthMachineUserRequestSchema.field.name), MachineUserSchema)
    .optional()
    .describe("Machine user definitions"),
  oauth2Clients: z
    .record(oauth2ClientNameSchema, OAuth2ClientSchema)
    .optional()
    .describe("OAuth2 client definitions"),
  idProvider: IdProviderSchema.optional().describe("Identity provider configuration"),
  scim: SCIMSchema.optional().describe("SCIM provisioning configuration"),
  tenantProvider: TenantProviderSchema.optional().describe("Multi-tenant provider configuration"),
  connections: z
    .record(requestStringSchema(AuthConnectionSchema.field.name), AuthConnectionConfigSchema)
    .optional()
    .describe("Auth connection definitions for external OAuth2 providers"),
  publishSessionEvents: z.boolean().optional().describe("Enable publishing session events"),
});

export const AuthConfigSchema = z.xor(
  [
    AuthConfigBaseSchema.extend({
      userProfile: UserProfileSchema.optional().describe("User profile configuration"),
      machineUserAttributes: z.undefined().optional(),
    }),
    AuthConfigBaseSchema.extend({
      userProfile: z.undefined().optional(),
      machineUserAttributes: z
        .record(z.string(), TailorFieldSchema)
        .describe("Machine user attribute fields"),
    }),
  ],
  {
    error: (iss) => {
      // zod may report error codes not covered by its type definitions
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      if (iss.code !== "invalid_union") return undefined;
      // zod may report error codes not covered by its type definitions
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      if (iss.errors.length < 2) return undefined;
      const isOnlyMutexViolation = iss.errors.every((variantErrors) =>
        variantErrors.every(
          (e) =>
            e.path.length === 1 &&
            (e.path[0] === "userProfile" || e.path[0] === "machineUserAttributes"),
        ),
      );
      if (isOnlyMutexViolation) {
        return "Specify either `userProfile` or `machineUserAttributes`, not both.";
      }
      return undefined;
    },
  },
);
