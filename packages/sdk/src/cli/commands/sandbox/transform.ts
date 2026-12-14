import { timestampDate, type Timestamp } from "@bufbuild/protobuf/wkt";
import {
  Sandbox_Status,
  SandboxExecution_Status,
} from "@tailor-platform/tailor-proto/sandbox_resource_pb";
import { protoEnumName } from "#/cli/platform/proto-enum";
import type { Sandbox, SandboxExecution } from "@tailor-platform/tailor-proto/sandbox_resource_pb";

export interface SandboxInfo {
  id: string;
  name: string;
  template: string;
  status: string;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
  failureMessage: string;
}

export interface SandboxExecutionInfo {
  id: string;
  sandboxId: string;
  status: string;
  exitCode: number | null;
  startedAt: string;
  finishedAt: string;
  outputTruncated: boolean;
}

function toISO(ts: Timestamp | undefined): string {
  return ts ? timestampDate(ts).toISOString() : "N/A";
}

/**
 * Transform a Sandbox to SandboxInfo for display.
 * @param sandbox - Sandbox from proto
 * @returns Sandbox info
 */
export function toSandboxInfo(sandbox: Sandbox): SandboxInfo {
  return {
    id: sandbox.id,
    name: sandbox.name,
    template: sandbox.template,
    status: protoEnumName(Sandbox_Status, sandbox.status) ?? "UNSPECIFIED",
    createdAt: toISO(sandbox.createdAt),
    lastActiveAt: toISO(sandbox.lastActiveAt),
    expiresAt: toISO(sandbox.expiresAt),
    failureMessage: sandbox.failureMessage ?? "",
  };
}

/**
 * Transform a SandboxExecution to SandboxExecutionInfo for display.
 * @param execution - SandboxExecution from proto
 * @returns Sandbox execution info
 */
export function toSandboxExecutionInfo(execution: SandboxExecution): SandboxExecutionInfo {
  return {
    id: execution.id,
    sandboxId: execution.sandboxId,
    status: protoEnumName(SandboxExecution_Status, execution.status) ?? "UNSPECIFIED",
    exitCode: execution.exitCode ?? null,
    startedAt: toISO(execution.startedAt),
    finishedAt: toISO(execution.finishedAt),
    outputTruncated: execution.outputTruncated,
  };
}
