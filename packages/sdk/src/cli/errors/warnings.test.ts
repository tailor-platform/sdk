import { afterEach, describe, expect, test, vi } from "vitest";
import { logger } from "#/cli/ui/logger";
import { withErrorDiagnostics } from "./error-diagnostics";
import { errorToJson } from "./error-json";
import { CLIError } from "./errors";
import {
  collectWarnings,
  forwardWarnings,
  recordWarning,
  reportWarning,
  resetPrintedWarnings,
  type CLIWarning,
} from "./warnings";

afterEach(() => {
  resetPrintedWarnings();
});

describe("reportWarning", () => {
  test("prints the message, then the suggestion on its own line", () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    using log = vi.spyOn(logger, "log").mockImplementation(() => {});

    reportWarning({
      type: "idpPermissionMissing",
      message: 'IdP service "idp" has no permission configured.',
      suggestion: "Add a permission.",
      context: { namespace: "idp" },
    });

    expect(warn.mock.calls).toEqual([['IdP service "idp" has no permission configured.']]);
    expect(log.mock.calls).toEqual([["Add a permission."]]);
  });

  test("prints a warning with the same onceKey once per process", () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const warning = {
      type: "envValueLooksLikeCredential",
      message: "looks like one",
      context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
    } as const;

    reportWarning(warning, { onceKey: "env:a" });
    reportWarning(warning, { onceKey: "env:a" });
    reportWarning(warning, { onceKey: "env:b" });

    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe("collectWarnings", () => {
  test("returns the warnings reported while it runs, and the value", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    const collected = await collectWarnings(async () => {
      reportWarning({ type: "idpPermissionMissing", message: "a", context: { namespace: "idp" } });
      await Promise.resolve();
      reportWarning({ type: "idpPermissionMissing", message: "b", context: { namespace: "idp" } });
      return 42;
    });

    expect(collected).toEqual({
      value: 42,
      warnings: [
        { type: "idpPermissionMissing", message: "a", context: { namespace: "idp" } },
        { type: "idpPermissionMissing", message: "b", context: { namespace: "idp" } },
      ],
    });
  });

  test("gives a warning reported in a nested scope to both scopes", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});

    const outer = await collectWarnings(async () => {
      const inner = await collectWarnings(() => {
        reportWarning({
          type: "idpPermissionMissing",
          message: "inner",
          context: { namespace: "idp" },
        });
      });
      return inner.warnings.map(({ message }) => message);
    });

    expect(outer.value).toEqual(["inner"]);
    expect(outer.warnings.map(({ message }) => message)).toEqual(["inner"]);
  });

  test("keeps the warnings of scopes running at once apart", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();

    const [first, second] = await Promise.all([
      collectWarnings(async () => {
        reportWarning({
          type: "idpPermissionMissing",
          message: "first",
          context: { namespace: "idp" },
        });
        await gate;
      }),
      collectWarnings(async () => {
        reportWarning({
          type: "idpPermissionMissing",
          message: "second",
          context: { namespace: "idp" },
        });
        open();
      }),
    ]);

    expect(first.warnings.map(({ message }) => message)).toEqual(["first"]);
    expect(second.warnings.map(({ message }) => message)).toEqual(["second"]);
  });

  test("records a warning with an onceKey once per scope and prints it once", async () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const report = () =>
      reportWarning(
        {
          type: "envValueLooksLikeCredential",
          message: "env.TOKEN",
          context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
        },
        { onceKey: "env:TOKEN" },
      );

    const first = await collectWarnings(() => {
      report();
      report();
    });
    const second = await collectWarnings(() => {
      report();
    });

    expect(first.warnings).toHaveLength(1);
    expect(second.warnings).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test("leaves out the colors and the registered secrets of a warning", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    logger.registerSecret("sk-warning-secret");
    logger.registerSecret("98765432");

    const { warnings } = await collectWarnings(() => {
      reportWarning({
        type: "migrationTablesLeftToDelete",
        message: "\u001b[1mbold\u001b[22m text",
        context: {
          namespace: "sk-warning-secret-db",
          migrationNumber: 98765432,
          tables: ["sk-warning-secret_users"],
        },
      });
    });

    expect(warnings).toEqual([
      {
        type: "migrationTablesLeftToDelete",
        message: "bold text",
        context: {
          namespace: "<redacted>-db",
          migrationNumber: "<redacted>",
          tables: ["<redacted>_users"],
        },
      },
    ]);
  });

  const warned = [
    { type: "idpPermissionMissing", message: "before the failure", context: { namespace: "idp" } },
  ];
  test.each([
    {
      thrown: "a CLIError",
      failure: CLIError({
        code: "MIGRATION_REMOTE_DRIFT",
        message: "drift",
        context: { namespace: "main" },
      }),
      context: { namespace: "main", warnings: warned },
    },
    {
      thrown: "an error with diagnostics",
      failure: withErrorDiagnostics(new Error("drift"), { context: { namespace: "main" } }),
      context: { namespace: "main", warnings: warned },
    },
    { thrown: "a value that is not an error", failure: "drift", context: undefined },
  ])(
    "keeps the context of $thrown, adding the warnings when it is an error",
    async ({ failure, context }) => {
      vi.spyOn(logger, "warn").mockImplementation(() => {});

      const rejection = await collectWarnings(() => {
        reportWarning({
          type: "idpPermissionMissing",
          message: "before the failure",
          context: { namespace: "idp" },
        });
        // oxlint-disable-next-line typescript/only-throw-error -- a row throws a value that is not an error
        throw failure;
      }).catch((error: unknown) => error);

      expect(rejection).toBe(failure);
      expect(errorToJson(rejection).error.context).toEqual(context);
    },
  );

  test("records a warning that another channel prints without printing it", async () => {
    using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const context = { namespace: "main-db", migrationNumber: 1 };

    const { warnings } = await collectWarnings(() => {
      recordWarning({ type: "migrationNotice", message: "printed by the command", context });
    });

    expect(warnings).toEqual([
      { type: "migrationNotice", message: "printed by the command", context },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  test("leaves a thrown error alone when nothing warned", async () => {
    const failure = CLIError({ code: "MIGRATION_REMOTE_DRIFT", message: "drift" });

    const rejection = await collectWarnings(() => {
      throw failure;
    }).catch((error: unknown) => error);

    expect(errorToJson(rejection).error.context).toBeUndefined();
  });
});

describe("warnings attached to an error", () => {
  const missing = (namespace: string) =>
    ({
      type: "idpPermissionMissing",
      message: `IdP service "${namespace}" has no permission configured.`,
      context: { namespace },
    }) as const;

  test("keeps the warnings an earlier call attached to the same error, such as a shared abort reason", async () => {
    using _warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const reason = new Error("stop");
    const fail = (namespace: string) =>
      collectWarnings(() => {
        reportWarning(missing(namespace));
        throw reason;
      }).catch(() => {});

    await Promise.all([fail("a"), fail("b")]);

    expect(errorToJson(reason).error.context).toEqual({ warnings: [missing("a"), missing("b")] });
  });

  test("lists a warning a nested call attached once, in the order the warnings came", async () => {
    using _warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const failure = new Error("boom");

    await collectWarnings(async () => {
      reportWarning(missing("outer"));
      await collectWarnings(() => {
        reportWarning(missing("inner"));
        throw failure;
      });
    }).catch(() => {});

    expect(errorToJson(failure).error.context).toEqual({
      warnings: [missing("outer"), missing("inner")],
    });
  });
});

describe("forwardWarnings", () => {
  const missing = (namespace: string) =>
    ({
      type: "idpPermissionMissing",
      message: `IdP service "${namespace}" has no permission configured.`,
      context: { namespace },
    }) as const;

  test("hands the listener each warning when it is recorded, and still records it in the enclosing collectWarnings", async () => {
    using _warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const forwarded: CLIWarning[] = [];

    const { warnings } = await collectWarnings(() =>
      forwardWarnings(
        (warning) => forwarded.push(warning),
        async () => {
          reportWarning(missing("a"));
          expect(forwarded).toEqual([missing("a")]);
          recordWarning(missing("b"), { onceKey: "b" });
          recordWarning(missing("b"), { onceKey: "b" });
        },
      ),
    );

    expect(forwarded).toEqual([missing("a"), missing("b")]);
    expect(warnings).toEqual([missing("a"), missing("b")]);
  });

  test("lets an error through unchanged", async () => {
    const error = new Error("boom");

    await expect(
      forwardWarnings(
        () => {},
        async () => {
          recordWarning(missing("a"));
          throw error;
        },
      ),
    ).rejects.toBe(error);
    expect(errorToJson(error).error).not.toHaveProperty("context");
  });
});
