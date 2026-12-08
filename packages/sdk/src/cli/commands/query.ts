import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { arg } from "@politty/zod";
import * as path from "pathe";
import { z } from "zod";
import { appArg, deploymentArgs, resolveMachineUserInputSource } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseBoolean } from "#/cli/args/parse-boolean";
import { CLIError, isCLIError } from "#/cli/errors/errors";
import { queryInputRequiredError } from "#/cli/query/errors";
import {
  printQueryResult,
  query,
  queryEngineSchema,
  runRepl,
  type QueryEngine,
} from "#/cli/query/index";
import { getEditorCommand, openInEditor } from "#/cli/ui/editor";
import { logger } from "#/cli/ui/logger";

type QueryCommandInput =
  | {
      mode: "query";
      query: string;
    }
  | {
      mode: "repl";
    }
  | {
      mode: "abort";
    };

/**
 * Resolve query input mode from CLI args.
 * @param args - Query input flags
 * @param args.query - Direct query string
 * @param args.file - File path containing query text
 * @param args.edit - Open a query editor instead of REPL
 * @param args.engine - Query engine used to choose temp file extension
 * @returns Normalized input mode
 */
export async function resolveQueryCommandInput(args: {
  query?: string | undefined;
  file?: string | undefined;
  edit?: boolean | undefined;
  engine: QueryEngine;
}): Promise<QueryCommandInput> {
  if (args.query != null) {
    return {
      mode: "query",
      query: args.query,
    };
  }

  if (args.file != null) {
    return {
      mode: "query",
      query: await fs.readFile(args.file, "utf-8"),
    };
  }

  if (args.edit) {
    return await resolveEditedQueryInput(args.engine);
  }

  return {
    mode: "repl",
  };
}

async function resolveEditedQueryInput(engine: QueryEngine): Promise<QueryCommandInput> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw queryInputRequiredError();
  }

  const editor = getEditorCommand();

  const tempDir = await fs.mkdtemp(path.join(tmpdir(), "tailor-query-"));
  const fileExtension = engine === "sql" ? "sql" : "graphql";
  const filePath = path.join(tempDir, `query.${fileExtension}`);
  const initialQuery = "";

  try {
    await fs.writeFile(filePath, initialQuery, "utf-8");
    try {
      await openInEditor(filePath, editor);
    } catch (error) {
      if (isCLIError(error)) {
        throw error;
      }
      throw CLIError({
        code: "EDITOR_FAILED",
        message: `Failed to open query editor "${editor}": ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    }

    const editedQuery = await fs.readFile(filePath, "utf-8");
    if (editedQuery.trim().length === 0 || editedQuery === initialQuery) {
      return {
        mode: "abort",
      };
    }

    return {
      mode: "query",
      query: editedQuery,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

export const queryCommand = defineAppCommand({
  name: "query",
  description: "Run SQL/GraphQL query.",
  args: z
    .strictObject({
      ...deploymentArgs,
      engine: arg(queryEngineSchema, {
        description: "Query engine (sql or gql)",
      }),
      query: arg(z.string().optional(), {
        alias: "q",
        description: "Query string to execute directly; omit to start REPL mode",
      }),
      file: arg(z.string().optional(), {
        alias: "f",
        description: "Read query string from file; omit to start REPL mode",
      }),
      edit: arg(z.boolean().default(false), {
        description: "Open a temporary file in your editor; omit to start REPL mode",
      }),
      "machine-user": arg(z.string().optional(), {
        alias: "m",
        description:
          "Machine user name for query execution, or `<auth>/<name>` to name its Auth service too. Falls back to the active profile's default machine user.",
        env: "TAILOR_PLATFORM_MACHINE_USER_NAME",
      }),
      namespace: arg(z.string().optional(), {
        alias: "n",
        description:
          "TailorDB namespace a SQL query runs in; omit to infer it from the tables the query references",
      }),
      ...appArg("required", "Application a GraphQL query runs against"),
      "newline-on-enter": arg(z.boolean().optional(), {
        description:
          "REPL: when true, Enter inserts a newline and Shift+Enter submits. Use --no-newline-on-enter to swap.",
      }),
    })
    .superRefine((args, ctx) => {
      if (args.query != null && args.file != null) {
        ctx.addIssue({
          code: "custom",
          path: ["file"],
          message: "Pass either -q/--query or -f/--file, not both.",
        });
      }

      if (args.edit && args.query != null) {
        ctx.addIssue({
          code: "custom",
          path: ["edit"],
          message: "Pass only one of --edit, -q/--query, or -f/--file.",
        });
      }

      if (args.edit && args.file != null) {
        ctx.addIssue({
          code: "custom",
          path: ["edit"],
          message: "Pass only one of --edit, -q/--query, or -f/--file.",
        });
      }
    }),
  run: async (args) => {
    const mode = await resolveQueryCommandInput({
      query: args.query,
      file: args.file,
      edit: args.edit,
      engine: args.engine,
    });

    const sharedOptions = {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      configPath: args.config,
      engine: args.engine,
      machineUser: args["machine-user"],
      machineUserSource: resolveMachineUserInputSource(args["machine-user"]),
      namespace: args.namespace,
      app: args.app,
    };

    if (mode.mode === "abort") {
      logger.info("Editor closed without a query. Nothing was executed.");
      return;
    }

    if (mode.mode === "repl") {
      const newlineOnEnter =
        args["newline-on-enter"] ?? parseBoolean(process.env.TAILOR_QUERY_NEWLINE_ON_ENTER) ?? true;
      await runRepl({
        ...sharedOptions,
        json: args.json,
        newlineOnEnter,
      });
      return;
    }

    const result = await query({
      ...sharedOptions,
      query: mode.query,
    });
    printQueryResult(result, { json: args.json });
  },
});
