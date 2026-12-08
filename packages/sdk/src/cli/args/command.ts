import { createDefineCommand } from "@politty/zod";
import type { CommonArgsType } from "./args";

// The explicit annotations keep the emitted declarations expressible: the
// inferred overload type names politty internals that its package does not export.

/**
 * defineCommand with the global args type, for the `tailor` CLI's own commands.
 * Leaves `json` out of `run`'s arguments: commands read JSON mode from `logger.jsonMode`.
 * Parent commands with only `subCommands` can use `defineCommand` from politty directly.
 */
export const defineAppCommand: ReturnType<
  typeof createDefineCommand<Omit<CommonArgsType, "json">>
> = createDefineCommand<Omit<CommonArgsType, "json">>();

/**
 * defineCommand with global args type (CommonArgsType).
 * Use this for leaf commands with `run` to get type-safe access to global args.
 * Parent commands with only `subCommands` can use `defineCommand` from politty directly.
 */
export const definePublicAppCommand: ReturnType<typeof createDefineCommand<CommonArgsType>> =
  createDefineCommand<CommonArgsType>();
