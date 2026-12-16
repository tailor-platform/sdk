import { CLIError } from "#/cli/errors/errors";
import { isNotFoundError, MAX_PAGE_SIZE } from "#/cli/platform/client";
import { assertDefined } from "#/utils/assert";

type ListTailorDBTypesClient = {
  listTailorDBTypes(
    args: {
      workspaceId: string;
      namespaceName: string;
      pageToken: string;
      pageSize: number;
    },
    options?: { signal?: AbortSignal },
  ): Promise<{
    tailordbTypes: Array<{ name: string }>;
    nextPageToken: string;
  }>;
};

type ResolveTableNamespacesArgs = {
  workspaceId: string;
  namespaces: string[];
  tableNames: string[];
  client: ListTailorDBTypesClient;
  /** Stops the listing requests. */
  signal?: AbortSignal | undefined;
};

/**
 * Find every namespace that has each TailorDB table. A table name matches with the same case
 * when any namespace has it so; otherwise it matches case-insensitively. A namespace that is not
 * deployed has no tables, unless no namespace is deployed.
 * @param args - Resolution inputs
 * @returns Namespaces of each found table, in the given namespace order; tables no namespace has are left out
 */
export async function resolveTableNamespaces(
  args: ResolveTableNamespacesArgs,
): Promise<Map<string, string[]>> {
  const requestedTablesByLowercase = new Map<string, string[]>();
  for (const tableName of args.tableNames) {
    const key = tableName.toLowerCase();
    const existing = requestedTablesByLowercase.get(key);
    if (existing) {
      existing.push(tableName);
      continue;
    }
    requestedTablesByLowercase.set(key, [tableName]);
  }

  const exact = new Map<string, string[]>();
  const caseInsensitive = new Map<string, string[]>();
  const add = (matches: Map<string, string[]>, tableName: string, namespace: string) => {
    const namespaces = matches.get(tableName) ?? [];
    if (!namespaces.includes(namespace)) namespaces.push(namespace);
    matches.set(tableName, namespaces);
  };

  const listNamespace = async (namespace: string): Promise<Array<{ name: string }>> => {
    const types: Array<{ name: string }> = [];
    const unfound = new Set(args.tableNames);
    let pageToken = "";
    do {
      const request = {
        workspaceId: args.workspaceId,
        namespaceName: namespace,
        pageToken,
        pageSize: MAX_PAGE_SIZE,
      };
      const { tailordbTypes, nextPageToken } = await (args.signal
        ? args.client.listTailorDBTypes(request, { signal: args.signal })
        : args.client.listTailorDBTypes(request));
      types.push(...tailordbTypes);
      for (const type of tailordbTypes) unfound.delete(type.name);
      pageToken = nextPageToken;
    } while (pageToken && unfound.size > 0);
    return types;
  };

  const listed = await Promise.all(
    args.namespaces.map(async (namespace) => {
      try {
        return { namespace, types: await listNamespace(namespace), notFound: undefined };
      } catch (error) {
        if (isNotFoundError(error)) return { namespace, types: [], notFound: error };
        throw error;
      }
    }),
  );
  const [firstListed] = listed;
  if (firstListed && listed.every((result) => result.notFound !== undefined)) {
    throw firstListed.notFound;
  }

  for (const result of listed) {
    for (const type of result.types) {
      for (const requestedTableName of requestedTablesByLowercase.get(type.name.toLowerCase()) ??
        []) {
        add(caseInsensitive, requestedTableName, result.namespace);
        if (type.name === requestedTableName) add(exact, requestedTableName, result.namespace);
      }
    }
  }

  return new Map(
    [...caseInsensitive].map(([tableName, namespaces]) => [
      tableName,
      exact.get(tableName) ?? namespaces,
    ]),
  );
}

/**
 * Resolve each TailorDB table name to the one namespace that has it.
 * @param args - Resolution inputs
 * @returns Namespace of each found table; tables no namespace has are left out
 */
export async function resolveUniqueTableNamespaces(
  args: ResolveTableNamespacesArgs,
): Promise<Map<string, string>> {
  const found = await resolveTableNamespaces(args);
  const ambiguous = [...found]
    .filter(([, namespaces]) => namespaces.length > 1)
    .map(([table, namespaces]) => ({ table, namespaces }));
  if (ambiguous.length > 0) {
    throw CLIError({
      code: "TAILORDB_TABLE_NAMESPACE_AMBIGUOUS",
      message: `Several TailorDB namespaces have ${ambiguous
        .map(({ table, namespaces }) => `table "${table}" (${namespaces.join(", ")})`)
        .join(", ")}.`,
      suggestion: "Pass `namespace` / `--namespace` to choose the namespace.",
      context: { tables: ambiguous },
    });
  }
  return new Map(
    [...found].map(([table, namespaces]) => [
      table,
      assertDefined(namespaces[0], "table namespace missing"),
    ]),
  );
}
