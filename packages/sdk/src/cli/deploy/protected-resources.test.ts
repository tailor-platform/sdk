import { stripVTControlCharacters } from "node:util";
import { describe, expect, test } from "vitest";
import { keepProtectedResources, keptResourceLines } from "./protected-resources";
import { protectedResources } from "./protection-label";
import { emptyPlanResults } from "./test-helpers/plan-results";
import type { PlanResults } from "./apply-phases";

const protect = (...paths: string[]) =>
  protectedResources(paths.map((path) => `trn:v1:workspace:ws:${path}`));

function plan(fill: (results: PlanResults) => void): PlanResults {
  const results = emptyPlanResults();
  fill(results);
  return results;
}

const secret = (secretName: string) => ({
  name: `api-keys/${secretName}`,
  secretName,
  workspaceId: "ws",
  vaultName: "api-keys",
});
const tableDelete = (name: string) => ({
  name,
  request: { workspaceId: "ws", namespaceName: "main", tailordbTypeName: name },
});
const inAuth = (name: string, namespaceName = "auth") => ({
  name,
  request: { workspaceId: "ws", namespaceName, name },
});
const idpClientDelete = {
  name: "web",
  request: { workspaceId: "ws", namespaceName: "users", name: "web" },
};

describe("keepProtectedResources", () => {
  test("keeps a protected secret and leaves the other planned deletions alone", () => {
    const results = plan(({ secretManager, staticWebsite }) => {
      secretManager.secretChangeSet.deletes.push(secret("external"), secret("orphan"));
      staticWebsite.customDomainTransferChangeSet.deletes.push({ name: "example.com" } as never);
    });

    const kept = keepProtectedResources([results], protect("vault:api-keys:secret:external"));

    expect(kept).toEqual([
      [{ resourceType: "secret.secret", name: "api-keys/external", namespace: "api-keys" }],
    ]);
    expect(results.secretManager.secretChangeSet.deletes).toEqual([secret("orphan")]);
    expect(results.staticWebsite.customDomainTransferChangeSet.deletes).toHaveLength(1);
  });

  test("lists the kept resources by type, namespace, and name, with those the planners kept", () => {
    const results = plan(({ auth, workflow }) => {
      workflow.kept.push({ resourceType: "workflow", name: "nightly" });
      workflow.kept.push({ resourceType: "executor", name: "sync" });
      auth.changeSet.oauth2Client.deletes.push(
        inAuth("web", "staff"),
        inAuth("web"),
        inAuth("api", "staff"),
      );
    });

    const [kept] = keepProtectedResources([results], protect("auth:auth", "auth:staff"));

    expect(kept).toEqual([
      { resourceType: "auth.oauth2_client", name: "web", namespace: "auth" },
      { resourceType: "auth.oauth2_client", name: "api", namespace: "staff" },
      { resourceType: "auth.oauth2_client", name: "web", namespace: "staff" },
      { resourceType: "executor", name: "sync" },
      { resourceType: "workflow", name: "nightly" },
    ]);
    expect(results.auth.changeSet.oauth2Client.deletes).toEqual([]);
  });

  test("ignores a label left on a resource the deploy creates", () => {
    const results = plan(({ auth }) => {
      auth.changeSet.oauth2Client.creates.push(inAuth("web"));
    });

    expect(keepProtectedResources([results], protect("auth:auth:oauth2_client:web"))).toEqual([[]]);
  });

  test("refuses a protected resource the config replaces", () => {
    const results = plan(({ auth }) => {
      auth.changeSet.oauth2Client.updates.push(inAuth("unlabelled"));
      auth.changeSet.oauth2Client.replaces.push({
        name: "web",
        deleteRequest: { workspaceId: "ws", namespaceName: "auth", name: "web" },
        createRequest: { workspaceId: "ws", namespaceName: "auth" },
      });
    });

    expect(() => keepProtectedResources([results], protect("auth:auth:oauth2_client:web"))).toThrow(
      expect.objectContaining({
        code: "PROTECTED_RESOURCE_CONFLICT",
        message:
          'This command would manage resources that the "sdk-keep" label protects:\n- OAuth2 client "web" in "auth"',
        suggestion: expect.stringMatching(/^Rename .+ remove its "sdk-keep" label\.$/),
        context: {
          resources: [{ resourceType: "auth.oauth2_client", name: "web", namespace: "auth" }],
        },
      }),
    );
  });

  test("refuses a protected table that the plan deletes and creates again", () => {
    const results = plan(({ tailorDB }) => {
      tailorDB.changeSet.type.deletes.push(tableDelete("Order"));
      tailorDB.changeSet.type.creates.push({
        name: "Order",
        request: { workspaceId: "ws", namespaceName: "main", tailordbType: { name: "Order" } },
        metaRequest: { trn: "trn", labels: {} },
      });
    });

    expect(() => keepProtectedResources([results], protect("tailordb:main:type:Order"))).toThrow(
      expect.objectContaining({ code: "PROTECTED_RESOURCE_CONFLICT" }),
    );
  });

  test("refuses a pending migration that writes a protected table, naming each table once", () => {
    const table = (name: string) => ({ namespace: "main", name });
    const results = plan(({ tailorDB }) => {
      tailorDB.changeSet.type.updates.push({
        name: "Planned",
        request: { workspaceId: "ws", namespaceName: "main", tailordbType: { name: "Planned" } },
        metaRequest: { trn: "trn", labels: {} },
      });
      tailorDB.context.tablesWrittenByMigrations = [
        table("Planned"),
        table("Labelled"),
        table("WithLabelledPermission"),
        table("Unlabelled"),
      ];
    });
    const protection = protect(
      "tailordb:main:type:Planned",
      "tailordb:main:type:Labelled",
      "tailordb:main:type:WithLabelledPermission:gql_permission",
    );

    expect(() => keepProtectedResources([results], protection)).toThrow(
      expect.objectContaining({
        code: "PROTECTED_RESOURCE_CONFLICT",
        context: {
          resources: ["Planned", "Labelled", "WithLabelledPermission"].map((name) => ({
            resourceType: "tailordb.type",
            ...table(name),
          })),
        },
      }),
    );
  });

  test("refuses to delete a vault that holds a protected secret", () => {
    const results = plan(({ secretManager }) => {
      secretManager.vaultChangeSet.deletes.push({ name: "api-keys", workspaceId: "ws" });
      secretManager.secretChangeSet.deletes.push(secret("external"), secret("orphan"));
    });
    const trns = ["external", "token"].map(
      (name) => `trn:v1:workspace:ws:vault:api-keys:secret:${name}`,
    );

    expect(() => keepProtectedResources([results], protectedResources(trns))).toThrow(
      expect.objectContaining({
        code: "PROTECTED_RESOURCE_PARENT_DELETED",
        message:
          'Resources to delete contain resources that the "sdk-keep" label protects:\n- Secret Manager vault "api-keys" contains ' +
          trns.join(", "),
        suggestion: expect.stringContaining('remove their "sdk-keep" label'),
        context: {
          resources: [
            {
              resourceType: "secret.vault",
              name: "api-keys",
              contains: trns,
            },
          ],
        },
      }),
    );
  });

  test("finds a protected custom domain by the static website it is on", () => {
    const domain = { name: "example.com", staticWebsiteName: "docs" };
    const path = "staticwebsite:docs:custom_domain:example.com";
    const ref = {
      resourceType: "staticwebsite.custom_domain",
      name: "example.com",
      namespace: "docs",
    };
    const removed = plan(({ staticWebsite }) => {
      staticWebsite.customDomainChangeSet.deletes.push({
        ...domain,
        request: { workspaceId: "ws", domain: domain.name },
      });
    });
    const declared = plan(({ staticWebsite }) => {
      staticWebsite.customDomainChangeSet.unchanged.push(domain);
    });

    expect(keepProtectedResources([removed], protect(path))).toEqual([[ref]]);
    expect(() => keepProtectedResources([declared], protect(path))).toThrow(
      expect.objectContaining({ context: { resources: [ref] } }),
    );
  });

  test("refuses to delete an IdP client whose secret vault is protected", () => {
    const results = plan(({ idp }) => {
      idp.changeSet.client.deletes.push(idpClientDelete);
    });

    expect(() => keepProtectedResources([results], protect("vault:idp-users-web"))).toThrow(
      expect.objectContaining({
        code: "PROTECTED_RESOURCE_PARENT_DELETED",
        context: {
          resources: [
            {
              resourceType: "idp.client",
              name: "web",
              namespace: "users",
              contains: ["trn:v1:workspace:ws:vault:idp-users-web"],
            },
          ],
        },
      }),
    );
  });
});

test("lists a kept secret without repeating the vault its name starts with", () => {
  const lines = keptResourceLines([
    { resourceType: "secret.secret", name: "api-keys/token", namespace: "api-keys" },
  ]);

  expect(stripVTControlCharacters(lines.join("\n"))).toBe(
    [
      'Protected resources (kept - "sdk-keep" label):',
      '  ○ Secret Manager secret "api-keys/token"',
    ].join("\n"),
  );
  expect(keptResourceLines([])).toEqual([]);
});
