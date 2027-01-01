import { StaticWebsiteSchema as StaticWebsiteResourceSchema } from "@tailor-platform/tailor-proto/staticwebsite_resource_pb";
import { z } from "zod";
import { requestStringSchema } from "#/parser/service/common";

const CustomDomainTransferSchema = z.strictObject({
  domain: z.string().describe("Custom domain to move to another workspace"),
  transferTo: z
    .strictObject({
      workspaceId: z.string().describe("Workspace that receives the domain"),
    })
    .describe("Where the domain should move"),
});

const CustomDomainEntrySchema = z.union([z.string(), CustomDomainTransferSchema]);

// strip unknown keys
export const StaticWebsiteSchema = z.strictObject({
  name: requestStringSchema(StaticWebsiteResourceSchema.field.name).describe(
    "Static website name. Must be 3 to 63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.",
  ),
  description: z.string().optional().describe("Static website description"),
  allowedIpAddresses: z
    .array(z.string())
    .optional()
    .describe("IP addresses allowed to access the website"),
  authentication: z
    .union([z.string().regex(/^[a-z][a-z0-9-]{0,62}$/), z.literal(false)])
    .optional()
    .describe(
      "StaticWebsite authentication profile. Set false to disable. Omit to preserve the current setting.",
    ),
  customDomains: z
    .array(CustomDomainEntrySchema)
    .superRefine((entries, ctx) => {
      // A domain listed twice is contradictory once an entry can carry a transfer
      // intent, and the planner keys its diff by domain.
      const seen = new Set<string>();
      entries.forEach((entry, index) => {
        const domain = typeof entry === "string" ? entry : entry.domain;
        if (seen.has(domain)) {
          ctx.addIssue({
            code: "custom",
            path: [index],
            message: `Duplicate custom domain "${domain}"`,
          });
        }
        seen.add(domain);
      });
    })
    .optional()
    .describe("Custom domains for the static website"),
});
