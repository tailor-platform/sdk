import { Code, ConnectError } from "@connectrpc/connect";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { collectWarnings, resetPrintedWarnings } from "#/cli/errors/warnings";
import { type OperatorClient } from "#/cli/platform/client";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { logger } from "#/cli/ui/logger";
import {
  parseStaticWebsiteUrlPlaceholder,
  resolveStaticWebsiteUrls,
  resolveStaticWebsiteUrlsInEnv,
} from "./static-website-urls";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { GetStaticWebsiteResponseSchema } from "@tailor-platform/tailor-proto/staticwebsite_pb";

function makeClient(
  impl: (name: string) => Promise<MessageInitShape<typeof GetStaticWebsiteResponseSchema>>,
): OperatorClient {
  return mockOperatorClient({ getStaticWebsite: (request) => impl(request.name ?? "") });
}

beforeEach(() => {
  resetPrintedWarnings();
});

describe("parseStaticWebsiteUrlPlaceholder", () => {
  test.each([
    ["my-site:url", { siteName: "my-site", pathSuffix: "" }],
    ["my-site:url/callback", { siteName: "my-site", pathSuffix: "/callback" }],
    ["https://example.com", undefined],
  ])("parses %j", (value, expected) => {
    expect(parseStaticWebsiteUrlPlaceholder(value)).toEqual(expected);
  });
});

describe("resolveStaticWebsiteUrls", () => {
  test("resolves :url patterns to fetched URLs", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "https://site.example.com" } }));

    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url", "my-site:url/", "my-site:url/callback", "https://literal.example.com"],
      "CORS",
    );

    expect(resolved).toEqual([
      "https://site.example.com",
      "https://site.example.com/",
      "https://site.example.com/callback",
      "https://literal.example.com",
    ]);
  });

  test("warns and drops entry when site is missing and not expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const { value: resolved, warnings } = await collectWarnings(() =>
      resolveStaticWebsiteUrls(client, "ws-1", ["unknown:url"], "CORS"),
    );

    expect(resolved).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "unknown" not found for CORS configuration. Excluding from CORS.',
    );
    expect(warnings).toEqual([
      {
        type: "staticWebsiteNotFound",
        message: 'Static website "unknown" not found for CORS configuration. Excluding from CORS.',
        context: { staticWebsite: "unknown", value: "unknown:url" },
      },
    ]);
  });

  test("suppresses warning and keeps original pattern when site is expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url", "my-site:url/callback"],
      "CORS",
      { expectedLocalNames: new Set(["my-site"]) },
    );

    expect(resolved).toEqual(["my-site:url", "my-site:url/callback"]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test("still warns when URL is not assigned yet, even when site is expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    const { value: resolved, warnings } = await collectWarnings(() =>
      resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
        expectedLocalNames: new Set(["my-site"]),
      }),
    );

    expect(resolved).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" has no URL assigned yet. Excluding from CORS.',
    );
    expect(warnings).toEqual([
      {
        type: "staticWebsiteUrlNotAssigned",
        message: 'Static website "my-site" has no URL assigned yet. Excluding from CORS.',
        context: { staticWebsite: "my-site", value: "my-site:url" },
      },
    ]);
  });

  test("does not suppress non-NotFound errors even when site is expected locally", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("service unavailable", Code.Unavailable);
    });

    const { value: resolved, warnings } = await collectWarnings(() =>
      resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
        expectedLocalNames: new Set(["my-site"]),
      }),
    );

    expect(resolved).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" not found for CORS configuration. Excluding from CORS.',
    );
    expect(warnings).toEqual([
      {
        type: "staticWebsiteLookupFailed",
        message: 'Static website "my-site" not found for CORS configuration. Excluding from CORS.',
        context: {
          staticWebsite: "my-site",
          value: "my-site:url",
          error: "[unavailable] service unavailable",
        },
      },
    ]);
  });

  test("re-throws a non-NotFound error instead of falling back when failOnUnexpectedError is set", async () => {
    const error = new ConnectError("service unavailable", Code.Unavailable);
    const client = makeClient(async () => {
      throw error;
    });

    await expect(
      resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
        failOnUnexpectedError: true,
      }),
    ).rejects.toThrow(error);
  });

  test("still keeps a NotFound entry unresolved when failOnUnexpectedError is set", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["unknown:url"], "CORS", {
      failOnUnexpectedError: true,
      keepUnresolved: true,
    });

    expect(resolved).toEqual(["unknown:url"]);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  test("fails instead of keeping an unresolved entry when a site has no URL yet, isn't expected locally, and failOnUnexpectedError is set", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    await expect(
      resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
        failOnUnexpectedError: true,
        keepUnresolved: true,
      }),
    ).rejects.toThrow('Static website "my-site" exists but has no URL assigned yet.');
  });

  test("still keeps an unassigned-URL entry unresolved when the site is expected locally, even with failOnUnexpectedError", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    const resolved = await resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", {
      failOnUnexpectedError: true,
      keepUnresolved: true,
      expectedLocalNames: new Set(["my-site"]),
    });

    expect(resolved).toEqual(["my-site:url"]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" has no URL assigned yet. Leaving the CORS value unresolved.',
    );
  });

  test("looks up a site once even when multiple values reference it", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });

    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url", "my-site:url/callback"],
      "CORS",
    );

    expect(resolved).toEqual(["https://site.example.com", "https://site.example.com/callback"]);
    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });

  test("reuses a lookup from a shared siteLookupCache instead of calling getStaticWebsite again", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });
    const siteLookupCache: NonNullable<
      Parameters<typeof resolveStaticWebsiteUrls>[4]
    >["siteLookupCache"] = new Map();

    await resolveStaticWebsiteUrls(client, "ws-1", ["my-site:url"], "CORS", { siteLookupCache });
    const resolved = await resolveStaticWebsiteUrls(
      client,
      "ws-1",
      ["my-site:url/callback"],
      "OAuth2 redirect URIs",
      {
        siteLookupCache,
      },
    );

    expect(resolved).toEqual(["https://site.example.com/callback"]);
    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });
});

describe("resolveStaticWebsiteUrlsInEnv", () => {
  test("resolves :url values and leaves every other value untouched", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "https://site.example.com" } }));

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", {
      SITE_URL: "my-site:url",
      CALLBACK_URL: "my-site:url/callback",
      API_URL: "https://literal.example.com",
      RETRIES: 3,
      DEBUG: false,
    });

    expect(resolved).toEqual({
      SITE_URL: "https://site.example.com",
      CALLBACK_URL: "https://site.example.com/callback",
      API_URL: "https://literal.example.com",
      RETRIES: 3,
      DEBUG: false,
    });
  });

  test("looks a site up once across records that share a lookup cache", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "https://site.example.com" } }));
    const siteLookupCache = new Map();

    await resolveStaticWebsiteUrlsInEnv(client, "ws-1", { A: "my-site:url" }, { siteLookupCache });
    await resolveStaticWebsiteUrlsInEnv(client, "ws-1", { B: "my-site:url" }, { siteLookupCache });

    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });

  test("names the service whose env keeps a placeholder", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const { warnings } = await collectWarnings(() =>
      resolveStaticWebsiteUrlsInEnv(
        client,
        "ws-1",
        { SITE_URL: "unknown:url" },
        { service: 'resolver namespace "shop-api"' },
      ),
    );

    expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
      'Static website "unknown" not found for resolver namespace "shop-api" env "SITE_URL" configuration. Leaving the resolver namespace "shop-api" env "SITE_URL" value unresolved.',
      'resolver namespace "shop-api" env "SITE_URL" keeps the unresolved value "unknown:url". The literal pattern is passed to your code at runtime.',
    ]);
    expect(warnings).toEqual([
      {
        type: "staticWebsiteNotFound",
        message:
          'Static website "unknown" not found for resolver namespace "shop-api" env "SITE_URL" configuration. Leaving the resolver namespace "shop-api" env "SITE_URL" value unresolved.',
        context: { staticWebsite: "unknown", value: "unknown:url" },
      },
      {
        type: "envStaticWebsiteUrlUnresolved",
        message:
          'resolver namespace "shop-api" env "SITE_URL" keeps the unresolved value "unknown:url". The literal pattern is passed to your code at runtime.',
        context: { envKey: "SITE_URL", value: "unknown:url", staticWebsite: "unknown" },
      },
    ]);
  });

  test("returns the record as-is without a lookup when no value is a placeholder", async () => {
    const client = mockOperatorClient({ getStaticWebsite: {} });
    const env = { API_URL: "https://literal.example.com", RETRIES: 3 };

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", env);

    expect(resolved).toBe(env);
    expect(client.getStaticWebsite).not.toHaveBeenCalled();
  });

  test("keeps the placeholder instead of dropping the key when the site is missing", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", {
      SITE_URL: "unknown:url",
    });

    expect(resolved).toEqual({ SITE_URL: "unknown:url" });
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "unknown" not found for env "SITE_URL" configuration. Leaving the env "SITE_URL" value unresolved.',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'env "SITE_URL" keeps the unresolved value "unknown:url". The literal pattern is passed to your code at runtime.',
    );
  });

  test("keeps the placeholder and points at the next deploy when the site is created later in this run", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });

    const { value: resolved, warnings } = await collectWarnings(() =>
      resolveStaticWebsiteUrlsInEnv(
        client,
        "ws-1",
        { SITE_URL: "my-site:url" },
        { expectedLocalNames: new Set(["my-site"]) },
      ),
    );

    expect(resolved).toEqual({ SITE_URL: "my-site:url" });
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      'env "SITE_URL" keeps the unresolved value "my-site:url" for now because static website "my-site" isn\'t available yet; this deploy rebuilds automatically once it is, to inject the real URL.',
    );
    expect(warnings).toEqual([
      {
        type: "envStaticWebsiteUrlPending",
        message:
          'env "SITE_URL" keeps the unresolved value "my-site:url" for now because static website "my-site" isn\'t available yet; this deploy rebuilds automatically once it is, to inject the real URL.',
        context: { envKey: "SITE_URL", value: "my-site:url", staticWebsite: "my-site" },
      },
    ]);
  });

  test("returns a warning that resolving the env again repeats once to each call that collects warnings, printing it once", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => {
      throw new ConnectError("not found", Code.NotFound);
    });
    const resolveEnv = () =>
      resolveStaticWebsiteUrlsInEnv(
        client,
        "ws-1",
        { SITE_URL: "my-site:url" },
        { expectedLocalNames: new Set(["my-site"]) },
      );

    const first = await collectWarnings(async () => {
      await resolveEnv();
      await resolveEnv();
    });
    const second = await collectWarnings(resolveEnv);

    const warning = {
      type: "envStaticWebsiteUrlPending",
      message:
        'env "SITE_URL" keeps the unresolved value "my-site:url" for now because static website "my-site" isn\'t available yet; this deploy rebuilds automatically once it is, to inject the real URL.',
      context: { envKey: "SITE_URL", value: "my-site:url", staticWebsite: "my-site" },
    };
    expect(first.warnings).toEqual([warning]);
    expect(second.warnings).toEqual([warning]);
    expect(warnSpy).toHaveBeenCalledOnce();
  });

  test("keeps the placeholder when the site exists but has no URL yet, for a name in expectedLocalNames", async () => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    const resolved = await resolveStaticWebsiteUrlsInEnv(
      client,
      "ws-1",
      { SITE_URL: "my-site:url" },
      { expectedLocalNames: new Set(["my-site"]) },
    );

    expect(resolved).toEqual({ SITE_URL: "my-site:url" });
    expect(warnSpy).toHaveBeenCalledWith(
      'Static website "my-site" has no URL assigned yet. Leaving the env "SITE_URL" value unresolved.',
    );
  });

  test("fails instead of shipping the placeholder when the site has no URL yet and isn't in expectedLocalNames", async () => {
    const client = makeClient(async () => ({ staticwebsite: { url: "" } }));

    await expect(
      resolveStaticWebsiteUrlsInEnv(client, "ws-1", { SITE_URL: "my-site:url" }),
    ).rejects.toThrow('Static website "my-site" exists but has no URL assigned yet.');
  });

  test("fails instead of shipping the placeholder when the lookup fails with an unexpected error", async () => {
    const error = new ConnectError("service unavailable", Code.Unavailable);
    const client = makeClient(async () => {
      throw error;
    });

    await expect(
      resolveStaticWebsiteUrlsInEnv(client, "ws-1", { SITE_URL: "my-site:url" }),
    ).rejects.toThrow(error);
  });

  test("looks up a site once even when multiple env keys reference it", async () => {
    const client = mockOperatorClient({
      getStaticWebsite: { staticwebsite: { url: "https://site.example.com" } },
    });

    const resolved = await resolveStaticWebsiteUrlsInEnv(client, "ws-1", {
      SITE_URL: "my-site:url",
      CALLBACK_URL: "my-site:url/callback",
    });

    expect(resolved).toEqual({
      SITE_URL: "https://site.example.com",
      CALLBACK_URL: "https://site.example.com/callback",
    });
    expect(client.getStaticWebsite).toHaveBeenCalledOnce();
  });
});
