import { Code, ConnectError } from "@connectrpc/connect";
import { isDeployLockLost } from "./deploy-lock-lease";

/** Codes the platform returns for a rotation it refused before replacing the secret. */
const ROTATION_REFUSED_CODES: ReadonlySet<Code> = new Set([
  Code.InvalidArgument,
  Code.NotFound,
  Code.FailedPrecondition,
  Code.PermissionDenied,
  Code.Unauthenticated,
]);

/**
 * Whether a failed secret rotation was refused before the platform replaced the secret.
 * @param error - Error thrown by the rotation call
 * @returns True when the old secret is still the valid one
 */
export function isRotationRefused(error: unknown): boolean {
  if (isDeployLockLost(error)) return true;
  return error instanceof ConnectError && ROTATION_REFUSED_CODES.has(error.code);
}
