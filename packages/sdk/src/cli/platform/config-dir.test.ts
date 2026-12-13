import { afterEach, describe, expect, test, vi } from "vitest";
import { platformConfigDir, platformConfigFile } from "./config-dir";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("platformConfigDir", () => {
  test("reads XDG_CONFIG_HOME on each call", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "/first");
    expect(platformConfigDir()).toBe("/first/tailor-platform");

    vi.stubEnv("XDG_CONFIG_HOME", "/second");
    expect(platformConfigDir()).toBe("/second/tailor-platform");
    expect(platformConfigFile()).toBe("/second/tailor-platform/config.yaml");
  });

  test.each([undefined, "", "~/work-config", "$HOME/work-config", "relative/config"])(
    "falls back to .config in the home directory when XDG_CONFIG_HOME is %j",
    (xdgConfigHome) => {
      vi.stubEnv("XDG_CONFIG_HOME", xdgConfigHome);
      vi.stubEnv("HOME", "/home/user");

      expect(platformConfigDir()).toBe("/home/user/.config/tailor-platform");
    },
  );

  test("is undefined without XDG_CONFIG_HOME or a home directory", () => {
    vi.stubEnv("XDG_CONFIG_HOME", "");
    vi.stubEnv("HOME", "");

    expect(platformConfigDir()).toBeUndefined();
    expect(platformConfigFile()).toBeUndefined();
  });
});
