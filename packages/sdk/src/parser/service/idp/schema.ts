import { CreateIdPServiceRequestSchema } from "@tailor-platform/tailor-proto/idp_pb";
import {
  IdPClientSchema,
  IdPEmailConfigSchema as IdPEmailConfigProtoSchema,
} from "@tailor-platform/tailor-proto/idp_resource_pb";
import { z } from "zod";
import { addRequestFieldIssues, withRequestFieldRules } from "#/parser/proto-rules";
import { nameSchema, withPlaceholderOriginsStandIn } from "#/parser/service/common";
import { ALL_EMAIL_DOMAINS, DEPLOY_REPORTED_RULE_IDS } from "#/parser/service/idp/email-domains";
import type { DescField } from "@bufbuild/protobuf";

/**
 * Normalize IdPGqlOperationsConfig (alias or object) to IdPGqlOperations object.
 * "query" alias expands to read-only mode: every mutation is disabled while
 * queries (`read`, `requestMfaSettingsUrl`) stay enabled.
 * @param config - The config to normalize
 * @returns The normalized IdPGqlOperations object
 */
function normalizeIdPGqlOperations(
  config:
    | "query"
    | {
        create?: boolean | undefined;
        update?: boolean | undefined;
        delete?: boolean | undefined;
        read?: boolean | undefined;
        sendPasswordResetEmail?: boolean | undefined;
        requestMfaSettingsUrl?: boolean | undefined;
        unenrollMfa?: boolean | undefined;
      },
) {
  if (config === "query") {
    return {
      create: false,
      update: false,
      delete: false,
      read: true,
      sendPasswordResetEmail: false,
      requestMfaSettingsUrl: true,
      unenrollMfa: false,
    };
  }
  return config;
}

/**
 * Zod schema for IdPGqlOperations configuration with normalization transform.
 * Accepts "query" alias or detailed object, normalizes to IdPGqlOperations object.
 */
export const IdPGqlOperationsSchema = z
  .union([
    z.literal("query"),
    z.strictObject({
      create: z.boolean().optional().describe("Enable _createUser mutation (default: true)"),
      update: z.boolean().optional().describe("Enable _updateUser mutation (default: true)"),
      delete: z.boolean().optional().describe("Enable _deleteUser mutation (default: true)"),
      read: z.boolean().optional().describe("Enable _users and _user queries (default: true)"),
      sendPasswordResetEmail: z
        .boolean()
        .optional()
        .describe("Enable _sendPasswordResetEmail mutation (default: true)"),
      requestMfaSettingsUrl: z
        .boolean()
        .optional()
        .describe("Enable _requestMfaSettingsUrl query (default: true)"),
      unenrollMfa: z.boolean().optional().describe("Enable _unenrollMfa mutation (default: true)"),
    }),
  ])
  .describe(
    "Configuration for GraphQL operations on IdP users.\nAll operations are enabled by default (undefined or true = enabled, false = disabled).",
  )
  .transform((val) => normalizeIdPGqlOperations(val));

export const IdPLangSchema = z.enum(["en", "ja"]).describe("IdP UI language");

const POLICY_RULE_KEYS: Readonly<Record<string, string>> = {
  password_length_consistency: "passwordMinLength",
  allowed_email_domains_requires_email_identifier: "allowedEmailDomains",
  all_email_domains_is_exclusive: "allowedEmailDomains",
  allow_google_oauth_requires_email_identifier: "allowGoogleOauth",
  allow_google_oauth_requires_allowed_email_domains: "allowGoogleOauth",
  allow_microsoft_oauth_requires_email_identifier: "allowMicrosoftOauth",
  allow_microsoft_oauth_requires_disable_password_auth: "allowMicrosoftOauth",
  allow_microsoft_oauth_requires_allowed_email_domains: "allowMicrosoftOauth",
  disable_password_auth_requires_oauth: "disablePasswordAuth",
  disable_password_auth_conflicts_with_self_password_reset: "disablePasswordAuth",
  require_mfa_requires_enable_mfa: "requireMfa",
  enable_mfa_requires_allowed_return_origins: "enableMfa",
};

const ALL_DOMAINS_HINT = `["${ALL_EMAIL_DOMAINS}"] to allow every domain`;

const POLICY_RULE_HINTS: Readonly<Record<string, string>> = {
  allow_google_oauth_requires_allowed_email_domains: ALL_DOMAINS_HINT,
  allow_microsoft_oauth_requires_allowed_email_domains: ALL_DOMAINS_HINT,
  password_min_length_range: "write 0 by omitting passwordMinLength",
  password_max_length_range: "write 0 by omitting passwordMaxLength",
};

// The Platform turns 0 into its default length, so 0 is written by omitting the field.
const passwordLengthSchema = (key: string) =>
  z
    .number()
    .int()
    .refine((length) => length !== 0, {
      message: `${key} must not be 0; omit it to use the default`,
    });

export const IdPUserAuthPolicySchema = z
  .strictObject({
    useNonEmailIdentifier: z
      .boolean()
      .optional()
      .describe("Use non-email identifier for usernames"),
    allowSelfPasswordReset: z
      .boolean()
      .optional()
      .describe("Allow users to reset their own passwords"),
    passwordRequireUppercase: z
      .boolean()
      .optional()
      .describe("Require uppercase letters in passwords"),
    passwordRequireLowercase: z
      .boolean()
      .optional()
      .describe("Require lowercase letters in passwords"),
    passwordRequireNonAlphanumeric: z
      .boolean()
      .optional()
      .describe("Require non-alphanumeric characters in passwords"),
    passwordRequireNumeric: z
      .boolean()
      .optional()
      .describe("Require numeric characters in passwords"),
    passwordMinLength: passwordLengthSchema("passwordMinLength")
      .optional()
      .describe("Minimum password length (6-30)"),
    passwordMaxLength: passwordLengthSchema("passwordMaxLength")
      .optional()
      .describe("Maximum password length (6-4096)"),
    allowedEmailDomains: z
      .array(z.string())
      // The Platform compares entries as written; entries differing only in case are still one domain.
      .refine(
        (domains) => new Set(domains.map((d) => d.toLowerCase())).size === new Set(domains).size,
        { message: "allowedEmailDomains entries must be unique, compared case-insensitively" },
      )
      .optional()
      .describe(
        `Restrict registration to these email domains. Required unless useNonEmailIdentifier is true. A lone ${ALL_EMAIL_DOMAINS} entry allows every domain`,
      ),
    allowGoogleOauth: z.boolean().optional().describe("Enable Google OAuth login"),
    allowMicrosoftOauth: z.boolean().optional().describe("Enable Microsoft OAuth login"),
    disablePasswordAuth: z.boolean().optional().describe("Disable password-based authentication"),
    enableMfa: z
      .boolean()
      .optional()
      .describe("Make TOTP MFA available for users in this namespace"),
    requireMfa: z
      .boolean()
      .optional()
      .describe(
        "Require TOTP MFA enrollment and challenge for password-authenticated users (requires enableMfa)",
      ),
    allowedReturnOrigins: z
      .array(z.string())
      .optional()
      .describe(
        "Application origins (scheme + host + optional port), or static-website placeholders like `<name>:url`, allowed as MFA self-service return targets. At most 50, each listed once and at most 253 characters",
      ),
    mfaIssuer: z
      .string()
      .optional()
      .describe("Label shown next to the user account in authenticator apps"),
  })
  .superRefine((policy, ctx) => {
    addRequestFieldIssues(ctx, policy, {
      field: [CreateIdPServiceRequestSchema.field.userAuthPolicy],
      toFieldValue: (value) => ({
        ...value,
        allowedReturnOrigins: withPlaceholderOriginsStandIn(value.allowedReturnOrigins ?? []),
      }),
      skip: (violation) => DEPLOY_REPORTED_RULE_IDS.has(violation.ruleId),
      ruleKeys: POLICY_RULE_KEYS,
      hints: POLICY_RULE_HINTS,
    });
  });

const emailFieldSchema = (field: DescField) => withRequestFieldRules(z.string(), [field]);

export const IdPEmailConfigSchema = z
  .strictObject({
    fromName: emailFieldSchema(IdPEmailConfigProtoSchema.field.fromName)
      .optional()
      .describe("Default sender display name for emails"),
    passwordResetSubject: emailFieldSchema(IdPEmailConfigProtoSchema.field.passwordResetSubject)
      .optional()
      .describe("Default subject for password reset emails"),
  })

  .describe("Namespace-level email configuration defaults");

const IdPPermissionOperandSchema = z.union([
  z.string(),
  z.boolean(),
  z.array(z.string()).readonly(),
  z.array(z.boolean()).readonly(),
  z.strictObject({ user: z.string() }),
  z.strictObject({ idpUser: z.enum(["id", "name", "disabled"]) }),
  z.strictObject({ oldIdpUser: z.enum(["id", "name", "disabled"]) }),
  z.strictObject({ newIdpUser: z.enum(["id", "name", "disabled"]) }),
]);

const IdPPermissionOperatorSchema = z.enum(["=", "!=", "in", "not in"]);

const IdPPermissionConditionSchema = z
  .tuple([IdPPermissionOperandSchema, IdPPermissionOperatorSchema, IdPPermissionOperandSchema])
  .readonly();

const IdPActionPermissionSchema = z.union([
  // Object format: { conditions, description?, permit? }
  z.strictObject({
    conditions: z.union([
      IdPPermissionConditionSchema,
      z.array(IdPPermissionConditionSchema).readonly(),
    ]),
    description: z.string().optional(),
    permit: z.boolean().optional(),
  }),
  // Single condition tuple: [operand, operator, operand]
  z
    .tuple([IdPPermissionOperandSchema, IdPPermissionOperatorSchema, IdPPermissionOperandSchema])
    .readonly(),
  // Single condition tuple with permit: [operand, operator, operand, permit]
  z
    .tuple([
      IdPPermissionOperandSchema,
      IdPPermissionOperatorSchema,
      IdPPermissionOperandSchema,
      z.boolean(),
    ])
    .readonly(),
  // Multiple conditions with optional trailing permit
  z
    .array(z.union([IdPPermissionConditionSchema, z.boolean()]))
    .refine(
      (arr) => {
        const boolIndex = arr.findIndex((item) => typeof item === "boolean");
        return boolIndex === -1 || boolIndex === arr.length - 1;
      },
      { message: "Boolean permit flag must only appear at the end" },
    )
    .readonly(),
]);

export const IdPPermissionSchema = z
  .strictObject({
    create: z.array(IdPActionPermissionSchema).readonly(),
    read: z.array(IdPActionPermissionSchema).readonly(),
    update: z.array(IdPActionPermissionSchema).readonly(),
    delete: z.array(IdPActionPermissionSchema).readonly(),
    sendPasswordResetEmail: z.array(IdPActionPermissionSchema).readonly().optional(),
    unenrollMfa: z.array(IdPActionPermissionSchema).readonly().optional(),
  })

  .describe("Per-operation permission policies for IdP users");

export const IdPSchema = z
  .strictObject({
    name: nameSchema(CreateIdPServiceRequestSchema.field.namespaceName).describe(
      "IdP service name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
    ),
    authorization: z
      .union([z.literal("insecure"), z.literal("loggedIn"), z.strictObject({ cel: z.string() })])
      .optional()
      .describe("Authorization mode for IdP API access"),
    clients: z
      .array(nameSchema(IdPClientSchema.field.name))
      .describe("OAuth2 client names that can use this IdP"),
    lang: IdPLangSchema.optional().describe("UI language for IdP pages"),
    userAuthPolicy: IdPUserAuthPolicySchema.transform((input) =>
      // transform input may be undefined before schema parse
      // oxlint-disable-next-line typescript/no-unnecessary-condition
      IdPUserAuthPolicySchema.parse(input ?? {}),
    )
      .optional()
      .describe("User authentication policy configuration"),
    publishEvents: z.boolean().optional().describe("Enable publishing user lifecycle events"),
    gqlOperations: IdPGqlOperationsSchema.optional().describe(
      "Configure which GraphQL operations are enabled",
    ),
    emailConfig: IdPEmailConfigSchema.optional().describe(
      "Namespace-level email configuration defaults",
    ),
    permission: IdPPermissionSchema.optional().describe(
      "Per-operation permission policies for IdP users",
    ),
  })

  .refine(
    (data) =>
      !data.userAuthPolicy?.enableMfa ||
      data.gqlOperations?.unenrollMfa === false ||
      (data.permission !== undefined && data.permission.unenrollMfa !== undefined),
    {
      message:
        "permission.unenrollMfa must be set explicitly when userAuthPolicy.enableMfa is true (set [{ conditions: [...], permit: true }] to allow, or [] to deny all). permission itself must also be defined. The requirement is only relaxed when gqlOperations.unenrollMfa is false.",
      path: ["permission", "unenrollMfa"],
    },
  )
  .refine(
    (data) =>
      !data.permission ||
      data.userAuthPolicy?.disablePasswordAuth === true ||
      data.gqlOperations?.sendPasswordResetEmail === false ||
      data.permission.sendPasswordResetEmail !== undefined,
    {
      message:
        "permission.sendPasswordResetEmail must be set explicitly when password authentication is enabled (set [{ conditions: [...], permit: true }] to allow, or [] to deny; only optional when userAuthPolicy.disablePasswordAuth is true or gqlOperations.sendPasswordResetEmail is false)",
      path: ["permission", "sendPasswordResetEmail"],
    },
  );
