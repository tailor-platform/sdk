import { readStringEnv } from "#/cli/args/env-vars";
import { CLIError } from "#/cli/errors/errors";
import { getPlatformBaseUrl, userAgent, type PlatformClientConfig } from "#/cli/platform/client";
import { loadAccessToken, loadPlatformClientConfig } from "#/cli/platform/context";
import { isReadEndpoint } from "./proto-reflect";

export interface ApiCallOptions {
  profile?: string | undefined;
  endpoint: string;
  body?: string | undefined;
  /**
   * Stops the call, rejecting with the signal's reason. A request to a method that only reads is
   * aborted in flight; one to any other method is sent only while the signal has not aborted, and
   * once sent, the call finishes.
   */
  signal?: AbortSignal | undefined;
}

export interface ApiCallResult {
  status: number;
  data: unknown;
}

/**
 * Call Tailor Platform API endpoints directly.
 * If the endpoint doesn't contain "/", it defaults to `tailor.v1.OperatorService/{endpoint}`.
 * @param options - API call options (profile, endpoint, body, signal)
 * @returns Response status and data
 */
export async function apiCall(options: ApiCallOptions): Promise<ApiCallResult> {
  const accessToken = await loadAccessToken({
    profile: options.profile,
    signal: options.signal,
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
  const read = isReadEndpoint(endpointPath);
  const ua = await userAgent();
  options.signal?.throwIfAborted();

  const response = await fetch(url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": ua,
    },
    body: options.body ?? "{}",
    ...(read && { signal: options.signal }),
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
