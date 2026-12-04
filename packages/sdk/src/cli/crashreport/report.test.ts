import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, aroundAll, describe, expect, test, vi } from "vitest";
import { logger, resetSecretRegistry } from "#/cli/shared/logger";
import { tailorArgv } from "#/cli/shared/test-helpers/process-argv";
import { buildCrashReport, type ErrorType } from "./report";

const xdg = vi.hoisted(() => ({ dir: "" }));

vi.mock("xdg-basedir", () => ({
  get xdgConfig() {
    return xdg.dir;
  },
}));

aroundAll(async (runSuite) => {
  using tmp = tempDir("tailor-crashreport-test-");
  xdg.dir = tmp.dir;
  await runSuite();
});

// This file runs in the shared, non-isolated "unit-core" Vitest project, so registered
// secrets would otherwise leak into unrelated test files run in the same worker.
afterEach(() => {
  resetSecretRegistry();
});

interface MakeReportOverrides {
  sdkVersion?: string;
  errorType?: ErrorType;
}

function makeReport(error: unknown, overrides: MakeReportOverrides = {}) {
  return buildCrashReport({
    error,
    sdkVersion: overrides.sdkVersion ?? "1.0.0",
    errorType: overrides.errorType ?? "handledError",
  });
}

describe("buildCrashReport", () => {
  test("builds a report from an Error", () => {
    const report = makeReport(new Error("Something failed"));

    expect(report.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(report.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(report.sdkVersion).toBe("1.0.0");
    expect(report.nodeVersion).toBe(process.version);
    expect(report.osPlatform).toBe(process.platform);
    expect(report.arch).toBe(process.arch);
    expect(report.errorName).toBe("Error");
    expect(report.errorMessage).toBe("Something failed");
    expect(report.errorType).toBe("handledError");
    expect(report.stackTrace).toBeTruthy();
  });

  test("builds a report from a non-Error value", () => {
    const report = makeReport("string error", {
      sdkVersion: "2.0.0",
      errorType: "uncaughtException",
    });

    expect(report.errorName).toBe("UnknownError");
    expect(report.errorMessage).toBe("string error");
    expect(report.stackTrace).toBe("");
    expect(report.errorType).toBe("uncaughtException");
  });

  test("sanitizes the error message", () => {
    const error = new Error(
      "User user@example.com with id 550e8400-e29b-41d4-a716-446655440000 failed",
    );
    const report = makeReport(error);

    expect(report.errorMessage).not.toContain("user@example.com");
    expect(report.errorMessage).not.toContain("550e8400");
    expect(report.errorMessage).toContain("<email>");
    expect(report.errorMessage).toContain("<uuid>");
  });

  test("sanitizes the stack trace", () => {
    const error = new Error("boom");
    error.stack = "Error: boom\n    at Object.<anonymous> (/usr/local/lib/node/some-lib.js:10:5)";
    const report = makeReport(error);

    expect(report.stackTrace).not.toContain("/usr/local/");
  });

  test("sanitizes argv", () => {
    const report = makeReport(new Error("test"));

    expect(Array.isArray(report.argv)).toBe(true);
  });

  test("includes OS release info", () => {
    const report = makeReport(new Error("test"));

    expect(report.osRelease).toBeTruthy();
  });

  test("redacts a registered secret embedded in the error name", () => {
    logger.registerSecret("leaked-error-name-secret");
    const error = new Error("boom");
    error.name = "CustomError-leaked-error-name-secret";
    const report = makeReport(error);

    expect(report.errorName).not.toContain("leaked-error-name-secret");
    expect(report.errorName).toBe("CustomError-<redacted>");
  });

  test("redacts a registered secret that the pattern sanitizers don't recognize", () => {
    logger.registerSecret("sk-live-crashreport-secret-value");
    const error = new Error("request failed with token sk-live-crashreport-secret-value");
    error.stack =
      "Error: request failed with token sk-live-crashreport-secret-value\n    at Object.<anonymous> (/tmp/x.js:1:1)";
    const report = makeReport(error);

    expect(report.errorMessage).not.toContain("sk-live-crashreport-secret-value");
    expect(report.errorMessage).toContain("<redacted>");
    expect(report.stackTrace).not.toContain("sk-live-crashreport-secret-value");
  });

  test("redacts a registered secret that appears in the command or argv", () => {
    logger.registerSecret("cmd-argv-secret-value");
    using _argv = tailorArgv(["cmd-argv-secret-value"]);

    const report = makeReport(new Error("boom"));

    expect(report.command).not.toContain("cmd-argv-secret-value");
    expect(report.command).toContain("<redacted>");
    expect(report.argv).not.toContain("cmd-argv-secret-value");
    expect(report.argv.join(" ")).toContain("<redacted>");
  });

  test("redacts a registered secret embedded in a filesystem path before the path sanitizer strips it to a basename", () => {
    const secretPath = "/home/user/.secrets/prod-service-account-key.json";
    logger.registerSecret(secretPath);
    const error = new Error(`failed to read credentials file ${secretPath}`);
    const report = makeReport(error);

    expect(report.errorMessage).not.toContain("prod-service-account-key.json");
    expect(report.errorMessage).toContain("<redacted>");
  });

  test("redacts a registered secret embedded in the current user's id or email", () => {
    logger.registerSecret("leaked-org-slug-token");
    const configDir = path.join(xdg.dir, "tailor-platform");
    const configPath = path.join(configDir, "config.yaml");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      configPath,
      "current_user: leaked-org-slug-token\nusers:\n  leaked-org-slug-token:\n    email: leaked-org-slug-token@example.com\n",
    );
    try {
      const report = makeReport(new Error("boom"));

      expect(report.userId).not.toContain("leaked-org-slug-token");
      expect(report.userId).toBe("<redacted>");
      expect(report.userEmail).not.toContain("leaked-org-slug-token");
      expect(report.userEmail).toBe("<redacted>@example.com");
    } finally {
      fs.rmSync(configPath, { force: true });
    }
  });
});
