import { Readable } from "node:stream";
import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { createSecretCommand } from "./create";
import { updateSecretCommand } from "./update";
import { MAX_PIPED_SECRET_KIB, resolveSecretValue } from "./value";
import type * as LoggerModule from "#/cli/ui/logger";

vi.mock("./check-vault-managed", () => ({
  checkVaultManaged: vi.fn().mockResolvedValue({ isManaged: false }),
  releaseVaultOwnership: vi.fn(),
}));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

function input(
  chunks: (string | Buffer)[],
  isTTY?: boolean,
): Readable & { isTTY?: boolean | undefined } {
  return Object.assign(Readable.from(chunks), { isTTY });
}

describe("resolveSecretValue", () => {
  test("returns --value without reading standard input", async () => {
    const stdin = input(["unused"]);

    await expect(resolveSecretValue({ value: "sk_live" }, stdin, "secret create")).resolves.toBe(
      "sk_live",
    );
    expect(stdin.readableEnded).toBe(false);
  });

  test.each([
    { name: "a trailing LF", chunks: ["sk_live\n"], expected: "sk_live" },
    { name: "a trailing CRLF", chunks: ["sk_live\r\n"], expected: "sk_live" },
    { name: "only one trailing newline", chunks: ["sk_live\n\n"], expected: "sk_live\n" },
    { name: "no trailing newline", chunks: ["sk_live"], expected: "sk_live" },
    {
      name: "a character split across chunks",
      chunks: [Buffer.from([0xe3, 0x81]), Buffer.from([0x82, 0x0a])],
      expected: "あ",
    },
    { name: "inner newlines", chunks: ["line1\nline2\n"], expected: "line1\nline2" },
  ])("reads standard input with $name", async ({ chunks, expected }) => {
    await expect(resolveSecretValue({}, input(chunks), "secret create")).resolves.toBe(expected);
  });

  test("requires --value when standard input is a terminal", async () => {
    const stdin = input(["x"], true);

    await expect(resolveSecretValue({}, stdin, "secret update")).rejects.toMatchObject({
      code: "SECRET_VALUE_REQUIRED",
      command: "secret update",
    });
    expect(stdin.readableEnded).toBe(false);
  });

  test.each([
    { name: "nothing", chunks: [] },
    { name: "only a newline", chunks: ["\n"] },
  ])("requires --value when standard input contains $name", async ({ chunks }) => {
    await expect(resolveSecretValue({}, input(chunks), "secret create")).rejects.toMatchObject({
      code: "SECRET_VALUE_REQUIRED",
    });
  });

  test("keeps a leading byte order mark", async () => {
    await expect(
      resolveSecretValue(
        {},
        input([Buffer.from([0xef, 0xbb, 0xbf, 0x73, 0x6b, 0x0a])]),
        "secret create",
      ),
    ).resolves.toBe("\uFEFFsk");
  });

  test("accepts standard input at the size limit", async () => {
    const value = "a".repeat(MAX_PIPED_SECRET_KIB * 1024);

    await expect(resolveSecretValue({}, input([value]), "secret create")).resolves.toBe(value);
  });

  test.each([
    { name: "LF", newline: "\n" },
    { name: "CRLF", newline: "\r\n" },
  ])("accepts a value at the size limit followed by a $name", async ({ newline }) => {
    const value = "a".repeat(MAX_PIPED_SECRET_KIB * 1024);

    await expect(resolveSecretValue({}, input([value, newline]), "secret create")).resolves.toBe(
      value,
    );
  });

  test("rejects a value over the size limit even with a trailing newline", async () => {
    await expect(
      resolveSecretValue(
        {},
        input(["a".repeat(MAX_PIPED_SECRET_KIB * 1024 + 1), "\n"]),
        "secret create",
      ),
    ).rejects.toMatchObject({ code: "SECRET_VALUE_TOO_LARGE" });
  });

  test("rejects standard input over the size limit", async () => {
    await expect(
      resolveSecretValue(
        {},
        input([
          "a".repeat((MAX_PIPED_SECRET_KIB / 2) * 1024),
          "a".repeat((MAX_PIPED_SECRET_KIB / 2) * 1024 + 1),
        ]),
        "secret create",
      ),
    ).rejects.toMatchObject({ code: "SECRET_VALUE_TOO_LARGE" });
  });

  test("rejects standard input that is not valid UTF-8", async () => {
    await expect(
      resolveSecretValue({}, input([Buffer.from([0x73, 0x6b, 0xff])]), "secret create"),
    ).rejects.toMatchObject({ code: "SECRET_VALUE_INVALID_UTF8" });
  });
});

function stubClient() {
  const client = mockOperatorClient({
    ...deployLockRpcs(),
    createSecretManagerSecret: {},
    updateSecretManagerSecret: {},
  });
  platformLoginForTest({ workspaceId: testWorkspaceId });
  const deps = fakeCliDeps({ client });
  return { client, deps };
}

describe.each([
  { name: "create", command: createSecretCommand, rpc: "createSecretManagerSecret" },
  { name: "update", command: updateSecretCommand, rpc: "updateSecretManagerSecret" },
] as const)("secret $name", ({ command, rpc }) => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  test("sends the value passed with --value", async () => {
    const { client, deps } = stubClient();

    const result = await runCommand(
      command,
      ["--vault-name", "api-keys", "--name", "stripe", "--value", "sk_live_flag"],
      { deps },
    );

    expect(result.success).toBe(true);
    expect(logger.registerSecret).toHaveBeenCalledWith("sk_live_flag");
    expect(client[rpc]).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      secretmanagerVaultName: "api-keys",
      secretmanagerSecretName: "stripe",
      secretmanagerSecretValue: "sk_live_flag",
    });
  });

  test("sends the value piped to standard input when --value is omitted", async () => {
    const { client, deps } = stubClient();
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      input(["sk_live_piped\n"]) as unknown as typeof process.stdin,
    );

    const result = await runCommand(command, ["--vault-name", "api-keys", "--name", "stripe"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(logger.registerSecret).toHaveBeenCalledWith("sk_live_piped");
    expect(client[rpc]).toHaveBeenCalledWith({
      workspaceId: testWorkspaceId,
      secretmanagerVaultName: "api-keys",
      secretmanagerSecretName: "stripe",
      secretmanagerSecretValue: "sk_live_piped",
    });
  });

  test("rejects a missing value before contacting the platform", async () => {
    tempPlatformConfigDirForTest();
    const deps = fakeCliDeps({ client: mockOperatorClient({ ...deployLockRpcs() }) });
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      input([], true) as unknown as typeof process.stdin,
    );

    const result = await runCommand(command, ["--vault-name", "api-keys", "--name", "stripe"], {
      deps,
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "SECRET_VALUE_REQUIRED" });
    expect(deps.initOperatorClient).not.toHaveBeenCalled();
  });
});
