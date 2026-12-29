import { parseSync } from "oxc-parser";
import { RolldownMagicString } from "rolldown";
import { type ASTNode, type Replacement, applyReplacements, findStatementEnd } from "./ast-utils";
import { findAllJobs } from "./job-detector";
import { collectSdkBindings, isSdkFunctionCall } from "./sdk-binding-collector";
import type { Program } from "@oxc-project/types";

/**
 * Find createWorkflow default export declarations
 * Returns the range of the export statement to remove
 * @param program - Parsed TypeScript program
 * @returns Range of the default export statement or null
 */
function findWorkflowDefaultExport(program: Program): { start: number; end: number } | null {
  const bindings = collectSdkBindings(program, "createWorkflow");

  for (const statement of program.body) {
    if (statement.type === "ExportDefaultDeclaration") {
      const exportDecl = statement;
      const declaration = exportDecl.declaration;

      // Check for direct createWorkflow call: export default createWorkflow({...})
      if (isSdkFunctionCall(declaration as unknown as ASTNode, bindings, "createWorkflow")) {
        return { start: exportDecl.start, end: exportDecl.end };
      }

      // Check for variable reference that was assigned from createWorkflow
      // This handles: const wf = createWorkflow({...}); export default wf;
      if (declaration.type === "Identifier") {
        return { start: exportDecl.start, end: exportDecl.end };
      }
    }
  }

  return null;
}

/**
 * Transform workflow source code for the bundle of one job
 * - Other jobs: replace the body, and keep the job defined for the statements that read it
 * - Default export written as `createWorkflow()` or an identifier: remove the statement
 * @param source - The source code to transform
 * @param targetJobName - The name of the target job (from job config)
 * @returns Workflow source edits with their original positions
 */
export function transformWorkflowSource(
  source: string,
  targetJobName: string,
): RolldownMagicString {
  // Use .ts extension to properly parse TypeScript code
  const { program } = parseSync("input.ts", source);

  // Find all jobs using AST detection
  const detectedJobs = findAllJobs(program, source);

  // Defense-in-depth: the bundler already gates this function behind an
  // isJobSourceFile check, so dependency files should not reach here.
  // Guard anyway so that external callers don't accidentally strip exports
  // from files that don't contain the target job.
  const targetJobExistsInFile = detectedJobs.some((j) => j.name === targetJobName);
  if (!targetJobExistsInFile) {
    return new RolldownMagicString(source);
  }

  const replacements: Replacement[] = [];

  const workflowExport = findWorkflowDefaultExport(program);
  if (workflowExport) {
    replacements.push({
      start: workflowExport.start,
      end: findStatementEnd(source, workflowExport.end),
      text: "",
    });
  }

  for (const { name, callStart, bodyRange } of detectedJobs) {
    const isReplaced = replacements.some((r) => r.start <= callStart && callStart < r.end);
    if (name === targetJobName || isReplaced) continue;
    const message = `.body() of workflow job "${name}" is not in the bundle of another job; call .start() instead.`;
    // The pure annotation lets rolldown drop a job that no statement reads.
    replacements.push({
      start: callStart,
      end: bodyRange.end,
      text:
        `/* @__PURE__ */ ${source.slice(callStart, bodyRange.start)}` +
        `body: () => { throw new Error(${JSON.stringify(message)}); }`,
    });
  }

  return applyReplacements(source, replacements);
}
