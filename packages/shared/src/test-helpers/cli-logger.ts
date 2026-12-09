import { type Mock, vi } from "vitest";

export type CliLoggerMock<T> = {
  [K in keyof T]: T[K] extends (...args: never) => unknown ? Mock<T[K]> : T[K];
};

/**
 * Builds a stand-in for the CLI `logger` whose methods are `vi.fn()` mocks
 * and whose other members, such as `jsonMode` and `verbose`, read and write
 * the real logger. Build it in `vi.hoisted` and pass it to the logger
 * module's mock:
 *
 * ```ts
 * const logger = await vi.hoisted(async () => {
 *   const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
 *   const actual = await vi.importActual<typeof import("@tailor-platform/sdk/cli")>("@tailor-platform/sdk/cli");
 *   return mockCliLogger(actual.logger);
 * });
 *
 * vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({
 *   ...(await importOriginal<typeof import("@tailor-platform/sdk/cli")>()),
 *   logger,
 * }));
 * ```
 * @param logger - The real logger
 * @returns The stand-in
 */
export function mockCliLogger<T extends object>(logger: T): CliLoggerMock<T> {
  const real = logger as Record<string, unknown>;
  const standIn: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(logger))) {
    if (typeof descriptor.value === "function") {
      standIn[key] = vi.fn();
      continue;
    }
    Object.defineProperty(standIn, key, {
      enumerable: true,
      get: () => real[key],
      set: (value: unknown) => {
        real[key] = value;
      },
    });
  }
  return standIn as CliLoggerMock<T>;
}
