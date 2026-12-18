import type { TypeLevelError } from "#/types/helpers";
import type { Decimal } from "decimal.js";
import type { AggregateFunctionBuilder, ColumnType, ReferenceExpression } from "kysely";
import type { Temporal } from "temporal-spec";

declare module "kysely" {
  interface FunctionModule<DB, TB extends keyof DB> {
    countAll(): AggregateFunctionBuilder<DB, TB, number>;
    countAll<_O extends never = never, T extends TB = TB>(
      table: T,
    ): AggregateFunctionBuilder<DB, TB, number>;
    count<
      _O extends never = never,
      RE extends ReferenceExpression<DB, TB> = ReferenceExpression<DB, TB>,
    >(
      expr: RE,
    ): AggregateFunctionBuilder<DB, TB, number>;
  }
}

export type Timestamp = ColumnType<Date, Date | string, Date | string>;
/** Column type for a `date` field read back as `Temporal.PlainDate` (`createGetDB`'s `temporal` option). */
export type TemporalDate = ColumnType<
  Temporal.PlainDate,
  Temporal.PlainDate | string,
  Temporal.PlainDate | string
>;
/** Column type for a `datetime` field read back as `Temporal.Instant` (`createGetDB`'s `temporal` option). */
export type TemporalInstant = ColumnType<
  Temporal.Instant,
  Temporal.Instant | string,
  Temporal.Instant | string
>;
/** Column type for a `time` field read back as `Temporal.PlainTime` (`createGetDB`'s `temporal` option). */
export type TemporalTime = ColumnType<
  Temporal.PlainTime,
  Temporal.PlainTime | string,
  Temporal.PlainTime | string
>;
/** Column type for a `decimal` field read back as a `Decimal` (`createGetDB`'s `decimal` option). */
export type DecimalValue = ColumnType<Decimal, Decimal | string, Decimal | string>;
type ResolveSelect<T> = T extends ColumnType<infer S, unknown, unknown> ? S : T;
type ResolveInsert<T> = T extends ColumnType<unknown, infer I, unknown> ? I : T;
type ResolveUpdate<T> = T extends ColumnType<unknown, unknown, infer U> ? U : T;
export type ObjectColumnType<T> = ColumnType<
  { [K in keyof T]: ResolveSelect<T[K]> },
  { [K in keyof T]: ResolveInsert<T[K]> },
  { [K in keyof T]: ResolveUpdate<T[K]> }
>;
export type ArrayColumnType<T> = ColumnType<
  ResolveSelect<T>[],
  ResolveInsert<T>[],
  ResolveUpdate<T>[]
>;
export type Generated<T> =
  T extends ColumnType<infer S, infer I, infer U>
    ? ColumnType<S, I | undefined, U>
    : ColumnType<T, T | undefined, T>;
// The insert/update types carry the reason so that supplying a value fails with it,
// instead of the bare "does not exist" an absent key produces. The named alias is
// what survives in nested positions (values()/set()), where tsc elides the marker's
// type argument and only the name reaches the user.
// `| undefined` is what makes the column omittable; Kysely drops undefined columns
// from the statement, so passing it explicitly is the same as leaving it out.
type SerialColumnMustBeOmitted = TypeLevelError<"assigned by .serial(); remove it from the input">;
export type Serial<T = string | number> = ColumnType<
  T,
  SerialColumnMustBeOmitted | undefined,
  SerialColumnMustBeOmitted | undefined
>;
