import { printTypeDefinitions } from "@tailor-platform/sdk/cli";
import type { WatchWorkerCommand, WatchWorkerInput, WatchWorkerMessage } from "./watch-worker";
import type { FunctionRunWatch, RunFunctionWatchOptions } from "@tailor-platform/sdk/cli";

type WatchHandle = Pick<FunctionRunWatch, "resume" | "close" | "typeDefinitions">;

interface WorkerPort {
  on(event: "message", handler: (command: WatchWorkerCommand) => void): unknown;
  postMessage(message: WatchWorkerMessage): void;
}

interface WorkerSessionOptions {
  port: WorkerPort;
  input: WatchWorkerInput;
  runWatch: (options: RunFunctionWatchOptions) => Promise<WatchHandle>;
  /** Resolves once no login refresh is still storing its new token. */
  settle: () => Promise<void>;
  exit: (code: number) => void;
}

/**
 * Run the watch for the thread that started this worker and obey what that thread tells it. On
 * stop it exits only after a login refresh in flight has stored its token, because a refresh
 * token that was sent but not stored can no longer be used. A stop during start does not wait
 * for the start, which may be hanging, only for that refresh.
 * @param options - The port to the starting thread, what to watch, and how to run and stop it
 */
export async function serveWatchCommands(options: WorkerSessionOptions): Promise<void> {
  const { port, input, runWatch, settle, exit } = options;
  let watch: WatchHandle | undefined;
  let activateRequested = false;
  let stopRequested = false;

  const finish = async (handle: WatchHandle) => {
    await handle.close();
    port.postMessage({ type: "settling" });
    await settle();
    exit(0);
  };

  port.on("message", (command) => {
    if (command.type === "activate") {
      if (watch === undefined) activateRequested = true;
      else watch.resume();
    }
    if (command.type === "stop") {
      stopRequested = true;
      if (watch === undefined) {
        port.postMessage({ type: "settling" });
        void settle().then(() => exit(0));
      } else void finish(watch);
    }
  });

  try {
    watch = await runWatch({
      ...input,
      onEvent: (event) => port.postMessage(event),
    });
  } catch (error) {
    port.postMessage({
      type: "start-failed",
      message: error instanceof Error ? error.message : String(error),
    });
    exit(1);
    return;
  }
  printTypeDefinitions(watch.typeDefinitions);
  if (activateRequested) watch.resume();
  if (stopRequested) await watch.close();
}
