import { describe, expect, test } from "vitest";
import { lintMessagesWithLocalRule, lintWithLocalRule } from "./test-helpers/local-rule";

const fixture = [
  'import { vi } from "vitest";',
  'vi.mock("#/cli/ui/logger", () => ({}));',
  'vi.mock(import("#/cli/ui/logger"), () => ({}));',
  'vi.doMock("#/cli/ui/logger", () => ({}));',
  'vi.mock("#/cli/ui/logger", function () { return {}; });',
  'vi.mock("../ui/logger.ts", () => ({}));',
  'vi.mock("../ui/logger", () => ({}));',
  'vi.mock("#/cli/ui/logger", async (importOriginal) => ({ ...(await importOriginal()) }));',
  'vi.mock("#/cli/ui/logger", async function (importOriginal) { return { ...(await importOriginal()) }; });',
  'vi.mock("#/cli/ui/logger");',
  'vi.mock("#/cli/ui/logger", { spy: true });',
  'vi.mock("#/cli/platform/client", () => ({}));',
  'vi.mock("#/runtime/logger", () => ({}));',
  'vi.mock("./logger", () => ({}));',
  'vi.mock("node:fs", () => ({}));',
  "",
].join("\n");

const sibling = ['import { vi } from "vitest";', 'vi.mock("./logger", () => ({}));', ""].join("\n");

const handBuilt = [
  'import { vi } from "vitest";',
  'vi.mock("#/cli/ui/logger", async (importOriginal) => ({ ...(await importOriginal()), logger: {} }));',
  'vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({ ...(await importOriginal()), logger: { info: vi.fn() } }));',
  'vi.mock(import("@tailor-platform/sdk/cli"), async (importOriginal) => ({ ...(await importOriginal()), "logger": {} }));',
  'vi.doMock("#/cli/ui/logger", async (importOriginal) => ({ ...(await importOriginal()), logger: {} }));',
  'vi.mock("#/cli/ui/logger", async function (importOriginal) { return { ...(await importOriginal()), logger: {} }; });',
  'vi.mock("../ui/logger", async (importOriginal) => ({ ...(await importOriginal()), logger: {} }));',
  'vi.mock(import("#/cli/ui/logger"), async (importOriginal) => { const actual = await importOriginal(); const local = { info: vi.fn() }; return { ...actual, logger: local as unknown as typeof actual.logger }; });',
  "const named = vi.hoisted(() => ({ info: vi.fn() }));",
  'vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({ ...(await importOriginal()), logger: named }));',
  "const logger = vi.hoisted(() => ({ info: vi.fn() }));",
  'vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({ ...(await importOriginal()), logger }));',
  "const { logger: destructured } = vi.hoisted(() => ({ logger: { info: vi.fn() } }));",
  'vi.mock("#/cli/ui/logger", async (importOriginal) => ({ ...(await importOriginal()), logger: destructured }));',
  'vi.mock("#/cli/ui/logger", async (importOriginal) => { const original = await importOriginal(); return { ...original, logger: Object.assign(Object.create(original.logger), { info: vi.fn() }) }; });',
  "",
].join("\n");

const fromHelper = [
  'import { vi } from "vitest";',
  "const sdk = vi.hoisted(() => ({}));",
  "const logger = await vi.hoisted(async () => {",
  '  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");',
  '  const actual = await vi.importActual("@tailor-platform/sdk/cli");',
  "  return mockCliLogger(actual.logger);",
  "});",
  'vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({ ...(await importOriginal()), ...sdk, logger }));',
  'vi.mock("#/cli/ui/logger", async (importOriginal) => ({ ...(await importOriginal()), logger: logger as never }));',
  'vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => { const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger"); const actual = await importOriginal(); return { ...actual, logger: mockCliLogger(actual.logger) }; });',
  'vi.mock("#/cli/ui/logger", async (importOriginal) => { const styles = () => { return { logger: {} }; }; return { ...(await importOriginal()), styles }; });',
  'vi.mock("@tailor-platform/sdk/cli", () => sdk);',
  'vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({ ...(await importOriginal()), prompt: { confirm: vi.fn() } }));',
  'vi.mock("#/cli/platform/client", () => ({ logger: {} }));',
  "",
].join("\n");

function lint(level: "error" | "off", source: string, fileName: string) {
  return lintWithLocalRule({ rule: "logger-mock-import-original", level, fileName, source });
}

describe("local/logger-mock-import-original", () => {
  test("flags logger mock factories that do not take importOriginal", () => {
    expect(lint("error", fixture, "src/cli/commands/command.test.ts")).toEqual(
      [2, 3, 4, 5, 6, 7].map((line) => ({ rule: "local(logger-mock-import-original)", line })),
    );
  });

  test("resolves a relative specifier against the linted file", () => {
    expect(lint("error", sibling, "src/cli/ui/store.test.ts")).toEqual([
      { rule: "local(logger-mock-import-original)", line: 2 },
    ]);
  });

  test("flags a mocked logger that mockCliLogger did not build", () => {
    const messages = lintMessagesWithLocalRule({
      rule: "logger-mock-import-original",
      level: "error",
      fileName: "src/cli/commands/command.test.ts",
      source: handBuilt,
    });
    expect(
      messages.map(({ line, message }) => ({ line, handBuilt: message.includes("mockCliLogger") })),
    ).toEqual([2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 15].map((line) => ({ line, handBuilt: true })));
  });

  test("accepts a logger that mockCliLogger built, and mocks that leave the logger alone", () => {
    expect(lint("error", fromHelper, "src/cli/commands/command.test.ts")).toEqual([]);
  });

  test("reports nothing when disabled, so the fixtures themselves are clean", () => {
    expect(lint("off", fixture, "src/cli/commands/command.test.ts")).toEqual([]);
    expect(lint("off", sibling, "src/cli/ui/store.test.ts")).toEqual([]);
    expect(lint("off", handBuilt, "src/cli/commands/command.test.ts")).toEqual([]);
  });
});
