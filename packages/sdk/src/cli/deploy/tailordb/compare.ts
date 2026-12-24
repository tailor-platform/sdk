import {
  create,
  type DescMessage,
  type MessageInitShape,
  type MessageShape,
  toJsonString,
} from "@bufbuild/protobuf";
import {
  UpdateTailorDBGQLPermissionRequestSchema,
  UpdateTailorDBTypeRequestSchema,
} from "@tailor-platform/tailor-proto/tailordb_pb";
import {
  TailorDBGQLPermission_ConditionSchema,
  TailorDBGQLPermission_PolicySchema,
  TailorDBGQLPermissionSchema,
  TailorDBType_DisableGqlOperationsSchema,
  TailorDBType_Permission_ConditionSchema,
  TailorDBType_Permission_PolicySchema,
  TailorDBType_PermissionSchema,
  TailorDBType_TypeHookSchema,
  TailorDBType_TypeSettingSchema,
  TailorDBType_TypeValidateSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import {
  actionPolicyLists,
  defineRequestComparison,
  isRequestUnchanged,
  unsetEmptyMessage,
} from "../compare";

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
function sortPermissionPolicies<PolicyDesc extends DescMessage, ConditionDesc extends DescMessage>(
  params: SortPermissionPoliciesParams<PolicyDesc, ConditionDesc>,
): void {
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

export const gqlPermissionComparison = defineRequestComparison({
  schema: UpdateTailorDBGQLPermissionRequestSchema,
  excluded: ["workspaceId", "namespaceName", "typeName"],
  normalize: ({ permission }) => {
    if (!permission) return;
    // The platform assigns the id.
    permission.id = "";
    for (const policy of permission.policies) {
      policy.actions.sort((left, right) => left - right);
    }
    sortPermissionPolicies({
      policySchema: TailorDBGQLPermission_PolicySchema,
      conditionSchema: TailorDBGQLPermission_ConditionSchema,
      policies: permission.policies,
    });
  },
});

type GqlPermission = MessageInitShape<typeof TailorDBGQLPermissionSchema>;

/**
 * Whether two GraphQL permissions of a table grant the same.
 * @param left - A permission, or undefined for a table without one
 * @param right - The permission to compare it with
 * @returns True when the Platform would hold the same for both
 */
export function isSameGqlPermission(
  left: GqlPermission | undefined,
  right: GqlPermission | undefined,
): boolean {
  if (!left || !right) return left === right;
  return isRequestUnchanged(
    gqlPermissionComparison,
    { permission: left },
    { permission: create(TailorDBGQLPermissionSchema, right) },
  );
}
