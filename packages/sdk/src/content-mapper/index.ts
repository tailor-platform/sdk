import type { createGetDB, NamespaceDB } from "#/kysely/index";
import type { TypeLevelError } from "#/types/helpers";

/** **Beta:** The projects registered by the SDK content mapper for this compilation. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- Populated by module augmentation.
export interface ProjectRegistry {}

type DatabaseProject = {
  [P in keyof ProjectRegistry]: ProjectRegistry[P] extends { Namespace: unknown } ? P : never;
}[keyof ProjectRegistry];

// Keep the diagnostic through indexed access inside a .d.ts, e.g. Env<"Orders">["region"].
type MissingProject<P> = {
  readonly [field: string]: MissingProject<P>;
} & TypeLevelError<`Cannot resolve "${P & string}". Enable the SDK content mapper and add a direct project reference.`>;

// skipLibCheck skips the constraint on P in a consumer's .d.ts, so check again before indexing.
type Resolve<P, K extends string> = P extends keyof ProjectRegistry
  ? ProjectRegistry[P] extends Record<K, infer T>
    ? T
    : MissingProject<P>
  : MissingProject<P>;

type Getter<P extends DatabaseProject> = ReturnType<typeof createGetDB<Namespace<P>>>;

/** **Beta:** The environment of the project named by `exportName`. */
export type Env<P extends keyof ProjectRegistry> = Resolve<P, "Env">;

/** **Beta:** The TailorDB namespaces and tables of a named project. */
export type Namespace<P extends DatabaseProject> = Resolve<P, "Namespace">;

/** **Beta:** A database from the named project, optionally limited to specific namespaces. */
export type DB<P extends DatabaseProject, N extends keyof Namespace<P> = keyof Namespace<P>> =
  Namespace<P> extends MissingProject<P> ? MissingProject<P> : NamespaceDB<Namespace<P>, N>;

/** **Beta:** The type of a named project's `getDB`. */
export type GetDB<P extends DatabaseProject> =
  Namespace<P> extends MissingProject<P> ? MissingProject<P> : Getter<P>;

/** **Beta:** The type returned by a named project's `createScopedGetDB`. */
export type Scoped<P extends DatabaseProject, N extends keyof Namespace<P>> =
  Namespace<P> extends MissingProject<P>
    ? MissingProject<P>
    : <const M extends N>(namespace: M, config?: Parameters<Getter<P>>[1]) => DB<P, M>;
