import * as fs from "node:fs";
import { OperatorService } from "@tailor-platform/tailor-proto/service_pb";
import { listSourceFiles } from "./source-files";

/** A method of the Platform's Operator service. */
export type OperatorMethod = (typeof OperatorService.method)[keyof typeof OperatorService.method];

/**
 * Collect the OperatorService methods that a source calls.
 * @param source - TypeScript source to scan
 * @returns Methods called as `.<method>(` on any receiver in the source
 */
export function operatorMethodsCalledIn(source: string): OperatorMethod[] {
  const methods = new Set<OperatorMethod>();
  for (const [, name = ""] of source.matchAll(/\.([a-z][A-Za-z0-9]*)\s*\(/g)) {
    if (Object.hasOwn(OperatorService.method, name)) {
      methods.add(OperatorService.method[name as keyof typeof OperatorService.method]);
    }
  }
  return [...methods];
}

/**
 * Collect the OperatorService methods that the sources under a directory call.
 * @param dir - Directory to scan
 * @returns Methods that {@link operatorMethodsCalledIn} finds in non-test sources under the directory
 */
export function operatorMethodsCalledUnder(dir: string): OperatorMethod[] {
  return [
    ...new Set(
      listSourceFiles(dir).flatMap((file) =>
        operatorMethodsCalledIn(fs.readFileSync(file, "utf8")),
      ),
    ),
  ];
}
