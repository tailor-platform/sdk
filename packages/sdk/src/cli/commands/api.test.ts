import { runCommand } from "@politty/zod";
import { aroundAll, aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import { userAgent } from "#/cli/platform/user-agent";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { apiCall, apiCommand } from "./api";
import type * as userAgentModule from "#/cli/platform/user-agent";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

vi.mock("#/cli/platform/user-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof userAgentModule>();
  return { ...actual, userAgent: vi.fn(actual.userAgent) };
});

const fetchMock = vi.fn();

function getRawRequestBody(): string {
  const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
  return options.body as string;
}

function getRequestBody(): Record<string, unknown> {
  return JSON.parse(getRawRequestBody());
}

function mockConfigWith(config: Record<string, unknown>): void {
  vi.mocked(loadConfigFile).mockResolvedValue({
    kind: "config",
    config: { name: "my-app", path: "/fake", ...config },
    plugins: [],
  });
}

describe("api command body auto-injection", () => {
  aroundAll(async (runSuite) => {
    vi.stubGlobal("fetch", fetchMock);
    await runSuite();
    vi.unstubAllGlobals();
  });

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    fetchMock.mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ result: "ok" }),
    });
    await runTest();
    vi.unstubAllEnvs();
  });

  describe("profile config precedence", () => {
    test("uses env access tokens even when the selected profile config cannot be loaded", async () => {
      vi.stubEnv("TAILOR_PLATFORM_TOKEN", "env-token");
      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ result: "ok" }),
      });

      const result = await apiCall({ profile: "missing", endpoint: "Ping" });

      expect(result).toEqual({ status: 200, data: { result: "ok" } });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("https://api.tailor.tech/tailor.v1.OperatorService/Ping");
      expect((options.headers as Record<string, string>).Authorization).toBe("Bearer env-token");
    });

    test("does not suppress profile config errors for empty env access tokens", async () => {
      vi.stubEnv("TAILOR_PLATFORM_TOKEN", "");

      await expect(apiCall({ profile: "missing", endpoint: "Ping" })).rejects.toThrow(
        'Profile "missing" not found',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("workspaceId injection", () => {
    test("should inject workspaceId when endpoint requires it and body does not have it", async () => {
      await runCommand(apiCommand, ["GetFunctionExecution", "-b", '{"executionId":"exec-1"}']);

      const body = getRequestBody();
      expect(body.workspaceId).toBe(testWorkspaceId);
      expect(body.executionId).toBe("exec-1");
    });

    test("should not override workspaceId when already present in body", async () => {
      await runCommand(apiCommand, [
        "GetFunctionExecution",
        "-b",
        '{"workspaceId":"user-specified","executionId":"exec-1"}',
      ]);

      expect(getRequestBody().workspaceId).toBe("user-specified");
    });

    test("should skip injection when workspaceId cannot be resolved", async () => {
      vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", undefined);

      await runCommand(apiCommand, ["GetFunctionExecution", "-b", '{"executionId":"exec-1"}']);

      const body = getRequestBody();
      expect(body.workspaceId).toBeUndefined();
      expect(body.executionId).toBe("exec-1");
    });

    test("should not inject workspaceId for endpoints that do not require it", async () => {
      await runCommand(apiCommand, ["Ping"]);

      expect(getRequestBody().workspaceId).toBeUndefined();
    });
  });

  describe("namespaceName injection", () => {
    test("should inject namespaceName for Auth endpoint from config", async () => {
      mockConfigWith({ auth: { name: "my-auth" } });

      await runCommand(apiCommand, ["GetAuthService"]);

      const body = getRequestBody();
      expect(body.namespaceName).toBe("my-auth");
      expect(body.workspaceId).toBe(testWorkspaceId);
    });

    test("should inject namespaceName for TailorDB endpoint when single namespace", async () => {
      mockConfigWith({ db: { "my-db": { files: [] } } });

      await runCommand(apiCommand, ["ListTailorDBTypes"]);

      expect(getRequestBody().namespaceName).toBe("my-db");
    });

    test("should not inject namespaceName for TailorDB when multiple namespaces", async () => {
      mockConfigWith({ db: { "db-1": { files: [] }, "db-2": { files: [] } } });

      await runCommand(apiCommand, ["ListTailorDBTypes"]);

      expect(getRequestBody().namespaceName).toBeUndefined();
    });

    test("should inject namespaceName for IdP endpoint when single IdP", async () => {
      mockConfigWith({ idp: [{ name: "my-idp" }] });

      await runCommand(apiCommand, ["GetIdPService"]);

      expect(getRequestBody().namespaceName).toBe("my-idp");
    });

    test("should inject namespaceName for IdP endpoint when idp is a single config", async () => {
      mockConfigWith({ idp: { name: "my-idp" } });

      await runCommand(apiCommand, ["GetIdPService"]);

      expect(getRequestBody().namespaceName).toBe("my-idp");
    });

    test("should inject namespaceName for Pipeline endpoint when single resolver namespace", async () => {
      mockConfigWith({ resolver: { "my-pipeline": { files: [] } } });

      await runCommand(apiCommand, ["GetPipelineService"]);

      expect(getRequestBody().namespaceName).toBe("my-pipeline");
    });

    test("should not override namespaceName when already present in body", async () => {
      mockConfigWith({ auth: { name: "my-auth" } });

      await runCommand(apiCommand, ["GetAuthService", "-b", '{"namespaceName":"custom-ns"}']);

      expect(getRequestBody().namespaceName).toBe("custom-ns");
    });

    test("should skip namespaceName injection when config loading fails", async () => {
      vi.mocked(loadConfigFile).mockRejectedValue(new Error("config not found"));

      await runCommand(apiCommand, ["GetAuthService"]);

      const body = getRequestBody();
      expect(body.namespaceName).toBeUndefined();
      expect(body.workspaceId).toBe(testWorkspaceId);
    });
  });

  describe("response output stream", () => {
    test("writes JSON response to stdout, not stderr", async () => {
      using stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      using stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ result: "ok", value: 42 }),
      });

      await runCommand(apiCommand, ["Ping"]);

      const stdoutContent = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      const stderrContent = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(stdoutContent).toContain('"result"');
      expect(stdoutContent).toContain('"ok"');
      expect(stderrContent).not.toContain('"result"');
    });

    test("in jsonMode writes JSON response to stdout", async () => {
      using stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      using stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      using consoleLogSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      using _jsonMode = vi.spyOn(logger, "jsonMode", "get").mockReturnValue(true);
      fetchMock.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ result: "ok", value: 42 }),
      });

      await runCommand(apiCommand, ["Ping"]);

      const stdoutContent = stdoutSpy.mock.calls.map((c) => String(c[0])).join("");
      const consoleContent = consoleLogSpy.mock.calls.map((c) => String(c[0])).join("");
      const allStdout = stdoutContent + consoleContent;
      const stderrContent = stderrSpy.mock.calls.map((c) => String(c[0])).join("");
      expect(allStdout).toContain('"result"');
      expect(allStdout).toContain('"ok"');
      expect(stderrContent).not.toContain('"result"');
    });
  });

  describe("body parsing guards", () => {
    test("should pass through non-object JSON body without attempting injection", async () => {
      await runCommand(apiCommand, ["GetFunctionExecution", "-b", '"just-a-string"']);

      expect(getRawRequestBody()).toBe('"just-a-string"');
    });

    test("should pass through invalid JSON body without attempting injection", async () => {
      await runCommand(apiCommand, ["GetFunctionExecution", "-b", "not-json"]);

      expect(getRawRequestBody()).toBe("not-json");
    });

    test("should not resolve workspaceId when body already contains it", async () => {
      await runCommand(apiCommand, [
        "GetFunctionExecution",
        "-b",
        '{"workspaceId":"ws-provided","executionId":"exec-1"}',
      ]);

      expect(getRequestBody().workspaceId).toBe("ws-provided");
    });
  });

  describe("--field option", () => {
    test("should set a flat field into the body", async () => {
      await runCommand(apiCommand, ["GetFunctionExecution", "-f", "executionId=exec-1"]);

      const body = getRequestBody();
      expect(body.executionId).toBe("exec-1");
      expect(body.workspaceId).toBe(testWorkspaceId);
    });

    test("should set nested fields via dotted keys", async () => {
      await runCommand(apiCommand, [
        "GetFunctionExecution",
        "-f",
        "a.b.c=hello",
        "-f",
        "a.b.d=world",
      ]);

      expect(getRequestBody().a).toEqual({ b: { c: "hello", d: "world" } });
    });

    test("should let --field override matching keys in --body", async () => {
      await runCommand(apiCommand, [
        "GetFunctionExecution",
        "-b",
        '{"executionId":"from-body"}',
        "-f",
        "executionId=from-field",
      ]);

      expect(getRequestBody().executionId).toBe("from-field");
    });

    test("should destructively overwrite a non-object body value with a nested --field", async () => {
      await runCommand(apiCommand, ["GetFunctionExecution", "-b", '{"a":"str"}', "-f", "a.b=baz"]);

      expect(getRequestBody().a).toEqual({ b: "baz" });
    });

    test("should skip workspaceId auto-injection when supplied via --field", async () => {
      await runCommand(apiCommand, [
        "GetFunctionExecution",
        "-f",
        "workspaceId=ws-x",
        "-f",
        "executionId=exec-1",
      ]);

      expect(getRequestBody().workspaceId).toBe("ws-x");
    });

    test.each([
      [
        "should error when --field is combined with a non-object --body",
        ["-b", '"just-a-string"', "-f", "executionId=exec-1"],
      ],
      ["should reject malformed --field values", ["-f", "no-equals"]],
      ["should reject empty dotted segments in --field key", ["-f", "a..b=x"]],
    ] as const)("%s", async (_name, args) => {
      const result = await runCommand(apiCommand, ["GetFunctionExecution", ...args]);

      expect(result.success).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test("should coerce true/false to booleans for bool-typed fields", async () => {
      await runCommand(apiCommand, [
        "CreateWorkspace",
        "-f",
        "name=ws",
        "-f",
        "deleteProtection=true",
      ]);

      const body = getRequestBody();
      expect(body.deleteProtection).toBe(true);
      expect(typeof body.deleteProtection).toBe("boolean");
    });

    test("should reject non-boolean values for bool-typed fields", async () => {
      const result = await runCommand(apiCommand, [
        "CreateWorkspace",
        "-f",
        "name=ws",
        "-f",
        "deleteProtection=yes",
      ]);

      expect(result.success).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test("should leave string scalars unchanged", async () => {
      await runCommand(apiCommand, ["GetFunctionExecution", "-f", "executionId=exec-1"]);

      const body = getRequestBody();
      expect(body.executionId).toBe("exec-1");
      expect(typeof body.executionId).toBe("string");
    });

    test("should reject prototype-pollution segments in --field key", async () => {
      // Without this guard, `cursor[key]` would resolve `__proto__` against
      // Object.prototype, letting the assignment mutate the global prototype
      // instead of the body.
      const polluted: { polluted?: unknown } = {};
      const before = polluted.polluted;

      const result = await runCommand(apiCommand, [
        "GetFunctionExecution",
        "-f",
        "__proto__.polluted=yes",
      ]);

      expect(result.success).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(polluted.polluted).toBe(before);
      expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
    });
  });
});

describe("apiCall signal", () => {
  aroundEach(async (runTest) => {
    vi.stubGlobal("fetch", fetchMock);
    platformLoginForTest({ workspaceId: testWorkspaceId });
    await runTest();
    vi.unstubAllGlobals();
  });

  test.each(["ListWorkspaces", "/tailor.v1.OperatorService/ListWorkspaces"])(
    "sends the read %s with the signal and rejects with its reason when it aborts in flight",
    async (endpoint) => {
      const controller = new AbortController();
      const sent = Promise.withResolvers<void>();
      fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
        sent.resolve();
        const { signal } = init;
        if (!signal) throw new Error("sent without a signal");
        await new Promise((resolve) => signal.addEventListener("abort", resolve));
        signal.throwIfAborted();
      });

      const call = apiCall({ endpoint, signal: controller.signal });
      await sent.promise;
      controller.abort("stopped");

      await expect(call).rejects.toBe("stopped");
    },
  );

  test("sends no change once the signal aborted", async () => {
    await expect(
      apiCall({ endpoint: "DeleteWorkspace", signal: AbortSignal.abort("stopped") }),
    ).rejects.toBe("stopped");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("sends no change when the signal aborts while the request is prepared", async () => {
    const controller = new AbortController();
    vi.mocked(userAgent).mockImplementationOnce(async () => {
      controller.abort("stopped");
      return "tailor/test";
    });

    await expect(apiCall({ endpoint: "DeleteWorkspace", signal: controller.signal })).rejects.toBe(
      "stopped",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(["tailor.v1.OperatorService/DeleteWorkspace", "other.v1.Service/ListWorkspaces"])(
    "sends %s, which is not an Operator read, without the signal and lets it finish",
    async (endpoint) => {
      const controller = new AbortController();
      fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
        controller.abort("stopped");
        return { ok: true, status: 200, json: async () => ({ aborted: init.signal?.aborted }) };
      });

      await expect(apiCall({ endpoint, signal: controller.signal })).resolves.toEqual({
        status: 200,
        data: {},
      });
    },
  );
});
