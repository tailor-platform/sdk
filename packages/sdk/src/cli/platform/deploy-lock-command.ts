import { errorMonitor } from "node:events";
import { deployLockWaitTimeout, type DeployLockWaitTimeoutArgs } from "#/cli/args/args";
import { internalError } from "#/cli/errors/errors";
import { logger } from "#/cli/ui/logger";
import { takeOverPromptExit } from "#/cli/ui/prompt-exit";
import { deployLockHeldMessage, stopDeployLocks, withDeployLock } from "./deploy-lock";
import { cliDeps, type CliDeps, type CommandDepsArgs, defaultCliDeps } from "./deps";
import type { DeployLockHolder } from "#/cli/errors/warnings";

const QUIET_STOP_MS = 1_000;

/** The parts of a command's args that {@link untilInterrupted} reads. */
export type InterruptibleArgs = {
  /** Aborts on the first SIGINT or SIGTERM, for a command with `gracefulShutdown: true` */
  readonly $signal?: AbortSignal | undefined;
};

/**
 * Run a command that takes the deploy lock. When a signal, or Ctrl-C at a prompt, interrupts it,
 * or its terminal or an output pipe goes away, its writes stop and the lock is released before the
 * process ends; a second Ctrl-C or SIGTERM ends it at once.
 * @param args - The args of the command, which sets `gracefulShutdown: true`
 * @param run - The command
 * @returns What the command returns
 */
export async function untilInterrupted<T>(
  args: InterruptibleArgs,
  run: () => Promise<T>,
): Promise<T> {
  const reason = internalError("Process interrupted");
  const ended = Promise.withResolvers<never>();
  let interrupted = false;
  const interrupt = async (end: () => void): Promise<void> => {
    if (interrupted) return;
    interrupted = true;
    const notice = setTimeout(() => {
      logger.info(
        "Finishing the requests in flight and releasing the deploy lock. Interrupt again to exit at once.",
      );
    }, QUIET_STOP_MS);
    await stopDeployLocks(reason);
    clearTimeout(notice);
    end();
  };
  const onSignal = () => void interrupt(() => ended.reject(reason));
  const outputs = [process.stdout, process.stderr];
  // At a prompt, readline throws the error that its input reports once the terminal has closed.
  const onInputError = () => {
    if (!process.stdin.isTTY) return;
    process.stdin.removeAllListeners("error");
    process.stdin.on("error", onSignal);
  };
  const restorePromptExit = takeOverPromptExit(() => {
    void interrupt(() => process.exit(130));
    return reason;
  });
  const settled = async (): Promise<T> => {
    try {
      const value = await run();
      return interrupted ? await ended.promise : value;
    } catch (error) {
      if (interrupted) return await ended.promise;
      throw error;
    }
  };
  const stopListening = () => {
    args.$signal?.removeEventListener("abort", onSignal);
    process.off("SIGHUP", onSignal);
    process.stdin.off(errorMonitor, onInputError);
    if (!interrupted) for (const output of outputs) output.off("error", onSignal);
  };
  args.$signal?.addEventListener("abort", onSignal, { once: true });
  process.on("SIGHUP", onSignal);
  process.stdin.on(errorMonitor, onInputError);
  for (const output of outputs) output.on("error", onSignal);
  try {
    if (args.$signal?.aborted) onSignal();
    return await Promise.race([settled(), ended.promise]);
  } finally {
    stopListening();
    restorePromptExit();
  }
}

/**
 * Print who holds the deploy lock that a command waits for.
 * @param workspaceId - The locked workspace
 * @param holder - The holder, or undefined when the Platform did not name it
 */
export function printDeployLockHolder(
  workspaceId: string,
  holder: DeployLockHolder | undefined,
): void {
  logger.info(`${deployLockHeldMessage(workspaceId, holder)} Waiting for it.`);
}

/** The args {@link withPublicCommandDeployLock} reads. */
export type DeployLockArgs = DeployLockWaitTimeoutArgs & {
  readonly profile?: string | undefined;
};

/** The args {@link withCommandDeployLock} reads, and {@link untilInterrupted} before it. */
export type DeployLockCommandArgs = DeployLockArgs & InterruptibleArgs & CommandDepsArgs;

/** What a command locks, for {@link withCommandDeployLock}. */
export interface CommandDeployLock {
  workspaceId: string;
  /** The command without `tailor`, which others see while they wait */
  operation: string;
}

/**
 * Run the part of a command that writes what `tailor deploy` manages under the workspace's deploy
 * lock, printing the holder while it waits for the lock.
 * @param args - The command's args
 * @param target - The workspace and the command's name
 * @param run - The part of the command that writes
 * @returns What it returns
 */
export async function withCommandDeployLock<T>(
  args: DeployLockCommandArgs,
  target: CommandDeployLock,
  run: () => Promise<T>,
): Promise<T> {
  return await lockForCommand(cliDeps(args), args, target, run);
}

/**
 * Run the part of a plugin's command that writes what `tailor deploy` manages, such as the files of
 * a static website, under the workspace's deploy lock, printing the holder while it waits for the
 * lock. Rejects with `DEPLOY_LOCK_HELD`, without running it, when another run keeps the lock.
 * @param args - The command's args, with those of `deployLockArgs`
 * @param target - The workspace and the command's name
 * @param run - The part of the command that writes
 * @returns What it returns
 */
export async function withPublicCommandDeployLock<T>(
  args: DeployLockArgs,
  target: CommandDeployLock,
  run: () => Promise<T>,
): Promise<T> {
  return await lockForCommand(defaultCliDeps, args, target, run);
}

async function lockForCommand<T>(
  deps: CliDeps,
  args: DeployLockArgs,
  target: CommandDeployLock,
  run: () => Promise<T>,
): Promise<T> {
  const { workspaceId, operation } = target;
  return await withDeployLock(
    {
      deps,
      profile: args.profile,
      workspaceId,
      operation,
      lockWaitTimeoutMs: deployLockWaitTimeout(args),
      onWaiting: (holder) => printDeployLockHolder(workspaceId, holder),
    },
    run,
  );
}
