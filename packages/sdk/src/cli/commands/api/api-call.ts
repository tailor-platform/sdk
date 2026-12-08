import { readStringEnv } from "#/cli/args/env-vars";
import { CLIError } from "#/cli/errors/errors";
import { getPlatformBaseUrl, userAgent, type PlatformClientConfig } from "#/cli/platform/client";
import { loadPlatformClientConfig } from "#/cli/platform/context";
import { type CliDeps, defaultCliDeps } from "#/cli/platform/deps";

export interface ApiCallOptions {
  profile?: string | undefined;
  endpoint: string;
  body?: string | undefined;
}

export interface ApiCallResult {
  status: number;
  data: unknown;
}

/**
 * Call Tailor Platform API endpoints directly.
 * If the endpoint doesn't contain "/", it defaults to `tailor.v1.OperatorService/{endpoint}`.
 * @param options - API call options (profile, endpoint, body)
 * @returns Response status and data
 */
export async function apiCall(options: ApiCallOptions): Promise<ApiCallResult> {
  return await apiCallWith(defaultCliDeps, options);
}

/**
 * {@link apiCall} with the given Platform access.
 * @param deps - Platform access
 * @param options - API call options (profile, endpoint, body)
 * @returns Response status and data
 */
export async function apiCallWith(deps: CliDeps, options: ApiCallOptions): Promise<ApiCallResult> {
  const accessToken = await deps.loadAccessToken({
    profile: options.profile,
  });
  let platformConfig: PlatformClientConfig | undefined;
  try {
    platformConfig = await loadPlatformClientConfig({
      profile: options.profile,
    });
  } catch (error) {
    if (!readStringEnv("TAILOR_PLATFORM_TOKEN")) throw error;
  }

  let endpointPath: string;
  if (options.endpoint.includes("/")) {
    endpointPath = options.endpoint;
  } else {
    endpointPath = `tailor.v1.OperatorService/${options.endpoint}`;
  }

  const url = new URL(endpointPath, getPlatformBaseUrl(platformConfig));

  const response = await fetch(url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": await userAgent(),
    },
    body: options.body ?? "{}",
  });

  const data: unknown = await response.json();

  if (!response.ok) {
    throw CLIError({
      code: "API_REQUEST_FAILED",
      message: `API call failed (${response.status}): ${JSON.stringify(data)}`,
      context: { status: response.status },
    });
  }

  return {
    status: response.status,
    data,
  };
}
