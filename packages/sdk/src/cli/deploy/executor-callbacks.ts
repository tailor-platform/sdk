import { parseSync } from "oxc-parser";
import * as path from "pathe";
import { bundleSettingsOf } from "#/cli/bundler/build-options";
import { findUndefinedReferences } from "#/cli/bundler/free-variables";
import { resolveTSConfigWithFallback } from "#/cli/bundler/resolve-tsconfig";
import {
  buildMinimalEntryFromResolved,
  bundleScriptFunction,
  collectSourceBindings,
  findOutsideNameOrigins,
  findUnavailableNames,
  isWrittenAt,
  readTopLevelNames,
  resolveNeededBindings,
  type UnavailableNames,
} from "#/cli/bundler/script-function";
import { createSdkBuilderPurePlugin } from "#/cli/bundler/sdk-builder-pure-plugin";
import { stringifyFunction } from "#/parser/service/tailordb/index";
import { assertDefined } from "#/utils/assert";
import { PLATFORM_SCRIPT_GLOBALS } from "#/utils/es-builtins";
import { assertParsableExpression, MAX_SCRIPT_LENGTH, scriptLength } from "#/utils/script-expr";
import type { CLIWarning, ReportedWarning } from "#/cli/errors/warnings";
import type { ServiceSettings } from "#/cli/services/application";
import type { Executor } from "#/types/executor.generated";
import type * as rolldown from "rolldown";

type WarningContext = CLIWarning<"executorCallbackNamesUnavailable">["context"];
type ExecutorCallback = WarningContext["callback"];

/** The script a deploy sends for each callback an executor has. */
export type ExecutorCallbackExprs = Partial<Record<ExecutorCallback, { expr: string }>>;

interface BuildExecutorCallbacksParams {
  executor: Executor;
  /** File that defines the executor */
  file: string;
  /** Expression the platform evaluates to the callbacks' args */
  argsExpr: string;
  config: Readonly<ServiceSettings>;
}

interface ExecutorCallbacks {
  exprs: ExecutorCallbackExprs;
  /** Warnings about the callbacks that are sent without what they use */
  warnings: ReportedWarning[];
}

/** Why a callback is sent without the names it takes from outside itself. */
type LeftOut = Pick<WarningContext, "names" | "reason" | "blockedBy"> & {
  explanation: string;
  remedy: string;
};

interface CallbackScript {
  expr: string;
  leftOut?: LeftOut;
}

const CALLBACK_PATHS: Record<ExecutorCallback, readonly string[]> = {
  condition: ["trigger", "condition"],
  "response.body": ["trigger", "response", "body"],
  url: ["operation", "url"],
  requestBody: ["operation", "requestBody"],
  variables: ["operation", "variables"],
  args: ["operation", "args"],
};

// oxlint-disable-next-line typescript/no-unsafe-function-type
function callbacksOf(executor: Executor): Map<ExecutorCallback, Function> {
  const { trigger, operation } = executor;
  const args = operation.kind === "workflow" ? operation.args : undefined;
  const callbacks = {
    condition: "condition" in trigger ? trigger.condition : undefined,
    "response.body": trigger.kind === "incomingWebhook" ? trigger.response?.body : undefined,
    url: operation.kind === "webhook" ? operation.url : undefined,
    requestBody: operation.kind === "webhook" ? operation.requestBody : undefined,
    variables: operation.kind === "graphql" ? operation.variables : undefined,
    args: typeof args === "function" ? args : undefined,
    // oxlint-disable-next-line typescript/no-unsafe-function-type
  } satisfies Record<ExecutorCallback, Function | undefined>;
  return new Map(
    Object.entries(callbacks).flatMap(([callback, fn]) =>
      fn ? [[callback as ExecutorCallback, fn]] : [],
    ),
  );
}

function unavailable(names: string[], blockers: UnavailableNames): LeftOut {
  const { names: blockedBy, replacements } = blockers;
  return {
    names,
    reason: "unavailable",
    blockedBy,
    explanation: names.every((name) => blockedBy.includes(name))
      ? "The deploy cannot include them."
      : `The deploy cannot include ${blockedBy.join(", ")}, so it includes none of them.`,
    remedy: [
      ...replacements,
      "A callback can use imports and the top-level `const`, `let`, `var`, and `function` declarations of the executor's file, when these use only globals that the platform has. The callback must be written in that file, directly in the trigger or operation or as a top-level `const` or `function`, with no spread after it, and the file must create the executor and its trigger with functions that it imports from `@tailor-platform/sdk`: write `(args) => isLarge(100)(args)` in place of `isLarge(100)`. Otherwise, pass values through `env`",
    ].join("\n"),
  };
}

function buildFailure(error: unknown): string {
  const { errors = [] } = error as Partial<rolldown.BundleError>;
  if (errors.some(({ code }) => code === "INVALID_TLA_FORMAT")) {
    return "a script cannot use `await` at the top level";
  }
  const log = errors[0];
  // What follows the reason names the generated entry or draws the position in a file.
  const [text] = (log ?? (error as Error)).message.split(
    / in \\0| imported from a generated entry|\n/,
  );
  const reason = assertDefined(text, "a split string has a first part").replace(/\.$/, "");
  const { file, line } = log?.loc ?? {};
  return file && !file.startsWith("\0")
    ? `${reason} (${path.relative(process.cwd(), file)}:${line})`
    : reason;
}

async function buildCallbackScript(
  source: string,
  callback: ExecutorCallback,
  params: BuildExecutorCallbacksParams,
): Promise<CallbackScript> {
  const { executor, file, argsExpr, config } = params;
  const code = `(${source})`;
  const expr = `${code}(${argsExpr})`;
  // A bound function has no source to read names from.
  if (parseSync("callback.js", code).errors.length > 0) return { expr };

  const outside = findUndefinedReferences(code, {
    includeGuardedReferences: true,
    builtins: new Set(),
  });
  if (outside.size === 0) return { expr };
  const origins = findOutsideNameOrigins(source, file, outside);
  const unguarded = findUndefinedReferences(code, { builtins: PLATFORM_SCRIPT_GLOBALS });
  const { declared, hiding } = readTopLevelNames(file);
  const names = [...outside].filter((name) => {
    if (origins?.globals.has(name)) return unguarded.has(name);
    const isHidden = origins !== undefined && (hiding.has(name) || origins.enclosing.has(name));
    return isHidden || !PLATFORM_SCRIPT_GLOBALS.has(name);
  });
  if (names.length === 0) return { expr };

  const bindings = collectSourceBindings(file);
  const isOfFile = isWrittenAt(source, file, CALLBACK_PATHS[callback]);
  const blockedBy = names.filter((name) => !isOfFile || !bindings.has(name));
  if (blockedBy.length > 0) {
    return { expr, leftOut: unavailable(names, { names: blockedBy, replacements: [] }) };
  }

  const { imports, declarations, unresolved } = resolveNeededBindings(new Set(names), bindings);
  const { baseDir, dateDefault, decimalDefault } = bundleSettingsOf(config);
  const entryName = `executor-callback:${executor.name}:${callback}`;
  let chunk: rolldown.OutputChunk;
  try {
    chunk = await bundleScriptFunction({
      entryName,
      entryContent: buildMinimalEntryFromResolved(imports, declarations, source),
      sourceFilePath: file,
      tsconfig: await resolveTSConfigWithFallback(baseDir),
      dateDefault,
      decimalDefault,
      plugins: [createSdkBuilderPurePlugin()],
    });
  } catch (error) {
    return {
      expr,
      leftOut: {
        names,
        reason: "buildFailed",
        explanation: `Including them failed: ${buildFailure(error)}.`,
        remedy: "Fix the error, or pass values through `env`",
      },
    };
  }
  const missing = findUnavailableNames(chunk, unresolved, declared);
  if (missing.names.length > 0) return { expr, leftOut: unavailable(names, missing) };
  // The args are evaluated outside the bundle, so its top-level names cannot hide the platform's.
  const bundledExpr = assertParsableExpression(
    `(() => {\nconst module = { exports: {} };\nconst exports = module.exports;\n${chunk.code}\nreturn module.exports.main;\n})()(${argsExpr})`,
    entryName,
  );
  const length = scriptLength(bundledExpr);
  if (length <= MAX_SCRIPT_LENGTH) return { expr: bundledExpr };
  return {
    expr,
    leftOut: {
      names,
      reason: "tooLong",
      explanation: `With them the script would have ${length} characters, and the platform accepts at most ${MAX_SCRIPT_LENGTH}.`,
      remedy: "Use less code from outside the callback, or pass values through `env`",
    },
  };
}

function leftOutWarning(
  callback: ExecutorCallback,
  leftOut: LeftOut,
  params: BuildExecutorCallbacksParams,
): ReportedWarning {
  const { names, reason, blockedBy, explanation, remedy } = leftOut;
  const { executor, file } = params;
  const isCondition = callback === "condition";
  const outcome = isCondition
    ? "the event creates no job, and nothing reports it"
    : callback === "response.body"
      ? "the webhook request fails"
      : "the job fails";
  return {
    warning: {
      type: "executorCallbackNamesUnavailable",
      message: `The \`${callback}\` of executor "${executor.name}" (${path.relative(process.cwd(), file)}) is deployed without names it takes from outside itself: ${names.join(", ")}. ${explanation} If reading one of these names throws, ${outcome}.`,
      suggestion:
        isCondition && "body" in executor.operation
          ? `${remedy}, or check an outside value in the operation's \`body\` instead.`
          : `${remedy}.`,
      context: { executor: executor.name, file, callback, names, reason, blockedBy },
    },
    onceKey: `executorCallbackNamesUnavailable:${file}:${callback}:${reason}:${names.join(",")}`,
  };
}

/**
 * Build the scripts of an executor's callbacks, which the platform runs apart from the executor's
 * file. Each script includes the imports and the declarations of the file that its callback uses;
 * a callback that uses something the script cannot include is sent alone, with a warning.
 * @param params - Executor, its file, and the args expression
 * @returns The scripts, and the warnings to report
 */
export async function buildExecutorCallbacks(
  params: BuildExecutorCallbacksParams,
): Promise<ExecutorCallbacks> {
  const exprs: ExecutorCallbackExprs = {};
  const warnings: ReportedWarning[] = [];
  for (const [callback, fn] of callbacksOf(params.executor)) {
    const { expr, leftOut } = await buildCallbackScript(stringifyFunction(fn), callback, params);
    exprs[callback] = { expr };
    if (leftOut) warnings.push(leftOutWarning(callback, leftOut, params));
  }
  return { exprs, warnings };
}
