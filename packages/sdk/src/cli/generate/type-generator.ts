import * as fs from "node:fs";
import * as path from "pathe";
import { readStringEnv } from "#/cli/args/env-vars";
import { isContentMapperEnabled } from "#/cli/config/content-mapper-config";
import { idpConfigList } from "#/cli/config/idp-config";
import { errorToJson, type ErrorEnvelope } from "#/cli/errors/error-json";
import { logger } from "#/cli/ui/logger";
import ml from "#/utils/multiline";
import type { LoadedWorkspaceConfig, ResolvedEnvAppConfig } from "#/cli/config/config-loader";
import type { AppConfig } from "#/configure/config/types";

interface AttributeTypeInfo {
  type: string;
  optional?: boolean | undefined;
}

interface AttributesConfig {
  [key: string]: AttributeTypeInfo;
}

/** One app's `defaultDateRepresentation` and `defaultDecimalRepresentation`, keyed by its name in the generated registries. */
interface RepresentationEntry {
  appName: string;
  defaultDateRepresentation: AppConfig["defaultDateRepresentation"];
  defaultDecimalRepresentation: AppConfig["defaultDecimalRepresentation"];
}

interface ExtractedAttributes {
  /** Attribute configuration */
  attributes?: AttributesConfig | undefined;
  /** Registered machine user names (used to narrow `invoker` strings) */
  machineUserNames?: string[] | undefined;
  /** Registered IdP names (used to narrow `idpUser*Trigger({ idp })` strings) */
  idpNames?: string[] | undefined;
  /** Registered auth connection names (used to narrow `getConnectionToken()` strings) */
  connectionNames?: string[] | undefined;
  /** Registered AI Gateway names (used to narrow `aigateway.get()` strings) */
  aiGatewayNames?: string[] | undefined;
  /** Registered auth namespace names (used to narrow AI Gateway `authNamespace` and `authAccessToken*Trigger({ auth })` strings) */
  authNamespaceNames?: string[] | undefined;
  /** Registered Secret Manager vault names mapped to their secret names (used to narrow `secretmanager.getSecret()`/`getSecrets()` strings) */
  secretVaultNames?: Record<string, string[]> | undefined;
}

interface TypeDefinitionInput extends ExtractedAttributes {
  /** Environment configuration */
  env?: Record<string, string | number | boolean> | undefined;
  /** The app's `defaultDateRepresentation`, `defaultDecimalRepresentation`, and name, recorded as one registry key (used to type `t.date()`/`t.datetime()`/`t.time()`/`t.decimal()` fields that omit `as`) */
  representations?: RepresentationEntry | undefined;
}

type AttributeFieldLike = {
  type?: string | undefined;
  metadata?:
    | {
        array?: boolean | undefined;
        allowedValues?: Array<{ value: string }> | undefined;
        required?: boolean | undefined;
      }
    | undefined;
};

/**
 * Extract attribute definitions from the app config for user-defined typing.
 * @param config - Application config to inspect
 * @returns Extracted attributes and registered names
 * @internal
 */
export function extractAttributesFromConfig(config: AppConfig): ExtractedAttributes {
  return collectAttributesFromConfig(config);
}

// Quote generated keys only when they aren't valid TypeScript identifiers — matches
// the formatter (oxfmt) output so subsequent format passes are no-ops.
const isValidIdentifier = (s: string): boolean => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(s);

/**
 * Generate the contents of the user-defined type definition file.
 * @param input - Attributes, env, registered names, and representations to declare
 * @returns Generated type definition source
 */
export function generateTypeDefinition(input: TypeDefinitionInput): string {
  const {
    attributes,
    env,
    machineUserNames,
    idpNames,
    connectionNames,
    aiGatewayNames,
    authNamespaceNames,
    secretVaultNames,
    representations,
  } = input;

  // Generate Attributes interface
  // attributes values carry a type string representation (e.g., "string", "boolean", "string[]")
  // and whether the underlying field is optional, so the key mirrors that optionality.
  const attributeFields = attributes
    ? Object.entries(attributes)
        .map(([key, { type, optional }]) => `    ${key}${optional ? "?" : ""}: ${type};`)
        .join("\n")
    : "";

  const attributesBody =
    !attributes || Object.keys(attributes).length === 0
      ? "{}"
      : `{
${attributeFields}
  }`;

  // Generate Env interface.
  // Emit the value's type, never the value itself — a literal would leak the
  // configured value into this generated file.
  const envFields = env
    ? Object.entries(env)
        .map(
          ([key, value]) =>
            `    ${isValidIdentifier(key) ? key : JSON.stringify(key)}: ${typeof value};`,
        )
        .join("\n")
    : "";

  const envBody =
    !env || Object.keys(env).length === 0
      ? "{}"
      : `{
${envFields}
  }`;

  // Generate MachineUserNameRegistry interface.
  const machineUserFields = machineUserNames?.length
    ? machineUserNames
        .map((name) => `    ${isValidIdentifier(name) ? name : JSON.stringify(name)}: true;`)
        .join("\n")
    : "";

  const machineUserBody =
    !machineUserNames || machineUserNames.length === 0
      ? "{}"
      : `{
${machineUserFields}
  }`;

  // Generate IdpNameRegistry interface (same quoting rules as machine users).
  const idpNameFields = idpNames?.length
    ? idpNames
        .map((name) => `    ${isValidIdentifier(name) ? name : JSON.stringify(name)}: true;`)
        .join("\n")
    : "";

  const idpNameBody =
    !idpNames || idpNames.length === 0
      ? "{}"
      : `{
${idpNameFields}
  }`;

  // Generate ConnectionNameRegistry interface (same quoting rules as machine users).
  const connectionNameFields = connectionNames?.length
    ? connectionNames
        .map((name) => `    ${isValidIdentifier(name) ? name : JSON.stringify(name)}: true;`)
        .join("\n")
    : "";

  const connectionNameBody =
    !connectionNames || connectionNames.length === 0
      ? "{}"
      : `{
${connectionNameFields}
  }`;

  // Generate AIGatewayNameRegistry interface (same quoting rules as machine users).
  const aiGatewayNameFields = aiGatewayNames?.length
    ? aiGatewayNames
        .map((name) => `    ${isValidIdentifier(name) ? name : JSON.stringify(name)}: true;`)
        .join("\n")
    : "";

  const aiGatewayNameBody =
    !aiGatewayNames || aiGatewayNames.length === 0
      ? "{}"
      : `{
${aiGatewayNameFields}
  }`;

  // Generate AuthNamespaceNameRegistry interface (same quoting rules as machine users).
  const authNamespaceNameFields = authNamespaceNames?.length
    ? authNamespaceNames
        .map((name) => `    ${isValidIdentifier(name) ? name : JSON.stringify(name)}: true;`)
        .join("\n")
    : "";

  const authNamespaceNameBody =
    !authNamespaceNames || authNamespaceNames.length === 0
      ? "{}"
      : `{
${authNamespaceNameFields}
  }`;

  // Generate SecretVaultNameRegistry interface. Each field's value is a union of
  // that vault's secret *names*, never the secret values — a value would leak the
  // configured secret into this generated file (same reasoning as Env above).
  const secretVaultEntries = secretVaultNames ? Object.entries(secretVaultNames) : [];
  const secretVaultFields = secretVaultEntries.length
    ? secretVaultEntries
        .map(([vault, names]) => {
          const key = isValidIdentifier(vault) ? vault : JSON.stringify(vault);
          const union = names.length
            ? names.map((name) => JSON.stringify(name)).join(" | ")
            : "never";
          return `    ${key}: ${union};`;
        })
        .join("\n")
    : "";

  const secretVaultBody =
    secretVaultEntries.length === 0
      ? "{}"
      : `{
${secretVaultFields}
  }`;

  // Generate the DateRepresentationRegistry and DecimalRepresentationRegistry
  // interfaces: one entry per application, keyed by its name, recording the
  // setting (or "unset").
  const registryBody = (setting: string | undefined) =>
    representations
      ? `{
    ${isValidIdentifier(representations.appName) ? representations.appName : JSON.stringify(representations.appName)}: ${JSON.stringify(setting ?? "unset")};
  }`
      : "{}";
  const dateRepresentationBody = registryBody(representations?.defaultDateRepresentation);
  const decimalRepresentationBody = registryBody(representations?.defaultDecimalRepresentation);

  return ml /* ts */ `
// This file is auto-generated by @tailor-platform/sdk
// Do not edit this file manually
// Regenerated automatically when running 'tailor deploy' or 'tailor generate'

declare module "@tailor-platform/sdk" {
  interface Attributes ${attributesBody}
  interface Env ${envBody}
  interface MachineUserNameRegistry ${machineUserBody}
  interface IdpNameRegistry ${idpNameBody}
  interface ConnectionNameRegistry ${connectionNameBody}
  interface AIGatewayNameRegistry ${aiGatewayNameBody}
  interface AuthNamespaceNameRegistry ${authNamespaceNameBody}
  interface SecretVaultNameRegistry ${secretVaultBody}
  interface DateRepresentationRegistry ${dateRepresentationBody}
  interface DecimalRepresentationRegistry ${decimalRepresentationBody}
}

export {};

`;
}

function collectAttributesFromConfig(config: AppConfig): ExtractedAttributes {
  return {
    ...collectServiceNames(
      idpConfigList(config.idp).map((idp) => idp.name),
      config,
    ),
    ...collectAuthAttributes(config.auth),
  };
}

function uniqueNames(names: readonly string[]): string[] | undefined {
  return names.length ? [...new Set(names)] : undefined;
}

function collectServiceNames(
  idpNameList: readonly string[],
  config: Pick<AppConfig, "aiGateways" | "secrets">,
): Pick<ExtractedAttributes, "idpNames" | "aiGatewayNames" | "secretVaultNames"> {
  // De-duplicate IdP names so duplicates in config don't emit duplicate
  // `IdpNameRegistry` keys (which would be invalid TypeScript).
  const idpNames = uniqueNames(idpNameList);

  // De-duplicate AI Gateway names for the same reason.
  const aiGatewayNames = uniqueNames((config.aiGateways ?? []).map((gateway) => gateway.name));

  // Extract Secret Manager vault -> secret *name* mapping. Only `Object.keys()` of
  // each vault, never its values — a value is the configured secret itself.
  const secretVaultNames = config.secrets
    ? Object.fromEntries(
        Object.entries(config.secrets.vaults).map(([vault, secrets]) => [
          vault,
          Object.keys(secrets),
        ]),
      )
    : undefined;

  return { idpNames, aiGatewayNames, secretVaultNames };
}

type AuthAttributes = Pick<
  ExtractedAttributes,
  "attributes" | "machineUserNames" | "connectionNames" | "authNamespaceNames"
>;

function collectAuthAttributes(auth: AppConfig["auth"]): AuthAttributes {
  const authNamespaceNames =
    auth && typeof auth === "object" && typeof auth.name === "string" ? [auth.name] : undefined;

  if (!auth || typeof auth !== "object") {
    return { authNamespaceNames };
  }

  // Extract machine user names from auth.machineUsers (available regardless of userProfile vs. machineUserAttributes)
  const machineUsersObj = (auth as { machineUsers?: Record<string, unknown> | undefined })
    .machineUsers;
  const machineUserNames =
    machineUsersObj && typeof machineUsersObj === "object"
      ? Object.keys(machineUsersObj)
      : undefined;

  // Extract connection names from auth.connections (available regardless of userProfile vs. machineUserAttributes)
  const connectionsObj = (auth as { connections?: Record<string, unknown> | undefined })
    .connections;
  const connectionNames =
    connectionsObj && typeof connectionsObj === "object" ? Object.keys(connectionsObj) : undefined;

  const inferAttributeType = (field?: AttributeFieldLike): AttributeTypeInfo => {
    const type = field?.type;
    const metadata = field?.metadata;

    // Default to string if no metadata
    if (!metadata) {
      return { type: "string" };
    }

    let typeStr = "string";

    if (type === "boolean") {
      typeStr = "boolean";
    } else if (type === "enum" && metadata.allowedValues) {
      // Generate union type from enum values
      typeStr = metadata.allowedValues.map((v) => `"${v.value}"`).join(" | ");
    }

    // Add array suffix if needed
    if (metadata.array) {
      typeStr = typeStr.includes(" | ") ? `(${typeStr})[]` : `${typeStr}[]`;
    }

    return { type: typeStr, optional: metadata.required === false };
  };

  // Check if auth has userProfile with attributes
  if ("userProfile" in auth) {
    const userProfile = (
      auth as {
        userProfile?:
          | {
              type?:
                | {
                    fields?: Record<string, AttributeFieldLike> | undefined;
                  }
                | undefined;
              attributes?: Record<string, true> | undefined;
              tenantIdField?: string | undefined;
            }
          | undefined;
      }
    ).userProfile;

    const selectedAttributes = userProfile?.attributes;
    const fields = userProfile?.type?.fields;

    // Convert attributes to AttributesConfig by inferring types from field metadata
    const tenantIdField = userProfile?.tenantIdField;
    const attributes: AttributesConfig | undefined =
      selectedAttributes || tenantIdField
        ? {
            ...Object.keys(selectedAttributes ?? {}).reduce((acc, key) => {
              acc[key] = inferAttributeType(fields?.[key]);
              return acc;
            }, {} as AttributesConfig),
            ...(tenantIdField
              ? { tenantId: { ...inferAttributeType(fields?.[tenantIdField]), optional: true } }
              : {}),
          }
        : undefined;

    return {
      attributes,
      machineUserNames,
      connectionNames,
      authNamespaceNames,
    };
  }

  if ("machineUserAttributes" in auth) {
    const machineUserAttributes = (
      auth as {
        machineUserAttributes?: Record<string, AttributeFieldLike> | undefined;
      }
    ).machineUserAttributes;

    if (!machineUserAttributes) {
      return {
        machineUserNames,
        connectionNames,
        authNamespaceNames,
      };
    }

    const attributes = Object.entries(machineUserAttributes).reduce((acc, [key, field]) => {
      acc[key] = inferAttributeType(field);
      return acc;
    }, {} as AttributesConfig);

    return {
      attributes,
      machineUserNames,
      connectionNames,
      authNamespaceNames,
    };
  }

  return {
    machineUserNames,
    connectionNames,
    authNamespaceNames,
  };
}

/**
 * Generate the contents of the user-defined type definition file for an app config.
 * @param config - Application config with resolved `env` values
 * @param extracted - Names and attributes already extracted from `config`; extracted here when omitted
 * @returns Generated type definition source
 */
export function generateTypeDefinitionFromConfig(
  config: ResolvedEnvAppConfig,
  extracted: ExtractedAttributes = extractAttributesFromConfig(config),
): string {
  return generateTypeDefinition({
    ...extracted,
    env: config.env,
    representations: {
      appName: config.name,
      defaultDateRepresentation: config.defaultDateRepresentation,
      defaultDecimalRepresentation: config.defaultDecimalRepresentation,
    },
  });
}

/** Key under which a workspace config records its `defaultDateRepresentation`. */
const WORKSPACE_DATE_REPRESENTATION_KEY = "workspace";

// Nothing tells which Auth service a principal signed in through, so its attributes may be any one's.
function mergeAttributes(
  perAuth: ReadonlyArray<AttributesConfig | undefined>,
): AttributesConfig | undefined {
  if (perAuth.length <= 1) return perAuth[0];
  const keys = [...new Set(perAuth.flatMap((attributes) => Object.keys(attributes ?? {})))];
  if (keys.length === 0) return undefined;
  return Object.fromEntries(
    keys.map((key) => {
      const infos = perAuth.map((attributes) => attributes?.[key]);
      const types = [...new Set(infos.flatMap((info) => (info ? [info.type] : [])))];
      const optional = infos.some((info) => info === undefined || info.optional === true);
      return [key, { type: types.join(" | "), optional }];
    }),
  );
}

/**
 * Extract the names and attributes of a workspace config for user-defined typing.
 * @param workspace - Workspace loaded from a `defineWorkspace()` or `defineApp()` config
 * @returns Extracted names and attributes of every service the workspace declares
 */
function extractAttributesFromWorkspace(workspace: LoadedWorkspaceConfig): ExtractedAttributes {
  const auths = Object.values(workspace.auth).map((auth) => collectAuthAttributes(auth));
  return {
    ...collectServiceNames(
      Object.values(workspace.idp).map((idp) => idp.name),
      workspace,
    ),
    attributes: mergeAttributes(auths.map(({ attributes }) => attributes)),
    machineUserNames: uniqueNames(auths.flatMap(({ machineUserNames }) => machineUserNames ?? [])),
    connectionNames: uniqueNames(auths.flatMap(({ connectionNames }) => connectionNames ?? [])),
    authNamespaceNames: uniqueNames(
      auths.flatMap(({ authNamespaceNames }) => authNamespaceNames ?? []),
    ),
  };
}

/**
 * Generate the contents of the user-defined type definition file for a workspace config.
 * @param workspace - Workspace loaded from a `defineWorkspace()` or `defineApp()` config
 * @param extracted - Names and attributes already extracted from `workspace`; extracted here when omitted
 * @returns Generated type definition source
 */
export function generateTypeDefinitionFromWorkspace(
  workspace: LoadedWorkspaceConfig,
  extracted: ExtractedAttributes = extractAttributesFromWorkspace(workspace),
): string {
  return generateTypeDefinition({
    ...extracted,
    env: workspace.env,
    representations: {
      appName: WORKSPACE_DATE_REPRESENTATION_KEY,
      defaultDateRepresentation: workspace.defaultDateRepresentation,
      defaultDecimalRepresentation: workspace.defaultDecimalRepresentation,
    },
  });
}

/**
 * Resolve the output path for the generated type definition file.
 *
 * When the `TAILOR_DTS_PATH` environment variable is set, the value is
 * used as the output path (resolved relative to cwd when relative).
 * Otherwise, the file is written next to the config file as `tailor.d.ts`.
 * @param configPath - Path to Tailor config file
 * @returns Absolute path to the type definition file
 */
export function resolveTypeDefinitionPath(configPath: string): string {
  const envPath = readStringEnv("TAILOR_DTS_PATH");
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(path.dirname(path.resolve(configPath)), "tailor.d.ts");
}

/**
 * Options for generating user type definitions
 */
export interface GenerateUserTypesOptions {
  /** Application config with resolved `env` values */
  config: ResolvedEnvAppConfig;
  /** Path to Tailor config file */
  configPath: string;
}

/** Whether user type definitions were written, and why not when they were not. */
export type GenerateUserTypesResult =
  | {
      written: true;
      /** The file the definitions were written to */
      path: string;
    }
  | {
      written: false;
      /**
       * `tsconfig.json` enables the content mapper, so TypeScript reads the definitions from the config.
       *
       * **Beta:** This API may change in future releases.
       */
      reason: "contentMapper";
      /** An old definitions file that is no longer updated; left out when none exists */
      stalePath?: string;
    }
  | {
      written: false;
      /** Generating or writing the definitions failed; the failure is also logged */
      reason: "failed";
      /** The failure, as `--json` prints an error */
      error: ErrorEnvelope["error"];
    };

/**
 * Generate user type definitions from the app config and write them to disk.
 * Writes nothing when `tsconfig.json` enables the content mapper for this config
 * (unless `TAILOR_DTS_PATH` is set), since TypeScript then reads the definitions
 * from the config itself; it only warns when an old file remains.
 * A failure is logged and returned rather than thrown.
 * @param options - Generation options
 * @returns Whether the definitions were written
 */
export async function generateUserTypes(
  options: GenerateUserTypesOptions,
): Promise<GenerateUserTypesResult> {
  const { config, configPath } = options;
  return writeUserTypes(configPath, () => {
    const extracted = extractAttributesFromConfig(config);
    return {
      extracted,
      env: config.env,
      content: generateTypeDefinitionFromConfig(config, extracted),
    };
  });
}

/**
 * Options for generating the user type definitions of a workspace config
 *
 * **Beta:** This API may change in future releases.
 */
export interface GenerateWorkspaceUserTypesOptions {
  /** Workspace loaded from a `defineWorkspace()` or `defineApp()` config */
  workspace: LoadedWorkspaceConfig;
}

/**
 * Generate user type definitions from a workspace config and write them to disk, as
 * {@link generateUserTypes} does for an app config.
 * Writes nothing when `tsconfig.json` enables the content mapper for this config
 * (unless `TAILOR_DTS_PATH` is set), since TypeScript then reads the definitions
 * from the config itself; it only warns when an old file remains.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Generation options
 * @returns Whether the definitions were written
 */
export async function generateWorkspaceUserTypes(
  options: GenerateWorkspaceUserTypesOptions,
): Promise<GenerateUserTypesResult> {
  const { workspace } = options;
  return writeUserTypes(workspace.path, () => {
    const extracted = extractAttributesFromWorkspace(workspace);
    return {
      extracted,
      env: workspace.env,
      content: generateTypeDefinitionFromWorkspace(workspace, extracted),
    };
  });
}

interface UserTypes {
  extracted: ExtractedAttributes;
  env: Record<string, string | number | boolean> | undefined;
  content: string;
}

async function writeUserTypes(
  configPath: string,
  build: () => UserTypes,
): Promise<GenerateUserTypesResult> {
  try {
    if (!readStringEnv("TAILOR_DTS_PATH") && isContentMapperEnabled(configPath)) {
      const existing = resolveTypeDefinitionPath(configPath);
      if (!fs.existsSync(existing)) return { written: false, reason: "contentMapper" };
      logger.warn(
        `${path.relative(process.cwd(), existing)} is no longer updated because tsconfig.json enables the content mapper; delete it, since it keeps names you removed from the config, and enable the content mapper in every tsconfig project that reads it`,
      );
      return { written: false, reason: "contentMapper", stalePath: existing };
    }
    const { extracted, env, content: typeDefContent } = build();
    const {
      attributes,
      machineUserNames,
      idpNames,
      connectionNames,
      aiGatewayNames,
      authNamespaceNames,
      secretVaultNames,
    } = extracted;
    if (attributes) {
      logger.debug(`Extracted Attributes: ${JSON.stringify(attributes)}`);
    } else {
      logger.debug("No attributes found in configuration");
    }
    if (machineUserNames?.length) {
      logger.debug(`Extracted MachineUserNames: ${JSON.stringify(machineUserNames)}`);
    }
    if (idpNames?.length) {
      logger.debug(`Extracted IdpNames: ${JSON.stringify(idpNames)}`);
    }
    if (connectionNames?.length) {
      logger.debug(`Extracted ConnectionNames: ${JSON.stringify(connectionNames)}`);
    }
    if (aiGatewayNames?.length) {
      logger.debug(`Extracted AIGatewayNames: ${JSON.stringify(aiGatewayNames)}`);
    }
    if (authNamespaceNames?.length) {
      logger.debug(`Extracted AuthNamespaceNames: ${JSON.stringify(authNamespaceNames)}`);
    }
    if (secretVaultNames && Object.keys(secretVaultNames).length) {
      // Names only, never secret values.
      logger.debug(`Extracted SecretVaultNames: ${JSON.stringify(secretVaultNames)}`);
    }

    if (env) {
      logger.debug(`Extracted Env: ${JSON.stringify(env)}`);
    }

    const outputPath = resolveTypeDefinitionPath(configPath);

    // Write to file
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, typeDefContent);
    const relativePath = path.relative(process.cwd(), outputPath);
    logger.newline();
    logger.success(`Generated type definitions: ${relativePath}`, {
      mode: "plain",
    });
    return { written: true, path: outputPath };
  } catch (error) {
    logger.error("Error generating types");
    logger.error(String(error));
    // Don't throw - this should not block apply/generate
    return {
      written: false,
      reason: "failed",
      error: errorToJson(error, { includeStack: logger.verbose }).error,
    };
  }
}
