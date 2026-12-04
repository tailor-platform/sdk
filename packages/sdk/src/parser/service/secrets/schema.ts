import {
  CreateSecretManagerSecretRequestSchema,
  CreateSecretManagerVaultRequestSchema,
} from "@tailor-platform/tailor-proto/secret_manager_pb";
import { z } from "zod";
import { requestStringSchema } from "#/parser/service/common";

const secretValueSchema = z.string().nullish();
const secretsVaultSchema = z.record(
  requestStringSchema(CreateSecretManagerSecretRequestSchema.field.secretmanagerSecretName),
  z.union([secretValueSchema, z.strictObject({ create: secretValueSchema })]),
);
export const SecretsSchema = z.strictObject({
  vaults: z.record(
    requestStringSchema(CreateSecretManagerVaultRequestSchema.field.secretmanagerVaultName),
    secretsVaultSchema,
  ),
  options: z.strictObject({
    ignoreNullishValues: z.boolean(),
  }),
});
