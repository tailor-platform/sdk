import { parseSync } from "oxc-parser";
import { describe, expect, test } from "vitest";
import { walkAst } from "../services/workflow/ast-walk";
import { analyzeBindings, memberName } from "./runtime-bindings";
import type { ASTNode } from "../services/workflow/ast-utils";

function analyze(code: string) {
  const program = parseSync("m.mjs", code, { lang: "js", sourceType: "module" })
    .program as unknown as ASTNode;
  let call: ASTNode | undefined;
  walkAst(program, (node) => {
    const [arg] = (node.arguments as ASTNode[] | undefined) ?? [];
    if (node.type === "CallExpression" && arg?.type === "Literal") call ??= node;
  });
  const bindings = analyzeBindings(program);
  const callee = call!.callee as ASTNode;
  const member = memberName(callee);
  return {
    member: member && bindings.memberMethod(member.name, member.object)?.method,
    fn: bindings.functionMethod(callee),
  };
}

describe("analyzeBindings", () => {
  test.each([
    [`globalThis.tailor.workflow.startWorkflow("a")`, "startWorkflow"],
    [`tailor.secretmanager.getSecrets("v",["n"])`, "getSecrets"],
    [`tailor.workflow.getSecret("v","n")`, undefined],
    [`tailor.secretmanager.startWorkflow("a")`, undefined],
    [`globalThis.tailor["workflow"].startWorkflow("a")`, undefined],
    [`let tailor;tailor.workflow.startWorkflow("a")`, undefined],
    [`function f(globalThis){globalThis.tailor.workflow.startWorkflow("a")}`, undefined],
    [`client.workflow.startWorkflow("a")`, undefined],
  ])("the platform global: %s", (code, method) => {
    expect(analyze(code).member).toBe(method);
  });

  test("an accessor only forwards methods of the service it returns", () => {
    const wrapper = (service: string) =>
      `const api=()=>globalThis.tailor.${service},w={getSecret:(...e)=>api().getSecret(...e),startWorkflow:(...e)=>api().startWorkflow(...e)};`;
    expect(analyze(`${wrapper("secretmanager")}w.getSecret("v","n")`).member).toBe("getSecret");
    expect(analyze(`${wrapper("secretmanager")}w.startWorkflow("a")`).member).toBeUndefined();
    expect(analyze(`${wrapper("workflow")}w.startWorkflow("a")`).member).toBe("startWorkflow");
    expect(analyze(`${wrapper("workflow")}w.getSecret("v","n")`).member).toBeUndefined();
  });

  test("a wrapper is known in code that precedes it; a later binding of tailor is seen", () => {
    expect(
      analyze(
        `function f(){return w.startWorkflow("a")}const api=()=>tailor.workflow,w={startWorkflow:(...e)=>api().startWorkflow(...e)};`,
      ).member,
    ).toBe("startWorkflow");
    expect(
      analyze(
        `function f(){return w.startWorkflow("a")}const api=()=>tailor.workflow,w={startWorkflow:(...e)=>api().startWorkflow(...e)};var tailor;`,
      ).member,
    ).toBeUndefined();
  });

  test("destructured functions are certain; through a namespace object they are not", () => {
    const wrapper = `const api=()=>globalThis.tailor.secretmanager,s={getSecret:(...e)=>api().getSecret(...e)};`;
    expect(analyze(`${wrapper}const{getSecret:g}=s;g("v","n")`).fn).toEqual({
      method: "getSecret",
      certain: true,
    });
    expect(analyze(`${wrapper}const{sm:{getSecret:g}}=ns({sm:()=>s});g("v","n")`).fn).toEqual({
      method: "getSecret",
      certain: false,
    });
    expect(analyze(`${wrapper}let{getSecret:g}=s;g("v","n")`).fn).toBeUndefined();
    expect(analyze(`${wrapper}const{sm:{getSecret:g}}=ns({sm:s});g("v","n")`).fn).toBeUndefined();
  });
});
