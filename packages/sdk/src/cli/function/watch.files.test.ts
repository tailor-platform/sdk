import * as fs from "node:fs";
import { setTimeout } from "node:timers/promises";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { executeScriptReportingStart } from "#/cli/function/script-executor";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { assertDefined } from "#/utils/assert";
import { detectFunctionType } from "./detect";
import { startFunctionRunWatch, type FunctionRunWatch, type FunctionRunWatchEvent } from "./watch";
import type { FunctionRunTarget } from "./run-function";

vi.mock("#/cli/function/script-executor", () => ({ executeScriptReportingStart: vi.fn() }));
vi.mock("#/cli/config/user-modules", () => ({ beginUserModuleRun: vi.fn() }));
vi.mock("./detect", () => ({ detectFunctionType: vi.fn() }));

const WAIT = { timeout: 10_000 };
const QUIET_MS = 500;

describe("startFunctionRunWatch on the real file system", { timeout: 30_000 }, () => {
  let cwd: string;
  let running: FunctionRunWatch | undefined;

  aroundEach(async (runTest) => {
    using tmp = tempCwd("function-run-watch-files-");
    cwd = tmp.dir;
    vi.mocked(detectFunctionType).mockReset().mockResolvedValue({ type: "plain", name: "fn" });
    vi.mocked(executeScriptReportingStart)
      .mockReset()
      .mockResolvedValue({ success: true, logs: "", result: "{}" });
    try {
      await runTest();
    } finally {
      await running?.close();
      running = undefined;
    }
  });

  async function start(functionFile: string, source = "export default async () => ({});\n") {
    const filePath = path.join(cwd, functionFile);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source);
    const events: FunctionRunWatchEvent[] = [];
    running = await startFunctionRunWatch({
      target: {
        filePath,
        jobName: undefined,
        config: { path: path.join(cwd, "tailor.config.ts") } as FunctionRunTarget["config"],
        client: mockOperatorClient({}),
        workspaceId: "ws-1",
        authNamespace: "auth",
        machineUser: { name: "admin", id: "mu-1", attributes: null, attributeList: [] },
      },
      argFile: undefined,
      initialArg: undefined,
      signal: undefined,
      onEvent: (event) => events.push(event),
    });
    await vi.waitFor(() => expect(events.map((event) => event.type)).toContain("finished"), WAIT);
    // Late events of the files written above can still queue a run.
    let seen = 0;
    while (seen !== events.length) {
      seen = events.length;
      await setTimeout(QUIET_MS);
    }
    const ready = assertDefined(
      events.find((event) => event.type === "ready"),
      "no ready event",
    );
    return { filePath, argFile: ready.argFile };
  }

  test("runs again with the new value after the temporary argument file is saved", async () => {
    const { argFile } = await start("fn.ts");

    fs.writeFileSync(argFile, '{"b":2}');

    await vi.waitFor(
      () =>
        expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
          expect.objectContaining({ arg: { b: 2 } }),
        ),
      WAIT,
    );
  });

  test("runs again after a function file in a dot directory of the project is saved", async () => {
    const { filePath } = await start(".scripts/fn.ts");

    fs.writeFileSync(filePath, "export default async () => ({ b: 2 });\n");

    await vi.waitFor(() => expect(executeScriptReportingStart).toHaveBeenCalledTimes(2), WAIT);
  });

  test("runs again with the new value after an imported file of short constants is saved", async () => {
    const limits = path.join(cwd, "limits.ts");
    fs.writeFileSync(limits, "export const LIMIT = 10;\n");
    await start(
      "fn.ts",
      `import { LIMIT } from "./limits";\nexport default async () => ({ limit: LIMIT });\n`,
    );

    fs.writeFileSync(limits, `export const LIMIT = "SAVED_LIMIT";\n`);

    await vi.waitFor(
      () =>
        expect(executeScriptReportingStart).toHaveBeenLastCalledWith(
          expect.objectContaining({ code: expect.stringContaining("SAVED_LIMIT") }),
        ),
      WAIT,
    );
  });
});
