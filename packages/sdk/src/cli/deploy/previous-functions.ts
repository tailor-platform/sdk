import { errorToJson } from "#/cli/errors/error-json";
import { CLIError } from "#/cli/errors/errors";
import { type FunctionsKeptReason, reportWarning, type WarningError } from "#/cli/errors/warnings";
import { type FunctionScript, readFunctionScript } from "#/cli/function/function-script-download";
import { createApplyLimiter } from "#/cli/platform/apply-concurrency";
import { type OperatorClient, retryStreamingRead } from "#/cli/platform/client";
import { type DeploymentSource, sourceApplicationName, sourcePath } from "./deployment-target";
import {
  computeContentHash,
  type FunctionUpload,
  type planFunctionRegistry,
  uploadFunctionScript,
} from "./function-registry";
import { deploySignal, isDeployAbortReason } from "./signal";
import { isMigrationStateAsPlanned, type planTailorDB, type PreviousFunctions } from "./tailordb";
import type { ConfigServices } from "#/cli/services/application";

const KEPT_REASONS: Record<FunctionsKeptReason, string> = {
  checkpointChanged:
    "Another deploy may be migrating the tables, so the code the functions had before this deploy was not put back.",
  checkpointUnreadable:
    "Could not check whether another deploy is migrating the tables, so the code the functions had before this deploy was not put back.",
  deployStopped:
    "The deploy was stopped before it could put back the code the functions had before it.",
  earlierDeploy:
    "An earlier deploy left the migration in progress and may have replaced the code that fits the tables, so the code the functions had before this deploy was not put back.",
  tablesChanged:
    "This deploy also made table changes that stay, so the code the functions had before it was not put back.",
  uploadFailed: "Could not put back the code the functions had before this deploy.",
};

const PREVIOUS_CODE_FITS: ReadonlySet<FunctionsKeptReason> = new Set([
  "deployStopped",
  "uploadFailed",
]);

type PlannedDeployment = {
  readonly source: DeploymentSource;
  readonly application: Pick<ConfigServices, "externalTailorDBNamespaces">;
  readonly functionRegistry: Pick<Awaited<ReturnType<typeof planFunctionRegistry>>, "changeSet">;
  readonly tailorDB: Awaited<ReturnType<typeof planTailorDB>>;
};

type KeptCauses = {
  error?: WarningError | undefined;
  errors?: Record<string, WarningError>;
};

type ReplacedFunctions = {
  uploads: FunctionUpload[];
  sent: Set<string>;
};

/**
 * Read the code of every function a deploy with pending migrations updates, before it updates any.
 * @param client - Operator client instance
 * @param deployments - Planned deployments
 * @returns The code, or undefined when no migration is pending
 */
export async function readPreviousFunctions(
  client: OperatorClient,
  deployments: ReadonlyArray<PlannedDeployment>,
): Promise<DeployPreviousFunctions | undefined> {
  if (deployments.every((d) => d.tailorDB.context.pendingMigrations.length === 0)) return undefined;
  const limit = createApplyLimiter();
  const replaced = await Promise.all(
    deployments.map(async (deployment) => {
      const uploads = await Promise.all(
        deployment.functionRegistry.changeSet.updates.map((update) =>
          limit(() => readCurrentCode(client, update)),
        ),
      );
      return [deployment, { uploads, sent: new Set<string>() }] as const;
    }),
  );
  deploySignal()?.throwIfAborted();
  return new DeployPreviousFunctions(client, new Map(replaced));
}

async function readCurrentCode(
  client: OperatorClient,
  update: FunctionUpload,
): Promise<FunctionUpload> {
  const { name, workspaceId } = update;
  let script: FunctionScript;
  try {
    script = await retryStreamingRead(
      () => readFunctionScript({ client, workspaceId, name }),
      deploySignal(),
    );
  } catch (error) {
    deploySignal()?.throwIfAborted();
    throw unreadableCodeError(name, error instanceof Error ? error.message : String(error), error);
  }
  const { content, record } = script;
  const scriptContent = content?.toString("utf-8");
  if (scriptContent === undefined || record?.contentHash !== computeContentHash(scriptContent)) {
    throw unreadableCodeError(name, "the content received does not match its recorded hash");
  }
  const { contentHash, description } = record;
  return { ...update, entry: { name, scriptContent, contentHash, description } };
}

function unreadableCodeError(name: string, reason: string, cause?: unknown) {
  return CLIError({
    code: "DEPLOY_FUNCTION_CODE_UNREADABLE",
    message: `Could not read the current code of function "${name}": ${reason}`,
    details:
      "The deploy puts this code back when a TailorDB migration fails, so it stopped before it changed any function or table.",
    suggestion:
      "Run the deployment again. If it keeps failing, check that your account may read the function's code.",
    context: { function: name },
    cause,
  });
}

/** The code each config's functions had before a deploy, until the deploy keeps its own or fails. */
class DeployPreviousFunctions {
  readonly #client: OperatorClient;
  readonly #deployments: ReadonlyArray<PlannedDeployment>;
  readonly #replaced: Map<PlannedDeployment, ReplacedFunctions>;
  readonly #finished = new Set<PlannedDeployment>();
  /**
   * Namespaces whose tables have yet to change, with the last pending migration of each that has
   * one.
   */
  readonly #awaited: Map<string, number | undefined>;
  /** Namespaces whose tables the deploy changed in a way no rollback reverts. */
  readonly #changedNamespaces = new Set<string>();
  readonly #limit = createApplyLimiter();

  constructor(client: OperatorClient, replaced: Map<PlannedDeployment, ReplacedFunctions>) {
    this.#client = client;
    this.#deployments = [...replaced.keys()];
    this.#replaced = replaced;
    this.#awaited = new Map(
      this.#deployments.flatMap(({ tailorDB: { changeSet, context } }) => [
        ...[
          ...changeSet.type.creates,
          ...changeSet.type.updates.filter((update) => !update.forcedBySdkVersion),
        ].map(({ request }) => [request.namespaceName ?? "", undefined] as const),
        ...context.pendingMigrations.map(({ namespace, number }) => [namespace, number] as const),
      ]),
    );
  }

  /**
   * Where the registration of a config's functions records the updates that may have replaced code.
   * @param deployment - The config's deployment
   * @returns Names of the updated functions
   */
  sentUpdatesOf(deployment: PlannedDeployment): Set<string> | undefined {
    return this.#replaced.get(deployment)?.sent;
  }

  /**
   * Start a config's TailorDB apply.
   * @param deployment - The config's deployment
   * @returns The previous code of its functions
   */
  startTables(deployment: PlannedDeployment): PreviousFunctions {
    return {
      restore: async ({ namespace }) => {
        const unchecked = this.#using(namespace).filter(
          (d) => d === deployment || d.tailorDB.context.pendingMigrations.length === 0,
        );
        await Promise.all(unchecked.map((d) => this.#restore(d)));
      },
      keep: ({ namespace }, reason, error) => {
        for (const d of this.#using(namespace)) this.#keep(d, reason, error);
      },
      migrated: ({ namespace, number }) => {
        this.#changedNamespaces.add(namespace);
        if (this.#awaited.get(namespace) === number) this.#awaited.delete(namespace);
      },
      tablesChanged: (namespace) => {
        this.#changedNamespaces.add(namespace);
        this.#awaited.delete(namespace);
      },
    };
  }

  /**
   * Finish a config's TailorDB apply.
   * @param deployment - The config's deployment
   */
  finishTables(deployment: PlannedDeployment): void {
    this.#finished.add(deployment);
    for (const { namespace } of deployment.tailorDB.context.tailorDBInputs) {
      this.#awaited.delete(namespace);
    }
  }

  /** Bring back the code of every config that the failure of the deploy leaves on its earlier tables. */
  async settleAfterFailure(): Promise<void> {
    for (const deployment of this.#deployments) {
      if (!this.#replaced.has(deployment) || this.#fitsNewCode(deployment)) continue;
      if (this.#usesChangedTables(deployment)) this.#keep(deployment, "tablesChanged");
      else if (deploySignal()?.aborted) this.#keep(deployment, "deployStopped");
      else await this.#restoreUnlessMigrating(deployment);
    }
  }

  async #restoreUnlessMigrating(deployment: PlannedDeployment): Promise<void> {
    const used = usedNamespaces(deployment);
    try {
      for (const { tailorDB } of this.#deployments) {
        if (await isMigrationStateAsPlanned(this.#client, tailorDB, used)) continue;
        this.#keep(deployment, "checkpointChanged");
        return;
      }
    } catch (error) {
      this.#keep(deployment, "checkpointUnreadable", error);
      return;
    }
    await this.#restore(deployment);
  }

  async #restore(deployment: PlannedDeployment): Promise<void> {
    if (this.#usesChangedTables(deployment)) {
      this.#keep(deployment, "tablesChanged");
      return;
    }
    const { uploads, sent } = this.#take(deployment);
    const failures = new Map<string, unknown>();
    await Promise.all(
      uploads
        .filter(({ name }) => sent.has(name))
        .map((upload) =>
          this.#limit(async () => {
            try {
              await uploadFunctionScript(this.#client, upload, false);
            } catch (error) {
              failures.set(upload.name, error);
            }
          }),
        ),
    );
    const functions = [...failures.keys()];
    if ([...failures.values()].some(isDeployAbortReason)) {
      warnKept(deployment, "deployStopped", functions);
      return;
    }
    const errors = Object.fromEntries(
      [...failures].map(([name, error]) => [name, errorToJson(error).error]),
    );
    warnKept(deployment, "uploadFailed", functions, { errors });
  }

  #keep(deployment: PlannedDeployment, reason: FunctionsKeptReason, error?: unknown): void {
    warnKept(deployment, reason, [...this.#take(deployment).sent], {
      error: error === undefined ? undefined : errorToJson(error).error,
    });
  }

  #take(deployment: PlannedDeployment): ReplacedFunctions {
    const replaced = this.#replaced.get(deployment);
    this.#replaced.delete(deployment);
    return replaced ?? { uploads: [], sent: new Set() };
  }

  #using(namespace: string): PlannedDeployment[] {
    return [...this.#replaced.keys()].filter((d) => usedNamespaces(d).has(namespace));
  }

  #fitsNewCode(deployment: PlannedDeployment): boolean {
    const { pendingMigrations } = deployment.tailorDB.context;
    return (
      (this.#finished.has(deployment) || pendingMigrations.length > 0) &&
      [
        ...pendingMigrations.map(({ namespace }) => namespace),
        ...deployment.application.externalTailorDBNamespaces,
      ].every((namespace) => !this.#awaited.has(namespace))
    );
  }

  #usesChangedTables(deployment: PlannedDeployment): boolean {
    return [...usedNamespaces(deployment)].some((name) => this.#changedNamespaces.has(name));
  }
}

function usedNamespaces({ application, tailorDB }: PlannedDeployment): ReadonlySet<string> {
  return new Set([
    ...tailorDB.context.tailorDBInputs.map(({ namespace }) => namespace),
    ...application.externalTailorDBNamespaces,
  ]);
}

function warnKept(
  deployment: PlannedDeployment,
  reason: FunctionsKeptReason,
  functions: string[],
  causes: KeptCauses = {},
): void {
  if (functions.length === 0) return;
  const { error, errors = {} } = causes;
  const failures = [...(error ? [error] : []), ...Object.values(errors)].map((e) => e.message);
  reportWarning({
    type: "functionsKeepNewCode",
    message: [
      KEPT_REASONS[reason],
      `These functions run this deploy's code although not every migration or table change is applied, so they can fail: ${functions.join(", ")}.`,
      ...new Set(failures),
    ].join(" "),
    suggestion: PREVIOUS_CODE_FITS.has(reason)
      ? "Fix the failure and deploy again. To bring the earlier code back until then, once the tables have their earlier schema, deploy the source from before the migration was added."
      : "Fix the failure and deploy again.",
    context: {
      reason,
      application: sourceApplicationName(deployment.source),
      configPath: sourcePath(deployment.source),
      functions,
      ...causes,
    },
  });
}
