import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import {
  collectImportantResourceDeletions,
  dropCrossDeploymentManagedDeletes,
  MANAGED_RESOURCES,
} from "./managed-resources";
import {
  emptyPlanResults,
  PLANNED_ITEM,
  plannedChangeSets,
  plannedDeleteLists,
} from "./test-helpers/plan-results";
import type { PlannedDeployment, PlanResults } from "./apply-phases";
import type { ManagedResourceType } from "./managed-resource-type";

describe("MANAGED_RESOURCES", () => {
  test("gives every planned delete list exactly one resource type", () => {
    const results = emptyPlanResults();
    const typesByList = new Map<unknown[], ManagedResourceType[]>();
    for (const [resourceType, resource] of Object.entries(MANAGED_RESOURCES)) {
      const { deletes } = resource.changeSetOf(results);
      typesByList.set(deletes, [
        ...(typesByList.get(deletes) ?? []),
        resourceType as ManagedResourceType,
      ]);
    }

    const typesByPath = [...plannedDeleteLists(results)].map(([path, list]) => [
      path,
      typesByList.get(list)?.length ?? 0,
    ]);

    expect(typesByPath.filter(([, count]) => count !== 1)).toEqual([]);
    expect(typesByList.size).toBe(Object.keys(MANAGED_RESOURCES).length);
  });

  test("names each type by the path the Platform gives it in a TRN", () => {
    const paths = Object.entries(MANAGED_RESOURCES).map(([resourceType, { trnPath }]) => [
      resourceType,
      trnPath && trnPath(resourceType === "secret.secret" ? "ns/item" : "item", "ns"),
    ]);

    expect(Object.fromEntries(paths)).toEqual({
      aigateway: "aigateway:item",
      application: "application:item",
      "auth.connection": "auth_connection:item",
      "auth.hook": "auth:ns:hook:before_login",
      "auth.idp_config": "auth:ns:idp_config:item",
      "auth.machine_user": "auth:ns:machine_user:item",
      "auth.oauth2_client": "auth:ns:oauth2_client:item",
      "auth.scim": "auth:ns:scim_config",
      "auth.scim_resource": "auth:ns:scim_resource:item",
      "auth.service": "auth:item",
      "auth.user_profile_config": "auth:ns:user_profile",
      executor: "executor:item",
      function_registry: "function_registry:item",
      "idp.client": "idp:ns:client:item",
      "idp.service": "idp:item",
      "pipeline.resolver": "pipeline:ns:resolver:item",
      "pipeline.service": "pipeline:item",
      "secret.secret": "vault:ns:secret:item",
      "secret.vault": "vault:item",
      staticwebsite: "staticwebsite:item",
      "staticwebsite.custom_domain": "staticwebsite:ns:custom_domain:item",
      "staticwebsite.custom_domain_transfer": false,
      "tailordb.gql_permission": "tailordb:ns:type:item:gql_permission",
      "tailordb.replication": "tailordb_replication:item",
      "tailordb.replication_destination": "tailordb_replication_destination:item",
      "tailordb.service": "tailordb:item",
      "tailordb.type": "tailordb:ns:type:item",
      workflow: "workflow:item",
      workflow_job_function: "workflow_job_function:item",
      workflow_job_function_execution_policy: "workflow_job_function_execution_policy:item",
    });
  });

  test("has the TRN of each type in the docs' table of what to label", () => {
    const page = readFileSync(
      new URL("../../../docs/cli/application.md", import.meta.url),
      "utf-8",
    );
    const table = page.split("| TRN after `trn:v1:workspace:<workspace-id>:`")[1]?.split("\n\n")[0];
    const documented = [...(table ?? "").matchAll(/`([^`]+)` *\|$/gm)].map(([, path]) =>
      path?.replaceAll(/<[^>]+>/g, "x"),
    );

    const paths = Object.entries(MANAGED_RESOURCES).flatMap(([resourceType, { trnPath }]) =>
      trnPath ? [trnPath(resourceType === "secret.secret" ? "x/x" : "x", "x")] : [],
    );
    expect(documented.toSorted()).toEqual(paths.toSorted());
  });
});

describe("collectImportantResourceDeletions", () => {
  const confirmed = [
    ["aigateway", "delete", "AIGateway"],
    ["application", "delete", "Application"],
    ["auth.connection", "delete", "Auth connection"],
    ["auth.oauth2_client", "delete", "OAuth2 client"],
    ["auth.oauth2_client", "replace", "OAuth2 client (client type change)"],
    ["idp.service", "delete", "IdP service"],
    ["secret.secret", "delete", "Secret Manager secret"],
    ["secret.vault", "delete", "Secret Manager vault"],
    ["staticwebsite", "delete", "StaticWebsite"],
    ["tailordb.replication", "delete", "TailorDB replication"],
    [
      "tailordb.replication",
      "replace",
      "TailorDB replication (replaced, which rewrites all its tables)",
    ],
    ["tailordb.type", "delete", "TailorDB table"],
  ];

  test.for([
    { keeps: "no application", expected: confirmed },
    { keeps: "its application", expected: confirmed.filter(([type]) => type !== "application") },
  ])(
    "asks to confirm the deletes and replaces of each confirmed type, in resource type order, when the config keeps $keeps",
    ({ keeps, expected }) => {
      const results = emptyPlanResults();
      for (const list of plannedDeleteLists(results).values()) list.push(PLANNED_ITEM);
      for (const changeSet of plannedChangeSets(results).values()) {
        (changeSet as unknown as { replaces: unknown[] }).replaces.push(PLANNED_ITEM);
      }
      if (keeps === "its application") results.app.unchanged.push({ name: "my-app" } as never);

      const deletions = collectImportantResourceDeletions(results, {
        kind: "application",
        name: "my-app",
        id: undefined,
      });

      expect(deletions.map((d) => [d.resourceType, d.action, d.resourceLabel])).toEqual(expected);
    },
  );
});

function plannedDeployment(results: PlanResults): PlannedDeployment {
  return { ...results } as unknown as PlannedDeployment;
}

describe("dropCrossDeploymentManagedDeletes", () => {
  test("drops each delete that another config's run also plans, except the withdrawal of a domain transfer", () => {
    const withdrawing = emptyPlanResults();
    for (const list of plannedDeleteLists(withdrawing).values()) list.push(PLANNED_ITEM);
    const claiming = emptyPlanResults();
    for (const resource of Object.values(MANAGED_RESOURCES)) {
      resource.changeSetOf(claiming).unchanged.push(PLANNED_ITEM);
    }

    dropCrossDeploymentManagedDeletes([
      plannedDeployment(withdrawing),
      plannedDeployment(claiming),
    ]);

    const kept = [...plannedDeleteLists(withdrawing)].filter(([, list]) => list.length > 0);
    expect(kept.map(([path]) => path)).toEqual(["staticWebsite.customDomainTransferChangeSet"]);
  });
});
