import type { FunctionRunRecord } from "@tailor-platform/sdk/cli";

export function partialRunRecord(fields: Partial<FunctionRunRecord>): FunctionRunRecord {
  return fields as FunctionRunRecord;
}
