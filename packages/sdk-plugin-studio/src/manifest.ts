import { z } from "zod";

const RESERVED_IDS = new Set(["api", "plugins", "assets"]);

const idSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]*$/, "id must be lowercase letters, digits and hyphens")
  .refine((id) => !RESERVED_IDS.has(id), "id is reserved by the shell");

const moduleManifestSchema = z.looseObject({
  id: idSchema,
  title: z.string().min(1),
  kind: z.literal("module"),
  entry: z.string().min(1),
});

const manifestsSchema = z
  .array(moduleManifestSchema)
  .refine(
    (manifests) => new Set(manifests.map((manifest) => manifest.id)).size === manifests.length,
    "each tab needs its own id",
  );

export type UiManifest = z.infer<typeof moduleManifestSchema>;

function isProcess(raw: unknown): boolean {
  return typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "process";
}

/**
 * Validate a plugin's UI manifest: one tab, or an array of tabs.
 * @param raw - `tailorUi` as declared by the plugin
 * @returns The validated tabs, in declared order
 */
export function parseUiManifests(raw: unknown): UiManifest[] {
  if ((Array.isArray(raw) ? raw : [raw]).some(isProcess)) {
    throw new Error('UI manifest kind "process" is not supported yet; use kind "module".');
  }
  const result = Array.isArray(raw)
    ? manifestsSchema.safeParse(raw)
    : moduleManifestSchema.transform((manifest) => [manifest]).safeParse(raw);
  if (!result.success) {
    throw new Error(
      `Invalid UI manifest: ${result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    );
  }
  return result.data;
}
