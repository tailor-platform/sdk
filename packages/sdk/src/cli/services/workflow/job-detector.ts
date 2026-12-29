import { assertDefined } from "#/utils/assert";
import { isStringLiteral, isFunctionExpression, findProperty } from "./ast-utils";
import { walkAst } from "./ast-walk";
import { collectSdkBindings, isSdkFunctionCall } from "./sdk-binding-collector";
import type { Program, CallExpression } from "@oxc-project/types";

export interface JobLocation {
  name: string;
  exportName?: string | undefined;
  nameRange: { start: number; end: number };
  bodyRange: { start: number; end: number };
  bodyValueRange: { start: number; end: number };
  callStart: number;
}

/**
 * Find all workflow jobs by detecting createWorkflowJob calls from `@tailor-platform/sdk`
 * @param program - Parsed TypeScript program
 * @param _sourceText - Source code text (currently unused)
 * @returns Detected job locations
 */
export function findAllJobs(program: Program, _sourceText: string): JobLocation[] {
  const jobs: JobLocation[] = [];
  const bindings = collectSdkBindings(program, "createWorkflowJob");

  walkAst(program, (node, parents) => {
    // Detect createWorkflowJob(...) calls
    if (isSdkFunctionCall(node, bindings, "createWorkflowJob")) {
      const callExpr = node as unknown as CallExpression;
      const args = callExpr.arguments;
      const firstArg = args[0];
      if (args.length >= 1 && firstArg?.type === "ObjectExpression") {
        const configObj = assertDefined(firstArg, "createWorkflowJob first argument missing");
        const nameProp = findProperty(configObj.properties, "name");
        const bodyProp = findProperty(configObj.properties, "body");

        if (
          nameProp &&
          isStringLiteral(nameProp.value) &&
          bodyProp &&
          isFunctionExpression(bodyProp.value)
        ) {
          // Find the export name
          // Iterate from closest parent (end of array) to farthest (start of array)
          let exportName: string | undefined;
          for (let i = parents.length - 1; i >= 0; i--) {
            const parent = assertDefined(parents[i], `parent at index ${i} missing`);
            if (parent.type === "VariableDeclarator") {
              const declarator = parent as unknown as {
                id?: { type?: string | undefined; name?: string | undefined } | undefined;
              };
              if (declarator.id?.type === "Identifier") {
                exportName = declarator.id.name;
              }
            }
          }

          jobs.push({
            name: nameProp.value.value,
            exportName,
            nameRange: { start: nameProp.start, end: nameProp.end },
            bodyRange: { start: bodyProp.start, end: bodyProp.end },
            bodyValueRange: {
              start: bodyProp.value.start,
              end: bodyProp.value.end,
            },
            callStart: callExpr.start,
          });
        }
      }
    }
  });
  return jobs;
}
