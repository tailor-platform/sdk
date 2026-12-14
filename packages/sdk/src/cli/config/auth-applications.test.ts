import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { logger } from "#/cli/ui/logger";
import { listAcrossAuthNamespaces } from "./auth-applications";

describe("listAcrossAuthNamespaces", () => {
  test("skips an Auth service that is not deployed, returning a warning that names it", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const { value, warnings } = await collectWarnings(() =>
      listAcrossAuthNamespaces({
        authNamespaces: ["shop-auth", "admin-auth"],
        order: undefined,
        limit: undefined,
        itemLabel: "machine users",
        fetch: async (authNamespace) => {
          if (authNamespace === "admin-auth") {
            throw new ConnectError("not found", Code.NotFound);
          }
          return ["batch"];
        },
        createdAt: () => null,
      }),
    );

    const message =
      'Skipped the machine users of Auth service "admin-auth", which is not deployed yet.';
    expect(value).toEqual(["batch"]);
    expect(warnSpy.mock.calls).toEqual([[message]]);
    expect(warnings).toEqual([
      { type: "authServiceNotDeployed", message, context: { namespace: "admin-auth" } },
    ]);
  });
});
