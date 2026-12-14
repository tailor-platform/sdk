import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning } from "#/cli/errors/warnings";
import { isNotFoundError, type OperatorClient } from "#/cli/platform/client";

/**
 * Options for `resolveStaticWebsiteUrls`.
 */
export type ResolveStaticWebsiteUrlsOptions = {
  /**
   * Names of static websites that are defined locally in the current
   * configuration. When the platform-side lookup for a name in this set
   * fails specifically with a `NotFound` error, the warning is suppressed
   * and the original `name:url[/path]` pattern is returned unresolved
   * instead of being dropped.
   *
   * Use this from plan-phase callers to avoid noisy warnings on the first
   * deployment, where the static website will be created later in the same
   * apply run. Other failure modes ("URL not yet assigned", transient RPC
   * errors, permission errors) are unaffected by this option: they still log
   * a warning, and separately, `failOnUnexpectedError` decides whether they
   * abort instead.
   */
  expectedLocalNames?: ReadonlySet<string> | undefined;
  /**
   * When true, an entry that cannot be resolved keeps its original
   * `name:url[/path]` pattern instead of being dropped, and the warning says
   * so. Callers whose target is a fixed-shape value (an env var, for example)
   * rather than a list use this, because silently dropping the value would
   * change the shape of what user code receives.
   */
  keepUnresolved?: boolean | undefined;
  /**
   * When true, a lookup failure other than `NotFound` (a permission error, a
   * transient RPC failure, ...) is re-thrown instead of being downgraded to a
   * warning. A site that exists but has no URL assigned yet is treated the
   * same way, unless its name is in `expectedLocalNames` -- there, a rebuild
   * is expected to resolve it, so it is kept unresolved with a warning
   * instead. Callers where the fallback value ends up embedded in deployed
   * code use this, since shipping it silently is worse than failing the
   * deploy. A `NotFound` for a name in `expectedLocalNames` is unaffected.
   */
  failOnUnexpectedError?: boolean | undefined;
  /**
   * Shared `getStaticWebsite` lookups, keyed by site name. Pass the same map
   * across multiple calls that may reference the same site (for example, one
   * call per `env` key) so only the first caller for a given name issues the
   * platform lookup; the rest reuse its result.
   */
  siteLookupCache?: Map<string, ReturnType<OperatorClient["getStaticWebsite"]>> | undefined;
};

/** `name:url[/path]` static website placeholder, anchored at the end. */
const STATIC_WEBSITE_URL_PATTERN = /:url(\/.*)?$/;

/**
 * Check whether a value is a `name:url[/path]` static website placeholder.
 * @param value - Value to test; non-strings are never placeholders
 * @returns True when the value still needs static website resolution
 */
function hasStaticWebsiteUrlPlaceholder(value: unknown): value is string {
  return parseStaticWebsiteUrlPlaceholder(value) !== undefined;
}

/**
 * Split a `name:url[/path]` static website placeholder.
 * @param value - Value to read; non-strings are never placeholders
 * @returns The site name and the `/path` after `:url`, or undefined for a non-placeholder
 */
export function parseStaticWebsiteUrlPlaceholder(
  value: unknown,
): { siteName: string; pathSuffix: string } | undefined {
  if (typeof value !== "string") return undefined;
  const match = STATIC_WEBSITE_URL_PATTERN.exec(value);
  return match ? { siteName: value.slice(0, match.index), pathSuffix: match[1] ?? "" } : undefined;
}

/**
 * Resolve "name:url" patterns to actual Static Website URLs.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param urls - URLs or name:url patterns
 * @param context - Logging context (e.g., "CORS", "OAuth2 redirect URIs")
 * @param options - Optional behavior overrides
 * @returns Resolved URLs (or the original pattern for entries marked as
 *   expected-but-not-yet-deployed via `options.expectedLocalNames`)
 */
export async function resolveStaticWebsiteUrls(
  client: OperatorClient,
  workspaceId: string,
  urls: string[] | undefined,
  context: string, // for logging context (e.g., "CORS", "OAuth2 redirect URIs")
  options: ResolveStaticWebsiteUrlsOptions = {},
): Promise<string[]> {
  if (!urls) {
    return [];
  }

  const { expectedLocalNames, keepUnresolved = false, failOnUnexpectedError = false } = options;
  const unresolved = (url: string) => (keepUnresolved ? [url] : []);
  const fallbackNote = keepUnresolved
    ? `Leaving the ${context} value unresolved.`
    : `Excluding from ${context}.`;
  const siteLookupCache: NonNullable<ResolveStaticWebsiteUrlsOptions["siteLookupCache"]> =
    options.siteLookupCache ?? new Map<string, ReturnType<OperatorClient["getStaticWebsite"]>>();
  const lookupSite = (siteName: string) => {
    let lookup = siteLookupCache.get(siteName);
    if (!lookup) {
      lookup = client.getStaticWebsite({ workspaceId, name: siteName });
      siteLookupCache.set(siteName, lookup);
    }
    return lookup;
  };

  const results = await Promise.all(
    urls.map(async (url) => {
      const placeholder = parseStaticWebsiteUrlPlaceholder(url);

      if (placeholder) {
        const { siteName, pathSuffix } = placeholder;

        try {
          const response = await lookupSite(siteName);

          if (response.staticwebsite?.url) {
            return [response.staticwebsite.url + pathSuffix];
          }
          // A site outside `expectedLocalNames` has no pending rebuild that
          // will ever re-check it, so this deploy is the only chance to catch
          // a missing URL -- keeping it unresolved here would ship the
          // literal placeholder with nothing left to fail on.
          if (!expectedLocalNames?.has(siteName) && failOnUnexpectedError) {
            throw CLIError({
              code: "STATIC_WEBSITE_URL_NOT_ASSIGNED",
              message: `Static website "${siteName}" exists but has no URL assigned yet.`,
              suggestion: "Re-run the deploy once the static website's URL is available.",
            });
          }
          reportUrlWarning({
            type: "staticWebsiteUrlNotAssigned",
            message: `Static website "${siteName}" has no URL assigned yet. ${fallbackNote}`,
            context: { staticWebsite: siteName, value: url },
          });
          return unresolved(url);
        } catch (error) {
          const notFound = isNotFoundError(error);
          if (notFound) {
            if (expectedLocalNames?.has(siteName)) {
              return [url];
            }
          } else if (failOnUnexpectedError) {
            throw error;
          }
          const message = `Static website "${siteName}" not found for ${context} configuration. ${fallbackNote}`;
          const site = { staticWebsite: siteName, value: url };
          reportUrlWarning(
            notFound
              ? { type: "staticWebsiteNotFound", message, context: site }
              : {
                  type: "staticWebsiteLookupFailed",
                  message,
                  context: {
                    ...site,
                    error: error instanceof Error ? error.message : String(error),
                  },
                },
          );
          return unresolved(url);
        }
      }
      return [url];
    }),
  );

  return results.flat();
}

/** `env` values as a config declares them. */
export type ApplicationEnv = Readonly<Record<string, string | number | boolean>>;

export type ResolveEnvStaticWebsiteUrlsOptions = Omit<
  ResolveStaticWebsiteUrlsOptions,
  "keepUnresolved" | "failOnUnexpectedError"
> & {
  /** The service whose env this is, as messages name it before `env "<key>"`, e.g. `resolver namespace "shop-api"`. */
  service?: string | undefined;
};

/**
 * Resolve `name:url` patterns held by an application's `env` values.
 *
 * `env` reaches user code verbatim -- it is embedded in the executor args and
 * resolver operationHook expressions -- so an unresolved placeholder is
 * delivered as the literal string `"my-site:url"`. Each placeholder value goes
 * through `resolveStaticWebsiteUrls`, which keeps the same first-deployment
 * semantics as `cors` and OAuth2 redirect URIs for a website this deploy run
 * is about to create (left as-is, with a warning naming the site and noting
 * this deploy will rebuild to inject the real URL once it exists), but --
 * unlike `cors` -- fails the deploy on any other lookup failure instead of
 * shipping the unresolved placeholder into deployed code.
 *
 * Values that are not placeholders -- and the record itself when it holds no
 * placeholder at all -- are returned untouched, so the common case costs no
 * platform round trip.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param env - Application env record
 * @param options - Optional behavior overrides
 * @returns An env record with resolvable placeholders replaced by URLs
 */
export async function resolveStaticWebsiteUrlsInEnv(
  client: OperatorClient,
  workspaceId: string,
  env: ApplicationEnv | undefined,
  options: ResolveEnvStaticWebsiteUrlsOptions = {},
): Promise<ApplicationEnv> {
  if (!env || !Object.values(env).some(hasStaticWebsiteUrlPlaceholder)) {
    return env ?? {};
  }

  const { service, ...resolveOptions } = options;
  // Shared across every key below, so two keys referencing the same site
  // (e.g. `siteUrl` and `callbackUrl`) issue one getStaticWebsite call, not
  // one per key.
  const siteLookupCache =
    options.siteLookupCache ?? new Map<string, ReturnType<OperatorClient["getStaticWebsite"]>>();
  const envLabel = (key: string) => `${service === undefined ? "" : `${service} `}env "${key}"`;

  const entries = await Promise.all(
    Object.entries(env).map(async ([key, value]) => {
      if (!hasStaticWebsiteUrlPlaceholder(value)) {
        return [key, value] as const;
      }
      const [resolved] = await resolveStaticWebsiteUrls(
        client,
        workspaceId,
        [value],
        envLabel(key),
        {
          ...resolveOptions,
          keepUnresolved: true,
          failOnUnexpectedError: true,
          siteLookupCache,
        },
      );
      return [key, resolved ?? value] as const;
    }),
  );

  const resolved: ApplicationEnv = Object.fromEntries<string | number | boolean>(entries);
  warnUnresolvedEnvPlaceholders(resolved, envLabel, options.expectedLocalNames);
  return resolved;
}

/**
 * Warn about env values that are still `name:url` placeholders after
 * resolution, so a gap surfaces at deploy time instead of as a malformed URL
 * inside a running function.
 * @param env - Env record after resolution
 * @param envLabel - Names an env key in a message
 * @param expectedLocalNames - Static websites this deploy run creates later
 */
function warnUnresolvedEnvPlaceholders(
  env: ApplicationEnv,
  envLabel: (key: string) => string,
  expectedLocalNames: ReadonlySet<string> | undefined,
): void {
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string") continue;
    const siteName = parseStaticWebsiteUrlPlaceholder(value)?.siteName;
    if (siteName === undefined) continue;
    const context = { envKey: key, value, staticWebsite: siteName };
    if (expectedLocalNames?.has(siteName)) {
      reportUrlWarning({
        type: "envStaticWebsiteUrlPending",
        message:
          `${envLabel(key)} keeps the unresolved value "${value}" for now because static website "${siteName}" ` +
          `isn't available yet; this deploy rebuilds automatically once it is, to inject the real URL.`,
        context,
      });
      continue;
    }
    reportUrlWarning({
      type: "envStaticWebsiteUrlUnresolved",
      message:
        `${envLabel(key)} keeps the unresolved value "${value}". ` +
        `The literal pattern is passed to your code at runtime.`,
      context,
    });
  }
}

/** A warning about a `name:url[/path]` placeholder left unresolved. */
type StaticWebsiteUrlWarning = CLIWarning<
  | "envStaticWebsiteUrlPending"
  | "envStaticWebsiteUrlUnresolved"
  | "staticWebsiteLookupFailed"
  | "staticWebsiteNotFound"
  | "staticWebsiteUrlNotAssigned"
> & {
  context: {
    staticWebsite: string;
    /** The placeholder as the config declares it. */
    value: string;
    envKey?: string;
    error?: string;
  };
};

/**
 * Report a warning about a placeholder once for each value, since a deploy resolves the same
 * values again when it rebuilds for static website URLs and when it applies.
 * @param warning - The warning
 */
function reportUrlWarning(warning: StaticWebsiteUrlWarning): void {
  reportWarning(warning, {
    onceKey: `${warning.type}:${warning.message}\0${warning.context.value}`,
  });
}
