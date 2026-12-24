import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  TailorDBGQLPermissionSchema,
  TailorDBTypeSchema,
} from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import type { OperatorClient } from "#/cli/platform/client";

type Request<M extends keyof OperatorClient> = Parameters<OperatorClient[M]>[0];

interface RemoteTable {
  type: NonNullable<Request<"createTailorDBType">["tailordbType"]>;
  permission: NonNullable<Request<"createTailorDBGQLPermission">["permission"]> | null;
}

/** What the Platform keeps of one namespace after the deploy process is gone. */
export interface RemoteNamespace {
  exists: boolean;
  tables: Record<string, RemoteTable>;
  labels: Record<string, Record<string, string>>;
}

export const EMPTY_WORKSPACE: RemoteNamespace = { exists: false, tables: {}, labels: {} };

/**
 * A fake Platform holding one namespace as plain data, so a test can put it back in the state an
 * interrupted deploy left. It rejects the writes the Platform rejects: creating a table or
 * permission that exists, and writing one that is missing.
 * @param namespace - The namespace the fake holds
 * @returns The client, and the platform, whose state `reset` replaces and `read` returns; assign `wrote` to be told of each write
 */
export function createRecoverableNamespace(namespace: string) {
  let remote = structuredClone(EMPTY_WORKSPACE);
  const platform = {
    wrote: (_name: string): void => {},
    reset: (state: RemoteNamespace) => {
      remote = state;
    },
    read: () => remote,
  };
  const write = (name: string, apply: () => void) => {
    apply();
    platform.wrote(name);
    return {};
  };
  const tableOf = (name = "") => {
    const table = remote.tables[name];
    if (!table) throw new ConnectError(`table ${name} not found`, Code.NotFound);
    return table;
  };
  const permittedTableOf = (name = "") => {
    const table = tableOf(name);
    if (!table.permission) throw new ConnectError(`permission of ${name} not found`, Code.NotFound);
    return table;
  };
  const client = mockOperatorClient({
    listTailorDBServices: async () => ({
      tailordbServices: remote.exists ? [{ namespace: { name: namespace } }] : [],
      nextPageToken: "",
    }),
    createTailorDBService: async () =>
      write("create namespace", () => {
        remote.exists = true;
      }),
    getMetadata: async ({ trn = "" }) => ({ metadata: { labels: { ...remote.labels[trn] } } }),
    setMetadata: async ({ trn = "", labels = {} }) =>
      write(`label ${trn.split(":").slice(4).join(":")}`, () => {
        remote.labels[trn] = { ...labels };
      }),
    listTailorDBTypes: async () => ({
      tailordbTypes: Object.values(remote.tables).map(({ type }) =>
        create(TailorDBTypeSchema, structuredClone(type)),
      ),
      nextPageToken: "",
    }),
    createTailorDBType: async ({ tailordbType: type = {} }) =>
      write(`create ${type.name}`, () => {
        const name = type.name ?? "";
        if (remote.tables[name]) {
          throw new ConnectError(`table ${name} already exists`, Code.AlreadyExists);
        }
        remote.tables[name] = { type: structuredClone(type), permission: null };
      }),
    updateTailorDBType: async ({ tailordbType: type = {} }) =>
      write(`update ${type.name}`, () => {
        tableOf(type.name).type = structuredClone(type);
      }),
    deleteTailorDBType: async ({ tailordbTypeName: name = "" }) =>
      write(`delete ${name}`, () => {
        tableOf(name);
        delete remote.tables[name];
        // The Platform drops the metadata of a deleted resource.
        for (const trn of Object.keys(remote.labels)) {
          if (trn.endsWith(`:type:${name}`)) delete remote.labels[trn];
        }
      }),
    listTailorDBGQLPermissions: async () => ({
      permissions: Object.entries(remote.tables).flatMap(([typeName, { permission }]) =>
        permission
          ? [
              {
                typeName,
                permission: create(TailorDBGQLPermissionSchema, structuredClone(permission)),
              },
            ]
          : [],
      ),
      nextPageToken: "",
    }),
    createTailorDBGQLPermission: async ({ typeName: name, permission = {} }) =>
      write(`permit ${name}`, () => {
        const table = tableOf(name);
        if (table.permission) {
          throw new ConnectError(`permission of ${name} already exists`, Code.AlreadyExists);
        }
        table.permission = structuredClone(permission);
      }),
    updateTailorDBGQLPermission: async ({ typeName: name, permission = {} }) =>
      write(`change permission of ${name}`, () => {
        permittedTableOf(name).permission = structuredClone(permission);
      }),
    deleteTailorDBGQLPermission: async ({ typeName: name }) =>
      write(`revoke ${name}`, () => {
        permittedTableOf(name).permission = null;
      }),
  });
  return { client, platform };
}
