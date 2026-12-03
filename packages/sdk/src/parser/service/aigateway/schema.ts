import { CreateAIGatewayRequestSchema } from "@tailor-platform/tailor-proto/aigateway_pb";
import { z } from "zod";
import { requestStringSchema } from "#/parser/service/common";

// strip unknown keys
export const AIGatewaySchema = z.strictObject({
  name: requestStringSchema(CreateAIGatewayRequestSchema.field.aigatewayName).describe(
    "AI Gateway name",
  ),
  authNamespace: requestStringSchema(CreateAIGatewayRequestSchema.field.authNamespace)
    .optional()
    .describe(
      "Auth namespace used to resolve request tokens against the workspace's auth. Defaults to the application's own auth service when omitted; omitting it without an Auth service configured is rejected.",
    ),
  cors: z
    .array(z.string())
    .optional()
    .describe(
      "Allowed CORS origins for browser-based clients. Each entry is `*`, `http(s)://*`, `http(s)://*.example.com`, or `http(s)://app.example.com`, optionally with `:port`. Empty list disables cross-origin access.",
    ),
});
