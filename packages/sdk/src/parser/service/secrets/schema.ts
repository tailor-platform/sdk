import {
  CreateSecretManagerSecretRequestSchema,
  CreateSecretManagerVaultRequestSchema,
} from "@tailor-platform/tailor-proto/secret_manager_pb";
import { z } from "zod";
import { nameSchema } from "#/parser/service/common";

const secretValueSchema = z.string().nullish();
const secretsVaultSchema = z.record(
  nameSchema(CreateSecretManagerSecretRequestSchema.field.secretmanagerSecretName),
  z.union([secretValueSchema, z.strictObject({ create: secretValueSchema })]),
);
export const SecretsSchema = z.strictObject({
  vaults: z.record(
    nameSchema(CreateSecretManagerVaultRequestSchema.field.secretmanagerVaultName),
    secretsVaultSchema,
  ),
  options: z.strictObject({
    ignoreNullishValues: z.boolean(),
  }),
});
