import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SCRIPT_SNAPSHOT_FILE_NAME } from "#/cli/function/script-scaffold";
import { silenceLogger } from "#/cli/shared/test-helpers/silence-logger";
import { writeWorkspaceProject } from "#/cli/shared/test-helpers/workspace-config";
import { scaffoldCommand } from "./scaffold";

describe("function scaffold with a workspace config", () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = tempDirForTest(".workspace-script-", { parent: import.meta.dirname });
    configPath = writeWorkspaceProject(dir);
    vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", path.join(dir, ".tailor"));
    silenceLogger("log", "info", "success", "warn", "debug");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("scaffolds a script from the local tables of a namespace no application lists", async () => {
    const scriptPath = path.join(dir, "scripts", "fix.ts");

    const result = await runCommand(scaffoldCommand, [
      scriptPath,
      "--config",
      configPath,
      "--namespace",
      "ledger-db",
    ]);

    expect(result.error).toBeUndefined();
    const snapshot = JSON.parse(
      fs.readFileSync(path.join(dir, "scripts", SCRIPT_SNAPSHOT_FILE_NAME), "utf-8"),
    );
    expect(snapshot.namespace).toBe("ledger-db");
    expect(Object.keys(snapshot.tables)).toEqual(["Entry"]);
  });
});
