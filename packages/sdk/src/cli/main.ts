#!/usr/bin/env node

import { runMain, type AnyCommand } from "@politty/zod";
import { withCompletionCommand } from "@politty/zod/completion";
import { withSkillCommand } from "@politty/zod/skill";
import { dirname, resolve } from "pathe";
import { resolvePackageJSON } from "pkg-types";
import { z } from "zod";
import { readStringEnv } from "#/cli/args/env-vars";
import {
  commonArgs,
  globalArgsApplied,
  loadEnvFilesFromArgv,
  resolveEarlyFailure,
} from "./args/args";
import { defineAppCommand } from "./args/command";
import { apiCommand } from "./commands/api";
import { authCommand } from "./commands/auth";
import { authconnectionCommand } from "./commands/authconnection";
import { crashReportCommand } from "./commands/crashreport";
import { dataCommand } from "./commands/data";
import { deployCommand } from "./commands/deploy";
import { executorCommand } from "./commands/executor";
import { functionCommand } from "./commands/function";
import { generateCommand } from "./commands/generate";
import { idpclientCommand } from "./commands/idpclient";
import { initCommand } from "./commands/init";
import { loginCommand } from "./commands/login";
import { logoutCommand } from "./commands/logout";
import { machineuserCommand } from "./commands/machineuser";
import { notificationCommand } from "./commands/notification";
import { oauth2clientCommand } from "./commands/oauth2client";
import { openCommand } from "./commands/open";
import { organizationCommand } from "./commands/organization";
import { pluginCommand } from "./commands/plugin";
import { profileCommand } from "./commands/profile";
import { queryCommand } from "./commands/query";
import { removeCommand } from "./commands/remove";
import { sandboxCommand } from "./commands/sandbox";
import { secretCommand } from "./commands/secret";
import { showCommand } from "./commands/show";
import { findSkillsRoot, withAgentsCommand } from "./commands/skills/agents-md";
import { staticwebsiteCommand } from "./commands/staticwebsite";
import { tailordbCommand } from "./commands/tailordb";
import { upgradeCommand } from "./commands/upgrade";
import { userCommand } from "./commands/user";
import { workflowCommand } from "./commands/workflow";
import { workspaceCommand } from "./commands/workspace";
import { initCrashReporting } from "./crashreport";
import { serializeError } from "./errors/error-json";
import { errorSuggestion, isCLIError, locatedMessage } from "./errors/errors";
import { printNotificationBanner, startNotificationLookup } from "./notification-banner/index";
import { defaultCliDeps } from "./platform/deps";
import { dispatchPluginWithInstallHint } from "./plugin/plugin";
import { readPackageJson } from "./process/package-json";
import { registerTsHook } from "./process/register-ts-hook";
import { isSourceMapsOptedOut } from "./process/source-maps";
import { annotateTerminalError } from "./ui/github-actions";
import { logger, setJsonDefaultAgent, styles } from "./ui/logger";

if (
  process.sourceMapsEnabled === false &&
  !isSourceMapsOptedOut({ execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS })
) {
  process.setSourceMapsEnabled(true);
}
await registerTsHook(new URL("./ts-hook.mjs", import.meta.url));

// Runs before `setup` loads --env-file, so env-file TAILOR_CRASH_REPORTS_* values miss startup failures.
initCrashReporting();

const packageJson = await readPackageJson();
const cliName = Object.keys(packageJson.bin ?? {})[0] || "tailor";
const packageName = packageJson.name ?? "@tailor-platform/sdk";
const packageJsonPath = await resolvePackageJSON(import.meta.url);
const bundledSkillsDir = resolve(dirname(packageJsonPath), "agent-skills");
const cliReferencePath = resolve(dirname(packageJsonPath), "docs", "cli-reference.md");

const agentHelp = `AI coding agent detected:

- Unless \`--json=false\` or \`TAILOR_JSON_OUTPUT=false\` is set, commands that return structured results print JSON to stdout. Parse it instead of the table output, which is formatted for humans and may change.
- CLI plugin commands keep the table unless you pass \`--json\` or set \`TAILOR_JSON_OUTPUT=true\`.
- Pass \`--help-json\` to a command for machine-readable help.
- Full command reference: \`${cliReferencePath}\``;

function defaultSkillsRunToAdd(command: AnyCommand): AnyCommand {
  const { run: _run, gracefulShutdown: _gracefulShutdown, ...rest } = command;
  return { ...rest, defaultSubCommand: "add" };
}

const skillsRoot = findSkillsRoot(process.cwd());

const commandWithSkills = withSkillCommand(
  defineAppCommand({
    name: cliName,
    description:
      packageJson.description || "Tailor CLI for managing Tailor Platform SDK applications",
    notes: `CLI plugins (beta): an unknown subcommand is dispatched to an external plugin executable named \`${cliName}-<name>\` (found on your PATH or in node_modules/.bin), similar to \`gh\` extensions.
Run \`${cliName} plugin list\` to see which plugins are installed and where they resolve from.
The \`setup\` commands are provided by the @tailor-platform/sdk-plugin-setup CLI plugin.`,
    subCommands: {
      api: apiCommand,
      auth: authCommand,
      authconnection: authconnectionCommand,
      crashreport: crashReportCommand,
      data: dataCommand,
      deploy: deployCommand,
      executor: executorCommand,
      function: functionCommand,
      generate: generateCommand,
      idpclient: idpclientCommand,
      init: initCommand,
      login: loginCommand,
      logout: logoutCommand,
      machineuser: machineuserCommand,
      notification: notificationCommand,
      oauth2client: oauth2clientCommand,
      open: openCommand,
      organization: organizationCommand,
      plugin: pluginCommand,
      profile: profileCommand,
      query: queryCommand,
      remove: removeCommand,
      sandbox: sandboxCommand,
      secret: secretCommand,
      show: showCommand,
      staticwebsite: staticwebsiteCommand,
      tailordb: tailordbCommand,
      upgrade: upgradeCommand,
      user: userCommand,
      workflow: workflowCommand,
      workspace: workspaceCommand,
    },
  }),
  {
    sourceDir: bundledSkillsDir,
    package: packageName,
    cwd: skillsRoot,
    mode: "copy",
    descriptionAppend: false,
    globalArgs: z.strictObject(commonArgs),
    commandMap: { add: ["add"], remove: ["remove"] },
    unknownKeys: "strict",
    descriptions: {
      skills: "Manage Tailor SDK agent skills.",
      add: "Install Tailor SDK agent skills.",
      list: "List Tailor SDK agent skills.",
      remove: "Remove installed Tailor SDK agent skills.",
      sync: "Remove and reinstall Tailor SDK agent skills.",
    },
  },
);

export const mainCommand = withCompletionCommand({
  ...commandWithSkills,
  subCommands: {
    ...commandWithSkills.subCommands,
    skills: withAgentsCommand(
      defaultSkillsRunToAdd(commandWithSkills.subCommands.skills),
      skillsRoot,
      `${packageName}:${cliName}`,
    ),
  },
});

void runMain(mainCommand, {
  ...(packageJson.version !== undefined && { version: packageJson.version }),
  globalArgs: z.strictObject(commonArgs),
  deps: defaultCliDeps,
  displayErrors: false,
  agentHelp,
  setup: ({ agent }) => {
    setJsonDefaultAgent(agent?.id);
    loadEnvFilesFromArgv(process.argv.slice(2));
    // Best-effort unread-notification lookup for the post-command banner, started after the
    // env files so it sees their values. It runs alongside the command; cleanup prints it,
    // waiting at most 150 ms for an answer.
    startNotificationLookup(process.argv.slice(2), defaultCliDeps);
  },
  // CLI plugin dispatch: an unknown subcommand at any level execs the external
  // `tailor-<path...>-<name>` binary, forwarding args and injecting context.
  onUnknownSubcommand: ({ commandPath, name, args, precedingArgs }) =>
    dispatchPluginWithInstallHint({
      commandPath,
      name,
      // Prepend, so a repeated flag stays last-wins and a preceding one is not
      // pushed past a trailing `--` into positional territory.
      args: [...precedingArgs, ...args],
      cliName,
      profile: readStringEnv("TAILOR_PLATFORM_PROFILE"),
    }),
  cleanup: async ({ error }) => {
    if (error) {
      if (!globalArgsApplied()) resolveEarlyFailure(error, process.argv.slice(2));
      let suggestion: string | undefined;
      if (logger.jsonMode) {
        logger.log(serializeError(error, { includeStack: logger.verbose }));
      } else if (isCLIError(error)) {
        logger.log(error.format());
        if (logger.verbose && error.stack) {
          logger.debug(`\nStack trace:\n${error.stack}`);
        }
      } else if (error instanceof Error) {
        logger.error(locatedMessage(error));
        suggestion = errorSuggestion(error);
        if (suggestion) {
          logger.log(`  ${styles.info("Suggestion:")} ${suggestion}`);
        }
        if (logger.verbose && error.stack) {
          logger.debug(`\nStack trace:\n${error.stack}`);
        }
      } else {
        logger.error(`Unknown error: ${error}`);
      }
      annotateTerminalError(error, { jsonMode: logger.jsonMode, suggestion });

      // Report programming bugs (native error types that indicate code defects).
      // Skip domain errors like ConnectError, CIPromptError, and plain Error
      // used for user-facing validation/not-found messages.
      // Exclude SyntaxError/ReferenceError: at runtime these typically come from
      // dynamically imported user config files, not from SDK code.
      const shouldReport =
        !isCLIError(error) &&
        (!(error instanceof Error) || error instanceof TypeError || error instanceof RangeError);
      if (shouldReport) {
        // Lazy import to match shutdownTelemetry pattern and keep cleanup handler lightweight.
        const { reportCrash } = await import("#/cli/crashreport/index");
        await reportCrash(error, "handledError");
      }
    }
    // After the error (the user reads that first), before telemetry shuts down.
    await printNotificationBanner({ error });
    const { shutdownTelemetry } = await import("#/cli/telemetry/index");
    await shutdownTelemetry();
  },
});
