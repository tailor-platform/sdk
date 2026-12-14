import { describe, expect, test, vi, aroundEach } from "vitest";
import {
  isKeyringAvailable,
  loadKeyringTokens,
  saveKeyringTokens,
  deleteKeyringTokens,
  resetKeyringState,
} from "./token-store";
import type * as LoggerModule from "#/cli/ui/logger";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

const passwords = new Map<string, string>();

vi.mock("@napi-rs/keyring", () => ({
  Entry: class {
    private key: string;
    constructor(service: string, account: string) {
      this.key = `${service}:${account}`;
    }
    setPassword(password: string) {
      passwords.set(this.key, password);
    }
    getPassword(): string | null {
      return passwords.get(this.key) ?? null;
    }
    deletePassword() {
      if (!passwords.has(this.key)) {
        throw new Error("not found");
      }
      passwords.delete(this.key);
    }
  },
}));

describe("token-store", () => {
  aroundEach(async (runTest) => {
    resetKeyringState();
    passwords.clear();
    await runTest();
  });

  describe("isKeyringAvailable", () => {
    test("returns true when keyring is functional", async () => {
      expect(await isKeyringAvailable()).toBe(true);
    });
  });

  describe("keyring operations", () => {
    test("saves, loads, and deletes tokens", async () => {
      const user = "test-user";
      await saveKeyringTokens(user, {
        accessToken: "test-access-token",
        refreshToken: "test-refresh-token",
      });

      const tokens = await loadKeyringTokens(user);
      expect(tokens).toEqual({
        accessToken: "test-access-token",
        refreshToken: "test-refresh-token",
      });

      await deleteKeyringTokens(user);
      expect(await loadKeyringTokens(user)).toBeUndefined();
    });

    test("saves tokens without refreshToken (machine user)", async () => {
      const user = "test-machine";
      await saveKeyringTokens(user, { accessToken: "machine-token" });

      const tokens = await loadKeyringTokens(user);
      expect(tokens).toEqual({ accessToken: "machine-token" });
    });

    test("returns undefined for non-existent entry", async () => {
      expect(await loadKeyringTokens("non-existent-user")).toBeUndefined();
    });

    test("does not throw when deleting non-existent entry", async () => {
      await expect(deleteKeyringTokens("non-existent-user")).resolves.not.toThrow();
    });
  });
});
