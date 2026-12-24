// Shared runtime principal/environment types.
//
// This is a pure type module: it must contain type declarations only and may
// not reference zod or schema modules, so every layer can import it type-only
// without pulling any runtime dependency.

// Interfaces for module augmentation
// Users can extend these via: declare module "@tailor-platform/sdk" { interface Attributes { ... } }
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Attributes {}
/**
 * @deprecated since 2.53.0 — nothing reads it: `TailorPrincipal["attributeList"]` is `string[]`. codemod: none (only a generated `tailor.d.ts` augments it, and `tailor generate` rewrites that file without it)
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface AttributeList {}

export type InferredAttributes = keyof Attributes extends never
  ? Record<string, string | string[] | boolean | boolean[] | undefined>
  : Attributes;

/** Represents a user or machine user principal in the Tailor Platform. */
export type TailorPrincipal = {
  /** The ID of the principal. */
  id: string;
  /** The type of the principal. */
  type: "user" | "machine_user";
  /** The ID of the workspace the principal belongs to. */
  workspaceId: string;
  /** A map of the principal's attributes. */
  attributes: InferredAttributes;
  /**
   * A list of the principal's attribute IDs.
   *
   * @deprecated since NEXT_RELEASE — use `attributes` instead: enable the field in `userProfile.attributes` and read it by name. codemod: v3/attribute-list-to-attributes
   */
  attributeList: string[];
};

// Interface for module augmentation
// Users can extend via: declare module "@tailor-platform/sdk" { interface Env { ... } }
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Env {}

/** Represents environment variables in the Tailor platform. */
export type TailorEnv = keyof Env extends never ? Record<string, string | number | boolean> : Env;

/**
 * Representation applied to `t` date fields that omit `as`, after
 * `defaultDateRepresentation` has been resolved. `"legacy"` keeps string values.
 */
export type EffectiveDateDefault = "legacy" | "temporal" | "date";

/**
 * Representation applied to `t.decimal()` fields that omit `as`, after
 * `defaultDecimalRepresentation` has been resolved. `"legacy"` keeps string values.
 */
export type EffectiveDecimalDefault = "legacy" | "decimal";
