import { ES_BUILTINS } from "#/utils/es-builtins";
// Import from ./globals (NOT ./mock): this module runs in the Vitest environment
// realm where `vi` is unavailable, and ./mock imports `vi`. ./globals is
// dependency-free of vitest.
import { RUNTIME_FLAG_KEY, cleanupPlatformGlobals, installPlatformGlobals } from "./globals";

// Globals allowed in the Tailor Platform runtime.
// ES_BUILTINS is the free-variable allowlist the deploy-time check uses, so
// the emulated runtime exposes exactly the same identifiers as the production
// platform (ECMAScript builtins + shared Node/browser runtime globals like
// console, fetch, setTimeout).
// Platform API mocks (tailor, tailordb, etc.) are not listed here — the base
// surface is injected by installPlatformGlobals() after the whitelist cleanup,
// and per-namespace mocks are layered on at `using xMock()` acquisition time.
const ALLOWED_GLOBALS = new Set([
  ...ES_BUILTINS,

  // The environment-active flag (set in installPlatformGlobals, used by
  // setup.ts to detect the tailor-runtime environment).
  RUNTIME_FLAG_KEY,

  // Used by Vitest internally — not in the platform runtime, but removing breaks the test runner
  "process",
  "require",
  "module",
  "exports",
  "__vitest_worker__",
  "__vitest_mocker__",
  "VITEST_POOL_ID",
]);

function isCalledByNode(callee: () => unknown): boolean {
  const { prepareStackTrace, stackTraceLimit } = Error;
  try {
    Error.stackTraceLimit = 1;
    Error.prepareStackTrace = (_, sites) => sites[0]?.getFileName();
    const caller: { stack?: unknown } = {};
    Error.captureStackTrace(caller, callee);
    return typeof caller.stack === "string" && caller.stack.startsWith("node:");
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

// Node's `Response`, `Request`, and `fetch` read `Buffer` and other hidden globals at each call.
function hideFromUserCode(g: Record<string, unknown>, key: string): void {
  const value = g[key];
  let assigned: unknown;
  const get = () => (isCalledByNode(get) ? value : assigned);
  // Vitest assigns the timers around each RPC, so an assignment must not replace the accessor.
  const set = (next: unknown) => {
    assigned = next;
  };
  Object.defineProperty(g, key, { get, set, configurable: true });
}

/** **Beta:** This API may change in future releases. */
export default {
  name: "tailor-runtime",
  viteEnvironment: "ssr",

  async setup(global: typeof globalThis) {
    const g = global as Record<string, unknown>;

    const temporalDescriptor = Object.getOwnPropertyDescriptor(g, "Temporal");
    const needsTemporal = g.Temporal === undefined;
    const temporal = needsTemporal
      ? (await import("temporal-polyfill/full/implementation")).Temporal
      : undefined;

    // Save and hide all non-whitelisted globals
    const saved: Record<string, PropertyDescriptor> = {};
    for (const key of Object.getOwnPropertyNames(g)) {
      if (!ALLOWED_GLOBALS.has(key)) {
        const descriptor = Object.getOwnPropertyDescriptor(g, key);
        if (descriptor?.configurable) {
          saved[key] = descriptor;
          hideFromUserCode(g, key);
        }
      }
    }

    // Install the base platform surface after whitelist cleanup. Per-namespace
    // mocks (workflow, tailordb, …) are installed on demand by `using xMock()`.
    installPlatformGlobals(global);
    if (needsTemporal) {
      Object.defineProperty(g, "Temporal", {
        value: temporal,
        writable: true,
        configurable: true,
      });
    }

    return {
      teardown(global: typeof globalThis) {
        cleanupPlatformGlobals(global);

        if (needsTemporal) {
          if (temporalDescriptor) {
            Object.defineProperty(global, "Temporal", temporalDescriptor);
          } else {
            Reflect.deleteProperty(global, "Temporal");
          }
        }

        // Restore hidden globals
        const g = global as Record<string, unknown>;
        for (const [key, descriptor] of Object.entries(saved)) {
          Object.defineProperty(g, key, descriptor);
        }
      },
    };
  },
};
