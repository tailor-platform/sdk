import { createHash } from "node:crypto";
import * as path from "pathe";
import { CONFIG_FILE_NAME } from "#/cli/args/args";
import { loadConfigFile, type LoadedConfigFile } from "#/cli/config/config-loader";
import { findConfigFile } from "#/cli/config/config-path";
import {
  CONTENT_MAPPER_FILE_NAME,
  KYSELY_FILE_NAME,
  REGISTRY_FILE_NAME,
} from "#/cli/config/tailor-file-extension";
import { beginUserModuleRun } from "#/cli/config/user-modules";
import { errorSummary } from "#/cli/errors/errors";
import {
  generateEnvBody,
  generateTypeDefinitionFromConfig,
  generateTypeDefinitionFromWorkspace,
} from "#/cli/generate/type-generator";
import { readPackageJson } from "#/cli/process/package-json";
import { loadConfigNamespaces, loadWorkspaceNamespaces } from "#/cli/tailordb/tailordb-namespaces";
import { KyselyGeneratorID } from "#/plugin/builtin/kysely-type/index";
import {
  collectKyselyDeclarations,
  generateContentMappedKyselyTypes,
} from "#/plugin/builtin/kysely-type/type-processor";
import { resolvePluginConfig } from "#/plugin/get-plugin-config";
import { collectLoadedFiles } from "./loaded-files";
import { namedExports, type ProjectTypes } from "./named-exports";
import { initializeResult, type ContentMapperHandlers, type PositionEncoding } from "./protocol";

interface OpenProjectParams {
  configFileName: string;
  projectHandle: string;
  options?: Record<string, unknown> | undefined;
}

interface TransformParams {
  fileName: string;
  content: string;
  projectHandle: string;
}

interface Project {
  registryTypes?: string | undefined;
  kyselyTypes?: string | undefined;
  kyselyError?: string | undefined;
  error?: string | undefined;
  namedTypes: string;
}

const KYSELY_PLUGIN_MISSING =
  "kyselyTypePlugin is not configured with contentMapper: true in tailor.config.ts";
const EMPTY_MODULE = "export {};\n";
const PROJECT_DIAGNOSTIC_CODE = 2;
const ATOM_SPAN = 1;
const DEFINITION_FEATURES = (1 << 3) | (1 << 4);
const PROJECT_NOT_OPENED = "The project was not opened; restart the TypeScript server";

function configCandidates(searchFrom: string, foundIn?: string): string[] {
  const candidates: string[] = [];
  for (let dir = searchFrom; dir !== foundIn; dir = path.dirname(dir)) {
    candidates.push(path.join(dir, CONFIG_FILE_NAME));
    if (path.dirname(dir) === dir) break;
  }
  return candidates;
}

export interface Evaluation extends ProjectTypes {
  registryTypes?: string | undefined;
  files: string[];
}

async function kyselyTypesOf(
  loaded: LoadedConfigFile,
): Promise<Pick<Evaluation, "kysely" | "kyselyError">> {
  const { plugins } = loaded;
  const options = resolvePluginConfig(plugins, KyselyGeneratorID);
  if (options?.contentMapper !== true) return {};
  try {
    const loadOptions = { precompileScripts: false };
    const namespaces =
      loaded.kind === "workspace"
        ? await loadWorkspaceNamespaces(loaded.workspace, plugins, loadOptions)
        : (await loadConfigNamespaces(loaded.config, plugins, undefined, loadOptions)).namespaces;
    return {
      kysely: await collectKyselyDeclarations(namespaces, {
        temporal: options.temporal,
        decimal: options.decimal,
      }),
    };
  } catch (error) {
    return { kyselyError: errorSummary(error) };
  }
}

export type EvaluateConfig = (configPath: string) => Promise<Evaluation>;

/**
 * Evaluate `tailor.config.ts` in this process and collect the project files it imports.
 * @param configPath - Path of `tailor.config.ts`
 * @returns The registry types, or the error that stopped the config from loading, and the files imported
 */
export async function evaluateConfigInProcess(configPath: string): Promise<Evaluation> {
  const cwd = process.cwd();
  try {
    process.chdir(path.dirname(configPath));
    beginUserModuleRun();
    const { outcome, files } = await collectLoadedFiles(async () => {
      const loaded = await loadConfigFile(configPath);
      return {
        envBody: generateEnvBody(
          loaded.kind === "workspace" ? loaded.workspace.env : loaded.config.env,
        ),
        registryTypes:
          loaded.kind === "workspace"
            ? generateTypeDefinitionFromWorkspace(loaded.workspace)
            : generateTypeDefinitionFromConfig(loaded.config),
        ...(await kyselyTypesOf(loaded)),
      };
    });
    return outcome.status === "rejected"
      ? { error: errorSummary(outcome.reason), files }
      : { ...outcome.value, files };
  } finally {
    process.chdir(cwd);
  }
}

async function loadProject(
  tsconfigPath: string,
  evaluate: EvaluateConfig,
): Promise<Evaluation & { configPath?: string }> {
  const searchFrom = path.dirname(tsconfigPath);
  const configPath = findConfigFile(searchFrom);
  if (!configPath) {
    return {
      error: `No ${CONFIG_FILE_NAME} found in ${searchFrom} or its parent directories`,
      files: configCandidates(searchFrom),
    };
  }
  const result = await evaluate(configPath);
  return {
    ...result,
    configPath,
    files: [...configCandidates(searchFrom, path.dirname(configPath)), configPath, ...result.files],
  };
}

function typesOf(
  fileName: string,
  project: Project | undefined,
): { text: string; problem?: string | undefined } {
  if (!project) return { text: EMPTY_MODULE, problem: PROJECT_NOT_OPENED };
  if (fileName === CONTENT_MAPPER_FILE_NAME) return { text: project.namedTypes };
  if (project.registryTypes === undefined) {
    return { text: EMPTY_MODULE, problem: project.error ?? PROJECT_NOT_OPENED };
  }
  if (fileName === REGISTRY_FILE_NAME) return { text: project.registryTypes };
  if (fileName !== KYSELY_FILE_NAME) return { text: EMPTY_MODULE };
  return project.kyselyTypes === undefined
    ? { text: EMPTY_MODULE, problem: project.kyselyError ?? KYSELY_PLUGIN_MISSING }
    : { text: project.kyselyTypes };
}

/**
 * Create the handlers of the content mapper that types `.tailor` files for
 * TypeScript from the project's `tailor.config.ts`.
 * @param evaluate - Evaluates the config
 * @returns A handler for each method of the content mapper protocol
 */
export function createContentMapperHandlers(evaluate: EvaluateConfig): ContentMapperHandlers {
  let encoding: PositionEncoding = "utf-16";
  const projects = new Map<string, Project>();
  const lastWatchedFiles = new Map<string, string[]>();
  const position = (content: string, offset: number): number =>
    encoding === "utf-16" ? offset : Buffer.byteLength(content.slice(0, offset));

  return {
    initialize(params) {
      const result = initializeResult(params);
      encoding = result.positionEncoding;
      return result;
    },

    async openProject(params) {
      const { configFileName, projectHandle, options } = params as OpenProjectParams;
      const loaded = await loadProject(configFileName, evaluate);
      const watched = new Set(loaded.files);
      let failed = !!(loaded.error || loaded.kyselyError);
      const named = await namedExports(configFileName, options, loaded, async (file) => {
        const reference = await loadProject(file, evaluate);
        for (const dependency of reference.files) watched.add(dependency);
        if (reference.error || reference.kyselyError) failed = true;
        return reference;
      });
      for (const file of named.watchedFiles) watched.add(file);
      if (failed) {
        for (const file of lastWatchedFiles.get(configFileName) ?? []) watched.add(file);
      }
      const watchedFiles = [...watched];
      lastWatchedFiles.set(configFileName, watchedFiles);
      const project: Project = {
        registryTypes: loaded.registryTypes,
        kyselyTypes: loaded.kysely && generateContentMappedKyselyTypes(loaded.kysely),
        kyselyError: loaded.kyselyError,
        error: loaded.error,
        namedTypes: named.text,
      };
      const { version } = await readPackageJson();
      const identity = createHash("sha256")
        .update(JSON.stringify([version, loaded.configPath, project, named.diagnostics]))
        .digest("hex");
      projects.set(projectHandle, project);
      return {
        configIdentity: identity,
        watchedFiles,
        optionDiagnostics: named.diagnostics,
      };
    },

    transform(params) {
      const { fileName, content, projectHandle } = params as TransformParams;
      const project = projects.get(projectHandle);
      const { text, problem } = typesOf(path.basename(fileName), project);
      return {
        extension: ".ts",
        text,
        diagnostics:
          problem === undefined
            ? []
            : [{ messageText: problem, start: 0, length: 0, code: PROJECT_DIAGNOSTIC_CODE }],
        mappings: [
          [
            0,
            position(text, text.length),
            0,
            position(content, content.length),
            ATOM_SPAN,
            DEFINITION_FEATURES,
          ],
        ],
      };
    },

    closeProject(params) {
      projects.delete((params as { projectHandle: string }).projectHandle);
      return {};
    },
  };
}
