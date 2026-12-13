import { z } from "zod";
import { assertDefined } from "#/utils/assert";

const agePattern = /^(\d+)(s|m|h|d)$/;

const ageUnitToMs = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
} as const;

export const ageArg = z.string().regex(agePattern, {
  message: "Invalid duration format. Expected a number with a unit: '30m', '24h', '7d'",
});

// Half the largest Date offset from the epoch leaves room for the creation time.
const maxTtlDays = 50_000_000;
export const ttlLimit = `less than ${maxTtlDays.toLocaleString("en-US")} days`;
export const ttlArg = ageArg.pipe(
  z.string().refine((ttl) => parseAge(ttl) < maxTtlDays * ageUnitToMs.d, {
    message: `TTL must be ${ttlLimit}`,
  }),
);

/**
 * Parse a validated age string into milliseconds.
 * @param age - Age string such as `30m`, `24h`, or `7d`
 * @returns Age in milliseconds
 */
export function parseAge(age: string): number {
  const match = assertDefined(age.match(agePattern), `invalid age format: ${age}`);
  const value = parseInt(assertDefined(match[1], "age digits group missing"), 10);
  const unit = assertDefined(match[2], "age unit group missing") as keyof typeof ageUnitToMs;
  return value * ageUnitToMs[unit];
}
