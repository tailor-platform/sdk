import * as fs from "node:fs";
import * as path from "pathe";
import { expect } from "vitest";
import { bundleForRun } from "#/cli/function/bundle";
import { type DetectedFunction, detectFunctionType } from "#/cli/function/detect";
import { importBundleMain, linkSdk } from "#/cli/test-helpers/consumer-project";
import { assertDefined } from "#/utils/assert";
import { bundleResolvers } from "../bundler";
import type { TreeshakeOptions } from "#/configure/config/types";
import type { EffectiveDecimalDefault } from "#/runtime/types";

export const resolverBundleModes = ["production", "function run"] as const;

interface ResolverBundleOptions {
  /** `production` bundles as deploy does, `function run` as `tailor function run` does */
  mode: (typeof resolverBundleModes)[number];
  /** Project directory; the SDK is linked into it and the resolver written to its `resolver.mjs` */
  dir: string;
  /** Source of `resolver.mjs`, default-exporting the resolver */
  source: string;
  inlineSourcemap?: boolean;
  bundleTreeshake?: TreeshakeOptions;
  decimalDefault?: EffectiveDecimalDefault;
}

interface BundledResolver {
  detected: DetectedFunction;
  code: string;
}

interface RunnableResolver extends BundledResolver {
  run: (input: unknown) => Promise<unknown>;
}

/**
 * Bundles a resolver written in a temporary consumer project.
 * @param options - The bundling path and the project's resolver
 * @returns The detected resolver and its bundled code
 */
export async function bundleResolver(options: ResolverBundleOptions): Promise<BundledResolver> {
  const { mode, dir, source, inlineSourcemap, bundleTreeshake, decimalDefault } = options;
  linkSdk(dir);
  const sourceFile = path.join(dir, "resolver.mjs");
  fs.writeFileSync(sourceFile, source);
  const detected = await detectFunctionType({ filePath: sourceFile });
  expect(detected.type).toBe("resolver");
  const code =
    mode === "production"
      ? assertDefined(
          (
            await bundleResolvers({
              namespace: "test",
              files: [sourceFile],
              baseDir: dir,
              inlineSourcemap,
              bundleTreeshake,
              decimalDefault,
            })
          ).get(detected.name),
          `resolver "${detected.name}" bundle missing`,
        )
      : (
          await bundleForRun({
            detected,
            sourceFile,
            baseDir: dir,
            inlineSourcemap,
            bundleTreeshake,
            decimalDefault,
            machineUser: { name: "test", id: "test", attributes: null, attributeList: [] },
            workspaceId: "test",
          })
        ).bundledCode;
  return { detected, code };
}

/**
 * Bundles a resolver with {@link bundleResolver} and loads it.
 * @param options - The bundling path and the project's resolver
 * @returns The detected resolver, its bundled code, and `run`, which calls its
 * `main` with the input in the shape the bundling path expects
 */
export async function bundleRunnableResolver(
  options: ResolverBundleOptions,
): Promise<RunnableResolver> {
  const bundled = await bundleResolver(options);
  const main = await importBundleMain({ dir: options.dir, code: bundled.code });
  const run = (input: unknown) =>
    main(options.mode === "production" ? { input, caller: null, env: {} } : input);
  return { ...bundled, run };
}
