import {
  TailorDBReplication_FieldListSchema,
  TailorDBReplicationDestination_BigQuerySchema,
  TailorDBReplicationDestinationSchema as ReplicationDestinationResourceSchema,
  TailorDBReplicationSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { z } from "zod";
import { withRequestFieldRules } from "#/parser/proto-rules";
import { requestStringSchema } from "#/parser/service/common";

const replicationNameSchema = requestStringSchema(TailorDBReplicationSchema.field.name);

const fieldListSchema = withRequestFieldRules(z.array(z.string()), [
  TailorDBReplication_FieldListSchema.field.names,
]);

export const TailorDBReplicationDestinationSchema = z.strictObject({
  name: requestStringSchema(ReplicationDestinationResourceSchema.field.name).describe(
    "Replication destination name",
  ),
  bigquery: z
    .strictObject({
      project: requestStringSchema(
        TailorDBReplicationDestination_BigQuerySchema.field.project,
      ).describe(
        "Google Cloud project ID hosting the dataset. Cannot be changed after the destination is created.",
      ),
      dataset: requestStringSchema(
        TailorDBReplicationDestination_BigQuerySchema.field.dataset,
      ).describe("BigQuery dataset ID. Cannot be changed after the destination is created."),
    })
    .describe("BigQuery dataset to replicate into"),
});

const excludeFieldsSchema = fieldListSchema
  .optional()
  .describe("Replicate every field but these. Fields added later are replicated.");

const includeFieldsSchema = fieldListSchema
  .optional()
  .describe("Replicate only these fields. Fields added later are not replicated.");

type FieldLists = { excludeFields?: string[] | undefined; includeFields?: string[] | undefined };

const atMostOneFieldList = [
  (lists: FieldLists) => lists.excludeFields === undefined || lists.includeFields === undefined,
  { message: "Specify either `excludeFields` or `includeFields`, not both." },
] as const;

export const TailorDBReplicationSettingsSchema = z.strictObject({
  destination: TailorDBReplicationDestinationSchema.describe(
    "Destination to write into, as returned by `defineTailorDBReplicationDestination()`",
  ),
  tablePrefix: requestStringSchema(TailorDBReplicationSchema.field.tablePrefix)
    .optional()
    .describe("Prefix prepended to each destination table name"),
  enabled: z.boolean().default(true).describe("Whether the replication runs"),
  pluginTables: z
    .record(
      z.string(),
      z
        .strictObject({ excludeFields: excludeFieldsSchema, includeFields: includeFieldsSchema })
        .refine(...atMostOneFieldList),
    )
    .optional()
    .describe(
      "Tables that plugins generate in the namespace for this replication to copy, keyed by table name, with the fields to copy",
    ),
});

export const TailorDBReplicationsSchema = z
  .record(replicationNameSchema, TailorDBReplicationSettingsSchema.optional())
  .describe(
    "Replications of this namespace's tables, keyed by replication name. A replication whose value is `undefined` is declared but not deployed.",
  );

export const TailorDBTypeReplicationSchema = z
  .strictObject({
    targets: z
      .array(replicationNameSchema)
      .min(1, "must name at least one replication")
      .refine((names) => new Set(names).size === names.length, "must not name a replication twice")
      .optional()
      .describe("Replications of the namespace that copy this table; every one when omitted"),
    excludeFields: excludeFieldsSchema,
    includeFields: includeFieldsSchema,
  })
  .refine(...atMostOneFieldList);
