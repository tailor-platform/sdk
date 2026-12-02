import * as fs from "node:fs";
import * as path from "pathe";
import { isContentMapperEnabled } from "#/cli/shared/content-mapper-config";
import { idpConfigList } from "#/cli/shared/idp-config";
import { logger } from "#/cli/shared/logger";
import ml from "#/utils/multiline";
import type { LoadedWorkspaceConfig, ResolvedEnvAppConfig } from "#/cli/shared/config-loader";
import type { AppConfig } from "#/configure/config/types";

interface AttributeTypeInfo {
  type: string;
  optional?: boolean | undefined;
}

export interface AttributesConfig {
  [key: string]: AttributeTypeInfo;
}

export type AttributeListConfig = readonly string[];

/** One app's `defaultDateRepresentation` and `defaultDecimalRepresentation`, keyed by its name in the generated registries. */
interface RepresentationEntry {
  appName: string;
  defaultDateRepresentation: AppConfig["defaultDateRepresentation"];
  defaultDecimalRepresentation: AppConfig["defaultDecimalRepresentation"];
}

interface ExtractedAttributes {
  attributes?: AttributesConfig | undefined;
  attributeList?: AttributeListConfig | undefined;
  env?: Record<string, string | number | boolean> | undefined;
  machineUserNames?: string[] | undefined;
  idpNames?: string[] | undefined;
  connectionNames?: string[] | undefined;
  aiGatewayNames?: string[] | undefined;
  authNamespaceNames?: string[] | undefined;
  secretVaultNames?: Record<string, string[]> | undefined;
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
 * @returns Extracted attributes/list and env values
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
 * @param attributes - Attribute configuration
 * @param attributeList - Attribute list configuration
 * @param env - Environment configuration
 * @param machineUserNames - Registered machine user names (used to narrow `invoker` strings)
 * @param idpNames - Registered IdP names (used to narrow `idpUser*Trigger({ idp })` strings)
 * @param connectionNames - Registered auth connection names (used to narrow `getConnectionToken()` strings)
 * @param aiGatewayNames - Registered AI Gateway names (used to narrow `aigateway.get()` strings)
 * @param authNamespaceNames - Registered auth namespace names (used to narrow AI Gateway `authNamespace` and `authAccessToken*Trigger({ auth })` strings)
 * @param secretVaultNames - Registered Secret Manager vault names mapped to their secret names (used to narrow `secretmanager.getSecret()`/`getSecrets()` strings)
 * @param representations - The app's `defaultDateRepresentation`, `defaultDecimalRepresentation`, and name, recorded as one registry key (used to type `t.date()`/`t.datetime()`/`t.time()`/`t.decimal()` fields that omit `as`)
 * @returns Generated type definition source
 */
export function generateTypeDefinition(
  attributes: AttributesConfig | undefined,
  attributeList: AttributeListConfig | undefined,
  env?: Record<string, string | number | boolean>,
  machineUserNames?: readonly string[],
  idpNames?: readonly string[],
  connectionNames?: readonly string[],
  aiGatewayNames?: readonly string[],
  authNamespaceNames?: readonly string[],
  secretVaultNames?: Readonly<Record<string, readonly string[]>>,
  representations?: RepresentationEntry,
): string {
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

  // Generate AttributeList type as a tuple of strings based on the length
  const listType = attributeList ? `[${attributeList.map(() => "string").join(", ")}]` : "[]";

  // Use interface with __tuple marker for declaration merging and tuple type support
  const listBody = `{
    __tuple?: ${listType};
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
  interface AttributeList ${listBody}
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
  "attributes" | "attributeList" | "machineUserNames" | "connectionNames" | "authNamespaceNames"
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

  // Check if auth has userProfile with attributes/attributeList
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
              attributeList?: AttributeListConfig | undefined;
            }
          | undefined;
      }
    ).userProfile;

    const selectedAttributes = userProfile?.attributes;
    const fields = userProfile?.type?.fields;
    const attributeList = userProfile?.attributeList;

    // Convert attributes to AttributesConfig by inferring types from field metadata
    const attributes: AttributesConfig | undefined = selectedAttributes
      ? Object.keys(selectedAttributes).reduce((acc, key) => {
          acc[key] = inferAttributeType(fields?.[key]);
          return acc;
        }, {} as AttributesConfig)
      : undefined;

    return {
      attributes,
      attributeList,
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
  const {
    attributes,
    attributeList,
    machineUserNames,
    idpNames,
    connectionNames,
    aiGatewayNames,
    authNamespaceNames,
    secretVaultNames,
  } = extracted;
  return generateTypeDefinition(
    attributes,
    attributeList,
    config.env,
    machineUserNames,
    idpNames,
    connectionNames,
    aiGatewayNames,
    authNamespaceNames,
    secretVaultNames,
    {
      appName: config.name,
      defaultDateRepresentation: config.defaultDateRepresentation,
      defaultDecimalRepresentation: config.defaultDecimalRepresentation,
    },
  );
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

function mergeAttributeLists(
  perAuth: ReadonlyArray<AttributeListConfig | undefined>,
): AttributeListConfig | undefined {
  const [first, ...rest] = perAuth;
  return first && rest.every((list) => list?.length === first.length) ? first : undefined;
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
    attributeList: mergeAttributeLists(auths.map(({ attributeList }) => attributeList)),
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
  return generateTypeDefinition(
    extracted.attributes,
    extracted.attributeList,
    workspace.env,
    extracted.machineUserNames,
    extracted.idpNames,
    extracted.connectionNames,
    extracted.aiGatewayNames,
    extracted.authNamespaceNames,
    extracted.secretVaultNames,
    {
      appName: WORKSPACE_DATE_REPRESENTATION_KEY,
      defaultDateRepresentation: workspace.defaultDateRepresentation,
      defaultDecimalRepresentation: workspace.defaultDecimalRepresentation,
    },
  );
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
  const envPath = process.env.TAILOR_DTS_PATH;
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(path.dirname(path.resolve(configPath)), "tailor.d.ts");
}

/**
 * Options for generating user type definitions
 */
interface GenerateUserTypesOptions {
  /** Application config with resolved `env` values */
  config: ResolvedEnvAppConfig;
  /** Path to Tailor config file */
  configPath: string;
}

/**
 * Generate user type definitions from the app config and write them to disk.
 * Writes nothing when `tsconfig.json` enables the content mapper for this config
 * (unless `TAILOR_DTS_PATH` is set), since TypeScript then reads the definitions
 * from the config itself; it only warns when an old file remains.
 * @param options - Generation options
 * @returns Promise that resolves when types are generated
 */
export async function generateUserTypes(options: GenerateUserTypesOptions): Promise<void> {
  const { config, configPath } = options;
  await writeUserTypes(configPath, () => {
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
 */
interface GenerateWorkspaceUserTypesOptions {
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
 * @returns Promise that resolves when types are generated
 */
export async function generateWorkspaceUserTypes(
  options: GenerateWorkspaceUserTypesOptions,
): Promise<void> {
  const { workspace } = options;
  await writeUserTypes(workspace.path, () => {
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

async function writeUserTypes(configPath: string, build: () => UserTypes): Promise<void> {
  try {
    if (!process.env.TAILOR_DTS_PATH && isContentMapperEnabled(configPath)) {
      const existing = resolveTypeDefinitionPath(configPath);
      if (fs.existsSync(existing)) {
        logger.warn(
          `${path.relative(process.cwd(), existing)} is no longer updated because tsconfig.json enables the content mapper; delete it, since it keeps names you removed from the config, and enable the content mapper in every tsconfig project that reads it`,
        );
      }
      return;
    }
    const { extracted, env, content: typeDefContent } = build();
    const {
      attributes,
      attributeList,
      machineUserNames,
      idpNames,
      connectionNames,
      aiGatewayNames,
      authNamespaceNames,
      secretVaultNames,
    } = extracted;
    if (!attributes && !attributeList) {
      logger.info("No attributes found in configuration", { mode: "plain" });
    }

    if (attributes) {
      logger.debug(`Extracted Attributes: ${JSON.stringify(attributes)}`);
    }
    if (attributeList) {
      logger.debug(`Extracted AttributeList: ${JSON.stringify(attributeList)}`);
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
  } catch (error) {
    logger.error("Error generating types");
    logger.error(String(error));
    // Don't throw - this should not block apply/generate
  }
}
