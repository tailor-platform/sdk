import { z } from "zod";
import type { CLIWarning } from "#/cli/errors/warnings";

// strip unknown keys
const cacheOutputFileSchema = z.object({
  outputPath: z.string(),
  contentHash: z.string(),
});

// strip unknown keys
const cacheWarningShapeSchema = z.object({
  type: z.string(),
  message: z.string(),
  suggestion: z.string().optional(),
  context: z.record(z.string(), z.json()).optional(),
});

// strip unknown keys
const cacheWarningSchema = z.object({
  // A manifest an SDK of another version wrote is discarded, so its types are registered ones.
  warning: z.custom<CLIWarning>((value) => cacheWarningShapeSchema.safeParse(value).success),
  onceKey: z.string().optional(),
});

// strip unknown keys
const cacheEntrySchema = z.object({
  kind: z.literal("bundle"),
  inputHash: z.string(),
  dependencyPaths: z.array(z.string()),
  outputFiles: z.array(cacheOutputFileSchema),
  packageRuntimeGlobals: z.record(z.string(), z.array(z.string())).optional(),
  warnings: z.array(cacheWarningSchema).optional(),
  createdAt: z.string(),
});

// strip unknown keys
const cacheManifestSchema = z.object({
  version: z.literal(1),
  sdkVersion: z.string(),
  lockfileHash: z.string().optional(),
  entries: z.record(z.string(), cacheEntrySchema),
});

type CacheEntry = z.infer<typeof cacheEntrySchema>;
type CacheManifest = z.infer<typeof cacheManifestSchema>;

/**
 * Runtime configuration for the caching subsystem.
 */
type CacheConfig = {
  /** Directory where cache artifacts are stored. */
  cacheDir: string;
};

export { cacheManifestSchema };
export type { CacheConfig, CacheEntry, CacheManifest };
