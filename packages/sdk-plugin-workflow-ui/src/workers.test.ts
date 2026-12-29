import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { describe, expect, test, vi } from "vitest";
import { createWorkerRunner } from "./workers";

vi.mock("node:worker_threads", () => ({
  Worker: class {
    on() {}
    postMessage() {}
  },
}));

describe("createWorkerRunner", () => {
  test("listens for the process exit once however many runs are going", () => {
    const before = process.listenerCount("exit");
    const start = createWorkerRunner(tempDirForTest("workflow-build-"));

    for (let i = 0; i < 11; i++) start({ file: "/f", job: "j" }, () => {});

    expect(process.listenerCount("exit") - before).toBeLessThanOrEqual(1);
  });
});
