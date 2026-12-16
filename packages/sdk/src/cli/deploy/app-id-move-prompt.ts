import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { TAILOR_LOCK_FILENAME, type AppIdMove, type AppIdMoveConfirmation } from "./app-id-lock";

/**
 * Ask at the terminal whether an app directory moved. Pass it as the `confirmMove` of a plan only
 * when `canPrompt()` is true.
 * @param move - The entry whose config no longer exists, and the config that has no entry
 * @returns Whether to keep the moved config's app id
 */
export const promptAppIdMove: AppIdMoveConfirmation = async (move: AppIdMove) => {
  const { from, to } = move;
  logger.warn(
    `${TAILOR_LOCK_FILENAME} records an app id for ${from}, which no longer exists, ` +
      `and ${to} has none.`,
  );
  return prompt.confirm({
    message: `Was ${from} moved to ${to}? Yes keeps its app id; no assigns a fresh one.`,
    default: false,
  });
};
