import { create } from "@bufbuild/protobuf";
import { Code, ConnectError } from "@connectrpc/connect";
import {
  Condition_Operator,
  ConditionSchema,
  FilterSchema,
  type Filter,
} from "@tailor-platform/tailor-proto/resource_pb";
import {
  Sandbox_Status,
  SandboxExecution_Status,
  type Sandbox,
} from "@tailor-platform/tailor-proto/sandbox_resource_pb";
import { CLIError } from "#/cli/errors/errors";
import { parseProtoEnumName, protoEnumNames } from "#/cli/platform/proto-enum";
import type { OperatorClient } from "#/cli/platform/client";

/** A sandbox, given by its ID or by the name it was created with. */
export type SandboxRef =
  | { sandboxId: string; name?: undefined }
  | { name: string; sandboxId?: undefined };

/**
 * Statuses accepted by the `--status` filter of `sandbox list`.
 */
export const SANDBOX_STATUS_NAMES = protoEnumNames(Sandbox_Status).filter(
  (name) => name !== "UNSPECIFIED",
);

/**
 * Statuses accepted by the `--status` filter of `sandbox executions`.
 */
export const SANDBOX_EXECUTION_STATUS_NAMES = protoEnumNames(SandboxExecution_Status).filter(
  (name) => name !== "UNSPECIFIED",
);

function statusCondition(operator: Condition_Operator, value: number): Filter {
  return create(FilterSchema, {
    condition: create(ConditionSchema, {
      field: "status",
      operator,
      value: { kind: { case: "numberValue", value } },
    }),
  });
}

/**
 * Filter that matches one status.
 * @param value - Status enum value
 * @returns Filter on the status field
 */
export function statusFilter(value: number): Filter {
  return statusCondition(Condition_Operator.EQ, value);
}

/**
 * Filter that matches every sandbox that is not destroyed.
 * @returns Filter on the status field
 */
export function liveSandboxFilter(): Filter {
  return create(FilterSchema, {
    or: [
      statusCondition(Condition_Operator.LT, Sandbox_Status.DESTROYED),
      statusCondition(Condition_Operator.GT, Sandbox_Status.DESTROYED),
    ],
  });
}

/**
 * Parse a sandbox status name.
 * @param status - Status name, case ignored
 * @returns Sandbox status enum value
 */
export function parseSandboxStatus(status: string): Sandbox_Status {
  const parsed = parseProtoEnumName(Sandbox_Status, status, [Sandbox_Status.UNSPECIFIED]);
  if (parsed === undefined) {
    throw CLIError({
      code: "SANDBOX_STATUS_INVALID",
      message: `Invalid status: ${status}. Valid values: ${SANDBOX_STATUS_NAMES.join(", ")}`,
    });
  }
  return parsed;
}

/**
 * Parse a sandbox execution status name.
 * @param status - Status name, case ignored
 * @returns Sandbox execution status enum value
 */
export function parseSandboxExecutionStatus(status: string): SandboxExecution_Status {
  const parsed = parseProtoEnumName(SandboxExecution_Status, status, [
    SandboxExecution_Status.UNSPECIFIED,
  ]);
  if (parsed === undefined) {
    throw CLIError({
      code: "SANDBOX_STATUS_INVALID",
      message: `Invalid status: ${status}. Valid values: ${SANDBOX_EXECUTION_STATUS_NAMES.join(", ")}`,
    });
  }
  return parsed;
}

function notFound(label: string, cause?: unknown) {
  return CLIError({
    code: "SANDBOX_NOT_FOUND",
    message: `Sandbox ${label} not found.`,
    ...(cause === undefined ? {} : { cause }),
  });
}

/**
 * Describe a sandbox reference for messages.
 * @param ref - Sandbox ID or name
 * @returns The ID, or the name with a "named" prefix
 */
export function describeSandboxRef(ref: SandboxRef): string {
  return ref.sandboxId === undefined ? `named '${ref.name}'` : `'${ref.sandboxId}'`;
}

/**
 * Resolve a sandbox by ID, or by name among the sandboxes that are not destroyed.
 * @param client - Operator client
 * @param workspaceId - Workspace ID
 * @param ref - Sandbox ID or name; exactly one
 * @returns The sandbox
 */
export async function resolveSandbox(
  client: OperatorClient,
  workspaceId: string,
  ref: SandboxRef,
): Promise<Sandbox> {
  // Read separately so the checks below also hold for a caller outside TypeScript that gives both.
  const sandboxId: string | undefined = ref.sandboxId;
  const name: string | undefined = ref.name;
  const label = describeSandboxRef(ref);
  // An empty value counts as not given: an empty name would match every ephemeral sandbox.
  if (sandboxId && !name) {
    try {
      const { sandbox } = await client.getSandbox({ workspaceId, sandboxId });
      if (!sandbox) throw notFound(label);
      return sandbox;
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound)
        throw notFound(label, error);
      throw error;
    }
  }
  if (!name || sandboxId) {
    throw CLIError({
      code: "SANDBOX_REFERENCE_INVALID",
      message: "Give exactly one of a non-empty sandbox ID and a non-empty sandbox name.",
    });
  }
  const { sandboxes } = await client.listSandboxes({
    workspaceId,
    pageSize: 1,
    filter: create(FilterSchema, {
      and: [
        create(FilterSchema, {
          condition: create(ConditionSchema, {
            field: "name",
            operator: Condition_Operator.EQ,
            value: { kind: { case: "stringValue", value: name } },
          }),
        }),
        liveSandboxFilter(),
      ],
    }),
  });
  const [sandbox] = sandboxes;
  if (!sandbox) throw notFound(label);
  return sandbox;
}
