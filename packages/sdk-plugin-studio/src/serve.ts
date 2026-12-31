import { fileURLToPath } from "node:url";
import { createFunctionRun } from "@tailor-platform/sdk-plugin-function-ui";
import { createWorkflowUi } from "@tailor-platform/sdk-plugin-workflow-ui";
import {
  arg,
  defineAppCommand,
  logger,
  platformConfigFromEnv,
  workspaceArgs,
} from "@tailor-platform/sdk/cli";
import { startServer } from "@tailor-platform/shared/local-server";
import { openBrowser } from "@tailor-platform/shared/open-browser";
import { projectDirectory } from "@tailor-platform/shared/project-directory";
import * as path from "pathe";
import { z } from "zod";
import { createAccounts } from "./accounts";
import { discoverTab, type TabSpec } from "./discover-tab";
import { createSelectionStore } from "./selection-store";
import { createShellHandler } from "./shell-handler";
import { createWorkspaceContext, listProfiles, watchProfileChanges } from "./workspace-context";
import type { Tab } from "./shell-handler";

const DEFAULT_PORT = 7777;
const PROFILE_REFRESH_MS = 5000;

export const DEFAULT_TABS: readonly TabSpec[] = [
  {
    id: "architecture",
    title: "Architecture",
    packageName: "@tailor-platform/sdk-plugin-architecture",
  },
  {
    id: "data-flow",
    title: "Data flow",
    packageName: "@tailor-platform/sdk-plugin-architecture",
  },
  { id: "tailordb-erd", title: "ERD", packageName: "@tailor-platform/sdk-plugin-tailordb-erd" },
  { id: "seed", title: "Seed", packageName: "@tailor-platform/sdk-plugin-seed" },
];

const clientDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "client");

export const uiCommand = defineAppCommand({
  name: "tailor-studio",
  description: "Serve the local web UI shell that hosts CLI plugin UIs. (beta)",
  args: z.strictObject({
    profile: workspaceArgs.profile,
    port: arg(z.coerce.number().int().min(0).max(65535).default(DEFAULT_PORT), {
      description:
        "Preferred local port; the next free port is used when it is taken (0 selects any free port)",
    }),
    open: arg(z.boolean().default(false), {
      description: "Open the UI in the default browser",
    }),
    "function-file": arg(z.string().optional(), {
      description:
        "Existing file the Function run tab edits (default: a scratch function at .tailor/studio/function.ts)",
    }),
    "function-watch": arg(z.boolean().default(false), {
      description:
        "Start the Function run tab's watch as soon as the server is up, against the selected workspace",
    }),
  }),
  gracefulShutdown: true,
  run: async (args) => {
    const stopRequested = new Promise<void>((resolve) => {
      args.$signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    logger.warn(
      "The 'studio' command is a beta feature and may introduce breaking changes in future releases.",
    );
    const projectDir = projectDirectory(process.env, process.cwd());
    const platform = platformConfigFromEnv();
    const workspace = createWorkspaceContext({
      ...(args.profile ? { initialProfile: args.profile } : {}),
      listProfiles: listProfiles,
      store: createSelectionStore(projectDir),
      onListenerError: (error) =>
        logger.error(
          `A selection listener failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
    await workspace.restore();
    const stopWatchingProfiles = watchProfileChanges(workspace, {
      intervalMs: PROFILE_REFRESH_MS,
      onError: (error) =>
        logger.debug(
          `Could not refresh the profile list: ${error instanceof Error ? error.message : String(error)}`,
        ),
    });
    let functionRun: Awaited<ReturnType<typeof createFunctionRun>> | undefined;
    let workflowUi: ReturnType<typeof createWorkflowUi> | undefined;
    let server: Awaited<ReturnType<typeof startServer>> | undefined;
    const tabs: Tab[] = [];
    const pluginTabs: Tab[] = [];
    try {
      functionRun = await createFunctionRun({
        projectDir,
        file: args["function-file"],
        watch: args["function-watch"],
        getSelection: () => workspace.selection(),
        onSelectionChange: (listener) => workspace.subscribe(listener),
        noWorkspaceReason: "Select a profile in the header at the top of the page.",
      });
      workflowUi = createWorkflowUi({
        projectDir,
        getSelection: () => workspace.selection(),
        onSelectionChange: (listener) => workspace.subscribe(listener),
        noWorkspaceReason: "Select a profile in the header at the top of the page.",
      });
      for (const spec of DEFAULT_TABS) {
        const tab = await discoverTab(spec, projectDir);
        pluginTabs.push(tab);
        tabs.push(tab);
      }
      tabs.push({
        id: "workflow",
        title: "Workflow",
        state: "mounted" as const,
        handler: workflowUi.handler,
      });
      tabs.push({
        id: "function-run",
        title: "Function run",
        state: "mounted" as const,
        handler: functionRun.handler,
      });
      server = await startServer({
        port: args.port,
        warn: (message) => logger.warn(message),
        createHandler: (port) =>
          createShellHandler({
            tabs,
            port,
            workspace,
            accounts: createAccounts(platform),
            ...(platform === undefined ? {} : { platform }),
            clientDir,
            onError: (error, pluginId) =>
              logger.error(
                `Plugin "${pluginId}" failed: ${error instanceof Error ? error.message : String(error)}`,
              ),
          }),
      });
      logger.success(`Tailor Studio is running at ${server.url}`);
      logger.info(
        `Function run edits ${functionRun.paths.file} (argument: ${functionRun.paths.argFile}, result: ${functionRun.paths.resultFile})`,
      );
      if (args.open) await openBrowser(server.url, (message) => logger.warn(message));

      await stopRequested;
    } finally {
      stopWatchingProfiles();
      const closeAll = async (name: string, close: () => unknown) => {
        try {
          await close();
        } catch (error) {
          logger.error(
            `Failed to close ${name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      await closeAll("the server", () => server?.close());
      for (const tab of pluginTabs) {
        if (tab.state === "mounted") await closeAll(`"${tab.id}"`, () => tab.handler.close?.());
      }
      await closeAll("the workflow tab", () => workflowUi?.close());
      await closeAll("the function run", () => functionRun?.close());
    }
  },
});
