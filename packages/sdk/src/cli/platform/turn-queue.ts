import { untilAborted } from "./wait-error";

/**
 * Run callbacks for one key one at a time, in the order they arrive. A caller whose signal
 * aborts while it waits for its turn rejects with the signal's reason and gives up its turn,
 * without letting a later caller in before the callers ahead of it finish.
 */
export class TurnQueue {
  private readonly tails = new Map<string, Promise<void>>();

  /**
   * Wait for the key's turn, then run the callback.
   * @param key - What the callers take turns on
   * @param signal - Stops the wait for the turn; the callback is then never run
   * @param run - Callback to run in the turn
   * @returns What the callback returns
   */
  async run<T>(key: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let endTurn = () => {};
    const turn = new Promise<void>((resolve) => {
      endTurn = resolve;
    });
    const tail = previous.then(() => turn);
    this.tails.set(key, tail);
    try {
      await untilAborted(previous, signal);
      return await run();
    } finally {
      endTurn();
      void tail.then(() => {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
    }
  }
}
