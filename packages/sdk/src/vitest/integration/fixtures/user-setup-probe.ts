import { t } from "../../../configure/types/type";

type UserSetupProbe = {
  __kyselyTemporalGateAtUserSetup?: string | undefined;
  __parsedAtUserSetup?: { date: unknown; decimal: unknown } | undefined;
};

const probe = globalThis as UserSetupProbe;

interface ParseResult {
  issues?: unknown;
  value?: unknown;
}

function valueOf(result: ParseResult): unknown {
  if (result.issues) throw new Error(`Unexpected issues: ${JSON.stringify(result.issues)}`);
  return result.value;
}

probe.__kyselyTemporalGateAtUserSetup = process.env.__TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL;
probe.__parsedAtUserSetup = {
  date: valueOf(t.date().parse({ value: "2026-10-05", data: {}, invoker: null })),
  decimal: valueOf(t.decimal().parse({ value: "1.5", data: {}, invoker: null })),
};
