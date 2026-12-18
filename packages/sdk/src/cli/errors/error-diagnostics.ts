import { Code, ConnectError } from "@connectrpc/connect";
import type { CLIErrorCode } from "./codes";
import type { Jsonifiable } from "type-fest";

/** Where a failure originated, for tooling that links to source. */
export interface ErrorSourceLocation {
  /** Absolute path to the file the failure points at. */
  file: string;
  /** 1-based line within `file`. */
  line?: number | undefined;
}

interface ErrorDiagnostics {
  code?: CLIErrorCode | undefined;
  suggestion?: string | undefined;
  context?: Readonly<Record<string, Jsonifiable | undefined>> | undefined;
  causes?: Readonly<Record<string, unknown>> | undefined;
  location?: ErrorSourceLocation | undefined;
}

const diagnostics = new WeakMap<Error, ErrorDiagnostics>();

/**
 * Attach output diagnostics without changing the error type used by callers.
 * @param error - Original error
 * @param details - Safe diagnostic fields supplied by the producer
 * @returns Original error
 */
export function withErrorDiagnostics<T extends Error>(error: T, details: ErrorDiagnostics): T {
  diagnostics.set(error, { ...diagnostics.get(error), ...details });
  return error;
}

/**
 * Read producer diagnostics and recovery guidance for a failure.
 * @param error - Failure being rendered
 * @returns Diagnostic fields
 */
export function getErrorDiagnostics(error: Error): ErrorDiagnostics {
  return {
    ...(error instanceof ConnectError ? { suggestion: rpcSuggestion(error.code) } : {}),
    ...diagnostics.get(error),
  };
}

function rpcSuggestion(code: Code): string | undefined {
  switch (code) {
    case Code.Unauthenticated:
      return "Check the active token and profile with `tailor auth status`, given the same profile (`profile` / `--profile`) and environment, such as the `--env-file` files, as the failed call. For an environment token, replace TAILOR_PLATFORM_TOKEN; otherwise log in again with `tailor login` the way the profile first logged in, in a browser or with `--machine-user`. See `tailor login --help`.";
    case Code.PermissionDenied:
      return "Check the active identity and profile with `tailor auth status`, given the same profile (`profile` / `--profile`) and environment, such as the `--env-file` files, as the failed call, then verify its workspace role and token permissions.";
    case Code.Unavailable:
    case Code.DeadlineExceeded:
      return "Check network connectivity and platform availability. A write may already have completed; inspect the current resource state before retrying.";
    default:
      return undefined;
  }
}
