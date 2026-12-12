type TtyStreamsOptions = {
  stdin?: boolean;
  stdout?: boolean;
  stderr?: boolean;
};

/**
 * Sets `isTTY` on `process.stdin`, `process.stdout`, and `process.stderr` for the lifetime of the
 * returned disposable and restores them on dispose. Use with `using`.
 * @param options - The `isTTY` value for each stream; a stream left out keeps its value
 * @returns A `Disposable` that restores each stream's previous `isTTY`
 */
export function ttyStreams(options: TtyStreamsOptions): Disposable {
  const streams = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
  const saved = Object.values(streams).map(
    (stream) => [stream, Object.getOwnPropertyDescriptor(stream, "isTTY")] as const,
  );
  for (const [name, stream] of Object.entries(streams)) {
    const value = options[name as keyof TtyStreamsOptions];
    if (value !== undefined) {
      Object.defineProperty(stream, "isTTY", { configurable: true, value });
    }
  }
  return {
    [Symbol.dispose]() {
      for (const [stream, descriptor] of saved) {
        if (descriptor) {
          Object.defineProperty(stream, "isTTY", descriptor);
        } else {
          Reflect.deleteProperty(stream, "isTTY");
        }
      }
    },
  };
}
