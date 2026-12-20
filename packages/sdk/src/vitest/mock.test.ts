import { Decimal } from "decimal.js";
import { aroundEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { createWorkflowJob } from "../configure/services/workflow/job";
import { createWorkflow } from "../configure/services/workflow/workflow";
import { withDecimal } from "../kysely/decimal-client";
import {
  mockTailordb,
  mockWorkflow,
  mockSecretmanager,
  mockAuthconnection,
  mockIdp,
  mockFile,
  mockIconv,
  injectMocks,
  cleanupMocks,
  RUNTIME_FLAG_KEY,
} from "./mock";
import { runWorkflowLocally } from "./workflow-local";
import type { TailorRuntime } from "../runtime";

type SecretManager = TailorRuntime["secretmanager"];
type Iconv = TailorRuntime["iconv"];

describe("mock", () => {
  aroundEach(async (runTest) => {
    using _mocks = injectMocks(globalThis);
    await runTest();
  });

  describe("mockTailordb", () => {
    test("records executed queries", async () => {
      using db = mockTailordb();
      const client = new globalThis.tailordb.Client({
        namespace: "test",
      });
      await client.connect();
      await client.queryObject("SELECT * FROM users WHERE id = $1", ["1"]);
      await client.queryObject("SELECT 1");
      await client.end();

      expect(db.executedQueries).toEqual([
        { query: "SELECT * FROM users WHERE id = $1", params: ["1"] },
        { query: "SELECT 1", params: [] },
      ]);
      expect(db.createdClients).toMatchObject([{ namespace: "test", ended: true }]);
    });

    test("rejects a query TailorDB does not accept, keeping the staged rows for the next query", async () => {
      using db = mockTailordb();
      db.enqueueResult({ id: "1" });
      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      const distinct = 'select distinct "id" from "User"';
      const message =
        "mockTailordb: TailorDB does not accept `SELECT DISTINCT`, so this query fails at runtime.";

      await expect(client.queryObject(distinct)).rejects.toThrow(message);
      await expect(
        db.Client.mock.instances[0]!.createTransaction("t").queryObject(distinct),
      ).rejects.toThrow(message);
      expect(db.executedQueries).toEqual([]);
      const result = await client.queryObject('select "id" from "User"');
      expect(result.rows).toEqual([{ id: "1" }]);
      expect(db.queryObject).toHaveBeenCalledWith('select "id" from "User"');
    });

    test("passes a query whose constructs and functions are allowed", async () => {
      using db = mockTailordb({ allow: ["distinct"], allowFunctions: ["lower"] });
      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      const query = 'select distinct lower("name") as "n" from "User"';

      await client.queryObject(query);

      expect(db.queryObject).toHaveBeenCalledWith(query);
    });

    test("results carry an empty column list so a decimal client can read them", async () => {
      using db = mockTailordb();
      db.onQuery(/FROM items/).returnsRows([{ price: "1.5" }]);
      const client = withDecimal(
        new globalThis.tailordb.Client({ namespace: "tailordb" }),
        Decimal,
      );

      const result = await client.queryObject("SELECT price FROM items");

      expect(result.rows).toEqual([{ price: "1.5" }]);
    });

    test("setQueryResolver provides content-based responses", async () => {
      using db = mockTailordb();
      db.setQueryResolver((query) => {
        if (query.includes("SELECT")) return [{ id: "1", name: "test" }];
        return [];
      });

      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      const result = await client.queryObject("SELECT * FROM users");

      expect(result.rows).toEqual([{ id: "1", name: "test" }]);
    });

    test("setQueryResolver treats an undefined response as empty rows", async () => {
      using db = mockTailordb();
      db.setQueryResolver((query) => {
        if (query.includes("SELECT")) return [{ id: "1" }];
        return undefined;
      });

      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      const result = await client.queryObject("BEGIN");

      expect(result.rows).toEqual([]);
    });

    test("setQueryResolver replaces a direct queryObject implementation", async () => {
      using db = mockTailordb();
      db.queryObject.mockImplementation(async () => ({
        command: "",
        rowCount: 1,
        rows: [{ source: "direct" }],
      }));
      db.setQueryResolver(() => [{ source: "resolver" }]);

      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      const result = await client.queryObject("SELECT source");

      expect(result.rows).toEqual([{ source: "resolver" }]);
    });

    test("enqueueResult provides order-based responses", async () => {
      using db = mockTailordb();
      db.enqueueResult(); // BEGIN (empty)
      db.enqueueResult({ age: 30 }); // SELECT (one row)
      db.enqueueResult(); // COMMIT (empty)

      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      const r1 = await client.queryObject("BEGIN");
      const r2 = await client.queryObject("SELECT age FROM users");
      const r3 = await client.queryObject("COMMIT");

      expect(r1.rows).toEqual([]);
      expect(r2.rows).toEqual([{ age: 30 }]);
      expect(r3.rows).toEqual([]);
    });

    test("enqueueResult takes priority over queryResolver", async () => {
      using db = mockTailordb();
      db.setQueryResolver(() => [{ fallback: true }]);
      db.enqueueResult({ queued: true });

      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });

      const r1 = await client.queryObject("query1");
      expect(r1.rows).toEqual([{ queued: true }]);

      const r2 = await client.queryObject("query2");
      expect(r2.rows).toEqual([{ fallback: true }]);
    });

    test("reset clears all state", async () => {
      using db = mockTailordb();
      db.enqueueResult({ data: true });
      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      await client.queryObject("test");

      db.reset();

      expect(db.executedQueries).toHaveLength(0);
      expect(db.createdClients).toHaveLength(0);
    });

    test("createTransaction works", async () => {
      using db = mockTailordb();
      db.enqueueResult(); // transaction query (empty result)

      const client = new globalThis.tailordb.Client({ namespace: "tailordb" });
      await client.connect();
      const tx = db.Client.mock.instances[0]!.createTransaction("tx1");
      await tx.begin();
      const result = await tx.queryObject("SELECT 1");
      await tx.commit();

      expect(result.rows).toEqual([]);
      expect(db.executedQueries).toHaveLength(1);
    });
  });

  describe("mockWorkflow", () => {
    aroundEach(async (runTest) => {
      await runTest();
      vi.unstubAllEnvs();
    });

    test("records started jobs even when no handler is configured", () => {
      using wf = mockWorkflow();
      const start = globalThis.tailor.workflow.execJobFunction;
      expect(() => start("my-job", { key: "value" })).toThrow(/No workflow job mock/);

      expect(wf.startedJobs).toEqual([{ jobName: "my-job", args: { key: "value" } }]);
    });

    test("setJobHandler provides content-based responses", () => {
      using wf = mockWorkflow();
      wf.setJobHandler((jobName) => {
        if (jobName === "validate") return { valid: true };
        return null;
      });

      const start = globalThis.tailor.workflow.execJobFunction;
      const result = start("validate", {});

      expect(result).toEqual({ valid: true });
    });

    test("enqueueResults provides order-based responses", () => {
      using wf = mockWorkflow();
      wf.enqueueResults({ step: 1 }, { step: 2 });

      const start = globalThis.tailor.workflow.execJobFunction;
      expect(start("job1", {})).toEqual({ step: 1 });
      expect(start("job2", {})).toEqual({ step: 2 });
    });

    test("enqueueResult takes priority over jobHandler", () => {
      using wf = mockWorkflow();
      wf.setJobHandler(() => ({ fallback: true }));
      wf.enqueueResult({ queued: true });

      const start = globalThis.tailor.workflow.execJobFunction;
      expect(start("job1", {})).toEqual({ queued: true });
      expect(start("job2", {})).toEqual({ fallback: true });
    });

    test("reset clears all state", () => {
      using wf = mockWorkflow();
      const start = globalThis.tailor.workflow.execJobFunction;
      expect(() => start("job", {})).toThrow(/No workflow job mock/);

      wf.reset();

      expect(wf.startedJobs).toHaveLength(0);
    });

    test("setEnv exposes env to job bodies via runWorkflowLocally()", async () => {
      using wf = mockWorkflow();
      const captureEnv = createWorkflowJob({
        name: "capture-env",
        body: (_input: undefined, ctx) => ctx.env,
      });
      const workflow = createWorkflow({ name: "capture-env-workflow", mainJob: captureEnv });

      wf.setEnv({ STAGE: "test", REGION: "asia" });
      const env = await runWorkflowLocally(workflow);

      expect(env).toEqual({ STAGE: "test", REGION: "asia" });
    });

    test("runWorkflowLocally env option overrides and restores the mock env", async () => {
      using wf = mockWorkflow();
      const captureEnv = createWorkflowJob({
        name: "capture-env-option",
        body: (_input: undefined, ctx) => ctx.env,
      });
      const workflow = createWorkflow({ name: "capture-env-option-workflow", mainJob: captureEnv });

      wf.setEnv({ STAGE: "from-mock" });

      expect(
        await runWorkflowLocally(workflow, undefined, { env: { STAGE: "from-option" } }),
      ).toEqual({ STAGE: "from-option" });
      expect(await runWorkflowLocally(workflow)).toEqual({ STAGE: "from-mock" });
    });

    test("nested mockWorkflow scopes restore the outer env", async () => {
      using outer = mockWorkflow();
      const captureEnv = createWorkflowJob({
        name: "capture-nested-env",
        body: (_input: undefined, ctx) => ctx.env,
      });
      const workflow = createWorkflow({ name: "capture-nested-env-workflow", mainJob: captureEnv });
      outer.setEnv({ STAGE: "outer" });

      {
        using inner = mockWorkflow();
        inner.setEnv({ STAGE: "inner" });
        expect(await runWorkflowLocally(workflow)).toEqual({ STAGE: "inner" });
      }

      expect(await runWorkflowLocally(workflow)).toEqual({ STAGE: "outer" });
    });

    test("reset clears env back to {}", async () => {
      using wf = mockWorkflow();
      const captureEnv = createWorkflowJob({
        name: "capture-env-reset",
        body: (_input: undefined, ctx) => ctx.env,
      });
      const workflow = createWorkflow({ name: "capture-env-reset-workflow", mainJob: captureEnv });

      wf.setEnv({ STAGE: "test" });
      wf.reset();

      expect(await runWorkflowLocally(workflow)).toEqual({});
    });

    test("ignores the legacy TAILOR_TEST_WORKFLOW_ENV env-var", async () => {
      const captureEnv = createWorkflowJob({
        name: "capture-env-ignore-legacy-env",
        body: (_input: undefined, ctx) => ctx.env,
      });
      const workflow = createWorkflow({
        name: "capture-env-ignore-legacy-env-workflow",
        mainJob: captureEnv,
      });

      vi.stubEnv("TAILOR_TEST_WORKFLOW_ENV", JSON.stringify({ STAGE: "from-env-var" }));

      expect(await runWorkflowLocally(workflow)).toEqual({});
    });
  });

  describe("default workflow runtime (no mockWorkflow needed)", () => {
    test("a job's .start() requires a configured workflow mock", () => {
      const double = createWorkflowJob({
        name: "default-runtime-double",
        body: (input: { n: number }) => ({ doubled: input.n * 2 }),
      });

      expect(() => double.start({ n: 21 })).toThrow(/No workflow job mock/);
    });

    test("workflow.start() returns an execution id without running the main job", async () => {
      let bodyRan = false;
      const main = createWorkflowJob({
        name: "default-runtime-main-start",
        body: () => {
          bodyRan = true;
          return { ok: true };
        },
      });
      const workflow = createWorkflow({ name: "default-runtime-start-wf", mainJob: main });

      await expect(workflow.start(undefined)).resolves.toBe("00000000-0000-4000-8000-000000000000");
      expect(bodyRan).toBe(false);
    });

    test("workflow.start() validates args in the default runtime", async () => {
      const main = createWorkflowJob({
        name: "default-runtime-start-args",
        body: (input: { when: string }) => ({ when: input.when }),
      });
      const workflow = createWorkflow({ name: "default-runtime-start-args-wf", mainJob: main });

      await expect(workflow.start({ when: new Date() } as never)).rejects.toThrow(/Date instance/);
    });

    test("runWorkflowLocally() runs the whole chain", async () => {
      const inner = createWorkflowJob({
        name: "default-runtime-inner",
        body: async (input: { n: number }) => ({ n: input.n + 1 }),
      });
      const main = createWorkflowJob({
        name: "default-runtime-main",
        body: async (input: { n: number }) => {
          const a = inner.start({ n: input.n });
          const b = inner.start({ n: a.n });
          return { total: b.n };
        },
      });
      const workflow = createWorkflow({ name: "default-runtime-wf", mainJob: main });

      expect(await runWorkflowLocally(workflow, { n: 0 })).toEqual({ total: 2 });
    });

    test("runWorkflowLocally() clones cached start results on replay", async () => {
      const mutable = createWorkflowJob({
        name: "default-runtime-mutable",
        body: () => ({ items: [] as string[] }),
      });
      const step = createWorkflowJob({
        name: "default-runtime-step",
        body: () => ({ ok: true }),
      });
      const main = createWorkflowJob({
        name: "default-runtime-mutation-main",
        body: () => {
          const result = mutable.start();
          result.items.push("x");
          step.start();
          return result;
        },
      });
      const workflow = createWorkflow({
        name: "default-runtime-mutation-wf",
        mainJob: main,
      });

      expect(await runWorkflowLocally(workflow)).toEqual({ items: ["x"] });
    });

    test("runWorkflowLocally() hides replay signals from user catch blocks", async () => {
      const inner = createWorkflowJob({
        name: "default-runtime-caught-inner",
        body: async () => ({ ok: true }),
      });
      const main = createWorkflowJob({
        name: "default-runtime-caught-main",
        body: () => {
          try {
            return inner.start();
          } catch {
            return { ok: false };
          }
        },
      });
      const workflow = createWorkflow({
        name: "default-runtime-caught-wf",
        mainJob: main,
      });

      expect(await runWorkflowLocally(workflow)).toEqual({ ok: true });
    });

    test("runWorkflowLocally() replays failed start errors into user catch blocks once", async () => {
      let attempts = 0;
      const inner = createWorkflowJob({
        name: "default-runtime-failing-inner",
        body: async () => {
          attempts += 1;
          throw new Error("inner failed");
        },
      });
      const main = createWorkflowJob({
        name: "default-runtime-failing-main",
        body: () => {
          try {
            inner.start();
            return { handled: false, message: "" };
          } catch (cause) {
            return { handled: true, message: (cause as Error).message };
          }
        },
      });
      const workflow = createWorkflow({
        name: "default-runtime-failing-wf",
        mainJob: main,
      });

      expect(await runWorkflowLocally(workflow)).toEqual({
        handled: true,
        message: "inner failed",
      });
      expect(attempts).toBe(1);
    });

    test("runWorkflowLocally() validates nested workflow start args", async () => {
      const innerMain = createWorkflowJob({
        name: "default-runtime-nested-workflow-inner",
        body: (_input: { when: string }) => ({ ok: true }),
      });
      const innerWorkflow = createWorkflow({
        name: "default-runtime-nested-workflow",
        mainJob: innerMain,
      });
      const main = createWorkflowJob({
        name: "default-runtime-nested-workflow-main",
        body: async () => {
          await innerWorkflow.start({ when: new Date() } as never);
          return { ok: true };
        },
      });
      const workflow = createWorkflow({
        name: "default-runtime-nested-workflow-wf",
        mainJob: main,
      });

      await expect(runWorkflowLocally(workflow)).rejects.toThrow(/Date instance/);
    });

    test("runWorkflowLocally() rejects a non-serializable start result", async () => {
      const bad = createWorkflowJob({
        name: "default-runtime-bad",
        body: () => ({ when: new Date() }) as never,
      });
      const workflow = createWorkflow({ name: "default-runtime-bad-wf", mainJob: bad });

      await expect(runWorkflowLocally(workflow)).rejects.toThrow(/Date instance/);
    });

    const io = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    test("runWorkflowLocally() runs each start of Promise.all branches that await first once", async () => {
      const executed: string[] = [];
      let passes = 0;
      const item = createWorkflowJob({
        name: "default-runtime-fanout-item",
        body: (input: { id: string }) => {
          executed.push(input.id);
          return { id: input.id };
        },
      });
      const main = createWorkflowJob({
        name: "default-runtime-fanout-main",
        body: async (input: { ids: string[] }) => {
          passes += 1;
          return await Promise.all(
            input.ids.map(async (id) => {
              await io();
              return item.start({ id });
            }),
          );
        },
      });
      const workflow = createWorkflow({ name: "default-runtime-fanout-wf", mainJob: main });

      expect(await runWorkflowLocally(workflow, { ids: ["a", "b"] })).toEqual([
        { id: "a" },
        { id: "b" },
      ]);
      expect(executed).toEqual(["a", "b"]);
      expect(passes).toBe(3);
    });

    test("runWorkflowLocally() keeps a start issued while a started job runs on the calling job", async () => {
      const executed: string[] = [];
      const reserve = createWorkflowJob({
        name: "default-runtime-branch-reserve",
        body: async (input: { orderId: string }) => {
          executed.push("reserve");
          await io();
          await io();
          return { reserved: input.orderId };
        },
      });
      const notify = createWorkflowJob({
        name: "default-runtime-branch-notify",
        body: (input: { orderId: string }) => {
          executed.push("notify");
          return { notified: input.orderId };
        },
      });
      const main = createWorkflowJob({
        name: "default-runtime-branch-main",
        body: async (input: { orderId: string }) => {
          const [stock, mail] = await Promise.all([
            (async () => reserve.start(input))(),
            (async () => {
              await io();
              return notify.start(input);
            })(),
          ]);
          return { stock, mail };
        },
      });
      const workflow = createWorkflow({ name: "default-runtime-branch-wf", mainJob: main });

      expect(await runWorkflowLocally(workflow, { orderId: "o-1" })).toEqual({
        stock: { reserved: "o-1" },
        mail: { notified: "o-1" },
      });
      expect(executed).toEqual(["reserve", "notify"]);
    });

    test("runWorkflowLocally() runs a failing start of a Promise.all branch once", async () => {
      let attempts = 0;
      const charge = createWorkflowJob({
        name: "default-runtime-fanout-charge",
        body: (input: { id: string }) => {
          if (input.id === "a") {
            attempts += 1;
            throw new Error("card declined");
          }
          return { id: input.id };
        },
      });
      const main = createWorkflowJob({
        name: "default-runtime-fanout-charge-main",
        body: async (input: { ids: string[] }) =>
          await Promise.all(
            input.ids.map(async (id) => {
              await io();
              return charge.start({ id });
            }),
          ),
      });
      const workflow = createWorkflow({ name: "default-runtime-fanout-charge-wf", mainJob: main });

      await expect(runWorkflowLocally(workflow, { ids: ["a", "b"] })).rejects.toThrow(
        "card declined",
      );
      expect(attempts).toBe(1);
    });

    test("runWorkflowLocally() rejects a start issued through a queue shared across passes", async () => {
      const waiting: Array<() => void> = [];
      let busy = false;
      const oneAtATime = <T>(task: () => Promise<T>) =>
        new Promise<T>((resolve, reject) => {
          const run = () => {
            busy = true;
            void task()
              .then(resolve, reject)
              .finally(() => {
                busy = false;
                waiting.shift()?.();
              });
          };
          if (busy) waiting.push(run);
          else run();
        });
      let executed = 0;
      const item = createWorkflowJob({
        name: "default-runtime-shared-queue-item",
        body: (input: { id: string }) => {
          executed += 1;
          return { id: input.id };
        },
      });
      const main = createWorkflowJob({
        name: "default-runtime-shared-queue-main",
        body: async (input: { ids: string[] }) =>
          await Promise.all(
            input.ids.map((id) =>
              oneAtATime(async () => {
                await io();
                return item.start({ id });
              }),
            ),
          ),
      });
      const workflow = createWorkflow({ name: "default-runtime-shared-queue-wf", mainJob: main });

      await expect(runWorkflowLocally(workflow, { ids: ["a", "b", "c"] })).rejects.toThrow(
        'Workflow job "default-runtime-shared-queue-item" was started while replaying "default-runtime-shared-queue-main" from a callback that an earlier pass of the job body scheduled.',
      );
      expect(executed).toBe(1);
    });

    test("runWorkflowLocally() does not run a start that a branch of an earlier run issues late", async () => {
      const executed: string[] = [];
      const charge = createWorkflowJob({
        name: "default-runtime-late-charge",
        body: () => {
          executed.push("charge");
          throw new Error("card declined");
        },
      });
      const notify = createWorkflowJob({
        name: "default-runtime-late-notify",
        body: () => {
          executed.push("notify");
          return { sent: true };
        },
      });
      let notified: Promise<{ sent: boolean }> | undefined;
      const checkout = createWorkflowJob({
        name: "default-runtime-late-checkout",
        body: async () => {
          notified = (async () => {
            await io();
            return notify.start();
          })();
          const [paid, mail] = await Promise.all([(async () => charge.start())(), notified]);
          return { paid, mail };
        },
      });
      const checkoutWorkflow = createWorkflow({
        name: "default-runtime-late-checkout-wf",
        mainJob: checkout,
      });
      const stepA = createWorkflowJob({
        name: "default-runtime-late-step-a",
        body: () => {
          executed.push("a");
          return { a: 1 };
        },
      });
      const stepB = createWorkflowJob({
        name: "default-runtime-late-step-b",
        body: () => {
          executed.push("b");
          return { b: 2 };
        },
      });
      const report = createWorkflowJob({
        name: "default-runtime-late-report",
        body: async () => {
          const a = stepA.start();
          await io();
          await io();
          const b = stepB.start();
          return { ...a, ...b };
        },
      });
      const reportWorkflow = createWorkflow({
        name: "default-runtime-late-report-wf",
        mainJob: report,
      });

      await expect(runWorkflowLocally(checkoutWorkflow)).rejects.toThrow("card declined");

      expect(await runWorkflowLocally(reportWorkflow)).toEqual({ a: 1, b: 2 });
      expect(executed).toEqual(["charge", "a", "b"]);
      await expect(notified).rejects.toThrow(
        'Cannot start workflow job "default-runtime-late-notify" after the "default-runtime-late-checkout" job body calling it has finished.',
      );
    });
  });

  describe("error classes", () => {
    test("TailorErrors serializes correctly", () => {
      const err = new TailorErrors([{ message: "invalid", path: ["field"] }]);

      expect(err.name).toBe("TailorErrors");
      expect(err.errors).toEqual([{ message: "invalid", path: ["field"] }]);
      expect(err.message).toMatch(/^TailorErrors: /);
      const parsed = JSON.parse(err.message.replace(/^TailorErrors: /, ""));
      expect(parsed.errors).toEqual([{ message: "invalid", path: ["field"] }]);
    });

    test("TailorDBFileError works", () => {
      const err = new TailorDBFileError("not found", "OPERATION_FAILED");

      expect(err.name).toBe("TailorDBFileError");
      expect(err.code).toBe("OPERATION_FAILED");
    });
  });

  describe("platform APIs are installed on acquire", () => {
    test("tailor.secretmanager", () => {
      using _sm = mockSecretmanager();
      expect(globalThis.tailor.secretmanager.getSecret).toBeTypeOf("function");
      expect(globalThis.tailor.secretmanager.getSecrets).toBeTypeOf("function");
    });

    test("tailor.authconnection", () => {
      using _ac = mockAuthconnection();
      expect(globalThis.tailor.authconnection.getConnectionToken).toBeTypeOf("function");
    });

    test("tailor.idp.Client", () => {
      using _idp = mockIdp();
      expect(globalThis.tailor.idp.Client).toBeTypeOf("function");
    });

    test("tailor.context is part of the always-present base surface", () => {
      expect(globalThis.tailor.context.getInvoker).toBeTypeOf("function");
    });

    test("tailor.iconv", () => {
      using _iconv = mockIconv();
      expect(globalThis.tailor.iconv.convert).toBeTypeOf("function");
      expect(globalThis.tailor.iconv.encodings).toBeTypeOf("function");
      expect(globalThis.tailor.iconv.Iconv).toBeTypeOf("function");
    });

    test("tailordb.file", () => {
      using _file = mockFile();
      expect(globalThis.tailordb.file.upload).toBeTypeOf("function");
      expect(globalThis.tailordb.file.download).toBeTypeOf("function");
      expect(globalThis.tailordb.file.delete).toBeTypeOf("function");
    });
  });

  describe("mockSecretmanager", () => {
    test("records getSecret calls", async () => {
      using sm = mockSecretmanager({ secrets: { vault: {} } });
      await globalThis.tailor.secretmanager.getSecret("vault", "key");
      expect(sm.calls).toEqual([{ method: "getSecret", vault: "vault", name: "key" }]);
    });

    test("records getSecrets calls", async () => {
      using sm = mockSecretmanager({ secrets: { vault: {} } });
      await globalThis.tailor.secretmanager.getSecrets("vault", ["a", "b"]);
      expect(sm.calls).toEqual([{ method: "getSecrets", vault: "vault", names: ["a", "b"] }]);
    });

    test("setSecrets provides nested map responses", async () => {
      using sm = mockSecretmanager();
      sm.setSecrets({
        "my-vault": { API_KEY: "sk-123", DB_PASS: "secret" },
      });

      const result = await globalThis.tailor.secretmanager.getSecret("my-vault", "API_KEY");
      expect(result).toBe("sk-123");

      const missing = await globalThis.tailor.secretmanager.getSecret("my-vault", "UNKNOWN");
      expect(missing).toBeUndefined();
    });

    test("getSecrets returns partial record from store", async () => {
      using sm = mockSecretmanager();
      sm.setSecrets({ v: { a: "1", b: "2" } });

      const result = await globalThis.tailor.secretmanager.getSecrets("v", ["a", "c"]);
      expect(result).toEqual({ a: "1" });
    });

    test("a name Object.prototype has is not a secret of the vault", async () => {
      using _sm = mockSecretmanager({ secrets: { v: { a: "1" } } });

      expect(await globalThis.tailor.secretmanager.getSecret("v", "toString")).toBeUndefined();
      expect(
        await globalThis.tailor.secretmanager.getSecrets("v", ["a", "constructor", "valueOf"]),
      ).toEqual({ a: "1" });
    });

    test("getSecrets returns a secret named __proto__", async () => {
      using sm = mockSecretmanager({ secrets: { v: {} } });
      sm.setSecret("v", "__proto__", "x");

      const result = await globalThis.tailor.secretmanager.getSecrets("v", ["__proto__"]);

      expect(Object.entries(result)).toEqual([["__proto__", "x"]]);
    });

    test.each([
      { call: "getSecret", read: (sm: SecretManager) => sm.getSecret("missing", "k") },
      { call: "getSecrets", read: (sm: SecretManager) => sm.getSecrets("missing", ["k"]) },
      {
        call: "getSecrets with no names",
        read: (sm: SecretManager) => sm.getSecrets("missing", []),
      },
    ])("$call rejects for a vault the store does not have", async ({ read }) => {
      using _sm = mockSecretmanager({ secrets: { other: { k: "v" } } });

      await expect(read(globalThis.tailor.secretmanager)).rejects.toThrow(
        '"vault not found: missing"',
      );
    });

    test("reset clears store and calls", async () => {
      using sm = mockSecretmanager();
      sm.setSecrets({ v: { k: "val" } });
      await globalThis.tailor.secretmanager.getSecret("v", "k");
      sm.reset();

      expect(sm.calls).toHaveLength(0);
      await expect(globalThis.tailor.secretmanager.getSecret("v", "k")).rejects.toThrow(
        '"vault not found: v"',
      );
    });

    test("disposal restores the seeded store instead of wiping it", async () => {
      // Seed secrets once outside the test (as setup.ts does from
      // tailor.config.ts), installed and left in place (no `using`, not disposed).
      const seed = mockSecretmanager();
      seed.setSecrets({ seeded: { GLOBAL: "from-config" } });

      {
        using sm = mockSecretmanager();
        // The seeded store is inherited (cloned) on acquisition.
        expect(await globalThis.tailor.secretmanager.getSecret("seeded", "GLOBAL")).toBe(
          "from-config",
        );

        sm.setSecrets({ override: { LOCAL: "per-test" } });
        await globalThis.tailor.secretmanager.getSecret("override", "LOCAL");
        expect(sm.calls).toHaveLength(2);
      } // dispose restores the seeded install

      // The per-test override is gone, but the globally seeded secret survives.
      await expect(globalThis.tailor.secretmanager.getSecret("override", "LOCAL")).rejects.toThrow(
        '"vault not found: override"',
      );
      expect(await globalThis.tailor.secretmanager.getSecret("seeded", "GLOBAL")).toBe(
        "from-config",
      );
    });
  });

  describe("mockAuthconnection", () => {
    test("records calls", async () => {
      using ac = mockAuthconnection();
      await globalThis.tailor.authconnection.getConnectionToken("google");
      expect(ac.calls).toEqual([{ connectionName: "google" }]);
    });

    test("setTokens provides map-based responses", async () => {
      using ac = mockAuthconnection();
      ac.setTokens({
        google: { access_token: "ya29.xxx" },
      });

      const result = await globalThis.tailor.authconnection.getConnectionToken("google");
      expect(result).toEqual({ access_token: "ya29.xxx" });
    });

    test("returns default token for unknown connection", async () => {
      using _ac = mockAuthconnection();
      const result = await globalThis.tailor.authconnection.getConnectionToken("unknown");
      expect(result).toEqual({ access_token: "mock-token" });
    });

    test("returns default token for a connection named like an Object.prototype member", async () => {
      using _ac = mockAuthconnection();
      const result = await globalThis.tailor.authconnection.getConnectionToken("toString");
      expect(result).toEqual({ access_token: "mock-token" });
    });

    test("reset clears tokens and calls", async () => {
      using ac = mockAuthconnection();
      ac.setTokens({ g: { access_token: "tok" } });
      await globalThis.tailor.authconnection.getConnectionToken("g");
      ac.reset();

      expect(ac.calls).toHaveLength(0);
      const result = await globalThis.tailor.authconnection.getConnectionToken("g");
      expect(result).toEqual({ access_token: "mock-token" });
    });
  });

  describe("mockIdp", () => {
    test("records calls with method, args, namespace", async () => {
      using idp = mockIdp();
      const calls = idp.calls;
      const client = new globalThis.tailor.idp.Client({ namespace: "ns" });
      await client.user("u-1");
      expect(calls).toEqual([{ method: "user", args: ["u-1"], namespace: "ns" }]);

      idp.clear();
      expect(calls).toEqual([]);

      await client.user("u-2");
      expect(calls).toEqual([{ method: "user", args: ["u-2"], namespace: "ns" }]);
    });

    test("enqueueResults provides ordered responses", async () => {
      using idp = mockIdp();
      idp.enqueueResults({ id: "u-1", name: "alice", disabled: false }, true);

      const client = new globalThis.tailor.idp.Client({ namespace: "ns" });
      const user = await client.user("u-1");
      expect(user).toEqual({ id: "u-1", name: "alice", disabled: false });

      const deleted = await client.deleteUser("u-1");
      expect(deleted).toBe(true);
    });

    test("setResolver provides content-based responses", async () => {
      using idp = mockIdp();
      const resolverArgs: unknown[][] = [];
      idp.setResolver((method, args) => {
        resolverArgs.push(args);
        if (method === "users")
          return {
            users: [{ id: "u-1", name: "bob", disabled: false }],
            nextPageToken: null,
            totalCount: 1,
          };
        return null;
      });

      const client = new globalThis.tailor.idp.Client({ namespace: "ns" });
      const result = await client.users();
      expect(result.users).toHaveLength(1);
      expect(resolverArgs).toEqual([[undefined]]);
    });

    test("reset clears state", async () => {
      using idp = mockIdp();
      const calls = idp.calls;
      const client = new globalThis.tailor.idp.Client({ namespace: "ns" });
      await client.user("u-1");
      idp.reset();
      expect(calls).toHaveLength(0);
    });

    test("default fallback is cloned so test mutations cannot leak across tests", async () => {
      using _idp = mockIdp();
      // resolveIdpCall returns IDP_DEFAULTS[method] when no enqueue/resolver
      // is configured. Without cloning, mutating the returned `users` array
      // would persist across tests in the same worker.
      const client = new globalThis.tailor.idp.Client({ namespace: "ns" });
      const first = (await client.users()) as { users: unknown[] };
      first.users.push({ id: "leaked", name: "leak", disabled: false });
      const second = (await client.users()) as { users: unknown[] };
      expect(second.users).toEqual([]);
    });
  });

  describe("mockFile", () => {
    test("records calls", async () => {
      using file = mockFile();
      const calls = file.calls;
      await globalThis.tailordb.file.upload("ns", "Doc", "file", "r-1", "data");
      expect(calls).toEqual([
        {
          method: "upload",
          namespace: "ns",
          tableName: "Doc",
          fieldName: "file",
          recordId: "r-1",
        },
      ]);

      file.clear();
      expect(calls).toEqual([]);

      await globalThis.tailordb.file.delete("ns", "Doc", "file", "r-2");
      expect(calls).toEqual([
        {
          method: "delete",
          namespace: "ns",
          tableName: "Doc",
          fieldName: "file",
          recordId: "r-2",
        },
      ]);
    });

    test("enqueueResult provides ordered responses", async () => {
      using file = mockFile();
      file.enqueueResult({ metadata: { fileSize: 100, sha256sum: "abc" } });
      const result = await globalThis.tailordb.file.upload("ns", "T", "f", "r", "data");
      expect(result.metadata.fileSize).toBe(100);
    });

    test("setResolver provides content-based responses", async () => {
      using file = mockFile();
      file.setResolver((method) => {
        if (method === "getMetadata")
          return { contentType: "image/png", fileSize: 500, sha256sum: "def", urlPath: "/files/x" };
        return null;
      });
      const result = await globalThis.tailordb.file.getMetadata("ns", "T", "f", "r");
      expect(result.contentType).toBe("image/png");
    });

    test("reset clears state", async () => {
      using file = mockFile();
      const calls = file.calls;
      await globalThis.tailordb.file.delete("ns", "T", "f", "r");
      file.reset();
      expect(calls).toHaveLength(0);
    });

    test("does not install the removed openDownloadStream file mock", () => {
      using _file = mockFile();
      expect("openDownloadStream" in globalThis.tailordb.file).toBe(false);
    });

    test("default fallback is cloned so test mutations cannot leak across tests", async () => {
      using _file = mockFile();
      // resolveFileCall returns FILE_DEFAULTS[method] when no enqueue/resolver
      // is configured. Without cloning, mutating the returned `data` payload
      // would persist across tests in the same worker.
      const first = (await globalThis.tailordb.file.download("ns", "T", "f", "r")) as {
        data: Uint8Array;
        metadata: { fileSize: number };
      };
      first.metadata.fileSize = 9999;
      const second = (await globalThis.tailordb.file.download("ns", "T", "f", "r")) as {
        data: Uint8Array;
        metadata: { fileSize: number };
      };
      expect(second.metadata.fileSize).toBe(0);
    });
  });

  describe("mockIconv", () => {
    test("records calls", () => {
      using iconv = mockIconv();
      const calls = iconv.calls;
      globalThis.tailor.iconv.convert("hello", "UTF-8", "Shift_JIS");
      expect(calls).toEqual([{ method: "convert", args: ["hello", "UTF-8", "Shift_JIS"] }]);

      iconv.clear();
      expect(calls).toEqual([]);

      globalThis.tailor.iconv.decode(new Uint8Array(), "UTF-8");
      expect(calls).toEqual([{ method: "decode", args: [new Uint8Array(), "UTF-8"] }]);
    });

    test("setResolver overrides responses", () => {
      using iconv = mockIconv();
      iconv.setResolver((method) => {
        if (method === "decode") return "decoded-text";
        return null;
      });
      const result = globalThis.tailor.iconv.decode(new Uint8Array([0x41]), "ASCII");
      expect(result).toBe("decoded-text");
    });

    test("reset clears calls and resolver", () => {
      using iconv = mockIconv();
      const calls = iconv.calls;
      globalThis.tailor.iconv.encodings();
      iconv.reset();
      expect(calls).toHaveLength(0);
    });

    test.each([
      {
        method: "convert",
        toUtf8: (iconv: Iconv) => iconv.convert("hi", "Shift_JIS", "UTF-8"),
        toBinary: (iconv: Iconv) => iconv.convert("hi", "UTF-8", "Shift_JIS"),
      },
      {
        method: "encode",
        toUtf8: (iconv: Iconv) => iconv.encode("hi", "UTF-8"),
        toBinary: (iconv: Iconv) => iconv.encode("hi", "Shift_JIS"),
      },
    ])(
      "default $method returns string for UTF-8 target, Uint8Array otherwise",
      ({ toUtf8, toBinary }) => {
        using _iconv = mockIconv();
        const utf8Result = toUtf8(globalThis.tailor.iconv);
        expect(utf8Result).toBe("");
        const binResult = toBinary(globalThis.tailor.iconv);
        expect(binResult).toBeInstanceOf(Uint8Array);
        expect(binResult).toHaveLength(0);
      },
    );

    test("resolver returning undefined falls back to default", () => {
      using iconv = mockIconv();
      // Resolvers using early-return style (`if (...) return;`) implicitly
      // return undefined for unhandled methods. That should fall through to
      // the type-consistent default rather than leaking undefined.
      iconv.setResolver(() => undefined);
      const result = globalThis.tailor.iconv.convert("hi", "UTF-8", "Shift_JIS");
      expect(result).toBeInstanceOf(Uint8Array);
      expect(result).toHaveLength(0);
    });
  });

  describe("mockWorkflow extended", () => {
    test("records startWorkflow calls", async () => {
      using wf = mockWorkflow();
      await globalThis.tailor.workflow.startWorkflow("wf-1", { key: "val" });
      expect(wf.startWorkflow.mock.calls).toEqual([["wf-1", { key: "val" }]]);
    });

    test("preserves a forwarded third options arg even when undefined", async () => {
      using wf = mockWorkflow();
      await globalThis.tailor.workflow.startWorkflow("wf-1", { key: "val" }, undefined);
      expect(wf.startWorkflow.mock.calls).toEqual([["wf-1", { key: "val" }, undefined]]);
    });

    test("createWorkflow().start(args) without options records a 2-arg call", async () => {
      using wf = mockWorkflow();
      const arityJob = createWorkflowJob({
        name: "arity-workflow-main",
        body: (_input: undefined) => ({ ok: true }),
      });
      const arityWorkflow = createWorkflow({ name: "arity-workflow", mainJob: arityJob });

      await arityWorkflow.start(undefined);

      expect(wf.startWorkflow.mock.calls).toEqual([["arity-workflow", undefined]]);
    });

    test("createWorkflow().start(args, undefined) records a 3-arg call", async () => {
      using wf = mockWorkflow();
      const arityJob = createWorkflowJob({
        name: "arity-workflow-main-3arg",
        body: (_input: undefined) => ({ ok: true }),
      });
      const arityWorkflow = createWorkflow({ name: "arity-workflow-3arg", mainJob: arityJob });

      await arityWorkflow.start(undefined, undefined);

      expect(wf.startWorkflow.mock.calls).toEqual([["arity-workflow-3arg", undefined, undefined]]);
    });

    test("createWorkflow().start() passes an invoker naming its Auth service as authInvoker", async () => {
      using wf = mockWorkflow();
      const job = createWorkflowJob({
        name: "invoker-workflow-main",
        body: (_input: undefined) => ({ ok: true }),
      });
      const workflow = createWorkflow({ name: "invoker-workflow", mainJob: job });

      await workflow.start(undefined, {
        invoker: { namespace: "other-auth", machineUserName: "kiosk" },
      });

      expect(wf.startWorkflow.mock.calls).toEqual([
        [
          "invoker-workflow",
          undefined,
          { authInvoker: { namespace: "other-auth", machineUserName: "kiosk" } },
        ],
      ]);
    });

    test("setStartHandler with string controls startWorkflow response", async () => {
      using wf = mockWorkflow();
      wf.setStartHandler("exec-123");
      const result = await globalThis.tailor.workflow.startWorkflow("wf");
      expect(result).toBe("exec-123");
    });

    test("setStartHandler with function receives name/args/options", async () => {
      using wf = mockWorkflow();
      const seen: unknown[] = [];
      wf.setStartHandler((name, args, options) => {
        seen.push({ name, args, options });
        return `exec-${name}`;
      });
      const result = await globalThis.tailor.workflow.startWorkflow(
        "wf",
        { key: "val" },
        { authInvoker: { namespace: "ns", machineUserName: "mu" } },
      );
      expect(result).toBe("exec-wf");
      expect(seen).toEqual([
        {
          name: "wf",
          args: { key: "val" },
          options: { authInvoker: { namespace: "ns", machineUserName: "mu" } },
        },
      ]);
    });

    test("resumeWorkflowExecution echoes the executionId by default", async () => {
      using wf = mockWorkflow();
      const result = await globalThis.tailor.workflow.resumeWorkflowExecution("exec-42");
      expect(result).toBe("exec-42");
      expect(wf.resumeWorkflowExecution.mock.calls).toEqual([["exec-42"]]);
    });

    test("setResumeHandler with string controls resumeWorkflowExecution response", async () => {
      using wf = mockWorkflow();
      wf.setResumeHandler("exec-resumed");
      const result = await globalThis.tailor.workflow.resumeWorkflowExecution("exec-original");
      expect(result).toBe("exec-resumed");
    });

    test("setResumeHandler with function receives executionId", async () => {
      using wf = mockWorkflow();
      const seen: unknown[] = [];
      wf.setResumeHandler((executionId) => {
        seen.push(executionId);
        return `resumed:${executionId}`;
      });
      const result = await globalThis.tailor.workflow.resumeWorkflowExecution("exec-1");
      expect(result).toBe("resumed:exec-1");
      expect(seen).toEqual(["exec-1"]);
    });

    test("records wait calls", () => {
      using wf = mockWorkflow();
      globalThis.tailor.workflow.wait("key", { data: 1 });
      expect(wf.wait.mock.calls).toEqual([["key", { data: 1 }]]);
      expect(wf.waitCalls).toEqual([{ key: "key", payload: { data: 1 } }]);
    });

    test("setWaitHandler with value controls wait response", () => {
      using wf = mockWorkflow();
      wf.setWaitHandler({ approved: true });
      const result = globalThis.tailor.workflow.wait("key");
      expect(result).toEqual({ approved: true });
    });

    test("setWaitHandler with function receives key/payload", () => {
      using wf = mockWorkflow();
      // Unannotated params: the overload must supply the contextual types, or
      // this fails typecheck with TS7006 under noImplicitAny.
      wf.setWaitHandler((key, payload) => {
        expectTypeOf(key).toEqualTypeOf<string>();
        expectTypeOf(payload).toEqualTypeOf<unknown>();
        return { key, payload };
      });
      const result = globalThis.tailor.workflow.wait("approval", { reason: "ok" });
      expect(result).toEqual({ key: "approval", payload: { reason: "ok" } });
    });

    test("setResolveHandler invokes the user callback", async () => {
      using wf = mockWorkflow();
      const calls: unknown[] = [];
      wf.setResolveHandler((executionId, key, callback) => {
        calls.push({ executionId, key });
        return callback({ approved: true });
      });
      await globalThis.tailor.workflow.resolve("exec-1", "approval", (payload: unknown) => {
        calls.push({ payload });
      });
      expect(calls).toEqual([
        { executionId: "exec-1", key: "approval" },
        { payload: { approved: true } },
      ]);
      expect(wf.resolveCalls).toEqual([{ executionId: "exec-1", key: "approval" }]);
    });

    test("resolve is recorded but callback is not invoked by default", async () => {
      using wf = mockWorkflow();
      let callbackRan = false;
      await globalThis.tailor.workflow.resolve("exec-1", "approval", () => {
        callbackRan = true;
      });
      expect(callbackRan).toBe(false);
      expect(wf.resolveCalls).toEqual([{ executionId: "exec-1", key: "approval" }]);
    });
  });

  describe("injectMocks / cleanupMocks (base platform globals)", () => {
    test("cleanupMocks removes the base globals", () => {
      cleanupMocks(globalThis);

      expect(globalThis.tailordb).toBeUndefined();
      expect(globalThis.tailor).toBeUndefined();
      expect("TailorErrors" in globalThis).toBe(false);
      expect("TailorDBFileError" in globalThis).toBe(false);
      expect(RUNTIME_FLAG_KEY in globalThis).toBe(false);
    });

    test("injectMocks sets the runtime-active flag and the base surface", () => {
      // aroundEach already called injectMocks, so the flag and base must be set.
      expect(RUNTIME_FLAG_KEY in globalThis).toBe(true);
      expect(globalThis.tailor.context.getInvoker).toBeTypeOf("function");
      expect(TailorErrors).toBeTypeOf("function");
    });

    test("a mock overlays the default workflow runner and dispose restores it", () => {
      const base = globalThis.tailor.workflow;
      expect(base.execJobFunction).toBeTypeOf("function");
      {
        using _wf = mockWorkflow();
        expect(globalThis.tailor.workflow).not.toBe(base);
        expect(globalThis.tailor.workflow.execJobFunction).toBeTypeOf("function");
      }
      expect(globalThis.tailor.workflow).toBe(base);
    });
  });
});
