import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, describe, expect, test, vi } from "vitest";
import { errorToJson } from "#/cli/errors/error-json";
import { collectWarnings } from "#/cli/errors/warnings";
import { createMockMigrationDiff } from "#/cli/tailordb/migrate/test-helpers/migration-diff";
import { mockOperatorClient, withOperatorClientMocks } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { applyRemainingResources, type PlannedDeployment } from "./apply-phases";
import { deployCall, withDeploySignal } from "./signal";
import { applyTailorDB, planTailorDB } from "./tailordb";
import { applyTailorDBReplication } from "./tailordb-replication";
import type { LoadedConfig } from "#/cli/config/config-loader";
import type { OperatorClient } from "#/cli/platform/client";
import type { Application } from "#/cli/services/application";
import type { MigrationCheckpointRepair } from "#/cli/tailordb/migrate/types";
import type { ApplyTailorDBOptions } from "./tailordb/apply";

vi.mock("./tailordb", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  applyTailorDB: vi.fn(),
}));
vi.mock("./tailordb-replication", () => ({ applyTailorDBReplication: vi.fn() }));

silenceLogger();

afterEach(() => {
  vi.mocked(applyTailorDB).mockReset();
  vi.mocked(applyTailorDBReplication).mockReset();
});

const sha256 = (content: string) => createHash("sha256").update(content, "utf-8").digest("hex");

type Upload = { name: string; content: string; contentHash: string; description: string };

// A workspace whose functions run `v1 <name>`, or what a deploy uploaded since.
function createWorkspace() {
  const uploads: Upload[] = [];
  const running = new Map<string, string>();
  const state = {
    labels: { "sdk-migration": "m0000" } as Record<string, string> | undefined,
    onUpload: undefined as ((upload: Upload) => Promise<void> | void) | undefined,
    onDownload: undefined as ((name: string) => void) | undefined,
    recordedHash: undefined as string | undefined,
    chunks: true,
    /** Namespace whose checkpoint another deploy moved. */
    changedNamespace: undefined as string | undefined,
  };
  const client = mockOperatorClient({
    async *downloadFunctionRegistryScript({ name = "", workspaceId }) {
      if (workspaceId !== "ws") throw new ConnectError("no workspace", Code.NotFound);
      state.onDownload?.(name);
      const content = running.get(name) ?? `v1 ${name}`;
      yield {
        payload: {
          case: "metadata",
          value: {
            function: {
              name,
              description: `old ${name}`,
              contentHash: state.recordedHash ?? sha256(content),
            },
          },
        },
      };
      if (!state.chunks) return;
      yield { payload: { case: "chunk", value: new TextEncoder().encode(content) } };
    },
    async updateFunctionRegistry(messages) {
      const upload: Upload = { name: "", content: "", contentHash: "", description: "" };
      for await (const { payload } of messages) {
        if (payload?.case === "info") {
          upload.name = payload.value.name ?? "";
          upload.contentHash = payload.value.contentHash ?? "";
          upload.description = payload.value.description ?? "";
        } else if (payload?.case === "chunk") {
          upload.content += new TextDecoder().decode(payload.value);
        }
      }
      await state.onUpload?.(upload);
      await new Promise((resolve) => setImmediate(resolve));
      uploads.push(upload);
      running.set(upload.name, upload.content);
      return {};
    },
    getMetadata: async ({ trn = "" }) => {
      if (!state.labels || !/:tailordb:\w+-db$/.test(trn))
        throw new ConnectError("no metadata", Code.PermissionDenied);
      if (state.changedNamespace && trn.endsWith(`:${state.changedNamespace}`))
        return { metadata: { labels: { "sdk-migration": "m0007" } } };
      return { metadata: { labels: state.labels } };
    },
    setMetadata: {},
  });
  const runs = () => Object.fromEntries([...running].toSorted(([a], [b]) => a.localeCompare(b)));
  return { client, uploads, runs, state };
}

type DeploymentOptions = {
  functions?: string[];
  pending?: number[];
  /** Namespace whose migration 1 runs before the config's own. */
  alsoPendingFirst?: string;
  external?: string[];
  /** Namespaces of the config without migrations, whose tables the deploy changes. */
  plain?: string[];
  plainChange?: "create" | "update" | "rewrite";
  context?: Partial<PlannedDeployment["tailorDB"]["context"]>;
};

function deployment(name: string, options: DeploymentOptions = {}): PlannedDeployment {
  const {
    functions = [`resolver--${name}--a`],
    pending = [1],
    alsoPendingFirst,
    external = [],
    plain = [],
    plainChange = "update",
    context = {},
  } = options;
  const namespace = `${name}-db`;
  const plainEntries = plain.map((namespaceName) => ({
    request: { namespaceName },
    ...(plainChange === "rewrite" ? { forcedBySdkVersion: true } : {}),
  }));
  return {
    source: {
      kind: "config",
      config: { name, path: `/${name}/tailor.config.ts` },
      application: { name },
    },
    application: { name, externalTailorDBNamespaces: external },
    kept: [],
    functionRegistry: {
      changeSet: {
        creates: [],
        updates: functions.map((fn) => ({
          name: fn,
          workspaceId: "ws",
          entry: {
            name: fn,
            scriptContent: `v2 ${fn}`,
            contentHash: sha256(`v2 ${fn}`),
            description: `new ${fn}`,
          },
          metaRequest: { trn: `trn:${fn}`, labels: {} },
        })),
        unchanged: [],
      },
    },
    tailorDB: {
      changeSet: {
        type: {
          creates: plainChange === "create" ? plainEntries : [],
          updates: plainChange === "create" ? [] : plainEntries,
        },
      },
      context: {
        workspaceId: "ws",
        tailorDBInputs: [
          { namespace },
          ...(alsoPendingFirst ? [{ namespace: alsoPendingFirst }] : []),
          ...plain.map((plainNamespace) => ({ namespace: plainNamespace })),
        ],
        pendingMigrations: [
          ...(alsoPendingFirst ? [{ namespace: alsoPendingFirst, number: 1 }] : []),
          ...pending.map((number) => ({ namespace, number })),
        ],
        checkpointRepairs: [],
        checkpoints: new Map(
          [namespace, ...(alsoPendingFirst ? [alsoPendingFirst] : [])].map((name) => [
            name,
            { number: 0, historyId: null },
          ]),
        ),
        inProgressMigrations: {},
        ...context,
      },
    },
  } as unknown as PlannedDeployment;
}

async function planPendingMigration(
  client: OperatorClient,
  migrationsDir: string,
  script: string | undefined,
): Promise<PlannedDeployment["tailorDB"]> {
  const namespace = "app-db";
  const writeMigrationFile = (migration: string, file: string, content: string) => {
    fs.mkdirSync(path.join(migrationsDir, migration), { recursive: true });
    fs.writeFileSync(path.join(migrationsDir, migration, file), content);
  };
  const createdAt = "2026-01-01T00:00:00.000Z";
  writeMigrationFile(
    "0000",
    "schema.json",
    JSON.stringify({ version: 1, namespace, createdAt, types: {} }),
  );
  writeMigrationFile(
    "0001",
    "diff.json",
    JSON.stringify(createMockMigrationDiff({ namespace, createdAt })),
  );
  if (script !== undefined) {
    writeMigrationFile("0001", "migrate.ts", script);
    writeMigrationFile(".", "tsconfig.json", "{}");
  }
  return await planTailorDB({
    client: withOperatorClientMocks(client, {
      listTailorDBServices: { tailordbServices: [], nextPageToken: "" },
      listTailorDBTypes: { tailordbTypes: [], nextPageToken: "" },
      listTailorDBGQLPermissions: { permissions: [], nextPageToken: "" },
      getWorkflowByName: { workflow: { id: "wf-1" } },
      listWorkflowExecutions: { executions: [], nextPageToken: "" },
    }),
    workspaceId: "ws",
    application: {
      name: "app",
      env: {},
      tailorDBServices: [
        { namespace, config: {}, types: {}, typeSourceInfo: {}, loadTypes: async () => ({}) },
      ],
      authServices: [{ config: { name: "auth", machineUsers: { migrator: {} } } }],
    } as unknown as Application,
    applications: [],
    owner: { kind: "application", name: "app", id: undefined },
    forRemoval: false,
    config: {
      path: path.join(migrationsDir, "tailor.config.ts"),
      name: "app",
      db: { [namespace]: { migration: { directory: "." } } },
    } as unknown as LoadedConfig,
    noSchemaCheck: true,
  });
}

type TailorDBRun = (functions: ApplyTailorDBOptions["previousFunctions"]) => Promise<void>;

function mockTailorDBSteps(...runs: TailorDBRun[]) {
  for (const run of runs) {
    vi.mocked(applyTailorDB).mockImplementationOnce(async (_client, _result, _phase, options) => {
      await run(options?.previousFunctions);
      return undefined;
    });
  }
}

function checkpointReset(namespace: string, from: number): MigrationCheckpointRepair {
  return { namespace, from, fromHistoryId: "hold", to: 0, toHistoryId: "hnew" };
}

const migrationError = new Error("migration failed");

const failsIn =
  (namespace: string): TailorDBRun =>
  async (functions) => {
    await functions?.restore({ namespace });
    throw migrationError;
  };
const rollsBack = failsIn("app-db");

async function failedDeploy(
  client: ReturnType<typeof createWorkspace>["client"],
  deployments: PlannedDeployment[],
) {
  const { value: error, warnings } = await collectWarnings(() =>
    applyRemainingResources(client, deployments).then(
      () => undefined,
      (rejection: unknown) => rejection,
    ),
  );
  return {
    error,
    kept: warnings.flatMap((warning) => (warning.type === "functionsKeepNewCode" ? [warning] : [])),
  };
}

describe("functions of a deploy whose TailorDB migrations fail", () => {
  test("puts the previous code back with its own hash and description when a migration rolls back", async () => {
    const { client, uploads } = createWorkspace();
    const name = "resolver--app--a";
    let uploadsAtRollback: string[] = [];
    mockTailorDBSteps(async (functions) => {
      await functions?.restore({ namespace: "app-db" });
      uploadsAtRollback = uploads.map(({ content }) => content);
      throw migrationError;
    });

    const { error, kept } = await failedDeploy(client, [deployment("app")]);

    expect(error).toBe(migrationError);
    expect(uploadsAtRollback).toEqual([`v2 ${name}`, `v1 ${name}`]);
    expect(uploads.at(-1)).toEqual({
      name,
      content: `v1 ${name}`,
      contentHash: sha256(`v1 ${name}`),
      description: `old ${name}`,
    });
    expect(uploads).toHaveLength(2);
    expect(kept).toEqual([]);
  });

  test.each([
    {
      failure: "the read fails",
      arrange: { code: Code.PermissionDenied },
      cause: expect.objectContaining({ code: Code.PermissionDenied }),
    },
    { failure: "the content does not match its hash", arrange: { recordedHash: "other" } },
    { failure: "no content arrives", arrange: { chunks: false } },
  ])("registers no function when $failure", async ({ arrange, cause }) => {
    const { client, uploads, state } = createWorkspace();
    if ("code" in arrange) {
      state.onDownload = (name) => {
        if (name.endsWith("b")) throw new ConnectError("denied", arrange.code);
      };
    } else {
      Object.assign(state, arrange);
    }

    const { error } = await failedDeploy(client, [
      deployment("one"),
      deployment("two", { functions: ["resolver--two--b"], pending: [] }),
    ]);

    expect(errorToJson(error).error).toMatchObject({
      code: "DEPLOY_FUNCTION_CODE_UNREADABLE",
      message: expect.stringContaining("resolver--"),
      details: expect.stringContaining("before it changed any function or table"),
      suggestion:
        "Run the deployment again. If it keeps failing, check that your account may read the function's code.",
      context: { function: expect.stringMatching(/^resolver--(one--a|two--b)$/) },
    });
    expect((error as Error).cause).toEqual(cause);
    expect(client.downloadFunctionRegistryScript).toHaveBeenCalledTimes(2);
    expect(uploads).toEqual([]);
    expect(applyTailorDB).not.toHaveBeenCalled();
  });

  test("reads the code again after a connection that never opened", async () => {
    const transient = new ConnectError(
      "reset",
      Code.Unknown,
      undefined,
      undefined,
      Object.assign(
        new Error(
          "Client network socket disconnected before secure TLS connection was established",
        ),
        { code: "ECONNRESET" },
      ),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    const { client, uploads, state } = createWorkspace();
    let attempts = 0;
    state.onDownload = () => {
      attempts += 1;
      if (attempts < 3) throw transient;
    };
    mockTailorDBSteps(rollsBack);

    const { error } = await failedDeploy(client, [deployment("app")]).finally(() =>
      vi.useRealTimers(),
    );

    expect(error).toBe(migrationError);
    expect(uploads.at(-1)?.content).toBe("v1 resolver--app--a");
  });

  test("gives up on a read after three attempts with a wait before each retry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 200 });
    const { client, uploads, state } = createWorkspace();
    const attemptedAt: number[] = [];
    state.onDownload = () => {
      attemptedAt.push(Date.now());
      throw new ConnectError("busy", Code.Unavailable);
    };

    const { error } = await failedDeploy(client, [deployment("app")]).finally(() =>
      vi.useRealTimers(),
    );

    expect(errorToJson(error).error.code).toBe("DEPLOY_FUNCTION_CODE_UNREADABLE");
    expect(attemptedAt).toHaveLength(3);
    expect(attemptedAt[1]! - attemptedAt[0]!).toBeGreaterThanOrEqual(400);
    expect(attemptedAt[2]! - attemptedAt[1]!).toBeGreaterThanOrEqual(800);
    expect(uploads).toEqual([]);
  });

  test.each([
    { read: "is cut off", rejects: true },
    { read: "completes", rejects: false },
  ])(
    "rejects with the signal's reason and registers nothing when it aborts during a read that $read",
    async ({ rejects }) => {
      const { client, uploads, state } = createWorkspace();
      const controller = new AbortController();
      const reason = new Error("stopped");
      state.onDownload = () => {
        controller.abort(reason);
        if (rejects) throw new ConnectError("stopped", Code.Canceled);
      };

      const { error, kept } = await withDeploySignal(controller.signal, async () => {
        const bound = deployCall()?.bind(client) ?? client;
        return await failedDeploy(bound, [deployment("app")]);
      });

      expect(error).toBe(reason);
      expect(uploads).toEqual([]);
      expect(kept).toEqual([]);
    },
  );

  test("waits for every upload before it restores after the registration fails", async () => {
    const { client, uploads, runs, state } = createWorkspace();
    const functions = ["resolver--app--a", "resolver--app--b", "resolver--app--c"];
    const failure = new Error("upload rejected");
    state.onUpload = async ({ name, content }) => {
      if (!content.startsWith("v2")) return;
      if (name.endsWith("a")) throw failure;
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    const { error, kept } = await failedDeploy(client, [
      deployment("app", { functions }),
      deployment("later"),
    ]);

    expect(error).toBe(failure);
    expect(uploads.slice(0, 2).map(({ content }) => content.slice(0, 2))).toEqual(["v2", "v2"]);
    expect(Object.values(runs())).toEqual(functions.map((name) => `v1 ${name}`));
    expect(kept).toEqual([]);
  });

  test("reads no code and does not wait for the other uploads after one fails when no migration is pending", async () => {
    const { client, state } = createWorkspace();
    const functions = ["resolver--app--a", "resolver--app--b"];
    const failure = new ConnectError("upload rejected", Code.InvalidArgument);
    state.onUpload = ({ name }) => {
      if (name.endsWith("a")) throw failure;
      return new Promise<never>(() => {});
    };

    const { error } = await failedDeploy(client, [deployment("app", { functions, pending: [] })]);

    expect(error).toBe(failure);
    expect(client.downloadFunctionRegistryScript).not.toHaveBeenCalled();
  });

  test("restores after the replication's prepare step fails", async () => {
    const { client, runs } = createWorkspace();
    const failure = new Error("replication failed");
    vi.mocked(applyTailorDBReplication).mockRejectedValueOnce(failure);

    const { error } = await failedDeploy(client, [deployment("app")]);

    expect(error).toBe(failure);
    expect(runs()).toEqual({ "resolver--app--a": "v1 resolver--app--a" });
  });

  test("keeps the new code of a config that finished and restores the failed and the unreached ones", async () => {
    const { client, runs } = createWorkspace();
    mockTailorDBSteps(
      async () => {},
      async (functions) => {
        functions?.migrated({ namespace: "done-db", number: 1 });
      },
      failsIn("failed-db"),
    );

    const { kept } = await failedDeploy(client, [
      deployment("plain", { pending: [] }),
      deployment("done"),
      deployment("failed"),
      deployment("unreached"),
    ]);

    expect(runs()).toEqual({
      "resolver--plain--a": "v2 resolver--plain--a",
      "resolver--done--a": "v2 resolver--done--a",
      "resolver--failed--a": "v1 resolver--failed--a",
      "resolver--unreached--a": "v1 resolver--unreached--a",
    });
    expect(kept).toEqual([]);
  });

  test("keeps the new code without a warning once the last pending migration changed the tables", async () => {
    const { client, runs } = createWorkspace();
    mockTailorDBSteps(async (functions) => {
      functions?.migrated({ namespace: "app-db", number: 1 });
      throw migrationError;
    });

    const { kept } = await failedDeploy(client, [deployment("app")]);

    expect(runs()).toEqual({ "resolver--app--a": "v2 resolver--app--a" });
    expect(kept).toEqual([]);
  });

  test.each<{
    change: string;
    deployments: PlannedDeployment[];
    steps: TailorDBRun[];
  }>([
    {
      change: "an earlier migration of the config is applied",
      deployments: [deployment("app", { pending: [1, 2] })],
      steps: [
        async (functions) => {
          functions?.migrated({ namespace: "app-db", number: 1 });
          await rollsBack(functions);
        },
      ],
    },
    {
      change: "a config without pending migrations fails after it changed a table",
      deployments: [deployment("app", { pending: [] }), deployment("other", { functions: [] })],
      steps: [
        async (functions) => {
          functions?.tablesChanged("app-db");
          throw migrationError;
        },
      ],
    },
    {
      change: "a table outside the pending migrations is changed",
      deployments: [deployment("app", { plain: ["plain-db"] })],
      steps: [
        async (functions) => {
          functions?.tablesChanged("plain-db");
          await rollsBack(functions);
        },
      ],
    },
    {
      change: "a config that finished migrated a namespace this one uses",
      deployments: [deployment("owner"), deployment("app", { external: ["owner-db"] })],
      steps: [
        async (functions) => functions?.migrated({ namespace: "owner-db", number: 1 }),
        rollsBack,
      ],
    },
    {
      change: "a config that finished changed a table of an unmigrated namespace this one uses",
      deployments: [
        deployment("owner", { pending: [], plain: ["plain-db"] }),
        deployment("app", { external: ["plain-db"] }),
      ],
      steps: [async (functions) => functions?.tablesChanged("plain-db"), rollsBack],
    },
    {
      change: "it finished with table changes and a later config rolls back a namespace it uses",
      deployments: [
        deployment("app", { pending: [], external: ["owner-db"] }),
        deployment("owner", { functions: [] }),
      ],
      steps: [async (functions) => functions?.tablesChanged("app-db"), failsIn("owner-db")],
    },
  ])("keeps the new code and warns when $change", async ({ deployments, steps }) => {
    const { client, runs } = createWorkspace();
    mockTailorDBSteps(...steps);

    const { error, kept } = await failedDeploy(client, deployments);

    expect(error).toBe(migrationError);
    expect(runs()["resolver--app--a"]).toBe("v2 resolver--app--a");
    expect(kept).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("resolver--app--a"),
        context: {
          reason: "tablesChanged",
          application: "app",
          configPath: "/app/tailor.config.ts",
          functions: ["resolver--app--a"],
        },
      }),
    ]);
  });

  describe("a config that finished before the one that migrates a namespace it uses", () => {
    const finishedAppAndOwner = () => [
      deployment("app", { pending: [], external: ["owner-db"] }),
      deployment("owner", { pending: [1, 2] }),
    ];

    test("runs its previous code before the tables roll back", async () => {
      const { client, runs } = createWorkspace();
      let beforeRollback: Record<string, string> = {};
      mockTailorDBSteps(
        async () => {},
        async (functions) => {
          await functions?.restore({ namespace: "owner-db" });
          beforeRollback = runs();
          throw migrationError;
        },
      );

      const { kept } = await failedDeploy(client, finishedAppAndOwner());

      expect(beforeRollback).toEqual({
        "resolver--app--a": "v1 resolver--app--a",
        "resolver--owner--a": "v1 resolver--owner--a",
      });
      expect(kept).toEqual([]);
    });

    test("keeps the new code without a warning once the last migration changed the tables", async () => {
      const { client, runs } = createWorkspace();
      mockTailorDBSteps(
        async () => {},
        async (functions) => {
          functions?.migrated({ namespace: "owner-db", number: 1 });
          functions?.migrated({ namespace: "owner-db", number: 2 });
          throw migrationError;
        },
      );

      const { kept } = await failedDeploy(client, finishedAppAndOwner());

      expect(runs()).toEqual({
        "resolver--app--a": "v2 resolver--app--a",
        "resolver--owner--a": "v2 resolver--owner--a",
      });
      expect(kept).toEqual([]);
    });

    test.each<{ reason: string; fail: TailorDBRun; labels?: Record<string, string> }>([
      {
        reason: "earlierDeploy",
        fail: async (functions) => functions?.keep({ namespace: "owner-db" }, "earlierDeploy"),
      },
      {
        reason: "tablesChanged",
        fail: async (functions) => functions?.migrated({ namespace: "owner-db", number: 1 }),
        labels: { "sdk-migration": "m0001" },
      },
      {
        reason: "checkpointChanged",
        fail: async () => {},
        labels: { "sdk-migration": "m0001" },
      },
    ])("keeps the new code and warns for the reason $reason of that config", async (row) => {
      const { client, runs, state } = createWorkspace();
      mockTailorDBSteps(
        async () => {},
        async (functions) => {
          if (row.labels) state.labels = row.labels;
          await row.fail(functions);
          throw migrationError;
        },
      );

      const { kept } = await failedDeploy(client, finishedAppAndOwner());

      expect(runs()["resolver--app--a"]).toBe("v2 resolver--app--a");
      const suggestion = "Fix the failure and deploy again.";
      expect(
        kept.map((warning) => [
          warning.context.application,
          warning.context.reason,
          warning.suggestion,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ["app", row.reason, suggestion],
          ["owner", row.reason, suggestion],
        ]),
      );
      expect(kept).toHaveLength(2);
    });
  });

  describe("a config that uses one of two namespaces another config migrates", () => {
    const owner = () => deployment("owner", { alsoPendingFirst: "first-db" });
    const app = (options: DeploymentOptions = {}) =>
      deployment("app", { pending: [], external: ["owner-db"], ...options });

    test.each<{ failure: string; run: TailorDBRun; labels?: Record<string, string> }>([
      {
        failure: "stays in progress",
        run: async (functions) => functions?.migrated({ namespace: "first-db", number: 1 }),
      },
      {
        failure: "is refused because another deploy changed its checkpoint",
        run: async (functions) => functions?.keep({ namespace: "first-db" }, "checkpointChanged"),
      },
      {
        failure: "never starts because another deploy changed its checkpoint",
        run: async () => {},
      },
    ])(
      "runs its previous code when a migration of the other namespace $failure",
      async ({ run }) => {
        const { client, runs, state } = createWorkspace();
        state.changedNamespace = "first-db";
        mockTailorDBSteps(async (functions) => {
          await run(functions);
          throw migrationError;
        });

        const { kept } = await failedDeploy(client, [owner(), app()]);

        expect(runs()["resolver--app--a"]).toBe("v1 resolver--app--a");
        expect(kept.map(({ context }) => context.application)).toEqual(["owner"]);
      },
    );

    test("keeps the new code when the migrated namespace is the one it uses", async () => {
      const { client, runs } = createWorkspace();
      mockTailorDBSteps(
        async () => {},
        async (functions) => {
          functions?.migrated({ namespace: "first-db", number: 1 });
          await functions?.restore({ namespace: "owner-db" });
          throw migrationError;
        },
      );

      const { kept } = await failedDeploy(client, [app({ external: ["first-db"] }), owner()]);

      expect(runs()["resolver--app--a"]).toBe("v2 resolver--app--a");
      expect(kept.map(({ context }) => context.application)).toEqual(["owner"]);
    });
  });

  test("keeps the new code of a config with its own pending migrations when a namespace it uses may be migrated by another deploy", async () => {
    const { client, runs } = createWorkspace();
    mockTailorDBSteps(async (functions) => {
      functions?.keep({ namespace: "owner-db" }, "checkpointChanged");
      throw migrationError;
    });

    const { kept } = await failedDeploy(client, [
      deployment("owner"),
      deployment("app", { external: ["owner-db"] }),
    ]);

    expect(runs()["resolver--app--a"]).toBe("v2 resolver--app--a");
    expect(kept.map(({ context }) => [context.application, context.reason])).toEqual([
      ["owner", "checkpointChanged"],
      ["app", "checkpointChanged"],
    ]);
  });

  test("checks a config's own migrations before it restores one that uses a rolled back namespace", async () => {
    const { client, runs, state } = createWorkspace();
    mockTailorDBSteps(async (functions) => {
      state.changedNamespace = "app-db";
      await failsIn("owner-db")(functions);
    });

    const { kept } = await failedDeploy(client, [
      deployment("owner"),
      deployment("app", { alsoPendingFirst: "other-db", external: ["owner-db"] }),
    ]);

    expect(runs()).toEqual({
      "resolver--app--a": "v2 resolver--app--a",
      "resolver--owner--a": "v1 resolver--owner--a",
    });
    expect(kept.map(({ context }) => context.reason)).toEqual(["checkpointChanged"]);
  });

  test.each<{
    progress: string;
    plainChange?: "create" | "rewrite";
    changes?: boolean;
    finishes?: boolean;
    code: "v1" | "v2";
  }>([
    { progress: "before it updates its tables", code: "v1" },
    { progress: "before it creates its tables", plainChange: "create", code: "v1" },
    { progress: "after it updated its tables", changes: true, code: "v2" },
    {
      progress: "before it rewrites its tables for a new SDK version",
      plainChange: "rewrite",
      code: "v2",
    },
    { progress: "after it created its tables", plainChange: "create", finishes: true, code: "v2" },
  ])(
    "leaves $code on a finished config when the owner of a namespace without migrations stops $progress",
    async ({ changes, finishes, code, ...change }) => {
      const { client, runs } = createWorkspace();
      mockTailorDBSteps(
        async () => {},
        async (functions) => {
          if (changes) functions?.tablesChanged("plain-db");
          if (!finishes) throw migrationError;
        },
        failsIn("failed-db"),
      );

      const { kept } = await failedDeploy(client, [
        deployment("app", { pending: [], external: ["plain-db"] }),
        deployment("owner", {
          functions: [],
          pending: finishes ? [] : [1],
          plain: ["plain-db"],
          ...change,
        }),
        deployment("failed", { functions: [] }),
      ]);

      expect(runs()).toEqual({ "resolver--app--a": `${code} resolver--app--a` });
      expect(kept).toEqual([]);
    },
  );

  const resetFrom2 = {
    checkpoints: new Map([["app-db", { number: 0, historyId: "hnew" }]]),
    checkpointRepairs: [checkpointReset("app-db", 2)],
  };
  const appliedMigration2 = {
    checkpoints: new Map([["app-db", { number: 2, historyId: null }]]),
  };

  test.each<{
    state: string;
    labels: Record<string, string>;
    context: DeploymentOptions["context"];
  }>([
    {
      state: "the checkpoint it had yet to reset",
      labels: { "sdk-migration": "m0002", "sdk-migration-history": "hold" },
      context: resetFrom2,
    },
    {
      state: "the checkpoint it reset",
      labels: { "sdk-migration": "m0000", "sdk-migration-history": "hnew" },
      context: resetFrom2,
    },
    {
      state: "a leftover record of its last applied migration",
      labels: { "sdk-migration": "m0002", "sdk-migration-in-progress": "m0002" },
      context: appliedMigration2,
    },
    {
      state: "a leftover record of an earlier applied migration",
      labels: { "sdk-migration": "m0002", "sdk-migration-in-progress": "m0001" },
      context: appliedMigration2,
    },
  ])(
    "restores a config that ran no migration when the namespace still has $state",
    async ({ labels, context }) => {
      const { client, runs, state } = createWorkspace();
      state.labels = labels;
      mockTailorDBSteps(async () => {
        throw migrationError;
      });

      const { kept } = await failedDeploy(client, [deployment("app", { pending: [3], context })]);

      expect(runs()).toEqual({ "resolver--app--a": "v1 resolver--app--a" });
      expect(kept).toEqual([]);
    },
  );

  test.each<{ state: string; labels: Record<string, string>; script?: string }>([
    { state: "a pending migration", labels: { "sdk-migration": "m0000" } },
    {
      state: "a migration in progress to resume",
      labels: { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0001" },
      script: "export const steps = { fill: { run: async () => {} } };\n",
    },
  ])(
    "restores a config planned with $state when the deploy fails before it runs",
    async ({ labels, script }) => {
      using tmp = tempDir("previous-functions-");
      const { client, runs, state } = createWorkspace();
      state.labels = labels;
      const tailorDB = await planPendingMigration(client, tmp.dir, script);
      mockTailorDBSteps(async () => {
        throw migrationError;
      });

      const { error, kept } = await failedDeploy(client, [{ ...deployment("app"), tailorDB }]);

      expect(error).toBe(migrationError);
      expect(runs()).toEqual({ "resolver--app--a": "v1 resolver--app--a" });
      expect(kept).toEqual([]);
    },
  );

  test.each<{
    change: string;
    labels: Record<string, string>;
    context?: DeploymentOptions["context"];
  }>([
    {
      change: "its checkpoint moved",
      labels: { "sdk-migration": "m0001", "sdk-migration-history": "hold" },
    },
    {
      change: "another deploy started a migration",
      labels: { "sdk-migration": "m0000", "sdk-migration-in-progress": "m0001" },
    },
    {
      change: "the record of a migration in progress is unreadable",
      labels: { "sdk-migration": "m0000", "sdk-migration-in-progress": "unreadable" },
    },
    {
      change: "another deploy settled the migration it planned to resume",
      labels: { "sdk-migration": "m0000" },
      context: { inProgressMigrations: { "app-db": { number: 1 } } } as never,
    },
    {
      change: "another deploy started the namespace's first migration",
      labels: { "sdk-migration-in-progress": "m0001" },
      context: { checkpoints: new Map([["app-db", { number: null, historyId: null }]]) },
    },
  ])(
    "keeps the new code of a config that ran no migration when $change",
    async ({ labels, context }) => {
      const { client, runs, state } = createWorkspace();
      mockTailorDBSteps(async () => {
        state.labels = labels;
        throw migrationError;
      });

      const { error, kept } = await failedDeploy(client, [
        deployment("app", {
          context: { checkpointRepairs: [checkpointReset("other-db", 1)], ...context },
        }),
      ]);

      expect(error).toBe(migrationError);
      expect(runs()).toEqual({ "resolver--app--a": "v2 resolver--app--a" });
      expect(kept).toEqual([
        expect.objectContaining({
          context: expect.objectContaining({ reason: "checkpointChanged" }),
        }),
      ]);
    },
  );

  test.each<{ moment: string; run: TailorDBRun }>([
    { moment: "after the deploy fails", run: async () => {} },
    {
      moment: "before its migration starts",
      run: async (functions) =>
        functions?.keep(
          { namespace: "app-db" },
          "checkpointUnreadable",
          new ConnectError("no metadata", Code.PermissionDenied),
        ),
    },
  ])(
    "keeps the new code and says why when its checkpoint cannot be read $moment",
    async ({ run }) => {
      const { client, runs, state } = createWorkspace();
      mockTailorDBSteps(async (functions) => {
        state.labels = undefined;
        await run(functions);
        throw migrationError;
      });

      const { error, kept } = await failedDeploy(client, [deployment("app")]);

      expect(error).toBe(migrationError);
      expect(runs()).toEqual({ "resolver--app--a": "v2 resolver--app--a" });
      expect(kept).toEqual([
        expect.objectContaining({
          message: expect.stringContaining("no metadata"),
          suggestion: expect.not.stringContaining("from before the migration was added"),
          context: expect.objectContaining({
            reason: "checkpointUnreadable",
            error: expect.objectContaining({ code: "RPC_PERMISSION_DENIED" }),
          }),
        }),
      ]);
    },
  );

  test("names each function it could not restore and keeps the migration's error", async () => {
    const { client, runs, state } = createWorkspace();
    const functions = ["resolver--app--a", "resolver--app--b", "resolver--app--c"];
    state.onUpload = ({ name, content }) => {
      if (!name.endsWith("b") && content.startsWith("v1")) {
        throw new ConnectError("restore rejected", Code.Internal);
      }
    };
    mockTailorDBSteps(rollsBack);

    const { error, kept } = await failedDeploy(client, [deployment("app", { functions })]);

    expect(error).toBe(migrationError);
    expect(runs()).toEqual({
      "resolver--app--a": "v2 resolver--app--a",
      "resolver--app--b": "v1 resolver--app--b",
      "resolver--app--c": "v2 resolver--app--c",
    });
    expect(kept).toEqual([
      expect.objectContaining({
        message:
          "Could not put back the code the functions had before this deploy. These functions run this deploy's code although not every migration or table change is applied, so they can fail: resolver--app--a, resolver--app--c. [internal] restore rejected",
        suggestion: expect.stringContaining("from before the migration was added"),
        context: expect.objectContaining({
          reason: "uploadFailed",
          functions: ["resolver--app--a", "resolver--app--c"],
          errors: {
            "resolver--app--a": expect.objectContaining({
              message: expect.stringContaining("restore rejected"),
            }),
            "resolver--app--c": expect.objectContaining({ code: "RPC_INTERNAL" }),
          },
        }),
      }),
    ]);
  });

  test.each([
    { failure: "is invalid", code: Code.InvalidArgument, named: ["resolver--app--b"] },
    { failure: "finds no function", code: Code.NotFound, named: ["resolver--app--b"] },
    {
      failure: "fails with an unknown outcome",
      code: Code.Internal,
      named: ["resolver--app--a", "resolver--app--b"],
    },
  ])(
    "names $named when the update of resolver--app--a $failure and no earlier code can be put back",
    async ({ code, named }) => {
      const { client, runs, state } = createWorkspace();
      const functions = ["resolver--app--a", "resolver--app--b"];
      const rejection = new ConnectError("rejected", code);
      const rejected: string[] = [];
      state.onUpload = ({ name, content }) => {
        if (name.endsWith("b") && content.startsWith("v2")) return;
        rejected.push(content);
        throw rejection;
      };

      const { error, kept } = await failedDeploy(client, [deployment("app", { functions })]);

      expect(error).toBe(rejection);
      expect(runs()).toEqual({ "resolver--app--b": "v2 resolver--app--b" });
      expect(rejected).toEqual(["v2 resolver--app--a", ...named.map((name) => `v1 ${name}`)]);
      expect(kept.map(({ context }) => [context.reason, context.functions])).toEqual([
        ["uploadFailed", named],
      ]);
    },
  );

  test.each<{ stop: string; run: TailorDBRun }>([
    { stop: "no migration rolled back", run: async () => {} },
    {
      stop: "the signal rejected the uploads of a rollback",
      run: async (functions) => await functions?.restore({ namespace: "app-db" }),
    },
  ])("keeps the new code and warns when the signal aborted and $stop", async ({ run }) => {
    const { client, runs, state } = createWorkspace();
    const controller = new AbortController();
    const reason = new Error("stopped");
    state.onUpload = ({ name }) => {
      if (name.endsWith("b")) controller.signal.throwIfAborted();
      if (controller.signal.aborted) throw new ConnectError("rejected", Code.Internal);
    };
    mockTailorDBSteps(async (functions) => {
      controller.abort(reason);
      state.labels = undefined;
      await run(functions);
      throw reason;
    });

    const { error, kept } = await withDeploySignal(controller.signal, () =>
      failedDeploy(deployCall()?.bind(client) ?? client, [
        deployment("app", { functions: ["resolver--app--a", "resolver--app--b"] }),
      ]),
    );

    expect(error).toBe(reason);
    expect(runs()).toEqual({
      "resolver--app--a": "v2 resolver--app--a",
      "resolver--app--b": "v2 resolver--app--b",
    });
    expect(kept).toEqual([
      expect.objectContaining({
        suggestion: expect.stringContaining("from before the migration was added"),
        context: expect.objectContaining({ reason: "deployStopped" }),
      }),
    ]);
  });
});
