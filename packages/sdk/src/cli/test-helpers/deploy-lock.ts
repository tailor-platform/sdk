import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { durationFromMs, timestampFromDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  type DeployLock,
  DeployLockSchema,
} from "@tailor-platform/tailor-proto/deploy_lock_resource_pb";
import type { OperatorClientMocks } from "./operator-client";

/** Token that {@link deployLockRpcs} hands out. */
export const DEPLOY_LOCK_TOKEN = "fake-deploy-lock-token";

/** How long the lock of {@link deployLockRpcs} lives without a renewal. */
export const DEPLOY_LOCK_TTL_MS = 60_000;

/**
 * A deploy lock as the Platform describes it.
 * @param lock - Fields that differ from those of a `tailor deploy` by alice@example.com
 * @returns The lock
 */
export function deployLock(lock: MessageInitShape<typeof DeployLockSchema> = {}): DeployLock {
  return create(DeployLockSchema, {
    lockId: "lock-id",
    holderUserId: "user-id",
    holderEmail: "alice@example.com",
    operation: "deploy",
    acquiredAt: timestampFromDate(new Date("2026-12-24T10:02:13Z")),
    expiresAt: timestampFromDate(new Date("2026-12-24T10:05:40Z")),
    ...lock,
  });
}

/**
 * The error that refuses an acquisition while another run holds the lock.
 * @param lock - Fields of the held lock, as {@link deployLock} takes them
 * @returns The error
 */
export function heldDeployLock(lock?: MessageInitShape<typeof DeployLockSchema>): ConnectError {
  return new ConnectError("held", Code.Aborted, undefined, [
    { desc: DeployLockSchema, value: deployLock(lock) },
  ]);
}

/**
 * Responses for the requests that taking the deploy lock sends, on a workspace that nobody else
 * locks and where no migration runs. Spread them into the methods of `mockOperatorClient()`.
 * @returns A fresh set of the methods' mocks
 */
export function deployLockRpcs() {
  return {
    acquireDeployLock: async () => ({
      lock: deployLock(),
      token: DEPLOY_LOCK_TOKEN,
      ttl: durationFromMs(DEPLOY_LOCK_TTL_MS),
    }),
    renewDeployLock: async () => ({ ttl: durationFromMs(DEPLOY_LOCK_TTL_MS) }),
    releaseDeployLock: async () => ({}),
    getDeployLock: async () => ({}),
    listWorkflows: async () => ({ workflows: [], nextPageToken: "" }),
  } satisfies OperatorClientMocks<
    | "acquireDeployLock"
    | "renewDeployLock"
    | "releaseDeployLock"
    | "getDeployLock"
    | "listWorkflows"
  >;
}
