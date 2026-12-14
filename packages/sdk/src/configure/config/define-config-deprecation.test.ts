import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import ts from "typescript";
import { describe, expect, test } from "vitest";
import { consumerCompilerOptions } from "#/utils/test-helpers/type-check";

const SDK_SRC = join(import.meta.dirname, "..", "..");

const DEPRECATED_CODES = new Set([6385, 6386, 6387]);

function deprecatedLines(probe: string): number[] {
  using project = tempDir("tailor-define-config-deprecation-");
  const { dir } = project;
  const probeFile = join(dir, "probe.ts");
  writeFileSync(probeFile, probe);

  const options: ts.CompilerOptions = {
    ...consumerCompilerOptions,
    lib: ["lib.es2022.d.ts"],
    paths: { "@tailor-platform/sdk": [join(SDK_SRC, "configure", "index.ts")] },
  };
  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [probeFile],
    getScriptVersion: () => "1",
    getScriptSnapshot: (fileName) =>
      ts.sys.fileExists(fileName)
        ? ts.ScriptSnapshot.fromString(ts.sys.readFile(fileName) ?? "")
        : undefined,
    getCurrentDirectory: () => dir,
    getCompilationSettings: () => options,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists,
    readFile: ts.sys.readFile,
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
  };
  const service = ts.createLanguageService(host);
  const sourceFile = ts.createSourceFile(probeFile, probe, consumerCompilerOptions.target);
  return service
    .getSuggestionDiagnostics(probeFile)
    .filter((diagnostic) => DEPRECATED_CODES.has(diagnostic.code))
    .map((diagnostic) => ts.getLineAndCharacterOfPosition(sourceFile, diagnostic.start).line + 1);
}

describe("defineConfig idp deprecation", () => {
  test("reports the array form of idp as deprecated and leaves the single form alone", () => {
    const probe = [
      'import { defineConfig, defineIdp } from "@tailor-platform/sdk";',
      'const idp = defineIdp("my-idp", { clients: ["my-client"] });',
      'export const single = defineConfig({ name: "a", idp });',
      'export const external = defineConfig({ name: "a", idp: { name: "shared-idp", external: true } });',
      'export const none = defineConfig({ name: "a" });',
      'export const array = defineConfig({ name: "a", idp: [idp] });',
      "declare const enabled: boolean;",
      'export const either = defineConfig({ name: "a", idp: enabled ? [idp] : undefined });',
    ].join("\n");

    expect(deprecatedLines(probe)).toEqual([6]);
  }, 15_000);
});
