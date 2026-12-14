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

export type UiManifest = z.infer<typeof moduleManifestSchema>;

function isProcess(raw: unknown): boolean {
  return typeof raw === "object" && raw !== null && "kind" in raw && raw.kind === "process";
}

function issuesOf(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

/**
 * Validate a plugin's UI manifest: its first tab in `tailorUi`, which every Studio version reads,
 * and any further tabs in `tailorUiTabs`, which older versions ignore.
 * @param raw - `tailorUi` as declared by the plugin
 * @param more - `tailorUiTabs` as declared by the plugin, if any
 * @returns The validated tabs, in declared order
 */
export function parseUiManifests(raw: unknown, more: unknown = []): UiManifest[] {
  const declared = [raw, ...(Array.isArray(more) ? more : [more])];
  if (declared.some(isProcess)) {
    throw new Error('UI manifest kind "process" is not supported yet; use kind "module".');
  }
  const first = moduleManifestSchema.safeParse(raw);
  if (!first.success) throw new Error(`Invalid UI manifest: ${issuesOf(first.error)}`);
  const rest = z.array(moduleManifestSchema).safeParse(more);
  if (!rest.success) throw new Error(`Invalid tailorUiTabs: ${issuesOf(rest.error)}`);
  const tabs = [first.data, ...rest.data];
  if (new Set(tabs.map((tab) => tab.id)).size !== tabs.length) {
    throw new Error("Invalid UI manifest: each tab needs its own id");
  }
  return tabs;
}
