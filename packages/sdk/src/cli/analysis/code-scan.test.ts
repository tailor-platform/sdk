import * as path from "pathe";
import { describe, expect, test } from "vitest";
import {
  normalizeFilePath,
  type StartContext,
  type StartModuleBindings,
  type StartTarget,
} from "#/cli/services/workflow/start-context";
import { transformStartCalls } from "../services/workflow/start-transformer";
import { scanBundle } from "./code-scan";

describe("scanBundle", () => {
  test("reads, writes and joins with literal table names", () => {
    const r = scanBundle(
      `db.selectFrom("Order as o").innerJoin("Customer","c.id","o.customerId"); db.insertInto("AuditLog"); db.updateTable(\`Order\`); db.deleteFrom("Draft");`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Customer"]);
    expect(r.writes.map((h) => h.table)).toEqual(["AuditLog", "Order", "Draft"]);
    expect(r.unresolved).toEqual([]);
  });

  test("lateral joins, update-from and delete-using are not traced because the Platform rejects them", () => {
    const r = scanBundle(
      `db.selectFrom("Order").innerJoinLateral("Customer", (j) => j).crossJoinLateral("Tag", (j) => j); db.updateTable("Order").set({ a: 1 }).from("Customer"); db.deleteFrom("Draft").using("Order");`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order"]);
    expect(r.writes.map((h) => h.table)).toEqual(["Order", "Draft"]);
    expect(r.unresolved).toEqual([]);
  });

  test("a subquery as the table leaves its inner table to its own call and is not unresolved", () => {
    const r = scanBundle(
      `db.selectFrom("Order").leftJoin((eb) => eb.selectFrom("Item").select("id").as("recent"), (j) => j.onTrue()).innerJoin(db.selectFrom("Tag").select("id").as("t"), "t.id", "o.id");`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Item", "Tag"]);
    expect(r.unresolved).toEqual([]);
  });

  test("a subquery whose inner table cannot be read keeps the outer call unresolved", () => {
    const r = scanBundle(
      `db.selectFrom(sql.table(tableName).as("t")); db.selectFrom("Order").leftJoin((eb) => buildQuery(eb), (j) => j.onTrue());`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order"]);
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom", "leftJoin"]);
  });

  test("a subquery in an array leaves its literal and dynamic siblings to be judged on their own", () => {
    const r = scanBundle(
      `db.selectFrom(["Order", db.selectFrom("Item").select("id").as("recent")]); db.selectFrom([name, db.selectFrom("Tag").as("t")]);`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Item", "Tag"]);
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom"]);
  });

  test("a subquery is proven only when every returned value is a literal read, so a dynamic branch keeps the warning", () => {
    const r = scanBundle(
      `db.selectFrom(flag ? db.selectFrom("Item").as("i") : sql.table(name).as("t")); db.selectFrom("Order").leftJoin((eb) => { if (flag) return eb.selectFrom("Tag").as("g"); return buildQuery(eb); }, (j) => j.onTrue()); db.selectFrom("Order").leftJoin((eb) => { return eb.selectFrom("Row").as("r"); }, (j) => j.onTrue());`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Item", "Order", "Tag", "Order", "Row"]);
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom", "leftJoin"]);
  });

  test("a helper function declared inside a subquery callback does not count as a returned value", () => {
    const r = scanBundle(
      `db.selectFrom("Order").leftJoin((eb) => { function limit() { return input.limit; } return eb.selectFrom("Item").limit(limit()).as("i"); }, (j) => j.onTrue());`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Item"]);
    expect(r.unresolved).toEqual([]);
  });

  test("a dynamic element in a table array keeps the literal elements' accesses and still warns", () => {
    const r = scanBundle(
      `db.selectFrom(["Order", dynamicTable, db.selectFrom("Item").as("i")]); db.insertInto(["AuditLog", other]);`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Item"]);
    expect(r.writes.map((h) => h.table)).toEqual(["AuditLog"]);
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom", "insertInto"]);
  });

  test("a subquery whose base table is opaque stays unresolved even when a literal join follows it", () => {
    const r = scanBundle(
      `db.selectFrom("Order").leftJoin((eb) => buildQuery(eb).innerJoin("Customer", "c.id", "o.id").as("x"), (j) => j.onTrue()); db.selectFrom(buildQuery().innerJoin("Tag", "t.id", "o.id").as("y"));`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Customer", "Tag"]);
    expect(r.unresolved.map((h) => h.call)).toEqual(["leftJoin", "selectFrom"]);
  });

  test("a subquery is proven at its base selectFrom even when the client comes from a call", () => {
    const r = scanBundle(
      `db.selectFrom(getDB("main").selectFrom("Item").where("a", "=", 1).as("i")); db.selectFrom(getDB("main").selectFrom(name).as("j"));`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Item"]);
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom", "selectFrom"]);
  });

  test("a call that returns a name is still unresolved", () => {
    const r = scanBundle(`db.selectFrom(tableOf(kind)); db.selectFrom(names.get(kind));`);
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom", "selectFrom"]);
  });

  test("non-literal names are unresolved, with the method name", () => {
    const r = scanBundle(
      'db.selectFrom(name); db.insertInto(`${prefix}Log`); tailor.secretmanager.getSecret(vault, "token");',
    );
    expect(r.unresolved.map((h) => h.call)).toEqual(["selectFrom", "insertInto", "getSecret"]);
    expect(r.reads).toEqual([]);
  });

  test("secrets: single and multiple", () => {
    const r = scanBundle(
      `tailor.secretmanager.getSecret("payments","api-key"); globalThis.tailor.secretmanager.getSecrets("mail",["host","token"]);`,
    );
    expect(r.secrets.map((h) => h.vault + "/" + h.name)).toEqual([
      "payments/api-key",
      "mail/host",
      "mail/token",
    ]);
  });

  test("array form of selectFrom", () => {
    expect(
      scanBundle(`db.selectFrom(["Order","Customer as c"])`).reads.map((h) => h.table),
    ).toEqual(["Order", "Customer"]);
  });

  test("offset points at the call", () => {
    const code = `x();db.selectFrom("Order")`;
    expect(code.slice(scanBundle(code).reads[0]!.offset)).toMatch(/^(db\.)?selectFrom/);
  });

  test("offset is a string index when non-ASCII characters precede the call", () => {
    const code = `const s = "日本語😀"; db.selectFrom("Order")`;
    expect(code.slice(scanBundle(code).reads[0]!.offset)).toMatch(/^(db\.)?selectFrom/);
  });

  test("a trailing inline sourcemap comment does not break parsing", () => {
    const code = `db.selectFrom("Order");\n//# sourceMappingURL=data:application/json;base64,e30=`;
    expect(scanBundle(code).reads.map((h) => h.table)).toEqual(["Order"]);
  });

  test("computed member access with a literal property is scanned", () => {
    const r = scanBundle(
      `a["selectFrom"]("Order"); tailor.secretmanager["getSecret"]("v","n"); a[\`insertInto\`]("Log"); a[name]("Order");`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order"]);
    expect(r.writes.map((h) => h.table)).toEqual(["Log"]);
    expect(r.secrets.map((h) => h.vault + "/" + h.name)).toEqual(["v/n"]);
    expect(r.unresolved).toEqual([]);
  });

  test("throws when the bundle cannot be parsed", () => {
    expect(() => scanBundle("db.selectFrom(")).toThrow(/could not be parsed/);
  });

  test("an identifier bound to a constant string resolves like the literal", () => {
    const r = scanBundle(`const t="Order";db.insertInto(t);db.selectFrom(t);`);
    expect(r.writes.map((h) => h.table)).toEqual(["Order"]);
    expect(r.reads.map((h) => h.table)).toEqual(["Order"]);
    expect(r.unresolved).toEqual([]);
  });

  test("merged declarators, let and var without reassignment, template literal, alias", () => {
    const r = scanBundle(
      "let a=1,t=`Order as o`;var u='Customer';db.selectFrom(t);db.selectFrom(u);",
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Customer"]);
    expect(r.unresolved).toEqual([]);
  });

  test("a module-level constant is visible inside nested functions", () => {
    const r = scanBundle(`const t="Order";function f(){return ()=>db.deleteFrom(t)}`);
    expect(r.writes.map((h) => h.table)).toEqual(["Order"]);
  });

  test("identifiers inside arrays and secret calls resolve", () => {
    const r = scanBundle(
      `const t="Order",v="payments",k="api-key";db.selectFrom([t,"Customer"]);tailor.secretmanager.getSecret(v,k);tailor.secretmanager.getSecrets(v,[k,"host"]);`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Order", "Customer"]);
    expect(r.secrets.map((h) => h.vault + "/" + h.name)).toEqual([
      "payments/api-key",
      "payments/api-key",
      "payments/host",
    ]);
    expect(r.unresolved).toEqual([]);
  });

  test("parameters, shadowing and reassignment stay unresolved", () => {
    const r = scanBundle(`
      const t="Order";
      function a(t){db.selectFrom(t)}
      function b(){let t="Customer";t=other;db.selectFrom(t)}
      function c(){var n="Invoice";n++;db.selectFrom(n)}
      try{}catch(t){db.selectFrom(t)}
      for(const t of xs){db.selectFrom(t)}
    `);
    expect(r.reads).toEqual([]);
    expect(r.unresolved.map((h) => h.call)).toEqual([
      "selectFrom",
      "selectFrom",
      "selectFrom",
      "selectFrom",
      "selectFrom",
    ]);
  });

  test("an inner constant shadows an outer one", () => {
    const r = scanBundle(
      `const t="Order";function f(){const t="Customer";db.selectFrom(t)}db.selectFrom(t);`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Customer", "Order"]);
  });

  test("indirect constants and computed strings stay unresolved", () => {
    const r = scanBundle(
      `const a="Order";const b=a;const c="Or"+"der";db.selectFrom(b);db.selectFrom(c);`,
    );
    expect(r.reads).toEqual([]);
    expect(r.unresolved).toHaveLength(2);
  });

  test("destructuring, loop-head writes, redeclared var and direct eval stay unresolved", () => {
    expect(
      scanBundle(`
        let a="Order",b="Order",c="Order";var d="Order";var d="Customer";
        ({x:a}=o);[b=1]=xs;for(c of xs);
        db.selectFrom(a);db.selectFrom(b);db.selectFrom(c);db.selectFrom(d);
      `).unresolved,
    ).toHaveLength(4);
    const r = scanBundle(
      `let t="Order";const k="Customer";eval(src);db.selectFrom(t);db.selectFrom(k);`,
    );
    expect(r.reads.map((h) => h.table)).toEqual(["Customer"]);
    expect(r.unresolved).toHaveLength(1);
  });

  test("default parameter expressions do not see body vars", () => {
    expect(
      scanBundle(`const t="A"; function f(x = db.selectFrom(t)){ var t="B"; }`).reads.map(
        (h) => h.table,
      ),
    ).toEqual(["A"]);
    const r = scanBundle(`let t="A"; function f(x = (t = z)){ var t="B"; } db.selectFrom(t)`);
    expect(r.reads).toEqual([]);
    expect(r.unresolved).toHaveLength(1);
  });

  test("a body var named like a parameter stays unresolved", () => {
    expect(scanBundle(`function f(t){ var t="B"; db.selectFrom(t) }`).unresolved).toHaveLength(1);
  });

  test("the switch discriminant is outside the case scope", () => {
    expect(
      scanBundle(`const t="A"; switch(db.selectFrom(t)){ case 1: const t="B"; }`).reads.map(
        (h) => h.table,
      ),
    ).toEqual(["A"]);
    const r = scanBundle(`let t="A"; switch(t = z){ case 1: let t="B"; } db.selectFrom(t)`);
    expect(r.reads).toEqual([]);
    expect(r.unresolved).toHaveLength(1);
  });

  test("a parenthesized direct eval disables let resolution", () => {
    const r = scanBundle(`let t="A"; (eval)(src); db.selectFrom(t)`);
    expect(r.reads).toEqual([]);
    expect(r.unresolved).toHaveLength(1);
  });

  test.each([
    [`{const t="A"} db.selectFrom(t)`],
    [`const t="A"; function f({t}){ db.selectFrom(t) }`],
    [`const t="A"; function f(t="B"){ db.selectFrom(t) }`],
    [`const t="A"; const g=function t(){ db.selectFrom(t) }`],
    [`import { t } from "m"; db.selectFrom(t)`],
    [`var t="A"; var t="B"; db.selectFrom(t)`],
  ])("stays unresolved: %s", (code) => {
    const r = scanBundle(code);
    expect(r.reads).toEqual([]);
    expect(r.unresolved).toHaveLength(1);
  });

  test("member writes and object keys are not writes to the binding", () => {
    expect(
      scanBundle(`let t="A"; obj.t = 1; const o = { t: 1 }; db.selectFrom(t)`).reads.map(
        (h) => h.table,
      ),
    ).toEqual(["A"]);
  });

  test("an undeclared identifier stays unresolved", () => {
    expect(scanBundle(`db.selectFrom(globalName)`).unresolved).toHaveLength(1);
  });

  test("detects start calls emitted by the start transformer", () => {
    const file = path.resolve("test.ts");
    const localBindings = new Map<string, StartTarget>([
      ["fetchData", { kind: "job", name: "fetch-data" }],
      ["orderWorkflow", { kind: "workflow", name: "order-processing" }],
    ]);
    const modules = new Map<string, StartModuleBindings>([
      [
        normalizeFilePath(file),
        { sourceFile: file, localBindings, exports: new Map(localBindings) },
      ],
    ]);
    const context: StartContext = { modules, authNamespace: "main-auth" };
    const rewritten = transformStartCalls(
      `export async function run(input) {
        await fetchData.start({ id: input.id });
        return orderWorkflow.start({ id: 1 });
      }`,
      context,
      file,
    ).toString();

    expect(scanBundle(rewritten).starts.map((h) => [h.kind, h.name])).toEqual([
      ["job", "fetch-data"],
      ["workflow", "order-processing"],
    ]);
  });

  describe("starts through the public runtime workflow API", () => {
    const wrapper =
      "api=()=>globalThis.tailor.workflow,a={startWorkflow:(...e)=>api().startWorkflow(...e),resumeWorkflowExecution:(...e)=>api().resumeWorkflowExecution(...e),execJobFunction:(...e)=>api().execJobFunction(...e)}";

    test("method calls on the bundled wrapper object", () => {
      const code = `const ${wrapper};var o={body:async()=>(await a.startWorkflow(\`approval\`,{orderId:\`1\`}),a.execJobFunction(\`send-receipt\`,{orderId:\`1\`}))};`;
      const r = scanBundle(code);
      expect(r.starts.map((h) => [h.kind, h.name])).toEqual([
        ["workflow", "approval"],
        ["job", "send-receipt"],
      ]);
      expect(code.slice(r.starts[0]!.offset)).toMatch(/^startWorkflow\(`approval`/);
      expect(r.unresolved).toEqual([]);
    });

    test("a function destructured from the wrapper object", () => {
      const code = `const ${wrapper.replace("a={", "{startWorkflow:a,execJobFunction:b}={")};var o={body:async()=>(await a(\`approval\`,{orderId:\`1\`}),b(\`send-receipt\`))};`;
      const r = scanBundle(code);
      expect(r.starts.map((h) => [h.kind, h.name])).toEqual([
        ["workflow", "approval"],
        ["job", "send-receipt"],
      ]);
      expect(code.slice(r.starts[0]!.offset)).toMatch(/^a\(`approval`/);
    });

    test("a name held in a constant resolves; one that is not statically known is unresolved", () => {
      const r = scanBundle(
        `const ${wrapper},{startWorkflow:s}=a;const t=\`approval\`;var o={body:async e=>[await a.startWorkflow(t),await a.startWorkflow(e.input.name),await s(e.input.name)]};`,
      );
      expect(r.starts.map((h) => [h.kind, h.name])).toEqual([["workflow", "approval"]]);
      expect(r.unresolved.map((h) => h.call)).toEqual(["startWorkflow", "startWorkflow"]);
    });

    test("a wrapper forwarding its first parameter straight to the runtime", () => {
      const code = `const w={startWorkflow:(n,x)=>globalThis.tailor.workflow.startWorkflow(n,x)};w.startWorkflow("approval")`;
      const r = scanBundle(code);
      expect(r.starts.map((h) => [h.kind, h.name])).toEqual([["workflow", "approval"]]);
      // The forwarder's own runtime call names its target by a parameter.
      expect(r.unresolved).toHaveLength(1);
      expect(code.slice(r.unresolved[0]!.offset)).toMatch(/^startWorkflow\(n,x\)/);
    });

    test("a start method taken off the runtime without calling it is unresolved", () => {
      const r = scanBundle(
        `const ${wrapper};const s=a.startWorkflow;s("approval");jobs.map(tailor.workflow.execJobFunction);const o={startWorkflow:1};f(o.startWorkflow)`,
      );
      expect(r.starts).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toEqual(["startWorkflow", "execJobFunction"]);
    });

    test.each([
      [`const o={startWorkflow:n=>n};o.startWorkflow("approval")`],
      [`const ${wrapper};function f(a){return a.startWorkflow("approval")}`],
      [`let ${wrapper};a=other;a.startWorkflow("approval")`],
      [`run("approval");a.execJobFunction("send-receipt")`],
      [`const svc={startWorkflow:n=>stepFunctions.startWorkflow(n)};svc.startWorkflow("approval")`],
      [`const svc={startWorkflow:()=>api().startWorkflow("fixed")};svc.startWorkflow("approval")`],
      [
        `const api=()=>client,svc={startWorkflow:(...e)=>api().startWorkflow(...e)};svc.startWorkflow("approval")`,
      ],
      [
        `const api=()=>globalThis.tailor.workflow,svc={startWorkflow:(n,x)=>api().startWorkflow(x,n)};svc.startWorkflow("approval")`,
      ],
    ])("is not a runtime start: %s", (code) => {
      const r = scanBundle(code);
      expect(r.starts).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });
  });

  describe("starts through the runtime wrapper with named forwarding functions", () => {
    const runtime = `
      const api = () => globalThis.tailor.workflow;
      const startWorkflow = (...args) => api().startWorkflow(...args);
      const resumeWorkflowExecution = (...args) => api().resumeWorkflowExecution(...args);
      const execJobFunction = (...args) => api().execJobFunction(...args);
      const wait = (...args) => api().wait(...args);
      const resolve = (...args) => api().resolve(...args);
      const workflow = { startWorkflow, resumeWorkflowExecution, execJobFunction, wait, resolve };
    `;

    test("calls through the object, an alias and destructuring", () => {
      const r = scanBundle(`${runtime}
        const flows = workflow;
        const { startWorkflow: start, execJobFunction: exec } = workflow;
        async function body() {
          await workflow.startWorkflow("approval", { orderId: "1" });
          await flows.execJobFunction("send-receipt");
          await start("shipping");
          await exec("notify");
        }`);
      expect(r.starts.map((h) => [h.kind, h.name])).toEqual([
        ["workflow", "approval"],
        ["job", "send-receipt"],
        ["workflow", "shipping"],
        ["job", "notify"],
      ]);
      expect(r.unresolved).toEqual([]);
    });

    test("a dynamic first argument is unresolved", () => {
      const r = scanBundle(
        `${runtime} async function body(e) { await workflow.startWorkflow(e.name); }`,
      );
      expect(r.starts).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toEqual(["startWorkflow"]);
    });

    test.each([
      ["a function expression", "function (...args) { return api().startWorkflow(...args); }"],
      ["a block-bodied arrow", "(...args) => { return api().startWorkflow(...args); }"],
      ["named parameters", "(name, args) => api().startWorkflow(name, args)"],
    ])("accepts a forwarder written as %s", (_, forwarder) => {
      const code = `const api = () => globalThis.tailor.workflow;
        let startWorkflow = ${forwarder};
        const workflow = { startWorkflow };
        workflow.startWorkflow("approval");`;
      expect(scanBundle(code).starts.map((h) => h.name)).toEqual(["approval"]);
    });

    test("accepts a function declaration, also when declared after the wrapper", () => {
      const code = `const api = () => globalThis.tailor.workflow;
        const workflow = { startWorkflow };
        function startWorkflow(...args) { return api().startWorkflow(...args); }
        workflow.startWorkflow("approval");`;
      expect(scanBundle(code).starts.map((h) => h.name)).toEqual(["approval"]);
    });

    test.each([
      [
        "a reassigned forwarder",
        `let startWorkflow = (...args) => api().startWorkflow(...args);
         startWorkflow = other;
         const workflow = { startWorkflow };`,
      ],
      [
        "a redeclared forwarder",
        `var startWorkflow = (...args) => api().startWorkflow(...args);
         var startWorkflow = other;
         const workflow = { startWorkflow };`,
      ],
      [
        "a forwarder to another receiver",
        `const startWorkflow = (...args) => stepFunctions.startWorkflow(...args);
         const workflow = { startWorkflow };`,
      ],
      [
        "a forwarder that does not pass its arguments through",
        `const startWorkflow = (...args) => api().startWorkflow("fixed");
         const workflow = { startWorkflow };`,
      ],
      [
        "a forwarder of another method",
        `const execJobFunction = (...args) => api().execJobFunction(...args);
         const workflow = { startWorkflow: execJobFunction };`,
      ],
      [
        "a generator forwarder",
        `function* startWorkflow(...args) { return api().startWorkflow(...args); }
         const workflow = { startWorkflow };`,
      ],
      [
        "a forwarder with more than a return",
        `function startWorkflow(...args) { log(args); return api().startWorkflow(...args); }
         const workflow = { startWorkflow };`,
      ],
      [
        "a forwarder shadowed by a parameter",
        `const startWorkflow = (...args) => api().startWorkflow(...args);
         function make(startWorkflow) {
           const inner = { startWorkflow };
           return inner.startWorkflow("inner");
         }
         const workflow = {};`,
      ],
      [
        "a forwarder shadowed by a later var",
        `const startWorkflow = (...args) => api().startWorkflow(...args);
         function body() {
           const workflow = { startWorkflow };
           workflow.startWorkflow("inner");
           var startWorkflow = other;
         }
         const workflow = {};`,
      ],
    ])("is not a runtime start: %s", (_, declarations) => {
      const r = scanBundle(`const api = () => globalThis.tailor.workflow;
        ${declarations}
        workflow.startWorkflow("approval");`);
      expect(r.starts).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });

    test("calling a named forwarder directly is not detected", () => {
      const r = scanBundle(`${runtime} startWorkflow("approval");`);
      expect(r.starts).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });
  });

  describe("the workflow runtime is the platform global", () => {
    test("direct calls on the platform global are starts", () => {
      const r = scanBundle(
        `globalThis.tailor.workflow.startWorkflow("approval");tailor.workflow.execJobFunction("send-receipt")`,
      );
      expect(r.starts.map((h) => [h.kind, h.name])).toEqual([
        ["workflow", "approval"],
        ["job", "send-receipt"],
      ]);
    });

    test.each([
      [`client.workflow.startWorkflow("approval")`],
      [`class C{run(){return this.workflow.startWorkflow("approval")}}`],
      [`const tailor=make();tailor.workflow.startWorkflow("approval")`],
      [`tailor.workflow.startWorkflow("approval");var tailor=make()`],
      [`function f(tailor){return tailor.workflow.startWorkflow("approval")}`],
      [`import { tailor } from "m";tailor.workflow.startWorkflow("approval")`],
      [`const globalThis={};globalThis.tailor.workflow.startWorkflow("approval")`],
      [`client.tailor.workflow.startWorkflow("approval")`],
      [`jobs.map(client.workflow.execJobFunction)`],
      [
        `const api=()=>client.workflow,w={startWorkflow:(...e)=>api().startWorkflow(...e)};w.startWorkflow("approval")`,
      ],
      [
        `const w={startWorkflow:(n,x)=>client.workflow.startWorkflow(n,x)};w.startWorkflow("approval")`,
      ],
      [
        `const api=()=>this.workflow,{startWorkflow:s}={startWorkflow:(...e)=>api().startWorkflow(...e)};s("approval")`,
      ],
      [
        `const api=()=>globalThis.tailor.secretmanager,w={startWorkflow:(...e)=>api().startWorkflow(...e)};w.startWorkflow("approval")`,
      ],
    ])("is not a runtime start: %s", (code) => {
      const r = scanBundle(code);
      expect(r.starts).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });
  });

  describe("secret reads through the runtime secretmanager wrapper", () => {
    const runtime = `
      const api = () => globalThis.tailor.secretmanager;
      const getSecrets = (...args) => api().getSecrets(...args);
      const getSecret = (...args) => api().getSecret(...args);
      const secretmanager = { getSecrets, getSecret };
    `;
    const secrets = (r: ReturnType<typeof scanBundle>) =>
      r.secrets.map((h) => `${h.vault}/${h.name}`);

    test("calls through the object, an alias and destructuring", () => {
      const r = scanBundle(`${runtime}
        const vault = secretmanager;
        const { getSecret: read, getSecrets } = secretmanager;
        const v = "payments";
        async function body() {
          await secretmanager.getSecret("payments", "api-key");
          await vault.getSecrets("mail", ["host", "token"]);
          await read(v, "renamed");
          await getSecrets("mail", ["port"]);
        }`);
      expect(secrets(r)).toEqual([
        "payments/api-key",
        "mail/host",
        "mail/token",
        "payments/renamed",
        "mail/port",
      ]);
      expect(r.unresolved).toEqual([]);
    });

    test("the bundled wrapper with inline forwarders", () => {
      const code =
        "const api=()=>globalThis.tailor.secretmanager,{getSecret:a}={getSecrets:(...e)=>api().getSecrets(...e),getSecret:(...e)=>api().getSecret(...e)};var o={body:async()=>await a(`payments`,`api-key`)};";
      const r = scanBundle(code);
      expect(secrets(r)).toEqual(["payments/api-key"]);
      expect(code.slice(r.secrets[0]!.offset)).toMatch(/^a\(`payments`/);
    });

    test("a dynamic argument through the destructured binding is unresolved", () => {
      const r = scanBundle(`${runtime}
        const { getSecret } = secretmanager;
        async function body(e) { await getSecret("payments", e.name); }`);
      expect(r.secrets).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toEqual(["getSecret"]);
    });

    test("a method taken off the wrapper without calling it is unresolved", () => {
      const r = scanBundle(
        `${runtime} const read = secretmanager.getSecret; read("payments", "api-key");`,
      );
      expect(r.secrets).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toEqual(["getSecret"]);
    });

    test("a method destructured through a bundled namespace object is unresolved", () => {
      const r = scanBundle(`${runtime}
        const { secretmanager: { getSecret: read } } = ns({ secretmanager: () => secretmanager });
        read("payments", "api-key");`);
      expect(r.secrets).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toEqual(["getSecret"]);
    });

    test("named parameters passed through in order are accepted", () => {
      const r = scanBundle(`const api = () => globalThis.tailor.secretmanager;
        const sm = { getSecret: (vault, name) => api().getSecret(vault, name) };
        sm.getSecret("payments", "api-key");`);
      expect(secrets(r)).toEqual(["payments/api-key"]);
    });

    test.each([
      [`otherClient.getSecret("payments","api-key");otherClient.getSecrets("mail",["host"])`],
      [`const otherClient={getSecret:async(e,t)=>e+t};otherClient.getSecret("payments","api-key")`],
      [
        `const api=()=>client.secretmanager,sm={getSecret:(...e)=>api().getSecret(...e)};sm.getSecret("payments","api-key")`,
      ],
      [
        `const api=()=>globalThis.tailor.secretmanager,sm={getSecret:(v,n)=>api().getSecret(n,v)};sm.getSecret("payments","api-key")`,
      ],
      [
        `const api=()=>globalThis.tailor.secretmanager,sm={getSecret:v=>api().getSecret(v,"fixed")};sm.getSecret("payments","api-key")`,
      ],
      [
        `const api=()=>globalThis.tailor.workflow,sm={getSecret:(...e)=>api().getSecret(...e)};sm.getSecret("payments","api-key")`,
      ],
      [`const tailor=make();tailor.secretmanager.getSecret("payments","api-key")`],
      [`f(client.getSecret)`],
      [
        `const {getSecret:read}={getSecret:(...e)=>vendor.getSecret(...e)};read("payments","api-key")`,
      ],
      [
        `const api=()=>globalThis.tailor.secretmanager,{secretmanager:{getSecret:read}}=ns({secretmanager:()=>other});read("payments","api-key")`,
      ],
    ])("is not a secret read: %s", (code) => {
      const r = scanBundle(code);
      expect(r.secrets).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });
  });

  describe("a constant bound to the platform service itself", () => {
    const secrets = (r: ReturnType<typeof scanBundle>) =>
      r.secrets.map((h) => `${h.vault}/${h.name}`);
    const starts = (r: ReturnType<typeof scanBundle>) => r.starts.map((h) => [h.kind, h.name]);

    test("member calls through the binding and its alias", () => {
      const r = scanBundle(`
        const w = globalThis.tailor.workflow;
        const flows = w;
        const s = tailor.secretmanager;
        const vault = s;
        w.startWorkflow("approval");
        flows.execJobFunction("send-receipt");
        s.getSecret("vault", "token");
        vault.getSecrets("mail", ["host"]);`);
      expect(starts(r)).toEqual([
        ["workflow", "approval"],
        ["job", "send-receipt"],
      ]);
      expect(secrets(r)).toEqual(["vault/token", "mail/host"]);
      expect(r.unresolved).toEqual([]);
    });

    test("functions destructured from it, plain and renamed", () => {
      const r = scanBundle(`
        const { startWorkflow, execJobFunction: exec } = globalThis.tailor.workflow;
        const sm = globalThis.tailor.secretmanager;
        const { getSecret } = globalThis.tailor.secretmanager;
        const { getSecrets: read } = sm;
        startWorkflow("approval");
        exec("send-receipt");
        getSecret("vault", "token");
        read("mail", ["host"]);`);
      expect(starts(r)).toEqual([
        ["workflow", "approval"],
        ["job", "send-receipt"],
      ]);
      expect(secrets(r)).toEqual(["vault/token", "mail/host"]);
      expect(r.unresolved).toEqual([]);
    });

    test("services destructured from the platform global, plain and renamed", () => {
      const r = scanBundle(`
        const { secretmanager, workflow: w } = globalThis.tailor;
        const { workflow } = tailor;
        secretmanager.getSecret("vault", "token");
        w.execJobFunction("send-receipt");
        workflow.startWorkflow("approval");`);
      expect(starts(r)).toEqual([
        ["job", "send-receipt"],
        ["workflow", "approval"],
      ]);
      expect(secrets(r)).toEqual(["vault/token"]);
      expect(r.unresolved).toEqual([]);
    });

    test("a let destructuring is a binding while nothing writes to it", () => {
      const r = scanBundle(`
        let{secretmanager:e,workflow:w}=globalThis.tailor;
        e.getSecret("vault","token");
        w.startWorkflow("approval");`);
      expect(secrets(r)).toEqual(["vault/token"]);
      expect(starts(r)).toEqual([["workflow", "approval"]]);

      const written = scanBundle(`
        let{secretmanager:e}=globalThis.tailor;
        e=other;
        e.getSecret("vault","token");`);
      expect(written.secrets).toEqual([]);
    });

    test("a service destructured from a locally bound tailor is not the platform", () => {
      const r = scanBundle(`
        const tailor = makeClient();
        const { secretmanager } = tailor;
        secretmanager.getSecret("vault", "token");`);
      expect(r.secrets).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });

    test("non-literal arguments and methods taken without calling are unresolved", () => {
      const r = scanBundle(`
        const w = globalThis.tailor.workflow;
        const { getSecret } = globalThis.tailor.secretmanager;
        const s = tailor.secretmanager;
        function body(e) {
          w.startWorkflow(e.name);
          getSecret("vault", e.name);
          const take = w.execJobFunction;
          jobs.map(s.getSecret);
        }`);
      expect(r.starts).toEqual([]);
      expect(r.secrets).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toEqual([
        "startWorkflow",
        "getSecret",
        "execJobFunction",
        "getSecret",
      ]);
    });

    test.each([
      [`const w=globalThis.tailor.workflow;function f(w){w.startWorkflow("approval")}`],
      [`let w=globalThis.tailor.workflow;w=other;w.startWorkflow("approval")`],
      [
        `let {startWorkflow}=globalThis.tailor.workflow;startWorkflow=other;startWorkflow("approval")`,
      ],
      [
        `const {startWorkflow}=globalThis.tailor.workflow;function f(startWorkflow){startWorkflow("approval")}`,
      ],
      [`const s=globalThis.tailor.secretmanager;function f(s){s.getSecret("vault","token")}`],
      [`let s=tailor.secretmanager;s=other;s.getSecret("vault","token")`],
      [
        `const {getSecret}=globalThis.tailor.secretmanager;function f(getSecret){getSecret("vault","token")}`,
      ],
      [`const w=globalThis.tailor.secretmanager;w.startWorkflow("approval")`],
      [`const w=client.workflow;w.startWorkflow("approval")`],
      [`const tailor=make(),w=tailor.workflow;w.startWorkflow("approval")`],
      [`const {getSecret}=globalThis.tailor.workflow;getSecret("vault","token")`],
    ])("is not a platform call: %s", (code) => {
      const r = scanBundle(code);
      expect(r.starts).toEqual([]);
      expect(r.secrets).toEqual([]);
      expect(r.unresolved).toEqual([]);
    });
  });

  describe("a wrapper method a later element of its object literal can replace", () => {
    const forwarder = `startWorkflow:n=>globalThis.tailor.workflow.startWorkflow(n)`;
    const startsOf = (literal: string) => {
      const r = scanBundle(`const w=${literal};w.startWorkflow("approval")`);
      return r.starts.map((h) => h.name);
    };

    test.each([
      ["a later spread", `{${forwarder},...vendor}`],
      ["a later duplicate key with a vendor function", `{${forwarder},startWorkflow:vendor.start}`],
      ["a later computed key that is not statically known", `{${forwarder},[key]:vendor.start}`],
      ["a later getter of the same key", `{${forwarder},get startWorkflow(){return vendor.start}}`],
    ])("is not a start: %s", (_, literal) => {
      expect(startsOf(literal)).toEqual([]);
    });

    test.each([
      ["a spread before the forwarder", `{...vendor,${forwarder}}`],
      ["a later duplicate key that again forwards", `{startWorkflow:vendor.start,${forwarder}}`],
      ["a later forwarder of the same key", `{${forwarder},${forwarder}}`],
      ["a later property of another key", `{${forwarder},other:vendor.start}`],
    ])("is a start: %s", (_, literal) => {
      expect(startsOf(literal)).toEqual(["approval"]);
    });
  });

  describe("a wrapper whose method is written to", () => {
    const runtime = `
      const api = () => globalThis.tailor.workflow;
      const w = { startWorkflow: (...e) => api().startWorkflow(...e), wait: (...e) => api().wait(...e) };
    `;
    const call = `w.startWorkflow("approval")`;

    test.each([
      ["a property assignment", `w.startWorkflow = vendorClient.startWorkflow;`],
      ["a write through an alias", `const v = w; v.startWorkflow = vendorClient.startWorkflow;`],
      ["a write through a let alias", `let v = w; v.startWorkflow = vendorClient.startWorkflow;`],
      ["a computed write", `w[key] = vendorClient.startWorkflow;`],
      ["a compound assignment", `w.startWorkflow ||= vendorClient.startWorkflow;`],
      ["a delete", `delete w.startWorkflow;`],
      ["Object.assign", `Object.assign(w, vendor);`],
      ["Object.defineProperty", `Object.defineProperty(w, "startWorkflow", { value: vendor });`],
      ["Object.defineProperties", `Object.defineProperties(w, descriptors);`],
      ["a write after the call", `${call}; w.startWorkflow = vendorClient.startWorkflow;`],
    ])("the call is unresolved: %s", (_, write) => {
      const code = `${runtime} ${write} ${call};`;
      const r = scanBundle(code);
      expect(r.starts).toEqual([]);
      const offset = code.lastIndexOf(call) + 2;
      expect(r.unresolved.filter((h) => h.offset === offset)).toEqual([
        { offset, call: "startWorkflow" },
      ]);
    });

    test("a function destructured from a written wrapper is unresolved", () => {
      const r = scanBundle(
        `${runtime} const { startWorkflow: s } = w; w.startWorkflow = vendor; s("approval");`,
      );
      expect(r.starts).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toContain("startWorkflow");
    });

    test("an update of a method makes the call unresolved", () => {
      const r = scanBundle(`${runtime} w.startWorkflow++; ${call};`);
      expect(r.starts).toEqual([]);
    });

    test("a write to a method of the platform service alias makes its calls unresolved", () => {
      const r = scanBundle(
        `const w = globalThis.tailor.workflow; w.startWorkflow = vendor; w.startWorkflow("approval");`,
      );
      expect(r.starts).toEqual([]);
      expect(r.unresolved.map((h) => h.call)).toContain("startWorkflow");
    });

    test.each([
      ["a write to a different method", `w.wait = other;`],
      ["a write to a property of another object", `other.startWorkflow = vendor;`],
      ["a write to a shadowing binding", `function f(w) { w.startWorkflow = vendor; }`],
      ["a write to a nested property", `w.startWorkflow.label = "x";`],
    ])("the call is still a start: %s", (_, write) => {
      const r = scanBundle(`${runtime} ${write} ${call};`);
      expect(r.starts.map((h) => h.name)).toEqual(["approval"]);
    });
  });
});
