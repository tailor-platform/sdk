import type { WatchWorkerCommand, WatchWorkerInput, WatchWorkerMessage } from "./watch-worker";
import type { RunFunctionWatchOptions } from "@tailor-platform/sdk/cli";

interface WatchHandle {
  resume(): void;
  close(): Promise<void>;
}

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
 * token that was sent but not stored can no longer be used.
 * @param options - The port to the starting thread, what to watch, and how to run and stop it
 */
export async function serveWatchCommands(options: WorkerSessionOptions): Promise<void> {
  const { port, input, runWatch, settle, exit } = options;
  try {
    const watch = await runWatch({
      ...input,
      onEvent: (event) => port.postMessage(event),
    });
    port.on("message", (command) => {
      if (command.type === "activate") watch.resume();
      if (command.type === "stop") {
        void watch
          .close()
          .then(() => {
            port.postMessage({ type: "settling" });
            return settle();
          })
          .then(() => exit(0));
      }
    });
  } catch (error) {
    port.postMessage({
      type: "start-failed",
      message: error instanceof Error ? error.message : String(error),
    });
    exit(1);
  }
}
