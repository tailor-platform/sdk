import { describe, expect, test, vi } from "vitest";
import { getErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { logger } from "#/cli/ui/logger";
import {
  assertRecordableDependencies,
  collectDependentApps,
  collectEventSubscriptions,
  ownedSubscriptions,
  subscribedAuthServices,
  subscribedIdps,
  subscribedResolvers,
  subscribedResourceKeys,
  subscribedTailorDBTables,
  subscribedWorkflows,
} from "./event-subscriptions";

type TargetSpec = {
  configPath: string;
  appId?: string;
  namespace?: string;
  types?: string[];
  resolvers?: string[];
  idps?: string[];
  workflows?: string[];
  /** Workflows that declare `publishEvents`, pinning the value. */
  pinnedWorkflows?: string[];
  /** Job names each workflow runs, keyed by workflow name. */
  jobsByWorkflow?: Record<string, string[]>;
  /** Jobs that declare `publishEvents`, pinning the jobs' value. */
  declaredJobs?: string[];
  /** TailorDB tables that declare `publishEvents`, pinning the value. */
  pinnedTypes?: string[];
  /**
   * A second resolver namespace on this config, listed before the one `resolvers`
   * builds. Resolver names are only namespace-unique, so this is how a config
   * holds the same name twice.
   */
  extraResolverNamespace?: { namespace: string; resolvers: string[]; pinned?: string[] };
  /** A second TailorDB namespace on this config, listed before the one `types` builds. */
  extraTailorDBNamespace?: { namespace: string; types: string[]; pinned?: string[] };
  externalTailorDBNamespaces?: string[];
  externalResolverNamespaces?: string[];
  externalIdps?: string[];
  /** Auth service the config defines. */
  auth?: string;
  /** Further Auth services the config defines, as a `defineWorkspace()` config can. */
  moreAuths?: string[];
  /** Whether the defined Auth service declares `publishSessionEvents`, pinning the value. */
  pinnedAuth?: boolean;
  /** Auth service the config references with `external: true`. */
  externalAuth?: string;
  executors?: Record<string, Record<string, unknown>>;
  /** Executors declared with `disabled: true`, keyed the same way as `executors`. */
  disabledExecutors?: Record<string, Record<string, unknown>>;
};

type Target = Parameters<typeof collectEventSubscriptions>[0][number];

function target(spec: TargetSpec): Target {
  const built = targetServices(spec);
  const { name, id, subgraphs } = built.application;
  return {
    ...built,
    owner: { kind: "application", name, id },
    applications: [
      { name, subgraphs, authNamespace: spec.auth ?? spec.externalAuth, settings: {} },
    ],
  } as unknown as Target;
}

function targetServices(spec: TargetSpec) {
  const suffix = spec.namespace === undefined ? "" : `-${spec.namespace}`;
  return {
    config: { path: spec.configPath },
    application: {
      id: spec.appId,
      name: spec.configPath.split("/")[0],
      tailorDBServices: [
        ...(spec.extraTailorDBNamespace
          ? [
              {
                namespace: spec.extraTailorDBNamespace.namespace,
                types: Object.fromEntries(
                  spec.extraTailorDBNamespace.types.map((name) => [
                    name,
                    {
                      name,
                      settings: spec.extraTailorDBNamespace?.pinned?.includes(name)
                        ? { publishEvents: true }
                        : {},
                    },
                  ]),
                ),
              },
            ]
          : []),
        {
          namespace: `db${suffix}`,
          // settings is a required field on TailorDBType, so the fixture carries it.
          types: Object.fromEntries(
            (spec.types ?? []).map((name) => [
              name,
              {
                name,
                settings: (spec.pinnedTypes ?? []).includes(name) ? { publishEvents: true } : {},
              },
            ]),
          ),
        },
      ],
      resolverServices: [
        ...(spec.extraResolverNamespace
          ? [
              {
                namespace: spec.extraResolverNamespace.namespace,
                resolvers: Object.fromEntries(
                  spec.extraResolverNamespace.resolvers.map((name) => [
                    name,
                    {
                      name,
                      ...(spec.extraResolverNamespace?.pinned?.includes(name)
                        ? { publishEvents: true }
                        : {}),
                    },
                  ]),
                ),
              },
            ]
          : []),
        {
          namespace: `pipeline${suffix}`,
          resolvers: Object.fromEntries((spec.resolvers ?? []).map((name) => [name, { name }])),
        },
      ],
      idpServices: (spec.idps ?? []).map((name) => ({ name })),
      // Mirrors defineApplication: only a defined Auth becomes an Auth service, and an
      // external reference stays on the config.
      authServices: [
        ...(spec.auth
          ? [
              {
                config: {
                  name: spec.auth,
                  ...(spec.pinnedAuth ? { publishSessionEvents: true } : {}),
                },
              },
            ]
          : []),
        ...(spec.moreAuths ?? []).map((authName) => ({ config: { name: authName } })),
      ],
      config: spec.externalAuth ? { auth: { name: spec.externalAuth, external: true } } : undefined,
      workflowService: {
        workflows: Object.fromEntries(
          (spec.workflows ?? []).map((name) => [
            name,
            {
              name,
              mainJob: { name: `${name}-main` },
              ...((spec.pinnedWorkflows ?? []).includes(name) ? { publishEvents: true } : {}),
            },
          ]),
        ),
        jobs: Object.values(spec.jobsByWorkflow ?? {})
          .flat()
          .map((name) => ({
            name,
            ...((spec.declaredJobs ?? []).includes(name) ? { publishEvents: true } : {}),
          })),
      },
      externalTailorDBNamespaces: spec.externalTailorDBNamespaces ?? [],
      // Mirrors defineTailorDB/defineResolver/defineIdp: only these contribute a
      // subgraph, so a workflow-only config has none and gets no application.
      subgraphs: [
        ...((spec.types ?? []).length ? [{ Type: "tailordb", Name: `db${suffix}` }] : []),
        ...((spec.resolvers ?? []).length ? [{ Type: "pipeline", Name: `pipeline${suffix}` }] : []),
        ...(spec.extraResolverNamespace
          ? [{ Type: "pipeline", Name: spec.extraResolverNamespace.namespace }]
          : []),
        ...(spec.idps ?? []).map((Name) => ({ Type: "idp", Name })),
        ...(spec.externalResolverNamespaces ?? []).map((Name) => ({ Type: "pipeline", Name })),
        ...(spec.externalIdps ?? []).map((Name) => ({ Type: "idp", Name })),
        ...[spec.auth, spec.externalAuth].flatMap((Name) => (Name ? [{ Type: "auth", Name }] : [])),
      ],
      executorService: {
        executors: Object.fromEntries([
          ...Object.entries(spec.executors ?? {}).map(([name, trigger]) => [
            `/${name}.ts`,
            { name, trigger },
          ]),
          ...Object.entries(spec.disabledExecutors ?? {}).map(([name, trigger]) => [
            `/${name}.ts`,
            { name, trigger, disabled: true },
          ]),
        ]),
      },
    },
    workflowBuildResult: {
      mainJobDeps: Object.fromEntries(
        Object.entries(spec.jobsByWorkflow ?? {}).map(([workflowName, jobNames]) => [
          `${workflowName}-main`,
          jobNames,
        ]),
      ),
    },
  };
}

function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (thrown) {
    return thrown;
  }
  return undefined;
}

const supplierId = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b81";

describe("collectEventSubscriptions", () => {
  test.each([
    {
      kind: "tailordb",
      trigger: { kind: "tailordb", tableName: "Order" },
      owns: { types: ["Order"] },
    },
    {
      kind: "resolverExecuted",
      trigger: { kind: "resolverExecuted", resolverName: "processOrder" },
      owns: { resolvers: ["processOrder"] },
    },
    {
      kind: "idpUser",
      trigger: { kind: "idpUser", idp: "shared-idp" },
      owns: { idps: ["shared-idp"] },
    },
    {
      kind: "workflowExecution",
      trigger: { kind: "workflowExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
    },
    {
      kind: "workflowJobExecution",
      trigger: { kind: "workflowJobExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
    },
  ])("throws when no config in the run declares the subscribed resource ($kind)", ({ trigger }) => {
    const error = errorOf(() =>
      collectEventSubscriptions([
        target({ configPath: "buyer/tailor.config.ts", executors: { "sync-it": trigger } }),
      ]),
    );

    expect(error).toMatchObject({
      code: "EVENT_SUBSCRIPTION_OWNER_NOT_FOUND",
      message: expect.stringMatching(/which no config in this deploy declares/),
      context: { executor: "sync-it", file: "/sync-it.ts" },
    });
    expect(getErrorDiagnostics(error as Error).location).toEqual({ file: "/sync-it.ts" });
  });

  test.each([
    {
      kind: "TailorDB table",
      trigger: { kind: "tailordb", tableName: "Order" },
      external: { externalTailorDBNamespaces: ["shared-db"] },
      expected:
        'declares external TailorDB namespace "shared-db", so add the config that owns it to `configPath` / `--config`',
    },
    {
      kind: "Resolver",
      trigger: { kind: "resolverExecuted", resolverName: "processOrder" },
      external: { externalResolverNamespaces: ["shared-pipeline"] },
      expected:
        'declares external resolver namespace "shared-pipeline", so add the config that owns it to `configPath` / `--config`',
    },
    {
      kind: "IdP service",
      trigger: { kind: "idpUser", idp: "shared-idp" },
      external: { externalIdps: ["shared-idp"] },
      expected:
        'declares external IdP "shared-idp", so add the config that owns it to `configPath` / `--config`',
    },
  ])(
    "points at the missing peer config when the resource is declared external ($kind)",
    ({ trigger, external, expected }) => {
      expect(() =>
        collectEventSubscriptions([
          target({
            configPath: "buyer/tailor.config.ts",
            ...external,
            executors: { "sync-it": trigger },
          }),
        ]),
      ).toThrow(expected);
    },
  );

  test("points at the name when the config declares nothing external", () => {
    expect(() =>
      collectEventSubscriptions([
        target({
          configPath: "buyer/tailor.config.ts",
          executors: { "sync-order": { kind: "tailordb", tableName: "Odrer" } },
        }),
      ]),
    ).toThrow("declares nothing external that could hold it, so check the name");
  });

  test("does not point at an unrelated external IdP", () => {
    expect(() =>
      collectEventSubscriptions([
        target({
          configPath: "buyer/tailor.config.ts",
          externalIdps: ["other-idp"],
          executors: { "sync-user": { kind: "idpUser", idp: "shared-idp" } },
        }),
      ]),
    ).toThrow("declares nothing external that could hold it, so check the name");
  });

  test("names the jobs, not the workflow, for a job execution subscription", () => {
    // The trigger subscribes to the jobs' events, so naming the workflow would
    // read as if its own publishEvents were at stake.
    expect(() =>
      collectEventSubscriptions([
        target({
          configPath: "buyer/tailor.config.ts",
          executors: {
            "sync-jobs": { kind: "workflowJobExecution", workflowName: "orders" },
          },
        }),
      ]),
    ).toThrow('Jobs of workflow "orders"');
  });

  test.each([{ kind: "workflowExecution" }, { kind: "workflowJobExecution" }])(
    "says a workflow cannot be declared external ($kind)",
    ({ kind }) => {
      expect(() =>
        collectEventSubscriptions([
          target({
            configPath: "buyer/tailor.config.ts",
            externalTailorDBNamespaces: ["shared-db"],
            executors: { "sync-orders": { kind, workflowName: "orders" } },
          }),
        ]),
      ).toThrow('A workflow has no "external" declaration');
    },
  );

  test.each([
    {
      kind: "tailordb",
      trigger: { kind: "tailordb", tableName: "Order" },
      owns: { types: ["Order"] },
    },
    {
      kind: "resolverExecuted",
      trigger: { kind: "resolverExecuted", resolverName: "processOrder" },
      owns: { resolvers: ["processOrder"] },
      sees: { externalResolverNamespaces: ["pipeline"] },
    },
    {
      kind: "idpUser",
      trigger: { kind: "idpUser", idp: "shared-idp" },
      owns: { idps: ["shared-idp"] },
      sees: { externalIdps: ["shared-idp"] },
    },
    {
      kind: "workflowExecution",
      trigger: { kind: "workflowExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
    },
    {
      kind: "authAccessToken",
      trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"] },
      owns: { auth: "shared-auth" },
      sees: { externalAuth: "shared-auth" },
    },
  ])(
    "resolves a cross-config subscription to the declaring config ($kind)",
    ({ trigger, owns, sees }) => {
      const owner = target({ configPath: "supplier/tailor.config.ts", appId: supplierId, ...owns });
      const subscriber = target({
        configPath: "buyer/tailor.config.ts",
        appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82",
        executors: { "sync-it": trigger },
        ...sees,
      });

      const subscriptions = collectEventSubscriptions([owner, subscriber]);

      expect(subscriptions).toHaveLength(1);
      expect(subscriptions[0]?.owner.config.path).toBe("supplier/tailor.config.ts");
      expect(subscriptions[0]?.subscriber.config.path).toBe("buyer/tailor.config.ts");
    },
  );

  test("resolves an idpUser subscription to the peer that owns the IdP without an external declaration", () => {
    const owner = target({
      configPath: "backoffice/tailor.config.ts",
      appId: supplierId,
      idps: ["backoffice-idp"],
    });
    const subscriber = target({
      configPath: "shop/tailor.config.ts",
      appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82",
      executors: { "sync-user": { kind: "idpUser", idp: "backoffice-idp" } },
    });

    const subscriptions = collectEventSubscriptions([owner, subscriber]);

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]?.owner.config.path).toBe("backoffice/tailor.config.ts");
  });

  test("does not resolve an idpUser subscription that omits idp to a peer's IdP", () => {
    const owner = target({
      configPath: "backoffice/tailor.config.ts",
      appId: supplierId,
      idps: ["backoffice-idp"],
    });
    const subscriber = target({
      configPath: "shop/tailor.config.ts",
      executors: { "sync-user": { kind: "idpUser" } },
    });

    expect(collectEventSubscriptions([owner, subscriber])).toHaveLength(0);
  });

  test("resolves a same-config subscription to the subscriber itself", () => {
    const only = target({
      configPath: "buyer/tailor.config.ts",
      appId: supplierId,
      types: ["Order"],
      executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
    });

    const subscriptions = collectEventSubscriptions([only]);

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]?.owner.config.path).toBe("buyer/tailor.config.ts");
  });

  test("prefers the subscriber's own declaration over a peer reusing the name", () => {
    const peer = target({
      configPath: "supplier/tailor.config.ts",
      namespace: "supplier",
      types: ["Order"],
    });
    const subscriber = target({
      configPath: "buyer/tailor.config.ts",
      namespace: "buyer",
      types: ["Order"],
      executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
    });

    for (const targets of [
      [peer, subscriber],
      [subscriber, peer],
    ]) {
      const subscriptions = collectEventSubscriptions(targets);
      expect(subscriptions[0]?.owner.config.path).toBe("buyer/tailor.config.ts");
    }
  });

  test("leaves an external Auth service no config in the run declares to the config that owns it", () => {
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});

    expect(
      collectEventSubscriptions([
        target({
          configPath: "buyer/tailor.config.ts",
          externalAuth: "shared-auth",
          executors: {
            "on-token": { kind: "authAccessToken", events: ["auth.access_token.issued"] },
          },
        }),
      ]),
    ).toEqual([]);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('Auth service "shared-auth"'));
    debug.mockRestore();
  });

  test("subscribes to the Auth service an authAccessToken trigger names among several", () => {
    const subscriptions = collectEventSubscriptions([
      target({
        configPath: "workspace/tailor.config.ts",
        auth: "auth-a",
        moreAuths: ["auth-b"],
        executors: {
          "on-token": {
            kind: "authAccessToken",
            events: ["auth.access_token.issued"],
            auth: "auth-b",
          },
        },
      }),
    ]);

    expect(subscribedAuthServices(subscriptions)).toEqual(new Set(["auth-b"]));
  });

  test.each([
    {
      name: "omits auth while its config uses several Auth services",
      moreAuths: ["auth-b"],
      auth: undefined,
    },
    { name: "names an Auth service its config does not use", moreAuths: [], auth: "auth-c" },
  ])("subscribes to nothing when an authAccessToken trigger $name", ({ moreAuths, auth }) => {
    expect(
      collectEventSubscriptions([
        target({
          configPath: "workspace/tailor.config.ts",
          auth: "auth-a",
          moreAuths,
          executors: {
            "on-token": { kind: "authAccessToken", events: ["auth.access_token.issued"], auth },
          },
        }),
      ]),
    ).toEqual([]);
  });

  test("pins an authAccessToken subscription when the Auth service declares publishSessionEvents", () => {
    const subscriptions = collectEventSubscriptions([
      target({
        configPath: "supplier/tailor.config.ts",
        auth: "shared-auth",
        pinnedAuth: true,
        executors: {
          "on-token": { kind: "authAccessToken", events: ["auth.access_token.issued"] },
        },
      }),
    ]);

    expect(subscriptions.map(({ pinned, key }) => ({ pinned, key }))).toEqual([
      { pinned: true, key: "auth:shared-auth" },
    ]);
  });

  test("ignores triggers that name no publishing resource", () => {
    expect(
      collectEventSubscriptions([
        target({
          configPath: "buyer/tailor.config.ts",
          executors: { nightly: { kind: "schedule" } },
        }),
      ]),
    ).toEqual([]);
  });
});

describe("collectDependentApps", () => {
  const owner = target({
    configPath: "supplier/tailor.config.ts",
    appId: supplierId,
    types: ["Order"],
  });
  const buyerId = "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82";

  test("records no dependency for a disabled cross-config subscriber", () => {
    // The disabled executor holds the flag at false already, so deploying the
    // owner alone changes nothing and there is nothing to warn about.
    const subscriptions = collectEventSubscriptions([
      owner,
      target({
        configPath: "buyer/tailor.config.ts",
        appId: buyerId,
        namespace: "buyer",
        externalTailorDBNamespaces: ["db"],
        disabledExecutors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(collectDependentApps(subscriptions)).toEqual(new Map());
  });

  test("keys the record by the subscribed resource, not by the owning application", () => {
    // The record lives on the resource whose publishEvents is at stake, so it
    // survives the owner being renamed and goes away with the resource.
    const subscriptions = collectEventSubscriptions([
      owner,
      target({
        configPath: "buyer/tailor.config.ts",
        appId: buyerId,
        namespace: "buyer",
        externalTailorDBNamespaces: ["db"],
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(collectDependentApps(subscriptions)).toEqual(
      new Map([["tailordb:db:type:Order", new Map([[buyerId, "publish-events"]])]]),
    );
  });

  test("keys an Auth service record by the Auth service", () => {
    const subscriptions = collectEventSubscriptions([
      target({ configPath: "supplier/tailor.config.ts", appId: supplierId, auth: "shared-auth" }),
      target({
        configPath: "buyer/tailor.config.ts",
        appId: buyerId,
        externalAuth: "shared-auth",
        executors: {
          "on-token": { kind: "authAccessToken", events: ["auth.access_token.issued"] },
        },
      }),
    ]);

    expect(collectDependentApps(subscriptions)).toEqual(
      new Map([["auth:shared-auth", new Map([[buyerId, "publish-events"]])]]),
    );
  });

  test("records nothing when the subscriber owns the resource", () => {
    const subscriptions = collectEventSubscriptions([
      target({
        configPath: "supplier/tailor.config.ts",
        appId: supplierId,
        types: ["Order"],
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(collectDependentApps(subscriptions)).toEqual(new Map());
  });

  test("records nothing when the subscribing config has no application id", () => {
    const subscriptions = collectEventSubscriptions([
      owner,
      target({
        configPath: "buyer/tailor.config.ts",
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(collectDependentApps(subscriptions)).toEqual(new Map());
  });
});

describe("assertRecordableDependencies id requirement", () => {
  // A config that re-exports defineConfig() from another file never gets an id,
  // on any path, so the record could not name which config depends on the owner.
  const idless = () => [
    target({ configPath: "supplier/tailor.config.ts", types: ["Order"] }),
    target({
      configPath: "wrapper/tailor.config.ts",
      namespace: "wrapper",
      externalTailorDBNamespaces: ["db"],
      executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
    }),
  ];

  test("rejects a cross-config subscriber that resolves without an id", () => {
    expect(() => assertRecordableDependencies(collectEventSubscriptions(idless()), true)).toThrow(
      /resolves without an "id"/,
    );
  });

  test("accepts an id-less config whose only subscribing executor is disabled", () => {
    // No record gets written for a disabled subscriber, so there is no missing
    // name to reject.
    const subscriptions = collectEventSubscriptions([
      target({ configPath: "supplier/tailor.config.ts", types: ["Order"] }),
      target({
        configPath: "wrapper/tailor.config.ts",
        namespace: "wrapper",
        externalTailorDBNamespaces: ["db"],
        disabledExecutors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(() => assertRecordableDependencies(subscriptions, true)).not.toThrow();
  });

  test("accepts it on a run that only reports, where no id is injected yet", () => {
    expect(() =>
      assertRecordableDependencies(collectEventSubscriptions(idless()), false),
    ).not.toThrow();
  });

  test("accepts a same-config subscription from an id-less config", () => {
    const subscriptions = collectEventSubscriptions([
      target({
        configPath: "wrapper/tailor.config.ts",
        types: ["Order"],
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(() => assertRecordableDependencies(subscriptions, true)).not.toThrow();
  });
});

describe("collectDependentApps and a declared publishEvents", () => {
  test("records nothing when the subscribed resource declares the value", () => {
    // Recording it would ask about a partial deploy that changes nothing, and
    // prompt.confirm rejects where it cannot ask — failing a safe deploy in CI.
    const subscriptions = collectEventSubscriptions([
      target({ configPath: "supplier/tailor.config.ts", types: ["Order"], pinnedTypes: ["Order"] }),
      target({
        configPath: "buyer/tailor.config.ts",
        appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82",
        namespace: "buyer",
        externalTailorDBNamespaces: ["db"],
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(collectDependentApps(subscriptions)).toEqual(new Map());
  });
});

describe("collectEventSubscriptions and namespace visibility", () => {
  // The executor resolves a cross-config type through the namespaces its config
  // can see, so matching on the bare name would call this ambiguous and drop a
  // subscription the executor resolves to exactly one owner.
  const peersSharingATypeName = [
    target({ configPath: "supplier/tailor.config.ts", namespace: "supplier", types: ["Order"] }),
    target({ configPath: "vendor/tailor.config.ts", namespace: "vendor", types: ["Order"] }),
  ];

  test("resolves the owner the subscriber's own namespaces single out", () => {
    const subscriptions = collectEventSubscriptions([
      ...peersSharingATypeName,
      target({
        configPath: "shell/tailor.config.ts",
        externalTailorDBNamespaces: ["db-vendor"],
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]?.owner.config.path).toBe("vendor/tailor.config.ts");
  });
});

describe("collectEventSubscriptions and the two values a workflow carries", () => {
  // The workflow's own execution events and the ones its jobs publish are driven
  // by different triggers, so one key for both lets a subscriber of one answer for
  // the other and suppress the confirmation.
  function keysFor(kind: "workflowExecution" | "workflowJobExecution") {
    return collectEventSubscriptions([
      target({ configPath: "runner/tailor.config.ts", workflows: ["nightly"] }),
      target({
        configPath: "buyer/tailor.config.ts",
        appId: "0191b0f4-1c4e-7d3a-9f2b-8c5a4e6d7b82",
        types: ["Order"],
        executors: { "watch-nightly": { kind, workflowName: "nightly" } },
      }),
    ]).map((subscription) => subscription.key);
  }

  test("keys a workflowExecution subscription by the workflow", () => {
    expect(keysFor("workflowExecution")).toEqual(["workflow:nightly"]);
  });

  test("keys a workflowJobExecution subscription separately from the workflow", () => {
    expect(keysFor("workflowJobExecution")).toEqual(["workflow:nightly:jobs"]);
  });
});

describe("collectEventSubscriptions and which jobs settle a workflow's jobs value", () => {
  // planWorkflow decides a workflow's job records from the jobs that workflow
  // runs, so reading the whole config's jobs here would disagree with what it
  // writes: another workflow's unset job would make the value look recomputed.
  const runner = target({
    configPath: "runner/tailor.config.ts",
    types: ["Report"],
    workflows: ["nightly", "other"],
    jobsByWorkflow: { nightly: ["send-report"], other: ["archive"] },
    declaredJobs: ["send-report"],
  });
  const idlessSubscriber = target({
    configPath: "buyer/tailor.config.ts",
    types: ["Order"],
    executors: {
      "watch-jobs": { kind: "workflowJobExecution", workflowName: "nightly" },
    },
  });

  test("treats the jobs as declared when the subscribed workflow declares all of its own", () => {
    const subscriptions = collectEventSubscriptions([runner, idlessSubscriber]);

    expect(subscriptions.map((subscription) => subscription.pinned)).toEqual([true]);
    // A declared value needs no record, so the absent id is not a problem.
    expect(() => assertRecordableDependencies(subscriptions, true)).not.toThrow();
    expect(collectDependentApps(subscriptions).size).toBe(0);
  });

  test("treats the jobs as recomputed when the subscribed workflow leaves one of its own unset", () => {
    const subscriptions = collectEventSubscriptions([
      runner,
      target({
        configPath: "buyer/tailor.config.ts",
        types: ["Order"],
        executors: {
          "watch-jobs": { kind: "workflowJobExecution", workflowName: "other" },
        },
      }),
    ]);

    expect(subscriptions.map((subscription) => subscription.pinned)).toEqual([false]);
    expect(() => assertRecordableDependencies(subscriptions, true)).toThrow(
      /resolves without an "id"/,
    );
  });
});

describe("collectEventSubscriptions and a resolver name held in two namespaces", () => {
  // Resolver names are only namespace-unique. The namespace the subscriber sees
  // the name through decides which resolver is subscribed, so reading the pin or
  // the record key back off the owner by bare name can land on the other one.
  const owner = target({
    configPath: "supplier/tailor.config.ts",
    namespace: "public",
    resolvers: ["processOrder"],
    extraResolverNamespace: {
      namespace: "pipeline-internal",
      resolvers: ["processOrder"],
      pinned: ["processOrder"],
    },
  });
  const subscriber = target({
    configPath: "buyer/tailor.config.ts",
    appId: supplierId,
    types: ["Order"],
    externalResolverNamespaces: ["pipeline-public"],
    executors: { "sync-order": { kind: "resolverExecuted", resolverName: "processOrder" } },
  });

  test("takes the pin from the namespace the subscriber sees", () => {
    const subscriptions = collectEventSubscriptions([owner, subscriber]);

    expect(subscriptions).toHaveLength(1);
    // pipeline-internal declares the value; pipeline-public does not.
    expect(subscriptions[0]?.pinned).toBe(false);
  });

  test("records the dependency on the resolver the subscriber sees", () => {
    const subscriptions = collectEventSubscriptions([owner, subscriber]);

    expect(subscriptions[0]?.key).toBe("pipeline:pipeline-public:resolver:processOrder");
    expect([...collectDependentApps(subscriptions).keys()]).toEqual([
      "pipeline:pipeline-public:resolver:processOrder",
    ]);
  });
});

describe("assertRecordableDependencies and an id that cannot form a label key", () => {
  // Label keys are lowercase, but the config's own id validation accepts a UUID in
  // any case. Without this check the run reaches apply and the write throws
  // partway through, once sibling resources have already been mutated.
  const uppercase = supplierId.toUpperCase();
  const subscriptions = () =>
    collectEventSubscriptions([
      target({ configPath: "supplier/tailor.config.ts", types: ["Order"] }),
      target({
        configPath: "buyer/tailor.config.ts",
        appId: uppercase,
        types: ["Invoice"],
        executors: { "sync-order": { kind: "tailordb", tableName: "Order" } },
      }),
    ]);

  test("rejects an uppercase id on a run that applies changes", () => {
    expect(() => assertRecordableDependencies(subscriptions(), true)).toThrow(
      /is not the lowercase UUID deploy writes/,
    );
  });

  test("leaves a dry run alone, which never has an id injected", () => {
    expect(() => assertRecordableDependencies(subscriptions(), false)).not.toThrow();
  });
});

describe("collectEventSubscriptions and a resolver name the subscriber also declares", () => {
  // The trigger resolves a locally declared resolver first and only then the
  // namespaces the config sees, so a peer holding the same name must not make the
  // local one look ambiguous. Losing the key here drops the resolver from the
  // run's subscribed set, and the confirmation then asks about a resolver this
  // run still keeps publishing.
  const subscriptions = () =>
    collectEventSubscriptions([
      target({
        configPath: "buyer/tailor.config.ts",
        namespace: "local",
        appId: supplierId,
        resolvers: ["processOrder"],
        externalResolverNamespaces: ["pipeline-shared"],
        executors: { "sync-order": { kind: "resolverExecuted", resolverName: "processOrder" } },
      }),
      target({
        configPath: "supplier/tailor.config.ts",
        namespace: "shared",
        resolvers: ["processOrder"],
      }),
    ]);

  test("keys the subscription by the locally declared namespace", () => {
    expect(subscriptions()).toHaveLength(1);
    expect(subscriptions()[0]?.key).toBe("pipeline:pipeline-local:resolver:processOrder");
  });

  test("owns the subscription itself rather than the peer", () => {
    expect(subscriptions()[0]?.owner.config.path).toBe("buyer/tailor.config.ts");
  });
});

const namespacedKinds = [
  {
    kind: "tailordb",
    declares: { types: ["Order"] },
    resourceName: "Order",
    namespace: (name: string) => `db-${name}`,
    sees: (names: string[]) => ({
      externalTailorDBNamespaces: names.map((name) => `db-${name}`),
    }),
    trigger: (name?: string) => ({
      kind: "tailordb",
      tableName: "Order",
      ...(name === undefined ? {} : { namespace: `db-${name}` }),
    }),
    key: (name: string) => `tailordb:db-${name}:type:Order`,
    configKey: "db",
    resourceType: "tailordb.service",
    label: "TailorDB namespace",
  },
  {
    kind: "resolverExecuted",
    declares: { resolvers: ["createLead"] },
    resourceName: "createLead",
    namespace: (name: string) => `pipeline-${name}`,
    sees: (names: string[]) => ({
      externalResolverNamespaces: names.map((name) => `pipeline-${name}`),
    }),
    trigger: (name?: string) => ({
      kind: "resolverExecuted",
      resolverName: "createLead",
      ...(name === undefined ? {} : { namespace: `pipeline-${name}` }),
    }),
    key: (name: string) => `pipeline:pipeline-${name}:resolver:createLead`,
    configKey: "resolver",
    resourceType: "pipeline.service",
    label: "resolver namespace",
  },
];

describe("collectEventSubscriptions and a trigger that names another config's namespace", () => {
  const kinds = namespacedKinds;

  test.each(kinds)(
    "resolves it to that config over the subscriber's own same-named resource ($kind)",
    ({ declares, sees, trigger, key }) => {
      const supplier = target({
        configPath: "supplier/tailor.config.ts",
        namespace: "supplier",
        ...declares,
      });
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...declares,
        ...sees(["supplier"]),
        executors: { "sync-it": trigger("supplier") },
      });

      for (const targets of [
        [supplier, buyer],
        [buyer, supplier],
      ]) {
        expect(collectEventSubscriptions(targets)).toMatchObject([
          { owner: supplier, key: key("supplier") },
        ]);
      }
    },
  );

  test.each(kinds)(
    "resolves it to that config among several the subscriber sees ($kind)",
    ({ declares, sees, trigger, key }) => {
      const peerB = target({ configPath: "b/tailor.config.ts", namespace: "b", ...declares });
      const peerC = target({ configPath: "c/tailor.config.ts", namespace: "c", ...declares });
      const shell = target({
        configPath: "shell/tailor.config.ts",
        ...sees(["b", "c"]),
        executors: { "sync-it": trigger("c") },
      });

      expect(collectEventSubscriptions([peerB, peerC, shell])).toMatchObject([
        { owner: peerC, key: key("c") },
      ]);
    },
  );

  test.each(kinds)(
    "names the namespace when no config defines it ($kind)",
    ({ declares, sees, trigger }) => {
      const supplier = target({
        configPath: "supplier/tailor.config.ts",
        namespace: "supplier",
        ...declares,
      });
      const subscriber = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...declares,
        ...sees(["supplier"]),
        executors: { "sync-it": trigger("typo") },
      });

      expect(errorOf(() => collectEventSubscriptions([supplier, subscriber]))).toMatchObject({
        code: "EVENT_SUBSCRIPTION_OWNER_NOT_FOUND",
        message: expect.stringMatching(
          /in namespace "(db|pipeline)-typo", which no config in this deploy declares\. This config declares nothing external that could hold it, so check the name\.$/,
        ),
      });
    },
  );
});

describe("collectEventSubscriptions and a namespace the subscriber does not declare", () => {
  const kinds = namespacedKinds;

  function supplierOf(declares: Omit<TargetSpec, "configPath">): Target {
    return target({ configPath: "supplier/tailor.config.ts", namespace: "supplier", ...declares });
  }

  test.each(kinds)(
    "asks to declare the namespace the trigger names ($kind)",
    ({ declares, trigger, namespace, configKey, resourceType, resourceName }) => {
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        executors: { "sync-it": trigger("supplier") },
      });

      const error = errorOf(() => collectEventSubscriptions([supplierOf(declares), buyer]));

      expect(error).toMatchObject({
        code: "DEPLOY_RESOURCE_NAMESPACE_UNDECLARED",
        message: expect.stringMatching(
          new RegExp(
            `in namespace "${namespace("supplier")}", which this config does not declare\\.$`,
          ),
        ),
        suggestion: `Add \`"${namespace("supplier")}": { external: true }\` under \`${configKey}\` in buyer/tailor.config.ts.`,
        context: {
          executor: "sync-it",
          resource: resourceName,
          namespaces: [namespace("supplier")],
          configPath: "buyer/tailor.config.ts",
          resourceType,
          file: "/sync-it.ts",
        },
      });
      expect(getErrorDiagnostics(error as Error).location).toEqual({ file: "/sync-it.ts" });
    },
  );

  test.each(kinds)(
    "asks to declare the namespace another config defines the resource in ($kind)",
    ({ declares, trigger, namespace, configKey, label }) => {
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        executors: { "sync-it": trigger() },
      });

      expect(errorOf(() => collectEventSubscriptions([supplierOf(declares), buyer]))).toMatchObject(
        {
          code: "DEPLOY_RESOURCE_NAMESPACE_UNDECLARED",
          message: expect.stringMatching(
            new RegExp(
              `, which only ${label} "${namespace("supplier")}" defines in this deploy, and this config does not declare it\\.$`,
            ),
          ),
          suggestion: `Add \`"${namespace("supplier")}": { external: true }\` under \`${configKey}\` in buyer/tailor.config.ts.`,
          context: { namespaces: [namespace("supplier")] },
        },
      );
    },
  );

  test.each(kinds)(
    "lists every namespace other configs define the resource in ($kind)",
    ({ declares, trigger, namespace, configKey, label }) => {
      const vendor = target({
        configPath: "vendor/tailor.config.ts",
        namespace: "vendor",
        ...declares,
      });
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        executors: { "sync-it": trigger() },
      });

      expect(
        errorOf(() => collectEventSubscriptions([supplierOf(declares), vendor, buyer])),
      ).toMatchObject({
        code: "DEPLOY_RESOURCE_NAMESPACE_UNDECLARED",
        message: expect.stringMatching(
          new RegExp(
            `, which only ${label}s "${namespace("supplier")}", "${namespace("vendor")}" define in this deploy, and this config does not declare them\\.$`,
          ),
        ),
        suggestion: `Add the namespace to subscribe to under \`${configKey}\` in buyer/tailor.config.ts, e.g. \`"${namespace("supplier")}": { external: true }\`.`,
        context: { namespaces: [namespace("supplier"), namespace("vendor")] },
      });
    },
  );

  test.each(kinds)(
    "leaves a name the subscriber sees in several declared namespaces to the executor plan ($kind)",
    ({ declares, trigger, sees }) => {
      const vendor = target({
        configPath: "vendor/tailor.config.ts",
        namespace: "vendor",
        ...declares,
      });
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...sees(["supplier", "vendor"]),
        executors: { "sync-it": trigger() },
      });

      expect(collectEventSubscriptions([supplierOf(declares), vendor, buyer])).toEqual([]);
    },
  );

  test.each(kinds)(
    "asks to declare the named namespace beside an external one no config defines ($kind)",
    ({ declares, trigger, sees, namespace }) => {
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...sees(["absent"]),
        executors: { "sync-it": trigger("supplier") },
      });

      expect(errorOf(() => collectEventSubscriptions([supplierOf(declares), buyer]))).toMatchObject(
        {
          code: "DEPLOY_RESOURCE_NAMESPACE_UNDECLARED",
          context: { namespaces: [namespace("supplier")] },
        },
      );
    },
  );

  test.each(kinds)(
    "points the named external namespace at its missing owner ($kind)",
    ({ trigger, sees, namespace, label }) => {
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...sees(["supplier"]),
        executors: { "sync-it": trigger("supplier") },
      });

      expect(errorOf(() => collectEventSubscriptions([buyer]))).toMatchObject({
        code: "EVENT_SUBSCRIPTION_OWNER_NOT_FOUND",
        message: expect.stringContaining(
          `declares external ${label} "${namespace("supplier")}", so add the config that owns it to \`configPath\` / \`--config\``,
        ),
      });
    },
  );

  test.each(kinds)(
    "still points at the missing owner of a declared external namespace ($kind)",
    ({ declares, trigger, sees }) => {
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...sees(["absent"]),
        executors: { "sync-it": trigger() },
      });

      expect(errorOf(() => collectEventSubscriptions([supplierOf(declares), buyer]))).toMatchObject(
        {
          code: "EVENT_SUBSCRIPTION_OWNER_NOT_FOUND",
          message: expect.stringContaining(
            "so add the config that owns it to `configPath` / `--config`",
          ),
        },
      );
    },
  );

  test.each(kinds)(
    "asks to declare the namespace when the declared external one lacks the resource ($kind)",
    ({ declares, trigger, sees, namespace }) => {
      const other = target({ configPath: "other/tailor.config.ts", namespace: "other" });
      const buyer = target({
        configPath: "buyer/tailor.config.ts",
        namespace: "buyer",
        ...sees(["other"]),
        executors: { "sync-it": trigger() },
      });

      expect(
        errorOf(() => collectEventSubscriptions([supplierOf(declares), other, buyer])),
      ).toMatchObject({
        code: "DEPLOY_RESOURCE_NAMESPACE_UNDECLARED",
        context: { namespaces: [namespace("supplier")] },
      });
    },
  );
});

describe("collectEventSubscriptions and a disabled executor", () => {
  test.each([
    {
      kind: "tailordb",
      trigger: { kind: "tailordb", tableName: "Order" },
      owns: { types: ["Order"] },
    },
    {
      kind: "resolverExecuted",
      trigger: { kind: "resolverExecuted", resolverName: "processOrder" },
      owns: { resolvers: ["processOrder"] },
    },
    {
      kind: "idpUser",
      trigger: { kind: "idpUser", idp: "shared-idp" },
      owns: { idps: ["shared-idp"] },
    },
    {
      kind: "workflowExecution",
      trigger: { kind: "workflowExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
    },
    {
      kind: "workflowJobExecution",
      trigger: { kind: "workflowJobExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
    },
    {
      kind: "authAccessToken",
      trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"] },
      owns: { auth: "shared-auth" },
    },
  ])("a disabled executor is resolved but publishes nothing ($kind)", ({ trigger, owns }) => {
    const [subscriber] = [
      target({
        configPath: "buyer/tailor.config.ts",
        ...owns,
        disabledExecutors: { "sync-it": trigger },
      }),
    ];
    const subscriptions = collectEventSubscriptions([subscriber]);

    // The trigger is still deployed, so the subscription is still resolved.
    expect(subscriptions.map((subscription) => subscription.executorName)).toEqual(["sync-it"]);
    expect(subscriptions[0]?.disabled).toBe(true);

    // ...but it contributes nothing to any publishEvents flag.
    const owned = ownedSubscriptions(subscriptions, subscriber);
    expect(subscribedTailorDBTables(owned).entries).toEqual([]);
    expect(subscribedResolvers(owned).entries).toEqual([]);
    expect(subscribedIdps(owned)).toEqual(new Set());
    expect(subscribedAuthServices(owned)).toEqual(new Set());
    const workflows = subscribedWorkflows(owned);
    expect(workflows.execution.workflowNames).toEqual(new Set());
    expect(workflows.jobExecution.workflowNames).toEqual(new Set());
  });

  test("a TailorDB trigger that names its namespace subscribes to the table there", () => {
    const subscriber = target({
      configPath: "buyer/tailor.config.ts",
      types: ["Order"],
      extraTailorDBNamespace: { namespace: "db-archive", types: ["Order"], pinned: ["Order"] },
      executors: { "on-order": { kind: "tailordb", tableName: "Order", namespace: "db" } },
    });
    const subscriptions = collectEventSubscriptions([subscriber]);

    expect(subscriptions).toMatchObject([
      { key: "tailordb:db:type:Order", namespace: "db", pinned: false },
    ]);
    expect(subscribedTailorDBTables(subscriptions).entries).toEqual([
      { namespace: "db", name: "Order" },
    ]);
  });

  test("leaves a TailorDB trigger that names a namespace lacking the table to the executor plan", () => {
    const subscriber = target({
      configPath: "buyer/tailor.config.ts",
      types: ["Order"],
      extraTailorDBNamespace: { namespace: "db-archive", types: ["Customer"] },
      executors: { "on-order": { kind: "tailordb", tableName: "Order", namespace: "db-archive" } },
    });

    expect(collectEventSubscriptions([subscriber])).toMatchObject([
      { executorName: "on-order", owner: subscriber },
    ]);
  });

  test("a resolver trigger that names its namespace subscribes to the resolver there", () => {
    const subscriber = target({
      configPath: "buyer/tailor.config.ts",
      resolvers: ["createLead"],
      extraResolverNamespace: {
        namespace: "crm-api",
        resolvers: ["createLead"],
        pinned: ["createLead"],
      },
      executors: {
        "on-lead": { kind: "resolverExecuted", resolverName: "createLead", namespace: "pipeline" },
      },
    });
    const subscriptions = collectEventSubscriptions([subscriber]);

    expect(subscriptions).toMatchObject([
      { key: "pipeline:pipeline:resolver:createLead", namespace: "pipeline", pinned: false },
    ]);
  });

  test("an enabled executor still subscribes alongside a disabled one", () => {
    const subscriber = target({
      configPath: "buyer/tailor.config.ts",
      types: ["Order", "Invoice"],
      executors: { "on-order": { kind: "tailordb", tableName: "Order" } },
      disabledExecutors: { "on-invoice": { kind: "tailordb", tableName: "Invoice" } },
    });
    const owned = ownedSubscriptions(collectEventSubscriptions([subscriber]), subscriber);

    expect(subscribedTailorDBTables(owned).entries).toEqual([{ namespace: "db", name: "Order" }]);
  });

  test("an enabled authAccessToken executor subscribes to the Auth service", () => {
    const subscriber = target({
      configPath: "buyer/tailor.config.ts",
      auth: "shared-auth",
      executors: {
        "on-token": { kind: "authAccessToken", events: ["auth.access_token.issued"] },
      },
    });
    const owned = ownedSubscriptions(collectEventSubscriptions([subscriber]), subscriber);

    expect(subscribedAuthServices(owned)).toEqual(new Set(["shared-auth"]));
  });

  test.each([
    { kind: "tailordb", trigger: { kind: "tailordb", tableName: "Nonexistent" } },
    { kind: "workflowExecution", trigger: { kind: "workflowExecution", workflowName: "absent" } },
  ])(
    "a disabled executor's trigger still has to name a declared resource ($kind)",
    ({ trigger }) => {
      // The trigger is deployed whether or not the executor runs, so a name that
      // resolves to nothing has to fail here — nothing downstream checks a
      // workflow trigger's name.
      expect(() =>
        collectEventSubscriptions([
          target({
            configPath: "buyer/tailor.config.ts",
            disabledExecutors: { "sync-it": trigger },
          }),
        ]),
      ).toThrow(/which no config in this deploy declares/);
    },
  );

  test.each([
    {
      kind: "tailordb",
      trigger: { kind: "tailordb", tableName: "Order" },
      owns: { types: ["Order"] },
      key: "tailordb:db:type:Order",
    },
    {
      kind: "resolverExecuted",
      trigger: { kind: "resolverExecuted", resolverName: "processOrder" },
      owns: { resolvers: ["processOrder"] },
      key: "pipeline:pipeline:resolver:processOrder",
    },
    {
      kind: "idpUser",
      trigger: { kind: "idpUser", idp: "shared-idp" },
      owns: { idps: ["shared-idp"] },
      key: "idp:shared-idp",
    },
    {
      kind: "workflowExecution",
      trigger: { kind: "workflowExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
      key: "workflow:orders",
    },
    {
      kind: "workflowJobExecution",
      trigger: { kind: "workflowJobExecution", workflowName: "orders" },
      owns: { workflows: ["orders"] },
      key: "workflow:orders:jobs",
    },
    {
      kind: "authAccessToken",
      trigger: { kind: "authAccessToken", events: ["auth.access_token.issued"] },
      owns: { auth: "shared-auth" },
      key: "auth:shared-auth",
    },
  ])(
    "a disabled-only subscriber leaves the resource key unclaimed ($kind)",
    ({ trigger, owns, key }) => {
      // The key is what suppresses the missing-dependent-apps confirmation. A
      // disabled subscriber turns the resource off, so it has to be asked about.
      const disabledOnly = target({
        configPath: "buyer/tailor.config.ts",
        ...owns,
        disabledExecutors: { "sync-it": trigger },
      });
      expect(
        subscribedResourceKeys(collectEventSubscriptions([disabledOnly]), disabledOnly),
      ).toEqual(new Set());

      const enabled = target({
        configPath: "buyer/tailor.config.ts",
        ...owns,
        executors: { "sync-it": trigger },
      });
      expect(subscribedResourceKeys(collectEventSubscriptions([enabled]), enabled)).toEqual(
        new Set([key]),
      );
    },
  );
});
