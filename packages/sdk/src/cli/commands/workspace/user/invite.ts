import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { stringToRole, validRoles } from "./transform";

// strip unknown keys
const inviteUserOptionsSchema = z.object({
  workspaceId: uuidOption("workspaceId", "workspace-id").optional(),
  profile: z.string().optional(),
  email: z.email({ message: "email must be a valid email address" }),
  role: z.enum(validRoles, { message: `role must be one of: ${validRoles.join(", ")}` }),
  /**
   * Stops the call before it invites the user, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type InviteUserOptions = z.input<typeof inviteUserOptionsSchema>;

/** The invitation {@link inviteUser} sent. */
export type InviteUserResult = {
  changed: true;
  workspaceId: string;
  email: string;
  role: InviteUserOptions["role"];
};

async function loadOptions(deps: CliDeps, options: InviteUserOptions, call: CallScope) {
  const validated = parseOptions(inviteUserOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
    call,
  });

  return {
    client,
    workspaceId,
    email: validated.email,
    role: validated.role,
  };
}

/**
 * Invite a user to a workspace.
 * @param options - User invite options
 * @returns The workspace, user, and role invited
 */
export async function inviteUser(options: InviteUserOptions): Promise<InviteUserResult> {
  return inviteUserWith(defaultCliDeps, options);
}

/**
 * {@link inviteUser} with the given Platform access.
 * @param deps - Platform access
 * @param options - User invite options
 * @returns The workspace, user, and role invited
 */
async function inviteUserWith(
  deps: CliDeps,
  options: InviteUserOptions,
): Promise<InviteUserResult> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId, email, role } = await loadOptions(deps, options, call);

    await client.inviteWorkspacePlatformUser({
      workspaceId,
      email,
      role: stringToRole(role),
    });
    return { changed: true, workspaceId, email, role };
  });
}

export const inviteCommand = defineAppCommand({
  name: "invite",
  description: "Invite a user to a workspace",
  args: z.strictObject({
    ...workspaceArgs,
    email: arg(z.email(), {
      description: "Email address of the user to invite",
    }),
    role: arg(z.enum(validRoles), {
      description: `Role to assign (${validRoles.join(", ")})`,
      alias: "r",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const result = await inviteUserWith(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      email: args.email,
      role: args.role,
    });

    logger.success(`User "${args.email}" invited successfully with role "${args.role}".`);
    printMutationResult(result);
  },
});
