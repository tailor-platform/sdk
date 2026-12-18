/** Extension of the files the content mapper types from `tailor.config.ts`. */
export const TAILOR_FILE_EXTENSION = ".tailor";

/** Name of the `.tailor` file the package ships, which the content mapper answers with the registry types. */
export const REGISTRY_FILE_NAME = `registry${TAILOR_FILE_EXTENSION}`;

/** Name of the `.tailor` file the package ships for `getDB`, which the content mapper answers with the Kysely types. */
export const KYSELY_FILE_NAME = `db${TAILOR_FILE_EXTENSION}`;

/** Type-only entry point for named project exports. */
export const CONTENT_MAPPER_FILE_NAME = `content-mapper${TAILOR_FILE_EXTENSION}`;
