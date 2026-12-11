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
});

describe("collectImportantResourceDeletions", () => {
  test("asks to confirm the deletes and replaces of each confirmed type, in resource type order", () => {
    const results = emptyPlanResults();
    for (const list of plannedDeleteLists(results).values()) list.push(PLANNED_ITEM);
    for (const changeSet of plannedChangeSets(results).values()) {
      (changeSet as unknown as { replaces: unknown[] }).replaces.push(PLANNED_ITEM);
    }

    const deletions = collectImportantResourceDeletions(results, {
      kind: "application",
      name: "my-app",
      id: undefined,
    });

    expect(deletions.map((d) => [d.resourceType, d.action, d.resourceLabel])).toEqual([
      ["aigateway", "delete", "AIGateway"],
      ["application", "delete", "Application"],
      ["auth.connection", "delete", "Auth connection"],
      ["auth.oauth2_client", "delete", "OAuth2 client"],
      ["auth.oauth2_client", "replace", "OAuth2 client (client type change)"],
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
    ]);
  });
});

function plannedDeployment(results: PlanResults): PlannedDeployment {
  return { ...results } as unknown as PlannedDeployment;
}

describe("dropCrossDeploymentManagedDeletes", () => {
  test("keeps the withdrawal of a domain transfer that another config's run also plans", () => {
    const transfer = {
      name: "shop.example.com",
      staticWebsiteName: "shop",
      request: { workspaceId: "ws", domain: "shop.example.com" },
    };
    const withdrawing = emptyPlanResults();
    withdrawing.staticWebsite.customDomainTransferChangeSet.deletes.push({
      ...transfer,
      details: [],
    });
    const offering = emptyPlanResults();
    offering.staticWebsite.customDomainTransferChangeSet.creates.push(transfer);

    dropCrossDeploymentManagedDeletes([
      plannedDeployment(withdrawing),
      plannedDeployment(offering),
    ]);

    expect(withdrawing.staticWebsite.customDomainTransferChangeSet.deletes).toEqual([
      { ...transfer, details: [] },
    ]);
  });
});
