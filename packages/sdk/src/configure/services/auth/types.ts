// oxlint-disable typescript/no-deprecated -- Carries the deprecated attributeList until its removal in v3.
import type { TailorDBInstance } from "#/configure/services/tailordb/types";
import type { AuthNamespaceName } from "#/configure/types/auth-namespace-name";
import type {
  DefinedFieldMetadata,
  FieldMetadata,
  TailorFieldType,
  TailorField,
} from "#/configure/types/field.types";
import type { TailorEnv } from "#/runtime/types";
// Auth configuration input types and user-field type machinery.
//
// This is a pure type module: type declarations only, no zod/schema
// references, importable type-only from any layer.
import type { AuthConnectionConfig } from "#/types/auth-connection.generated";
import type {
  IdProviderInput,
  OAuth2Client,
  OAuth2ClientInput,
  SCIMAttribute,
  SCIMConfig,
  TenantProvider as TenantProviderConfig,
} from "#/types/auth.generated";
import type { NullableToOptional, output, TypeLevelError } from "#/types/helpers";
import type { IsAny, JsonObject, JsonValue, KeysOfUnion } from "type-fest";

// Derived from generated types (zinfer inlines these literal unions)
export type OAuth2ClientGrantType = OAuth2Client["grantTypes"][number];
export type SCIMAttributeType = SCIMAttribute["type"];

// Interface for module augmentation
// Users can extend via: declare module "@tailor-platform/sdk" { interface MachineUserNameRegistry { ... } }
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface MachineUserNameRegistry {}

/**
 * Machine user name.
 *
 * When `tailor.d.ts` is generated (via `tailor deploy`/`generate`), this is narrowed
 * to the union of defined machine user names. When no machine users are registered yet,
 * falls back to `string` to avoid blocking editing before the first generate run.
 */
export type MachineUserName = keyof MachineUserNameRegistry extends never
  ? string
  : keyof MachineUserNameRegistry & string;

/** A machine user named together with the Auth service it belongs to. */
export type AuthMachineUser = {
  /** Name of the Auth service (`defineAuth()`) that defines the machine user. */
  namespace: AuthNamespaceName;
  /** Name of the machine user in that Auth service. */
  machineUserName: MachineUserName;
};

/**
 * Machine user to run as: its name in the config's Auth service, or an {@link AuthMachineUser}
 * that names the Auth service too. In a `defineWorkspace()` config with several Auth services,
 * a name resolves to the Auth service that defines it; use the object form when two define it.
 */
export type MachineUserInvoker = MachineUserName | AuthMachineUser;

/** Result of retrieving a connection token at runtime. */
export type AuthConnectionTokenResult = {
  access_token: string;
};

// Helper types for literal permission and auth attribute operands.
export type ValueOperand = string | boolean | string[] | boolean[];
export type AuthAttributeValue = ValueOperand | null | undefined;

// User field type helpers
type UserFieldKeys<User extends TailorDBInstance> = keyof output<User> & string;

type FieldDefined<
  User extends TailorDBInstance,
  Key extends UserFieldKeys<User>,
> = User["fields"][Key] extends { _defined: infer Defined } ? Defined : never;

type FieldOutput<
  User extends TailorDBInstance,
  Key extends UserFieldKeys<User>,
> = output<User>[Key];

type FieldIsRequired<User extends TailorDBInstance, Key extends UserFieldKeys<User>> =
  undefined extends FieldOutput<User, Key> ? false : true;

type FieldIsOfType<
  User extends TailorDBInstance,
  Key extends UserFieldKeys<User>,
  Type extends string,
> = FieldDefined<User, Key> extends { type: Type } ? true : false;

type FieldIsArray<User extends TailorDBInstance, Key extends UserFieldKeys<User>> =
  FieldDefined<User, Key> extends { array: true } ? true : false;

type FieldIsUnique<User extends TailorDBInstance, Key extends UserFieldKeys<User>> =
  FieldDefined<User, Key> extends { unique: true } ? true : false;

type FieldSupportsValueOperand<User extends TailorDBInstance, Key extends UserFieldKeys<User>> =
  FieldOutput<User, Key> extends ValueOperand | null | undefined ? true : false;

// Exported user field key types
export type UsernameFieldKey<User extends TailorDBInstance> =
  IsAny<User> extends true
    ? string
    : {
        [K in UserFieldKeys<User>]: FieldIsRequired<User, K> extends true
          ? FieldIsOfType<User, K, "string"> extends true
            ? FieldIsArray<User, K> extends true
              ? never
              : FieldIsUnique<User, K> extends true
                ? K
                : never
            : never
          : never;
      }[UserFieldKeys<User>];

export type UserAttributeKey<User extends TailorDBInstance> = {
  [K in UserFieldKeys<User>]: K extends "id"
    ? never
    : FieldSupportsValueOperand<User, K> extends true
      ? FieldIsOfType<User, K, "datetime" | "date" | "time"> extends true
        ? never
        : K
      : never;
}[UserFieldKeys<User>];

/**
 * Names the UUID array fields of the user table that `userProfile.attributeList` accepts.
 *
 * @deprecated since NEXT_RELEASE — `attributeList` is deprecated; list the fields in `userProfile.attributes` instead (see `UserAttributeKey`). codemod: v3/attribute-list-to-attributes
 */
export type UserAttributeListKey<User extends TailorDBInstance> = {
  [K in UserFieldKeys<User>]: FieldIsOfType<User, K, "uuid"> extends true
    ? FieldIsArray<User, K> extends true
      ? K
      : never
    : never;
}[UserFieldKeys<User>];

export type UserTenantIdFieldKey<User extends TailorDBInstance> =
  IsAny<User> extends true
    ? string
    : {
        [K in UserFieldKeys<User>]: K extends "id"
          ? never
          : FieldIsRequired<User, K> extends true
            ? FieldIsOfType<User, K, "uuid"> extends true
              ? FieldIsArray<User, K> extends true
                ? never
                : K
              : never
            : never;
      }[UserFieldKeys<User>];

export type UserAttributes<User extends TailorDBInstance> = {
  [K in UserAttributeKey<User>]?: true;
};

// Helper types for AuthServiceInput
type DisallowExtraKeys<T, Allowed extends PropertyKey> = T & {
  [K in Exclude<keyof T, Allowed>]: never;
};

type SelectedAttributeKeys<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User>,
> = Extract<
  {
    [K in keyof Attributes]-?: undefined extends Attributes[K] ? never : K;
  }[keyof Attributes],
  UserAttributeKey<User>
>;

type UserProfile<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User>,
  AttributeList extends UserAttributeListKey<User>[],
> = {
  /**
   * TailorDB namespace where the user table is defined.
   *
   * Usually auto-resolved, so you don't need to specify this.
   * Required when multiple TailorDBs exist and the table is in an external TailorDB, or when
   * several TailorDB namespaces define a table with the user table's name.
   */
  namespace?: string;
  type: User;
  usernameField: UsernameFieldKey<User>;
  /**
   * UUID field of the user table that holds the ID of the tenant the user belongs to. Set it
   * together with `tenantProvider`: each requires the other. Signing in then looks the user up
   * within the tenant, and the runtime principal's `attributes.tenantId` holds the field's value.
   */
  tenantIdField?: UserTenantIdFieldKey<User>;
  attributes?: DisallowExtraKeys<Attributes, UserAttributeKey<User>>;
  /**
   * UUID array fields whose UUIDs a signed-in user's `attributeList` holds, merged into one list
   * in no fixed order.
   *
   * @deprecated since NEXT_RELEASE — use `attributes` instead; read the tenant ID from `attributes.tenantId` with `tenantIdField`. codemod: v3/attribute-list-to-attributes
   */
  attributeList?: AttributeList;
};

export type MachineUserAttributeFields = Record<
  string,
  TailorField<DefinedFieldMetadata, unknown, FieldMetadata, TailorFieldType>
>;

type MachineUserAttributeValueError =
  'A machine user attribute value must be a string, boolean, or an array of them; use as: "string" or a string field';

type MachineUserAttributeFieldAt<Fields, Key extends string | number> = Fields extends unknown
  ? Key extends keyof Fields
    ? Fields[Key]
    : never
  : never;

export type MachineUserAttributeFieldErrors<Fields extends MachineUserAttributeFields> = {
  [K in Extract<KeysOfUnion<Fields>, string | number>]?: TailorFieldOutputValue<
    MachineUserAttributeFieldAt<Fields, K>
  > extends AuthAttributeValue
    ? unknown
    : TypeLevelError<MachineUserAttributeValueError>;
};

type TailorFieldOutputValue<Field> =
  Field extends TailorField<DefinedFieldMetadata, infer Output, FieldMetadata, TailorFieldType>
    ? Output
    : never;

// Attribute keys mirror the field's optionality (same convention as
// InferFieldsOutput): keys whose output type includes null are omittable.
type MachineUserAttributeValues<Fields extends MachineUserAttributeFields> = NullableToOptional<{
  [K in keyof Fields]: TailorFieldOutputValue<Fields[K]> extends AuthAttributeValue
    ? TailorFieldOutputValue<Fields[K]>
    : never;
}>;

type OptionalIfNoRequiredKeys<Attributes> =
  Record<never, never> extends Attributes
    ? { attributes?: Attributes }
    : { attributes: Attributes };

type MachineUserFromAttributes<Fields extends MachineUserAttributeFields> =
  keyof Fields extends never
    ? { attributes?: never }
    : OptionalIfNoRequiredKeys<DisallowExtraKeys<MachineUserAttributeValues<Fields>, keyof Fields>>;

type MachineUserProfileAttributes<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User>,
> = NullableToOptional<{
  [K in SelectedAttributeKeys<User, Attributes>]: K extends keyof output<User>
    ? output<User>[K]
    : never;
}> & {
  [K in Exclude<keyof output<User>, SelectedAttributeKeys<User, Attributes>>]?: never;
};

type MachineUserFromUserProfile<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User>,
> =
  SelectedAttributeKeys<User, Attributes> extends never
    ? { attributes?: never }
    : OptionalIfNoRequiredKeys<MachineUserProfileAttributes<User, Attributes>>;

type MachineUserAttributesInput<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User>,
  MachineUserAttributes extends MachineUserAttributeFields | undefined,
> =
  IsAny<MachineUserAttributes> extends true
    ? IsAny<User> extends true
      ? { attributes?: Record<string, AuthAttributeValue> }
      : MachineUserFromUserProfile<User, Attributes>
    : [MachineUserAttributes] extends [MachineUserAttributeFields]
      ? MachineUserFromAttributes<MachineUserAttributes>
      : IsAny<User> extends true
        ? { attributes?: Record<string, AuthAttributeValue> }
        : MachineUserFromUserProfile<User, Attributes>;

type MachineUser<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User> = UserAttributes<User>,
  MachineUserAttributes extends MachineUserAttributeFields | undefined = undefined,
> = MachineUserAttributesInput<User, Attributes, MachineUserAttributes> & {
  /**
   * UUIDs this machine user's `attributeList` holds.
   *
   * @deprecated since NEXT_RELEASE — use the machine user's `attributes` instead, naming each value. With `userProfile`, `attributes` accepts only the user table fields enabled in `userProfile.attributes`, so enable a field there for each name. codemod: v3/attribute-list-to-attributes
   */
  attributeList?: string[];
};

/** Upstream OAuth provider that federated a login through the Built-in IdP. */
export type FederatedIdentityProvider = "google" | "microsoft";

/**
 * Profile claims forwarded from the upstream OAuth provider's ID token.
 *
 * Commonly present claims are typed; any other claim the provider issues is
 * forwarded as-is and reachable through the index signature. Availability
 * varies by provider (e.g. Microsoft does not issue `picture`).
 */
export type FederatedIdentityClaims = {
  name?: string;
  given_name?: string;
  family_name?: string;
  picture?: string;
  locale?: string;
  [claim: string]: JsonValue | undefined;
};

/**
 * The upstream identity that federated this login, populated when a user signs
 * in through a Built-in IdP OAuth provider (Google or Microsoft).
 *
 * Available on {@link BeforeLoginClaims.federated_identity}; `undefined` for
 * password logins.
 */
export type FederatedIdentity = {
  provider: FederatedIdentityProvider;
  claims: FederatedIdentityClaims;
};

/**
 * Token claims passed to the {@link BeforeLoginHook} handler. Carries the IdP's
 * own claims (e.g. `sub`, `email`) plus, for federated logins, the upstream
 * provider's profile under {@link BeforeLoginClaims.federated_identity}.
 */
export type BeforeLoginClaims = JsonObject & {
  /** Present only for federated (Google/Microsoft) logins; `undefined` for password logins. */
  federated_identity?: FederatedIdentity;
  /**
   * When the user's Built-in IdP password was last set, in seconds since the
   * Unix epoch. `undefined` when the user has no password.
   */
  password_updated_at?: number;
};

export type BeforeLoginHookArgs = {
  claims: BeforeLoginClaims;
  idpConfigName: string;
  /** Environment variables defined in `defineConfig({ env })`. */
  env: TailorEnv;
};

export type BeforeLoginHook<MachineUserNames extends string> = {
  handler(args: BeforeLoginHookArgs): Promise<void>;
  invoker: NoInfer<MachineUserNames>;
};

type AuthHooks<MachineUserNames extends string> = {
  beforeLogin?: BeforeLoginHook<MachineUserNames>;
};

// Input type (before parsing) - used by configure layer
export type AuthServiceInput<
  User extends TailorDBInstance,
  Attributes extends UserAttributes<User>,
  AttributeList extends UserAttributeListKey<User>[],
  MachineUserNames extends string,
  MachineUserAttributes extends MachineUserAttributeFields | undefined =
    | MachineUserAttributeFields
    | undefined,
  ConnectionNames extends string = string,
> = {
  hooks?: AuthHooks<MachineUserNames>;
  userProfile?: UserProfile<User, Attributes, AttributeList>;
  machineUserAttributes?: MachineUserAttributes;
  machineUsers?: Record<MachineUserNames, MachineUser<User, Attributes, MachineUserAttributes>>;
  oauth2Clients?: Record<string, OAuth2ClientInput>;
  idProvider?: IdProviderInput;
  /** Let an external identity provider provision users into a TailorDB table through SCIM 2.0. */
  scim?: SCIMConfig;
  tenantProvider?: TenantProviderConfig;
  connections?: Record<ConnectionNames, AuthConnectionConfig>;
  /**
   * Enable publishing access token events, letting executors with an
   * `authAccessToken*` trigger observe them.
   *
   * Left unset, it is enabled automatically while an executor in the same
   * `deploy` subscribes to this Auth service. Setting it to false while an
   * enabled executor with such a trigger takes part in the `deploy` fails it.
   */
  publishSessionEvents?: boolean;
};

declare const authDefinitionBrand: unique symbol;
type AuthDefinitionBrand = { readonly [authDefinitionBrand]: true };

export type DefinedAuth<Name extends string, Config> = Config & {
  name: Name;
} & AuthDefinitionBrand & {
    /**
     * Reference this auth from another app's config as an external auth.
     * Only the name and the machine users are taken over; the app that defines the auth still deploys the rest.
     * @returns External auth reference to use as `auth` of the other app's `defineConfig`
     */
    asExternal(): AuthExternalReference<Name, Config>;
  };

export type AuthExternalConfig = {
  name: string;
  external: true;
};

/** Reference to another app's auth returned by `asExternal()` of a `defineAuth` result. */
type AuthExternalReference<Name extends string, Config> = {
  readonly name: Name;
  readonly external: true;
  readonly machineUsers: [Config] extends [{ machineUsers?: infer MachineUsers }]
    ? NonNullable<MachineUsers>
    : never;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AuthServiceInputLoose = AuthServiceInput<any, any, any, string, any>;

export type AuthOwnConfig = AuthServiceInputLoose & {
  name: string;
} & AuthDefinitionBrand;

export type AuthConfig = AuthOwnConfig | AuthExternalConfig;
