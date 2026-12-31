/**
 * A deploy stopped after any of its writes must be finished by deploying again, to the same
 * tables, GraphQL permissions, and labels as a deploy that was not stopped. `checkRecovery` stops
 * the deploy after each write in turn, and stops the deploys that follow it too.
 */

import * as fs from "node:fs";
import {
  create,
  fromJson,
  type JsonValue,
  type MessageInitShape,
  toJson,
} from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import {
  TailorDBGQLPermissionSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { checkRecovery } from "@toiroakr/chisel/verification";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import {
  reconstructSnapshotFromMigrations,
  type TailorDBSnapshotType,
} from "#/cli/tailordb/migrate/snapshot";
import { compareSnapshots } from "#/cli/tailordb/migrate/snapshot-comparison";
import { normalizeSchemaSnapshot } from "#/cli/tailordb/migrate/snapshot-normalization";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { assertDefined } from "#/utils/assert";
import { snapshotTable } from "./test-helpers/migration-apply";
import { applyTailorDB, type MaintenanceModeRelease, planTailorDB } from "./index";
import type { OperatorClient } from "#/cli/platform/client";

const NAMESPACE = "test-ns";
const WORKSPACE_ID = "test-workspace";

type Tables = Record<string, TailorDBSnapshotType>;
type Fields = Parameters<typeof snapshotTable>[1];

const text = { type: "string", required: false } as const;
const requiredText = { type: "string", required: true } as const;

function tables(shapes: Record<string, Fields>): Tables {
  return Object.fromEntries(
    Object.entries(shapes).map(([name, fields]) => [
      name,
      {
        ...snapshotTable(name, fields),
        permissions: { gql: [{ conditions: [], actions: ["read"], permit: "allow" }] },
      },
    ]),
  );
}

/** Each history holds the tables after migration 0000, 0001, and so on. */
const HISTORIES: Record<string, Tables[]> = {
  "adds a field": [tables({ A: { x: text } }), tables({ A: { x: text, y: text } })],
  "removes a field": [tables({ A: { x: text, y: text } }), tables({ A: { x: text } })],
  "removes a required field": [
    tables({ A: { x: text, y: requiredText } }),
    tables({ A: { x: text } }),
  ],
  "removes a field from two tables": [
    tables({ A: { x: text, y: text }, B: { x: text, y: text } }),
    tables({ A: { x: text }, B: { x: text } }),
  ],
  "adds a table": [tables({ A: { x: text } }), tables({ A: { x: text }, B: { z: text } })],
  "removes a table": [tables({ A: { x: text }, B: { z: text } }), tables({ A: { x: text } })],
  "adds a table, then removes it": [
    tables({ A: { x: text } }),
    tables({ A: { x: text }, B: { z: text } }),
    tables({ A: { x: text } }),
  ],
  "adds a field, then a table": [
    tables({ A: { x: text } }),
    tables({ A: { x: text, y: text } }),
    tables({ A: { x: text, y: text }, B: { z: text } }),
  ],
};

type RemoteState = {
  service: boolean;
  tables: Record<string, JsonValue>;
  permissions: Record<string, JsonValue>;
  labels: Record<string, Record<string, string>>;
};

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
}

// Keeps what the deploy writes. Refuses a write of a table or permission in the wrong state, and
// a required field that existing records have no value for, which the Platform accepts and then
// cannot read those records.
function statefulNamespace() {
  let state: RemoteState = { service: false, tables: {}, permissions: {}, labels: {} };
  let onWrite: (name: string) => void = () => {};

  const write = (name: string, next: Partial<RemoteState>) => {
    state = { ...state, ...next };
    onWrite(name);
    return Promise.resolve({});
  };
  const requireEntry = (record: Record<string, JsonValue>, name: string) => {
    if (!Object.hasOwn(record, name)) {
      throw new ConnectError(`${name} does not exist`, Code.NotFound);
    }
  };
  const refuseEntry = (record: Record<string, JsonValue>, name: string) => {
    if (Object.hasOwn(record, name)) {
      throw new ConnectError(`${name} already exists`, Code.AlreadyExists);
    }
  };
  const writeTable = (kind: string, table: MessageInitShape<typeof TailorDBTypeSchema>) => {
    const name = table.name ?? "";
    const stored = toJson(TailorDBTypeSchema, create(TailorDBTypeSchema, table));
    return write(`${kind} ${name}`, { tables: { ...state.tables, [name]: stored } });
  };
  const writePermission = (
    kind: string,
    name: string,
    permission: MessageInitShape<typeof TailorDBGQLPermissionSchema> | undefined,
  ) => {
    const stored = toJson(
      TailorDBGQLPermissionSchema,
      create(TailorDBGQLPermissionSchema, permission),
    );
    return write(`${kind} permission of ${name}`, {
      permissions: { ...state.permissions, [name]: stored },
    });
  };

  const client = mockOperatorClient({
    listTailorDBServices: () =>
      Promise.resolve({
        tailordbServices: state.service ? [{ namespace: { name: NAMESPACE } }] : [],
        nextPageToken: "",
      }),
    createTailorDBService: () => write("create service", { service: true }),
    listTailorDBTypes: () =>
      Promise.resolve({
        tailordbTypes: Object.values(state.tables).map((table) =>
          fromJson(TailorDBTypeSchema, table),
        ),
        nextPageToken: "",
      }),
    createTailorDBType: (request) => {
      const table = assertDefined(request.tailordbType, "a create sends the table");
      refuseEntry(state.tables, table.name ?? "");
      return writeTable("create", table);
    },
    updateTailorDBType: (request) => {
      const table = assertDefined(request.tailordbType, "an update sends the table");
      const name = table.name ?? "";
      requireEntry(state.tables, name);
      const stored = fromJson(TailorDBTypeSchema, assertDefined(state.tables[name], "required"));
      for (const [field, config] of Object.entries(table.schema?.fields ?? {})) {
        if (config.required && !stored.schema?.fields[field]) {
          throw new ConnectError(
            `${name}.${field} is required, but the records written without it have no value`,
            Code.FailedPrecondition,
          );
        }
      }
      return writeTable("update", table);
    },
    deleteTailorDBType: (request) => {
      const name = request.tailordbTypeName ?? "";
      requireEntry(state.tables, name);
      return write(`delete ${name}`, {
        tables: without(state.tables, name),
        permissions: without(state.permissions, name),
      });
    },
    listTailorDBGQLPermissions: () =>
      Promise.resolve({
        permissions: Object.entries(state.permissions).map(([typeName, permission]) => ({
          typeName,
          permission: fromJson(TailorDBGQLPermissionSchema, permission),
        })),
        nextPageToken: "",
      }),
    createTailorDBGQLPermission: (request) => {
      const name = request.typeName ?? "";
      requireEntry(state.tables, name);
      refuseEntry(state.permissions, name);
      return writePermission("create", name, request.permission);
    },
    updateTailorDBGQLPermission: (request) => {
      const name = request.typeName ?? "";
      requireEntry(state.permissions, name);
      return writePermission("update", name, request.permission);
    },
    deleteTailorDBGQLPermission: (request) => {
      const name = request.typeName ?? "";
      requireEntry(state.permissions, name);
      return write(`delete permission of ${name}`, {
        permissions: without(state.permissions, name),
      });
    },
    getMetadata: (request) =>
      Promise.resolve({
        metadata: { trn: request.trn, labels: state.labels[request.trn ?? ""] ?? {} },
      }),
    setMetadata: (request) => {
      const trn = request.trn ?? "";
      return write(`labels of ${trn}`, {
        labels: { ...state.labels, [trn]: { ...request.labels } },
      });
    },
    getWorkflowByName: () => Promise.reject(new ConnectError("no workflow", Code.NotFound)),
  });

  return {
    client,
    read: () => structuredClone(state),
    reset: (next: RemoteState) => {
      onWrite = () => {};
      state = structuredClone(next);
    },
    observe: (wrote: (name: string) => void) => {
      onWrite = wrote;
    },
  };
}

function snapshotOf(snapshotTables: Tables) {
  return normalizeSchemaSnapshot({
    version: 1,
    namespace: NAMESPACE,
    createdAt: "2026-01-01T00:00:00.000Z",
    tables: snapshotTables,
  });
}

function writeMigrations(directory: string, history: Tables[]): void {
  history.forEach((after, number) => {
    const migration = path.join(directory, String(number).padStart(4, "0"));
    fs.mkdirSync(migration, { recursive: true });
    const before = history[number - 1];
    const [file, content] = before
      ? ["diff.json", compareSnapshots(snapshotOf(before), snapshotOf(after))]
      : ["schema.json", snapshotOf(after)];
    fs.writeFileSync(path.join(migration, file), JSON.stringify(content));
  });
}

type MaintenanceMode = "migration" | "deploy" | false;

async function deploy(
  client: OperatorClient,
  directory: string,
  maintenanceMode: MaintenanceMode,
): Promise<void> {
  const latest = assertDefined(
    reconstructSnapshotFromMigrations(directory),
    "the history has a baseline",
  );
  const plan = await planTailorDB({
    client,
    workspaceId: WORKSPACE_ID,
    application: {
      name: "app",
      env: {},
      tailorDBServices: [
        {
          namespace: NAMESPACE,
          config: {},
          types: {},
          typeSourceInfo: {},
          loadTypes: () => Promise.resolve({}),
        },
      ],
      executorService: undefined,
      authServices: [{ config: { name: "auth", machineUsers: { migrator: {} } } }],
    },
    applications: [],
    owner: { kind: "application", name: "app", id: undefined },
    forRemoval: false,
    config: {
      path: path.join(directory, "tailor.config.ts"),
      name: "app",
      maintenanceMode,
      db: { [NAMESPACE]: { files: [], migration: { directory: "." } } },
    },
    noSchemaCheck: false,
    migrationTestSnapshots: new Map([[NAMESPACE, latest]]),
  } as unknown as Parameters<typeof planTailorDB>[0]);
  const releases: MaintenanceModeRelease[] = [];
  await applyTailorDB(client, plan, "create-update", {
    holdMaintenanceMode: (release) => releases.push(release),
  });
  for (const release of releases) await release(client);
}

describe("migration flow: deploying again after a deploy that stopped", () => {
  const cases = Object.entries(HISTORIES).flatMap(([label, history]) =>
    ([false, "migration", "deploy"] as const).map((maintenanceMode) => ({
      label,
      history,
      maintenanceMode,
    })),
  );

  test.each(cases)(
    "finishes a history that $label with maintenanceMode $maintenanceMode",
    async ({ history, maintenanceMode }) => {
      using _logger = silenceLogger("info", "success", "warn", "error", "log", "newline");
      using baseline = tempDir("migration-recovery-baseline-");
      using migrations = tempDir("migration-recovery-");
      writeMigrations(baseline.dir, history.slice(0, 1));
      writeMigrations(migrations.dir, history);
      const namespace = statefulNamespace();
      await deploy(namespace.client, baseline.dir, maintenanceMode);

      const report = await checkRecovery<RemoteState>(
        {
          reset: namespace.reset,
          read: namespace.read,
          run: async (wrote) => {
            namespace.observe(wrote);
            await deploy(namespace.client, migrations.dir, maintenanceMode);
          },
        },
        { start: namespace.read() },
      );

      expect(report.status === "failed" ? report.failures : []).toEqual([]);
      expect(report.status).toBe("passed");
    },
  );
});
