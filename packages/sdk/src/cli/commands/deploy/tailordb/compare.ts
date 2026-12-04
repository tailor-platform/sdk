import { type DescMessage, type MessageShape, toJsonString } from "@bufbuild/protobuf";
import { UpdateTailorDBTypeRequestSchema } from "@tailor-platform/tailor-proto/tailordb_pb";
import {
  TailorDBType_DisableGqlOperationsSchema,
  TailorDBType_Permission_ConditionSchema,
  TailorDBType_Permission_PolicySchema,
  TailorDBType_PermissionSchema,
  TailorDBType_TypeHookSchema,
  TailorDBType_TypeSettingSchema,
  TailorDBType_TypeValidateSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { actionPolicyLists, defineRequestComparison, unsetEmptyMessage } from "../compare";

function sortByProtoJson<Desc extends DescMessage>(
  schema: Desc,
  messages: MessageShape<Desc>[],
): void {
  messages.sort((left, right) => {
    const leftKey = toJsonString(schema, left);
    const rightKey = toJsonString(schema, right);
    if (leftKey === rightKey) return 0;
    return leftKey < rightKey ? -1 : 1;
  });
}

type SortPermissionPoliciesParams<
  PolicyDesc extends DescMessage,
  ConditionDesc extends DescMessage,
> = {
  policySchema: PolicyDesc;
  conditionSchema: ConditionDesc;
  policies: (MessageShape<PolicyDesc> & { conditions: MessageShape<ConditionDesc>[] })[];
};

/**
 * Put permission policies, and the conditions within each, in a canonical order in place,
 * since the platform evaluates them regardless of their order.
 * @param params - Policy and condition schemas, and the policies to sort
 * @param params.policySchema - Policy message schema
 * @param params.conditionSchema - Condition message schema
 * @param params.policies - Policies to sort
 */
export function sortPermissionPolicies<
  PolicyDesc extends DescMessage,
  ConditionDesc extends DescMessage,
>(params: SortPermissionPoliciesParams<PolicyDesc, ConditionDesc>): void {
  const { policySchema, conditionSchema, policies } = params;
  for (const policy of policies) sortByProtoJson(conditionSchema, policy.conditions);
  sortByProtoJson(policySchema, policies);
}

/**
 * The table definition deploy compares with an existing table, both when planning a table
 * update and when `--no-schema-check` picks the local definitions that differ from the last
 * migration.
 */
export const tailordbTypeComparison = defineRequestComparison({
  schema: UpdateTailorDBTypeRequestSchema,
  excluded: ["workspaceId", "namespaceName", "updateMask"],
  normalize: ({ tailordbType }) => {
    const schema = tailordbType?.schema;
    if (!schema) return;
    // The SDK never sets these, while the platform returns legacy values for them.
    delete schema.typePermission;
    delete schema.recordPermission;
    schema.extends = false;
    schema.directives = [];
    // An empty message, such as the all-false operations the platform returns, sets nothing.
    if (schema.settings) {
      unsetEmptyMessage({
        schema: TailorDBType_DisableGqlOperationsSchema,
        owner: schema.settings,
        key: "disableGqlOperations",
      });
    }
    unsetEmptyMessage({ schema: TailorDBType_TypeSettingSchema, owner: schema, key: "settings" });
    unsetEmptyMessage({ schema: TailorDBType_TypeHookSchema, owner: schema, key: "typeHook" });
    unsetEmptyMessage({
      schema: TailorDBType_TypeValidateSchema,
      owner: schema,
      key: "typeValidate",
    });
    unsetEmptyMessage({ schema: TailorDBType_PermissionSchema, owner: schema, key: "permission" });
    for (const policies of actionPolicyLists(TailorDBType_PermissionSchema, schema.permission)) {
      for (const policy of policies) {
        // The platform returns an empty string for an unset description.
        if (!policy.description) delete policy.description;
      }
      sortPermissionPolicies({
        policySchema: TailorDBType_Permission_PolicySchema,
        conditionSchema: TailorDBType_Permission_ConditionSchema,
        policies,
      });
    }
  },
});
