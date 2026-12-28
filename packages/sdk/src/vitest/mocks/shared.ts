// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

// Attach a non-enumerable `Symbol.dispose` to a facade so it works with `using`.
export function withDispose<T extends object>(facade: T, dispose: () => void): T & Disposable {
  Object.defineProperty(facade, Symbol.dispose, {
    value: dispose,
    enumerable: false,
    writable: true,
    configurable: true,
  });
  return facade as T & Disposable;
}

// The current time, moved past `previous` when the clock has not advanced since.
export function timeAfter(previous: string | null | undefined): string {
  const earliest = previous ? Date.parse(previous) + 1 : 0;
  return new Date(Math.max(Date.now(), earliest)).toISOString();
}

export function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

type MockQueryObject = (query: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

interface MockTailordbTransaction {
  begin: () => Promise<unknown>;
  commit: () => Promise<unknown>;
  rollback: () => Promise<unknown>;
  queryObject: MockQueryObject;
}

export interface MockTailordbClient {
  connect: () => Promise<void>;
  end: () => Promise<void>;
  queryObject: MockQueryObject;
  createTransaction: (name: string) => MockTailordbTransaction;
}

export function tailorRoot(): Record<string, unknown> {
  const g = globalThis as Record<string, unknown>;
  if (!g.tailor) {
    // Ensure the container (and the always-present context stub) exists even if
    // the base globals were not installed (e.g. a unit test that only acquires
    // a single mock without the tailor-runtime environment).
    g.tailor = { context: { getInvoker: () => null } };
  }
  return g.tailor as Record<string, unknown>;
}

export function tailordbRoot(): Record<string, unknown> {
  const g = globalThis as Record<string, unknown>;
  if (!g.tailordb) {
    g.tailordb = {};
  }
  return g.tailordb as Record<string, unknown>;
}
