import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, test, expect, vi } from "vitest";
import {
  captureStderr as captureRawStderr,
  captureStdoutStream,
} from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import {
  CIPromptError,
  formatLogLine,
  logger,
  redactSecrets,
  sanitizeTerminalBlock,
  sanitizeTerminalText,
  resetSecretRegistry,
  styles,
} from "./logger";

function captureStdout(fn: () => void): string {
  using stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fn();
  return stdoutSpy.mock.calls.map((call) => String(call[0])).join("");
}

function captureStderr(fn: () => void): string {
  using stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  fn();
  return stripVTControlCharacters(stderrSpy.mock.calls.map((call) => String(call[0])).join(""));
}

function nonTTYStderr(): Disposable {
  const descriptor = Object.getOwnPropertyDescriptor(process.stderr, "isTTY");
  Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: false });
  return {
    [Symbol.dispose]() {
      if (descriptor) Object.defineProperty(process.stderr, "isTTY", descriptor);
      else Reflect.deleteProperty(process.stderr, "isTTY");
    },
  };
}

// This file runs in the shared, non-isolated "unit-core" Vitest project, so registered
// secrets would otherwise leak into unrelated test files run in the same worker.
afterEach(() => {
  resetSecretRegistry();
  logger.verbose = undefined;
  vi.unstubAllEnvs();
});

describe("logger", () => {
  describe("CIPromptError", () => {
    test("has correct name and message", () => {
      const error = new CIPromptError();
      expect(error.name).toBe("CIPromptError");
      expect(error.message).toContain("not available in this environment");
      expect(error.message).toContain("required options explicitly");
    });

    test("accepts custom message", () => {
      const customMessage = "Custom CI error message";
      const error = new CIPromptError(customMessage);
      expect(error.message).toBe(customMessage);
    });
  });

  describe("formatLogLine", () => {
    const cases = [
      {
        name: "default mode without indent",
        mode: "default",
        indent: 0,
        type: "info",
        expected: /^ℹ MSG\n$/,
      },
      {
        name: "default mode with 2-space indent",
        mode: "default",
        indent: 2,
        type: "info",
        expected: /^ {2}ℹ MSG\n$/,
      },
      {
        name: "default mode with 4-space indent",
        mode: "default",
        indent: 4,
        type: "info",
        expected: /^ {4}ℹ MSG\n$/,
      },
      {
        name: "success messages with indent",
        mode: "default",
        indent: 2,
        type: "success",
        expected: /^ {2}✔ MSG\n$/,
      },
      {
        name: "warn messages with indent",
        mode: "default",
        indent: 2,
        type: "warn",
        expected: /^ {2}⚠ MSG\n$/,
      },
      {
        name: "error messages with indent",
        mode: "default",
        indent: 2,
        type: "error",
        expected: /^ {2}✖ MSG\n$/,
      },
      {
        name: "plain mode with indent (no icon)",
        mode: "plain",
        indent: 2,
        type: "info",
        expected: /^ {2}MSG\n$/,
      },
      {
        name: "indent 0 treated as no indent",
        mode: "default",
        indent: 0,
        type: "info",
        expected: /^ℹ MSG\n$/,
      },
    ] as const;

    test.each(cases)("formats $name", ({ mode, indent, type, expected }) => {
      const result = formatLogLine({ mode, indent, type, message: "MSG" });
      expect(stripVTControlCharacters(result)).toMatch(expected);
    });

    test("formats stream mode with timestamp and indent", () => {
      const result = formatLogLine({
        mode: "stream",
        indent: 2,
        type: "info",
        message: "stream message",
        timestamp: "10:30:00 ",
      });
      expect(stripVTControlCharacters(result)).toMatch(/^ {2}10:30:00 ℹ stream message\n$/);
    });

    test("handles unknown log type", () => {
      const result = formatLogLine({
        mode: "default",
        indent: 0,
        type: "unknown",
        message: "test message",
      });
      expect(result).toBe("test message\n");
    });
  });

  describe("out", () => {
    test("writes a plain string as-is, adding a trailing newline only when missing", () => {
      expect(captureStdout(() => logger.out("hello"))).toBe("hello\n");
      expect(captureStdout(() => logger.out("hello\n"))).toBe("hello\n");
    });

    test("renders an object as a key-value table with a separator between every row", () => {
      const output = captureStdout(() => logger.out({ id: "abc", status: "ok" }));
      expect(output).toContain("id");
      expect(output).toContain("abc");
      expect(output).toContain("status");
      expect(output).toContain("ok");
      expect(output.match(/├/g)?.length).toBe(1);
    });

    test("renders an array of objects as a table with a header row", () => {
      const output = captureStdout(() =>
        logger.out([
          { name: "alice", role: "admin" },
          { name: "bob", role: "member" },
        ]),
      );
      expect(output).toContain("name");
      expect(output).toContain("role");
      expect(output).toContain("alice");
      expect(output).toContain("bob");
      // only one separator: right after the header row
      expect(output.match(/├/g)?.length).toBe(1);
    });

    test("writes nothing for an empty array", () => {
      const output = captureStdout(() => logger.out([]));
      expect(output).toBe("");
    });

    test("writes nothing when every item has no displayable fields", () => {
      const emptyItems = captureStdout(() => logger.out([{}, {}]));
      expect(emptyItems).toBe("");

      const allFieldsExcluded = captureStdout(() =>
        logger.out([{ secret: "x" }], { display: { secret: null } }),
      );
      expect(allFieldsExcluded).toBe("");
    });

    test("formats null, undefined, Date, and nested object values", () => {
      const output = captureStdout(() =>
        logger.out({
          missing: null,
          absent: undefined,
          createdAt: new Date(Date.now() - 5 * 60 * 1000),
          meta: { nested: "value" },
        }),
      );
      expect(output).toContain("N/A");
      expect(output).toContain("ago");
      expect(output).toContain('"nested"');
    });

    test("showNull renders null as the literal string NULL", () => {
      const output = captureStdout(() => logger.out({ field: null }, { showNull: true }));
      expect(output).toContain("NULL");
      expect(output).not.toContain("N/A");
    });

    test("display: null excludes a field entirely", () => {
      const output = captureStdout(() =>
        logger.out({ id: "abc", secret: "hidden" }, { display: { secret: null } }),
      );
      expect(output).toContain("id");
      expect(output).not.toContain("secret");
      expect(output).not.toContain("hidden");
    });

    test("does not redact registered secrets", () => {
      logger.registerSecret("out-should-not-redact-this-token");
      const output = captureStdout(() => logger.out("out-should-not-redact-this-token"));
      expect(output).toBe("out-should-not-redact-this-token\n");
    });

    test("text writes the data's human rendering instead of a table", () => {
      const output = captureStdout(() =>
        logger.out({ id: "abc" }, { text: (data) => `id is ${data.id}`, display: { id: null } }),
      );
      expect(output).toBe("id is abc\n");
    });

    test("writes the data as JSON under JSON output without rendering text", () => {
      using _json = jsonMode();
      using stdout = captureStdoutStream();
      const text = vi.fn(() => "unused");
      logger.out({ id: "abc" }, { text });
      expect(stdout.output).toBe('{"id":"abc"}\n');
      expect(text).not.toHaveBeenCalled();
    });
  });

  describe("registerSecret", () => {
    test("redacts a registered secret from info/success/warn/error/log/debug output", () => {
      logger.registerSecret("sk-live-abcdef123456");
      logger.verbose = true;

      for (const output of [
        captureStderr(() => logger.info("token: sk-live-abcdef123456")),
        captureStderr(() => logger.success("token: sk-live-abcdef123456")),
        captureStderr(() => logger.warn("token: sk-live-abcdef123456")),
        captureStderr(() => logger.error("token: sk-live-abcdef123456")),
        captureStderr(() => logger.log("token: sk-live-abcdef123456")),
        captureStderr(() => logger.debug("token: sk-live-abcdef123456")),
      ]) {
        expect(output).toContain("<redacted>");
        expect(output).not.toContain("sk-live-abcdef123456");
      }

      logger.verbose = false;
      for (const output of [
        captureStderr(() => logger.info("token: sk-live-abcdef123456")),
        captureStderr(() => logger.success("token: sk-live-abcdef123456")),
        captureStderr(() => logger.warn("token: sk-live-abcdef123456")),
        captureStderr(() => logger.error("token: sk-live-abcdef123456")),
        captureStderr(() => logger.log("token: sk-live-abcdef123456")),
      ]) {
        expect(output).not.toContain("sk-live-abcdef123456");
      }
    });

    test("redacts a secret split by inline colors when stderr is not a TTY", () => {
      using _nonTTY = nonTTYStderr();
      vi.stubEnv("FORCE_COLOR", undefined);
      logger.registerSecret("sk-colored-secret");
      using stderr = captureRawStderr();
      logger.info(`token: ${styles.error("sk-colored")}-secret`);
      expect(stderr.output).toBe("ℹ token: <redacted>\n");
    });

    test("drops colors from a line whose secret is split by inline colors when stderr keeps colors", () => {
      vi.stubEnv("FORCE_COLOR", "1");
      logger.registerSecret("sk-colored-secret");
      using stderr = captureRawStderr();
      logger.info(`token: ${styles.error("sk-colored")}-secret`);
      expect(stderr.output).toBe("ℹ token: <redacted>\n");
    });

    test("keeps colors on a line whose secrets are not split by inline colors", () => {
      vi.stubEnv("FORCE_COLOR", "1");
      logger.registerSecret("sk-plain-secret");
      using stderr = captureRawStderr();
      logger.info(`token: sk-plain-secret ${styles.bold("done")}`);
      expect(stderr.output).toBe("\x1B[36mℹ token: <redacted> \x1B[1mdone\x1B[22m\x1B[39m\n");
    });

    test("ignores a non-string value instead of throwing (e.g. an unvalidated undefined field)", () => {
      expect(() => logger.registerSecret(undefined as unknown as string)).not.toThrow();
      expect(() => logger.registerSecret(null as unknown as string)).not.toThrow();
    });

    test("ignores empty strings and values shorter than 4 characters", () => {
      logger.registerSecret("");
      logger.registerSecret("abc");
      const output = captureStderr(() => logger.info("prefix abc suffix and more text"));
      expect(output).toContain("abc");
      expect(output).not.toContain("<redacted>");
    });

    test("counts Unicode code points, not UTF-16 code units, against the minimum length", () => {
      // Two emoji: 2 code points, but 4 UTF-16 code units. Must still be treated as length 2
      // (below the minimum) rather than length 4.
      logger.registerSecret("😀😀");
      const output = captureStderr(() => logger.info("prefix 😀😀 suffix"));
      expect(output).toContain("😀😀");
      expect(output).not.toContain("<redacted>");
    });

    test("redacts the longer of two overlapping registered secrets without leaving a fragment", () => {
      logger.registerSecret("credential-outer-9f2c8b1a");
      logger.registerSecret("outer-9f2c8b1a");
      const output = captureStderr(() => logger.info("value=credential-outer-9f2c8b1a"));
      expect(output).toBe("ℹ value=<redacted>\n");
    });

    test("redacts a registered secret even after JSON.stringify escapes it", () => {
      const secret = 'a"secret-with-quotes\\and-backslashes';
      logger.registerSecret(secret);
      const serialized = JSON.stringify({ token: secret });
      const output = captureStderr(() => logger.log(serialized));
      expect(output).not.toContain(secret);
      expect(output).not.toContain("secret-with-quotes");
      expect(output).toContain("<redacted>");
    });

    test("redacts a registered secret's form-urlencoded form (e.g. a decoded OAuth code echoed back in a still-encoded callback URL)", () => {
      const decodedCode = "abc+def/ghi";
      const encodedCode = "abc%2Bdef%2Fghi";
      logger.registerSecret(decodedCode);
      const output = captureStderr(() =>
        logger.error(`token exchange failed for callback ?code=${encodedCode}&state=xyz`),
      );
      expect(output).not.toContain(encodedCode);
      expect(output).toContain("<redacted>");
    });

    test("redacts a space in a registered secret's form-urlencoded form as '+', not '%20' (matching what a URL query string actually contains)", () => {
      const decodedValue = "a secret value";
      logger.registerSecret(decodedValue);
      const output = captureStderr(() =>
        logger.error("callback failed for ?code=a+secret+value&state=xyz"),
      );
      expect(output).not.toContain("a+secret+value");
      expect(output).toContain("<redacted>");
    });

    test("does not throw when registering a value containing a lone UTF-16 surrogate", () => {
      // encodeURIComponent would throw URIError here; URLSearchParams substitutes U+FFFD
      // instead, so registration (and every later log call) must keep working.
      expect(() => logger.registerSecret("lone-surrogate-\uD800-value")).not.toThrow();
      const output = captureStderr(() => logger.error("value: lone-surrogate-\uD800-value"));
      expect(output).toContain("<redacted>");
    });

    test("does not reprocess the placeholder when a later secret matches text inside it", () => {
      logger.registerSecret("foo-reprocess-guard-redacted");
      logger.registerSecret("reprocess-guard-redacted");
      const output = captureStderr(() => logger.info("value=foo-reprocess-guard-redacted"));
      expect(output).toBe("ℹ value=<redacted>\n");
    });

    test("is idempotent: a later-registered secret matching text inside an existing placeholder is left alone", () => {
      // Simulates passing an already-redacted string (e.g. a --json error envelope built by
      // serializeError) through a diagnostic log call, which redacts a second time.
      logger.registerSecret("first-pass-secret-value");
      const oncePassed = redactSecrets("value=first-pass-secret-value");
      expect(oncePassed).toBe("value=<redacted>");

      logger.registerSecret("redact");
      expect(redactSecrets(oncePassed)).toBe("value=<redacted>");
    });

    test("still redacts a secret that merely overlaps a placeholder rather than sitting wholly inside it", () => {
      // The idempotency guard above must only discard matches wholly inside a placeholder.
      // A secret like "leak<redacted>" extends outside one and must still be caught.
      logger.registerSecret("leak<redacted>");
      expect(redactSecrets("value=leak<redacted>")).toBe("value=<redacted>");
    });

    test("merges two secrets that cross (neither contains the other) without leaking a fragment of either", () => {
      logger.registerSecret("crossoverleftpart");
      logger.registerSecret("leftpartcrossoverright");
      // "leftpartcrossoverright" starts in the middle of "crossoverleftpart".
      const output = captureStderr(() => logger.info("value=crossoverleftpartcrossoverright"));
      expect(output).toBe("ℹ value=<redacted>\n");
    });

    test("does not leak internal redaction machinery when a registered secret happens to contain 'redact'", () => {
      logger.registerSecret("first-registered-secret-value");
      logger.registerSecret("redact");
      const output = captureStderr(() =>
        logger.info("value=<redacted> first-registered-secret-value"),
      );
      expect(output).toBe("ℹ value=<redacted> <redacted>\n");
    });

    test("finds a newly registered secret even though the earlier one already triggered a redaction", () => {
      // The multi-pattern matcher is cached and only rebuilt when a genuinely new secret is
      // registered (see registerSecret's automaton invalidation) — this exercises both the
      // "before invalidation" and "after invalidation" paths against the same matcher.
      logger.registerSecret("cache-invalidation-first-secret");
      expect(captureStderr(() => logger.info("cache-invalidation-first-secret"))).toContain(
        "<redacted>",
      );

      logger.registerSecret("cache-invalidation-second-secret");
      const output = captureStderr(() => logger.info("cache-invalidation-second-secret"));
      expect(output).toContain("<redacted>");
      expect(output).not.toContain("cache-invalidation-second-secret");

      // Re-registering the first secret (no-op on the underlying Set) must not stop the
      // second secret from still being found by the cached matcher.
      logger.registerSecret("cache-invalidation-first-secret");
      const stillWorks = captureStderr(() => logger.info("cache-invalidation-second-secret"));
      expect(stillWorks).not.toContain("cache-invalidation-second-secret");
    });
  });
});

describe("sanitizeTerminalText", () => {
  test("strips ANSI escapes and control characters from server-provided text", () => {
    const input =
      "\u001b[31mRed\u001b[0m title\u0007 with\rCR\u007f and \u2028line sep\u001b]8;;https://x\u0007";
    expect(sanitizeTerminalText(input)).toBe("Red title withCR and line sep");
  });

  test("collapses runs of whitespace, turns tabs and newlines into one space, and trims", () => {
    expect(sanitizeTerminalText("  a\t\tb\n\nc  ")).toBe("a b c");
  });

  test("keeps non-ASCII text intact", () => {
    expect(sanitizeTerminalText("メンテナンス予定 — région")).toBe("メンテナンス予定 — région");
  });
});

describe("sanitizeTerminalBlock", () => {
  test("strips escapes and control characters but keeps newlines and indentation", () => {
    const input = "Line one\u001b[2J\n\n  - item\twith tab\r\n\u0007done\u2029";
    expect(sanitizeTerminalBlock(input)).toBe("Line one\n\n  - item\twith tab\ndone");
  });
});
