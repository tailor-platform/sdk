import { CLIError } from "#/cli/errors/errors";
import { isNotFoundError, type OperatorClient } from "#/cli/platform/client";
import { logger } from "#/cli/ui/logger";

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
export function hasStaticWebsiteUrlPlaceholder(value: unknown): value is string {
  return typeof value === "string" && STATIC_WEBSITE_URL_PATTERN.test(value);
}

/**
 * Extract the static website name from a `name:url[/path]` placeholder.
 * @param value - A value already confirmed via {@link hasStaticWebsiteUrlPlaceholder}
 * @returns The site name, or the whole value if it does not actually match (defensive fallback)
 */
export function staticWebsiteNameFromPlaceholder(value: string): string {
  const match = value.match(STATIC_WEBSITE_URL_PATTERN);
  return match?.index !== undefined ? value.substring(0, match.index) : value;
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
      const match = url.match(STATIC_WEBSITE_URL_PATTERN);

      if (match && match.index !== undefined) {
        const siteName = url.substring(0, match.index);
        const pathSuffix = match[1] || "";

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
          logger.warn(`Static website "${siteName}" has no URL assigned yet. ${fallbackNote}`);
          return unresolved(url);
        } catch (error) {
          if (isNotFoundError(error)) {
            if (expectedLocalNames?.has(siteName)) {
              return [url];
            }
          } else if (failOnUnexpectedError) {
            throw error;
          }
          logger.warn(
            `Static website "${siteName}" not found for ${context} configuration. ${fallbackNote}`,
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
    if (!hasStaticWebsiteUrlPlaceholder(value)) continue;
    const siteName = value.slice(0, value.search(STATIC_WEBSITE_URL_PATTERN));
    if (expectedLocalNames?.has(siteName)) {
      logger.warn(
        `${envLabel(key)} keeps the unresolved value "${value}" for now because static website "${siteName}" ` +
          `isn't available yet; this deploy rebuilds automatically once it is, to inject the real URL.`,
      );
      continue;
    }
    logger.warn(
      `${envLabel(key)} keeps the unresolved value "${value}". ` +
        `The literal pattern is passed to your code at runtime.`,
    );
  }
}
