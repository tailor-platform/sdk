import { untilAborted } from "./wait-error";

/**
 * Run callbacks for one key one at a time, in the order they arrive. A caller whose signal
 * aborts while it waits behind another rejects with the signal's reason and gives up its turn,
 * without letting a later caller in before the callers ahead of it finish; a caller with no one
 * ahead runs, whether or not its signal aborted.
 */
export class TurnQueue {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly entered = new Map<string, number>();

  /**
   * Wait for the key's turn, then run the callback.
   * @param key - What the callers take turns on
   * @param signal - Stops the wait for the turn; the callback is then never run
   * @param run - Callback to run in the turn
   * @returns What the callback returns
   */
  async run<T>(key: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    const ahead = this.entered.get(key) ?? 0;
    this.entered.set(key, ahead + 1);
    const previous = this.tails.get(key) ?? Promise.resolve();
    let endTurn = () => {};
    const turn = new Promise<void>((resolve) => {
      endTurn = resolve;
    });
    const tail = previous.then(() => turn);
    this.tails.set(key, tail);
    try {
      if (ahead > 0) await untilAborted(previous, signal);
      return await run();
    } finally {
      endTurn();
      const left = (this.entered.get(key) ?? 1) - 1;
      if (left > 0) this.entered.set(key, left);
      else this.entered.delete(key);
      void tail.then(() => {
        if (this.tails.get(key) === tail) this.tails.delete(key);
      });
    }
  }
}
