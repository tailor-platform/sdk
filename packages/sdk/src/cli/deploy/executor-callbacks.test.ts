import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import * as vm from "node:vm";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { assertDefined } from "#/utils/assert";
import { buildExecutorCallbacks } from "./executor-callbacks";
import type { Executor } from "#/types/executor.generated";

const ARGS_EXPR = "({ ...args, env: {} })";
const READS_LIMIT = "({ total }) => total > LIMIT";

const SHARED = `
export const LIMIT = 5;
export const main = 5;
export const Event = { Large: 5 };
export const args = { total: 5 };
export const user = { total: 5 };
export const isOneOf = <T>(value: T, ...accepted: T[]) => accepted.includes(value);
export const isLarge = (total: number) => total > LIMIT;
export const isLargeHere = ({ total }: { total: number }) => total > LIMIT;
export const limitOf = () => new Map([["limit", LIMIT]]).get("limit");
export const LARGE = ${JSON.stringify("5 ".repeat(6_000))};
`;

interface CallbackCase {
  /** Top-level code of the executor's file */
  top?: string;
  /** Source of the callback in the file, and of the function the loader gives */
  callback: string;
  /** Expression that creates the function, when \`callback\` alone does not */
  loaded?: string;
  /** Text of the executor's file, when it does not hold \`callback\` */
  file?: string;
}

function load(source: string) {
  return vm.runInThisContext(`(${source})`) as () => never;
}

function recordTrigger(condition: () => boolean): Executor["trigger"] {
  return {
    kind: "tailordb",
    events: ["tailordb.type_record.created"],
    tableName: "Order",
    condition,
  };
}

async function buildCallbacks(text: string, parts: Partial<Executor>) {
  using tmp = tempDir("executor-callbacks-");
  const file = path.join(tmp.dir, "order-created.ts");
  writeFileSync(path.join(tmp.dir, "shared.ts"), SHARED);
  writeFileSync(path.join(tmp.dir, "index.ts"), 'export { LIMIT } from "./shared";\n');
  writeFileSync(path.join(tmp.dir, "clock.ts"), "export const startedAt = performance.now();\n");
  writeFileSync(path.join(tmp.dir, "broken.ts"), "export const LIMIT = ;\n");
  writeFileSync(
    path.join(tmp.dir, "conditions.ts"),
    `const LIMIT = 100;
export const isLarge = ${READS_LIMIT};
export const trigger = { condition: isLarge };
export const either = (condition: unknown) => condition && isLarge;
export default { trigger };
`,
  );
  writeFileSync(
    path.join(tmp.dir, "order.ts"),
    `import { db } from "@tailor-platform/sdk";
export const LIMITS = { total: 5 };
export const order = db.table("Order", { total: db.int() });
`,
  );
  mkdirSync(path.join(tmp.dir, "node_modules/@tailor-platform"), { recursive: true });
  symlinkSync(process.cwd(), path.join(tmp.dir, "node_modules/@tailor-platform/sdk"));
  writeFileSync(file, text);
  const executor: Executor = {
    name: "order-created",
    disabled: false,
    trigger: { kind: "schedule", cron: "* * * * *", timezone: "UTC" },
    operation: { kind: "function", body: () => {} },
    ...parts,
  };
  const { exprs, warnings } = await buildExecutorCallbacks({
    executor,
    file,
    argsExpr: ARGS_EXPR,
    config: { path: path.join(tmp.dir, "tailor.config.ts") },
  });
  return { file, exprs, warnings: warnings.map(({ warning }) => warning) };
}

async function buildCondition(input: CallbackCase) {
  const text = `import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
${input.top ?? ""}
export default createExecutor({ trigger: recordCreatedTrigger({ condition: ${input.callback} }) });
`;
  const { file, exprs, warnings } = await buildCallbacks(input.file ?? text, {
    trigger: recordTrigger(load(input.loaded ?? input.callback)),
  });
  return { file, expr: assertDefined(exprs.condition, "condition is missing").expr, warnings };
}

function runOnPlatform(expr: string, total: number): unknown {
  return vm.runInNewContext(expr, { args: { total }, user: { total: -1 }, crypto });
}

describe("buildExecutorCallbacks", () => {
  test.each<[string, CallbackCase]>([
    [
      "an import",
      { top: 'import { LIMIT } from "./shared";', callback: "({ total }) => total > LIMIT" },
    ],
    [
      "an imported function that reads its own file",
      { top: 'import { isLarge } from "./shared";', callback: "({ total }) => isLarge(total)" },
    ],
    [
      "a variable and a function of the file",
      {
        top: "const LIMIT: number = 5;\nfunction isLarge(total: number): boolean { return total > LIMIT; }",
        callback: "({ total }) => isLarge(total)",
      },
    ],
    [
      "a variable named like a global",
      {
        top: "const Event = { Large: 5 };",
        callback: "({ total }) => total > Event.Large",
      },
    ],
    [
      "an import named like a global",
      {
        top: 'import { Event } from "./shared";',
        callback: "({ total }) => total > Event.Large",
      },
    ],
    [
      "a function its file creates with arguments",
      {
        top: "const createCondition = (limit: number) => ({ total }: { total: number }) => total > limit;",
        callback: "(args) => createCondition(5)(args)",
      },
    ],
    [
      "imports named like the platform's variables",
      {
        top: 'import { args, user } from "./shared";',
        callback: "({ total }) => total > args.total && total > user.total",
      },
    ],
    [
      "a variable and an import named like those of a function's entry",
      {
        top: 'import { main } from "./shared";\nconst input = { total: 5 };',
        callback: "({ total }) => total > input.total && total > main",
      },
    ],
    [
      "an import of its directory, without a space before the path",
      { top: 'import {LIMIT} from".";', callback: "({ total }) => total > LIMIT" },
    ],
    [
      "a constant that checks with typeof for a global the platform does not have",
      {
        top: 'const LIMIT = typeof Deno === "undefined" ? 5 : Deno.pid;',
        callback: "({ total }) => total > LIMIT",
      },
    ],
    [
      "an imported function that uses a global that the file has a class of",
      {
        top: 'import { limitOf } from "./shared";\nexport class Map {}',
        callback: "({ total }) => total > limitOf()",
      },
    ],
    [
      "a constant that uses a global that the file only describes with a type",
      {
        top: 'declare class Map { constructor(entries: unknown); get(key: string): number }\nconst LIMIT = new Map([["limit", 5]]).get("limit");',
        callback: "({ total }) => total > LIMIT",
      },
    ],
    [
      "a function that calls itself in a function with the same code",
      {
        top: "function isLarge(total) { return Array.isArray(total) ? total.some(({ total }) => isLarge(total)) : total > 5; }",
        callback: "({ total }) => isLarge(total)",
      },
    ],
    [
      "a constant beside a global that the file imports from a Node.js module",
      {
        top: 'import crypto from "node:crypto";\nconst LIMIT = 5;',
        callback: '({ total }) => total > LIMIT && crypto.randomUUID() !== ""',
      },
    ],
    [
      "a constant declared beside a function that uses a class",
      {
        top: "class Limits {}\nconst LIMIT = 5, create = () => new Limits();",
        callback: "({ total }) => total > LIMIT",
      },
    ],
    [
      "an imported function that has a rest parameter",
      { top: 'import { isOneOf } from "./shared";', callback: "({ total }) => isOneOf(total, 6)" },
    ],
    [
      "a constant beside an enum member, which the loader replaces with its value",
      {
        top: "enum Level { High = 5 }\nconst LIMIT = 5;",
        callback: "({ total }) => total > Level.High && total > LIMIT",
        loaded: "({ total }) => total > 5 && total > LIMIT",
      },
    ],
    [
      "a name in a destructuring default",
      {
        top: "const LIMIT = 5;",
        callback: "({ total, env }) => { const { limit = LIMIT } = env; return total > limit; }",
      },
    ],
    [
      "a name in a parameter default beside a `var` of that name",
      {
        top: "const LIMIT = 5;",
        callback:
          "({ total }, limit = LIMIT) => { var LIMIT = 1; return total > limit && LIMIT === 1; }",
      },
    ],
    [
      "a name behind a typeof check",
      {
        top: "const LIMIT = 5;",
        callback: '({ total }) => typeof LIMIT !== "undefined" && total > LIMIT',
      },
    ],
    [
      "a name that a function elsewhere in the file also takes",
      {
        top: "const LIMIT = 5;\nexport const other = (LIMIT: number) => ({ total }: { total: number }) => total < LIMIT;",
        callback: "({ total }) => total > LIMIT",
      },
    ],
    [
      "a name that a function with the same body takes from its creator",
      {
        top: "const LIMIT = 5;\nexport const create = (LIMIT: number) => (total: number) => total > LIMIT;",
        callback: "({ total }) => total > LIMIT",
      },
    ],
    [
      "a function with a parameter named like a variable that calls it",
      {
        top: "const toLimit = (amount: number) => amount * 5;\nconst amount = toLimit(1);",
        callback: "({ total }) => total > toLimit(1)",
      },
    ],
    [
      "variables that take their values from an iterator in turn",
      {
        top: "const values = [5, 10].values();\nconst low = values.next().value;\nconst high = values.next().value;",
        callback: "({ total }) => high === 10 && total > low",
      },
    ],
    [
      "a function expression",
      {
        top: "const LIMIT = 5;",
        callback: "function condition({ total }) { return total > LIMIT; }",
      },
    ],
    [
      "an object of a file that defines a table",
      { top: 'import { LIMITS } from "./order";', callback: "({ total }) => total > LIMITS.total" },
    ],
  ])("includes %s", async (_, input) => {
    const { expr, warnings } = await buildCondition(input);

    expect(warnings).toEqual([]);
    expect([runOnPlatform(expr, 5), runOnPlatform(expr, 6)]).toEqual([false, true]);
  });

  test.each<[string, string, string?]>([
    [
      "a function declaration",
      "function condition({ total }) { return total > LIMIT; }\nexport default createExecutor({ trigger: recordCreatedTrigger({ condition }) });",
      "function condition({ total }) { return total > LIMIT; }",
    ],
    [
      "a `const`",
      `export const condition = ${READS_LIMIT};\nexport default createExecutor({ trigger: recordCreatedTrigger({ condition }) });`,
    ],
    [
      "a method",
      "export default createExecutor({ trigger: recordCreatedTrigger({ condition({ total }) { return total > LIMIT; } }) });",
      "{ condition({ total }) { return total > LIMIT; } }.condition",
    ],
    [
      "a part of a `const` trigger",
      `const trigger = recordCreatedTrigger({ condition: ${READS_LIMIT} });\nexport default createExecutor({ trigger });`,
    ],
    [
      "a part of an object that the trigger spreads",
      `const options = { condition: ${READS_LIMIT} };\nexport default createExecutor({ trigger: recordCreatedTrigger({ ...options }) });`,
    ],
    [
      "a property after a spread of an imported trigger",
      `import { trigger } from "./conditions";\nexport default createExecutor({ trigger: { ...trigger, condition: ${READS_LIMIT} } });`,
    ],
    [
      "a part of calls through a namespace import of the SDK",
      `import * as sdk from "@tailor-platform/sdk";\nexport default sdk.createExecutor({ trigger: sdk.recordCreatedTrigger({ condition: ${READS_LIMIT} }) });`,
    ],
    [
      "a part of an executor that the file exports by name",
      `const executor = createExecutor({ trigger: recordCreatedTrigger({ condition: ${READS_LIMIT} }) });\nexport { executor as default, LIMIT };`,
    ],
  ])("includes what a callback uses when the file has it as %s", async (_, code, loaded) => {
    const { expr, warnings } = await buildCondition({
      callback: loaded ?? READS_LIMIT,
      file: `import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";\nconst LIMIT = 5;\n${code}\n`,
    });

    expect(warnings).toEqual([]);
    expect([runOnPlatform(expr, 5), runOnPlatform(expr, 6)]).toEqual([false, true]);
  });

  test.each<[string, string, Partial<Executor>]>([
    [
      "response.body",
      `trigger: incomingWebhookTrigger({ response: { body: ${READS_LIMIT} } })`,
      { trigger: { kind: "incomingWebhook", response: { body: load(READS_LIMIT) } } },
    ],
    [
      "response.body",
      `trigger: incomingWebhookTrigger({ response: ${READS_LIMIT} })`,
      { trigger: { kind: "incomingWebhook", response: { body: load(READS_LIMIT) } } },
    ],
    [
      "url",
      `operation: { kind: "webhook", url: ${READS_LIMIT} }`,
      { operation: { kind: "webhook", url: load(READS_LIMIT) } },
    ],
    [
      "requestBody",
      `operation: { kind: "webhook", requestBody: ${READS_LIMIT}, url: () => "" }`,
      { operation: { kind: "webhook", url: () => "", requestBody: load(READS_LIMIT) } },
    ],
    [
      "variables",
      `operation: { kind: "graphql", query: "", variables: ${READS_LIMIT} }`,
      { operation: { kind: "graphql", query: "", variables: load(READS_LIMIT) } },
    ],
    [
      "args",
      `operation: { kind: "workflow", workflow, args: ${READS_LIMIT} }`,
      { operation: { kind: "workflow", workflowName: "ship", args: load(READS_LIMIT) } },
    ],
  ])("includes what a %s callback uses in `%s`", async (callback, code, parts) => {
    const { exprs, warnings } = await buildCallbacks(
      `import { createExecutor, incomingWebhookTrigger } from "@tailor-platform/sdk";\nconst LIMIT = 5;\nexport default createExecutor({ ${code} });\n`,
      parts,
    );

    expect(warnings).toEqual([]);
    const { expr } = assertDefined(exprs[callback as keyof typeof exprs], `${callback} is missing`);
    expect([runOnPlatform(expr, 5), runOnPlatform(expr, 6)]).toEqual([false, true]);
  });

  test.each<[string, CallbackCase]>([
    ["uses only its args", { callback: "({ total, env }) => total > (env.limit ?? 5)" }],
    ["uses built-ins", { callback: "({ total }) => Math.max(total, Date.now()) > 5" }],
    [
      "checks for a global with typeof",
      { callback: '() => typeof performance === "undefined" || performance.now() > 5' },
    ],
    [
      "comes from another file and uses a global that this file has a variable of",
      { callback: "() => Event.name", file: "const Event = 1;\nexport default { condition };\n" },
    ],
    [
      "uses a global that its file imports from a Node.js module",
      { top: 'import crypto from "node:crypto";', callback: '() => crypto.randomUUID() !== ""' },
    ],
    [
      "uses a global that its file imports from the SDK",
      {
        top: 'import { Temporal } from "@tailor-platform/sdk/runtime";',
        callback: "() => Temporal.Now.instant().epochMilliseconds > 5",
      },
    ],
    [
      "uses a global in a parameter default beside a `var` of that name",
      { callback: "(_args, event = Event) => { var Event = 1; return event !== Event; }" },
    ],
    ["is a bound function", { callback: "() => true", loaded: "(() => true).bind(null)" }],
  ])("sends a callback as it is when it %s", async (_, input) => {
    const { expr, warnings } = await buildCondition(input);

    const source = String(vm.runInThisContext(`(${input.loaded ?? input.callback})`));
    expect(expr).toBe(`(${source})(${ARGS_EXPR})`);
    expect(warnings).toEqual([]);
  });

  test.each<[string, CallbackCase, { names: string[]; blockedBy: string[] }]>([
    [
      "a parameter of the function that creates it, also when the file has a variable of that name",
      {
        top: `const LIMIT = 1;\nexport const create = (LIMIT: number) => ${READS_LIMIT};`,
        callback: "create(5)",
        loaded: `((LIMIT) => ${READS_LIMIT})(5)`,
      },
      { names: ["LIMIT"], blockedBy: ["LIMIT"] },
    ],
    [
      "a variable of the other file that defines it, also behind a typeof check",
      {
        callback: '({ total }) => typeof LIMIT === "number" && total > LIMIT',
        file: "const LIMIT = 1;\nexport default { condition: imported };\n",
      },
      { names: ["LIMIT"], blockedBy: ["LIMIT"] },
    ],
    [
      "a parameter of the function that creates it, named like a global and behind a typeof check",
      {
        top: "const create = (performance?: Date) => () => typeof performance === 'object';\nperformance.now();",
        callback: "create()",
        loaded: "((performance) => () => typeof performance === 'object')()",
      },
      { names: ["performance"], blockedBy: ["performance"] },
    ],
    [
      "a parameter of the function that creates it, named like a global the platform has",
      {
        top: "const create = (Event: { Large: number }) => ({ total }: { total: number }) => total > Event.Large;",
        callback: "create({ Large: 5 })",
        loaded: "((Event) => ({ total }) => total > Event.Large)({ Large: 5 })",
      },
      { names: ["Event"], blockedBy: ["Event"] },
    ],
    [
      "a destructured variable",
      { top: "const { LIMIT } = { LIMIT: 5 };", callback: READS_LIMIT },
      { names: ["LIMIT"], blockedBy: ["LIMIT"] },
    ],
    [
      "a class, also behind a typeof check",
      {
        top: "class Limits { static max = 5; }",
        callback: '({ total }) => typeof Limits === "function" && total > Limits.max',
      },
      { names: ["Limits"], blockedBy: ["Limits"] },
    ],
    [
      "a class named like a global",
      {
        top: "class Event { static large = 5; }",
        callback: "({ total }) => total > Event.large",
      },
      { names: ["Event"], blockedBy: ["Event"] },
    ],
    [
      "a variable that reads a class named like a global",
      {
        top: "class Event { static large = 5; }\nconst LIMIT = Event.large;",
        callback: READS_LIMIT,
      },
      { names: ["LIMIT"], blockedBy: ["Event"] },
    ],
    [
      "a variable that reads an enum named like a global",
      { top: "enum Event { Large = 5 }\nconst LIMIT = Event.Large;", callback: READS_LIMIT },
      { names: ["LIMIT"], blockedBy: ["Event"] },
    ],
    [
      "a global the platform does not have",
      {
        top: 'import { LIMIT } from "./shared";',
        callback: "({ total }) => total > LIMIT && performance.now() > 0",
      },
      { names: ["LIMIT", "performance"], blockedBy: ["performance"] },
    ],
    [
      "a variable that reads a global the platform does not have",
      { top: "const LIMIT = Number(process.env.LIMIT);", callback: READS_LIMIT },
      { names: ["LIMIT"], blockedBy: ["process"] },
    ],
    [
      "an import that reads a global the platform does not have",
      {
        top: 'import { startedAt } from "./clock";',
        callback: "({ total }) => total > startedAt",
      },
      { names: ["startedAt"], blockedBy: ["performance"] },
    ],
    [
      "a variable that reads a destructured one",
      { top: "const { MAX } = { MAX: 5 };\nconst LIMIT = MAX * 2;", callback: READS_LIMIT },
      { names: ["LIMIT"], blockedBy: ["MAX"] },
    ],
    [
      "a variable that checks destructured ones with typeof",
      {
        top: 'const { MIN } = { MIN: 1 };\nvar { MAX } = { MAX: 5 };\nconst LIMIT = typeof MIN === "number" && typeof MAX === "number" ? 5 : 100;',
        callback: READS_LIMIT,
      },
      { names: ["LIMIT"], blockedBy: ["MIN", "MAX"] },
    ],
    [
      "a function that loads a Node.js module with import()",
      {
        top: 'const load = async () => (await import("node:crypto")).randomUUID();',
        callback: "() => load()",
      },
      { names: ["load"], blockedBy: ["node:crypto"] },
    ],
    [
      "a variable that reads `require`",
      { top: "const LIMIT = require.main ? 1 : 2;", callback: READS_LIMIT },
      { names: ["LIMIT"], blockedBy: ["require"] },
    ],
    [
      "a Node.js module",
      {
        top: 'import { createHash } from "node:crypto";',
        callback: '({ total }) => createHash("md5").update(String(total)).digest("hex") > "5"',
      },
      { names: ["createHash"], blockedBy: ["node:crypto"] },
    ],
  ])("sends a callback as it is, with a warning, when it uses %s", async (_, input, expected) => {
    const { file, expr, warnings } = await buildCondition(input);

    const source = String(vm.runInThisContext(`(${input.loaded ?? input.callback})`));
    expect(expr).toBe(`(${source})(${ARGS_EXPR})`);
    expect(warnings).toMatchObject([
      {
        type: "executorCallbackNamesUnavailable",
        context: {
          executor: "order-created",
          file,
          callback: "condition",
          reason: "unavailable",
          ...expected,
        },
      },
    ]);
  });

  test.each([
    [
      "a namespace import",
      "export default createExecutor({ trigger: { condition: imported.isLarge } });",
    ],
    [
      "a name that the file imports",
      "export default createExecutor({ trigger: recordCreatedTrigger({ condition: isLarge }) });",
    ],
    ["an imported trigger", "export default createExecutor({ trigger });"],
    [
      "a spread of an imported trigger",
      "export default createExecutor({ trigger: { condition: isLargeHere, ...trigger } });",
    ],
    [
      "a computed key",
      "export default createExecutor({ trigger: { condition: isLargeHere, [key]: isLarge } });",
    ],
    [
      "a computed key of an object that the trigger spreads",
      "const extra = { [key]: isLarge };\nexport default createExecutor({ trigger: { condition: isLargeHere, ...extra } });",
    ],
    [
      "a call of an imported function",
      "export default createExecutor({ trigger: { condition: either(isLargeHere) } });",
    ],
    [
      "a call of a function of the file",
      `const create = () => ${READS_LIMIT};\nexport default createExecutor({ trigger: { condition: create() } });`,
    ],
    [
      "a variable that the file can change",
      "let condition = isLargeHere;\ncondition = isLarge;\nexport default createExecutor({ trigger: { condition } });",
    ],
    ["a default export of another file", 'export { default } from "./conditions";'],
  ])("leaves out this file's variable when the callback comes from %s", async (_, code) => {
    const { expr, warnings } = await buildCondition({
      callback: READS_LIMIT,
      file: `import { createExecutor, recordCreatedTrigger } from "@tailor-platform/sdk";
import * as imported from "./conditions";
import { either, isLarge, trigger } from "./conditions";
const LIMIT = 1;
const key = "condition";
export const isLargeHere = ${READS_LIMIT};
${code}
`,
    });

    expect(expr).toBe(`(${READS_LIMIT})(${ARGS_EXPR})`);
    expect(warnings).toMatchObject([
      { context: { reason: "unavailable", names: ["LIMIT"], blockedBy: ["LIMIT"] } },
    ]);
  });

  test.each([
    ["performance.now() > 0 && tailor", "The deploy cannot include them."],
    [
      "LIMIT > performance.now() && tailor",
      "The deploy cannot include performance, tailor, so it includes none of them.",
    ],
  ])("says which names stop the others for %s", async (body, explanation) => {
    const { warnings } = await buildCondition({
      top: "const LIMIT = 5;",
      callback: `() => ${body}`,
    });

    expect(warnings).toMatchObject([{ message: expect.stringContaining(` ${explanation} `) }]);
  });

  test.each([
    ["a Node.js module", 'import { join } from "path";', "join", /^"path" is not available .*\nA /],
    ["a variable named like one", "const { path } = { path: 1 };", "path", /^A callback /],
  ])("suggests a replacement only for a module, when it uses %s", async (_, top, name, start) => {
    const { warnings } = await buildCondition({ top, callback: `() => ${name}` });

    expect(warnings).toMatchObject([{ suggestion: expect.stringMatching(start) }]);
  });

  test("includes code until the script has 10,000 characters", async () => {
    const buildWith = (length: number) =>
      buildCondition({
        top: `const LARGE = ["${"𠮷".repeat(length)}"];`,
        callback: "({ total }) => LARGE.includes(String(total))",
      });
    const room = 10_000 - Array.from((await buildWith(1_000)).expr).length;

    const longest = await buildWith(1_000 + room);
    expect(Array.from(longest.expr)).toHaveLength(10_000);
    expect(longest.warnings).toEqual([]);
    const tooLong = await buildWith(1_001 + room);
    expect(tooLong.warnings).toMatchObject([{ context: { reason: "tooLong" } }]);
  });

  test.each<[string, CallbackCase, { reason: string; names: string[] }, string]>([
    [
      "is too long with what it uses",
      {
        top: 'import { LARGE } from "./shared";',
        callback: "({ total }) => LARGE.includes(String(total))",
      },
      { reason: "tooLong", names: ["LARGE"] },
      "and the platform accepts at most 10000. If reading",
    ],
    [
      "uses a variable that awaits at the top level",
      { top: "const LIMIT = await Promise.resolve(5);", callback: READS_LIMIT },
      { reason: "buildFailed", names: ["LIMIT"] },
      "Including them failed: a script cannot use `await` at the top level. If reading",
    ],
    [
      "uses an import that does not resolve",
      { top: 'import { LIMIT } from "./missing";', callback: READS_LIMIT },
      { reason: "buildFailed", names: ["LIMIT"] },
      "/missing'. If reading",
    ],
    [
      "uses an import of a package that is not installed",
      { top: 'import { LIMIT } from "not-installed";', callback: READS_LIMIT },
      { reason: "buildFailed", names: ["LIMIT"] },
      'Could not resolve "not-installed". If reading',
    ],
    [
      "uses an import that does not parse",
      { top: 'import { LIMIT } from "./broken";', callback: READS_LIMIT },
      { reason: "buildFailed", names: ["LIMIT"] },
      "/broken.ts:1). If reading",
    ],
    [
      "uses an import that its file does not export",
      { top: 'import { MISSING as LIMIT } from "./shared";', callback: READS_LIMIT },
      { reason: "buildFailed", names: ["LIMIT"] },
      '/shared.ts". If reading',
    ],
  ])(
    "sends a callback as it is, with a warning, when it %s",
    async (_, input, context, message) => {
      const { expr, warnings } = await buildCondition(input);

      expect(expr).toBe(`(${input.callback})(${ARGS_EXPR})`);
      expect(warnings).toMatchObject([{ message: expect.stringContaining(message), context }]);
      expect(warnings[0]?.message).not.toContain("\n");
    },
  );
});
