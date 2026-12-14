import type { GenerateUserTypesResult } from "#/cli/generate/type-generator";

/** A file that a plugin's generation hook returned. */
export interface GeneratedPluginFile {
  /** The ID of the plugin whose hook returned the file */
  plugin: string;
  /** The file's absolute path */
  path: string;
  /** `false` when the file sets `skipIfExists` and already existed */
  written: boolean;
}

/**
 * What `generate()` reports while it runs, discriminated by `type`:
 * - `typeDefinitionsGenerated`: the user type definitions were generated, as the result's `typeDefinitions` reports them.
 * - `generationStarted`: the services of the config at `configPath` start loading; `application` names the application they belong to, and is left out for a workspace config that does not define exactly one application with `defineApp()`.
 * - `pluginFilesWritten`: the files a plugin's generation hook returned were written, or kept when they set `skipIfExists` and already existed; `files` lists them as the result does. A plugin whose hooks run in several phases reports once per phase.
 */
export type GenerateProgressEvent =
  | { type: "typeDefinitionsGenerated"; typeDefinitions: GenerateUserTypesResult }
  | { type: "generationStarted"; configPath: string; application?: string }
  | { type: "pluginFilesWritten"; plugin: string; files: GeneratedPluginFile[] };

export type GenerateOptions = {
  configPath?: string | undefined;
  /**
   * Receives what the generation does while it runs. A promise it returns is not awaited. An error
   * it throws, or a rejection of that promise, is logged as a warning, once per call, and does not
   * change what the call does or returns.
   */
  onProgress?: ((event: GenerateProgressEvent) => void) | undefined;
};
