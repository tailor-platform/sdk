import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import {
  NotificationCategory,
  NotificationSeverity,
} from "@tailor-platform/tailor-proto/notification_resource_pb";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  mockOperatorClient,
  type OperatorClientMocks,
  withOperatorClientMocks,
} from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import { readCommand } from "./read";
import type { OperatorClient } from "#/cli/platform/client";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { NotificationSchema } from "@tailor-platform/tailor-proto/notification_resource_pb";

const ID_A = "0d2c0f1e-5c2b-4e3a-9c1d-2f6a7b8c9d0e";
const ID_B = "1d2c0f1e-5c2b-4e3a-9c1d-2f6a7b8c9d0e";
const arrivedAt = new Date("2026-10-29T01:02:03Z");

let deps: FakeCliDeps;

function notification(id: string, title = "Scheduled maintenance") {
  return {
    id,
    category: NotificationCategory.MAINTENANCE,
    severity: NotificationSeverity.WARNING,
    title,
    bodyMarkdown: "The **an-01** cluster is upgraded.\n\n- 02:00 UTC\n",
    actions: [{ label: "Status page", url: "https://status.example.com/" }],
    scopeRefs: [],
    arrivedAt: timestampFromDate(arrivedAt),
  } satisfies MessageInitShape<typeof NotificationSchema>;
}

function notificationWithPathAction() {
  return {
    ...notification(ID_A),
    actions: [
      { label: "Open workspace", url: "/workspaces/6739b373/settings" },
      { label: "Status page", url: "https://status.example.com/" },
    ],
  };
}

function mockClient<K extends keyof OperatorClient = never>(overrides?: OperatorClientMocks<K>) {
  const client = withOperatorClientMocks(
    mockOperatorClient({
      getMyNotification: async (request) => ({
        notification: notification(request.notificationId ?? ""),
      }),
      markMyNotificationsRead: {},
    }),
    overrides,
  );
  deps.initOperatorClient.mockResolvedValue(client);
  return client;
}

function captureStdout() {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  return {
    text: () => chunks.join(""),
    [Symbol.dispose]() {
      spy.mockRestore();
    },
  };
}

describe("notification read", () => {
  aroundEach(async (runTest) => {
    platformLoginForTest({
      profiles: {
        staging: { workspaceId: testWorkspaceId, consoleUrl: "https://console.example.test" },
      },
    });
    vi.clearAllMocks();
    deps = fakeCliDeps();
    await runTest();
    vi.unstubAllEnvs();
  });

  test("prints the notification and marks it read", async () => {
    const client = mockClient();
    using stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A], { deps });

    expect(result.success).toBe(true);
    expect(client.getMyNotification).toHaveBeenCalledWith({ notificationId: ID_A });
    expect(client.markMyNotificationsRead).toHaveBeenCalledExactlyOnceWith({
      notificationIds: [ID_A],
    });
    const text = stdout.text();
    expect(text).toContain("Scheduled maintenance");
    expect(text).toContain("warning");
    expect(text).toContain("maintenance");
    expect(text).toContain("The **an-01** cluster is upgraded.\n\n- 02:00 UTC");
    expect(text).toContain("Status page: https://status.example.com/");
  });

  test("labels the ALERT category as your resources", async () => {
    mockClient({
      getMyNotification: vi.fn().mockResolvedValue({
        notification: { ...notification(ID_A), category: NotificationCategory.ALERT },
      }),
    });
    using stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A, "--no-mark-read"]);

    expect(result.success).toBe(true);
    expect(stdout.text()).toMatch(/category:\S* your resources/);
  });

  test("fetches every id and marks them read in one call", async () => {
    const client = mockClient();
    using _stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A, ID_B], { deps });

    expect(result.success).toBe(true);
    expect(client.getMyNotification).toHaveBeenCalledTimes(2);
    expect(client.markMyNotificationsRead).toHaveBeenCalledExactlyOnceWith({
      notificationIds: [ID_A, ID_B],
    });
  });

  test("--no-mark-read only displays", async () => {
    const client = mockClient();
    using _stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A, "--no-mark-read"], { deps });

    expect(result.success).toBe(true);
    expect(client.markMyNotificationsRead).not.toHaveBeenCalled();
  });

  test("strips terminal escapes from the title and body", async () => {
    mockClient({
      getMyNotification: {
        notification: {
          ...notification(ID_A, "Scheduled \u001b[31mmaintenance\u001b[0m"),
          bodyMarkdown: "Line\u001b[2J one\n",
        },
      },
    });
    using stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A], { deps });

    expect(result.success).toBe(true);
    expect(stdout.text()).not.toContain("\u001b[31m");
    expect(stdout.text()).not.toContain("\u001b[2J");
    expect(stdout.text()).toContain("Line one");
  });

  test("resolves a same-origin path action against the Console of the active profile", async () => {
    mockClient({ getMyNotification: { notification: notificationWithPathAction() } });
    using stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A, "--profile", "staging"], { deps });

    expect(result.success).toBe(true);
    expect(stdout.text()).toContain(
      "Open workspace: https://console.example.test/workspaces/6739b373/settings",
    );
    expect(stdout.text()).toContain("Status page: https://status.example.com/");
  });

  test("resolves a same-origin path action against the default Console when the profile is missing", async () => {
    platformLoginForTest({ envToken: "env-token" });
    mockClient({ getMyNotification: { notification: notificationWithPathAction() } });
    using stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A, "--profile", "missing"], { deps });

    expect(result.success).toBe(true);
    expect(stdout.text()).toContain(
      "Open workspace: https://console.tailor.tech/workspaces/6739b373/settings",
    );
  });

  test("does not look up the Console when every action is already absolute", async () => {
    vi.stubEnv("TAILOR_PLATFORM_CONSOLE_URL", "not a url");
    mockClient();
    using _stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A], { deps });

    expect(result.success).toBe(true);
  });

  test("still prints what it fetched, with accurate marks, when a later mark-read batch fails", async () => {
    const ids = Array.from(
      { length: 101 },
      (_, i) => `0d2c0f1e-5c2b-4e3a-9c1d-${String(i).padStart(12, "0")}`,
    );
    const client = mockClient();
    client.markMyNotificationsRead
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new ConnectError("unavailable", Code.Unavailable));
    using _json = jsonMode();
    using logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runCommand(readCommand, ids, { deps });

    expect(result.success).toBe(false);
    expect(client.markMyNotificationsRead).toHaveBeenCalledTimes(2);
    const printed = JSON.parse(logSpy.mock.calls[0]?.[0] as string) as {
      id: string;
      markedRead: boolean;
    }[];
    expect(printed).toHaveLength(101);
    expect(printed.slice(0, 100).every((entry) => entry.markedRead)).toBe(true);
    expect(printed[100]).toMatchObject({ id: ids[100], markedRead: false });
  });

  test("reports NOTIFICATION_NOT_FOUND when the platform answers NotFound", async () => {
    mockClient({
      getMyNotification: () =>
        Promise.reject(new ConnectError("not addressed to you", Code.NotFound)),
    });
    using _stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_A], { deps });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "NOTIFICATION_NOT_FOUND" });
    expect(String((result.error as Error).message)).toContain(ID_A);
  });

  test("prints and marks the notifications it found, then reports the missing ones", async () => {
    const client = mockClient({
      getMyNotification: async (request) => {
        if (request.notificationId === ID_B) throw new ConnectError("gone", Code.NotFound);
        return { notification: notification(request.notificationId ?? "", "Found one") };
      },
    });
    using stdout = captureStdout();

    const result = await runCommand(readCommand, [ID_B, ID_A], { deps });

    expect(stdout.text()).toContain("Found one");
    expect(client.markMyNotificationsRead).toHaveBeenCalledExactlyOnceWith({
      notificationIds: [ID_A],
    });
    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "NOTIFICATION_NOT_FOUND" });
    expect(String((result.error as Error).message)).toContain(ID_B);
    expect(String((result.error as Error).message)).not.toContain(ID_A);
  });

  test("fetches, prints and marks a repeated id once", async () => {
    const client = mockClient();
    using _json = jsonMode();
    using logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runCommand(readCommand, [ID_A, ID_A], { deps });

    expect(result.success).toBe(true);
    expect(client.getMyNotification).toHaveBeenCalledOnce();
    expect(client.markMyNotificationsRead).toHaveBeenCalledExactlyOnceWith({
      notificationIds: [ID_A],
    });
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toHaveLength(1);
  });

  test("warns and still succeeds when the login may not mark notifications read", async () => {
    mockClient({
      markMyNotificationsRead: () =>
        Promise.reject(new ConnectError("insufficient scope", Code.PermissionDenied)),
    });
    using _json = jsonMode();
    using logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const result = await runCommand(readCommand, [ID_A], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toMatchObject([
      { id: ID_A, markedRead: false },
    ]);
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("--no-mark-read"));
  });

  test("rejects an id that is not a UUID", async () => {
    mockClient();
    using _stdout = captureStdout();

    const result = await runCommand(readCommand, ["not-a-uuid"], { deps });

    expect(result.success).toBe(false);
  });

  test("prints the full entries with the body and a markedRead flag in JSON mode", async () => {
    mockClient();
    using _json = jsonMode();
    using logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const result = await runCommand(readCommand, [ID_A], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(logSpy.mock.calls[0]?.[0] as string)).toEqual([
      {
        id: ID_A,
        severity: "warning",
        category: "maintenance",
        title: "Scheduled maintenance",
        scopes: [],
        arrivedAt: arrivedAt.toISOString(),
        readAt: null,
        expiresAt: null,
        bodyMarkdown: "The **an-01** cluster is upgraded.\n\n- 02:00 UTC\n",
        actions: [{ label: "Status page", url: "https://status.example.com/" }],
        markedRead: true,
      },
    ]);
  });
});
