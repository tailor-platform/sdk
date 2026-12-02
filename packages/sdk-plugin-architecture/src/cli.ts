#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import {
  annotateTerminalError,
  createCommonArgs,
  errorToJson,
  loadEnvFilesFromArgv,
  logger,
  defineCommand,
  runMain,
  styles,
} from "@tailor-platform/sdk/cli";
import { reportPluginError } from "@tailor-platform/shared/plugin-error";
import * as path from "pathe";
import { readPackageJSON } from "pkg-types";
import { z } from "zod";
import { architectureExportCommand } from "./export";
import { architectureServeCommand } from "./serve";

const packageRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = await readPackageJSON(packageRoot);

const mainCommand = defineCommand({
  name: "tailor-architecture",
  description:
    "Export or serve the architecture graph of a Tailor application. (beta)\n" +
    "Tailor CLI plugin: installed alongside the Tailor CLI, it runs as `tailor architecture <command>`.",
  subCommands: {
    export: architectureExportCommand,
    serve: architectureServeCommand,
  },
});

void runMain(mainCommand, {
  version: packageJson.version ?? "0.0.0",
  globalArgs: z.strictObject(createCommonArgs()),
  displayErrors: false,
  setup: () => loadEnvFilesFromArgv(process.argv.slice(2)),
  cleanup: ({ error }) =>
    reportPluginError(error, { logger, styles, errorToJson, annotateTerminalError }),
});
