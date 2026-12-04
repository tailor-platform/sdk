import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { extractEmbeddedGraph } from "./viewer";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
const cliEntry = path.join(packageRoot, "bin/cli.mjs");
const exampleRoot = path.join(packageRoot, "../../example");
const CLI_TEST_TIMEOUT_MS = 60_000;

function runCli(args: string[]) {
  if (!existsSync(path.join(packageRoot, "dist/cli.js"))) {
    throw new Error(
      "packages/sdk-plugin-architecture is not built. Run `pnpm --filter @tailor-platform/sdk-plugin-architecture build` first.",
    );
  }
  return spawnSync(process.execPath, [cliEntry, ...args], {
    cwd: exampleRoot,
    encoding: "utf8",
    env: { PATH: process.env.PATH, FORCE_COLOR: "0" },
    maxBuffer: 64 * 1024 * 1024,
  });
}

describe("tailor-architecture export", () => {
  test(
    "prints the graph as JSON",
    () => {
      const result = runCli(["export"]);

      expect(result.status).toBe(0);
      const graph = JSON.parse(result.stdout);
      expect(graph.version).toBe(1);
      expect(graph.nodes.length).toBeGreaterThan(0);
    },
    CLI_TEST_TIMEOUT_MS,
  );

  test(
    "prints a self-contained HTML viewer with --html",
    () => {
      const result = runCli(["export", "--html"]);

      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/^<!doctype html>/i);
      expect(extractEmbeddedGraph(result.stdout)?.version).toBe(1);
    },
    CLI_TEST_TIMEOUT_MS,
  );

  test(
    "writes to a file with -o instead of printing",
    () => {
      const dir = mkdtempSync(path.join(tmpdir(), "architecture-export-"));
      try {
        const output = path.join(dir, "graph.json");
        const result = runCli(["export", "-o", output]);

        expect(result.status).toBe(0);
        expect(result.stdout).toBe("");
        expect(JSON.parse(readFileSync(output, "utf8")).version).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    CLI_TEST_TIMEOUT_MS,
  );
});
