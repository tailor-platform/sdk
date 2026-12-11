import { assertType, describe, test, expectTypeOf } from "vitest";
import { createWorkflow, createWorkflowJob } from "#/configure/services/workflow/index";
import { type StartWorkflowTypedOptions } from "./start";

// `invoker` is typed as `MachineUserName`, which falls back to `string` until
// `tailor.d.ts` augments `MachineUserNameRegistry`. Narrowing to the registered
// machine user union (and rejection of unknown names) is covered against a real
// generated `tailor.d.ts` in `example/`; here we only assert arg inference and
// that machine user names are accepted as strings.
const calculationJob = createWorkflowJob({
  name: "calculation",
  body: (input: { a: number; b: number }) => ({ sum: input.a + input.b }),
});

const calculationWorkflow = createWorkflow({
  name: "calculation-workflow",
  mainJob: calculationJob,
});

const textJob = createWorkflowJob({
  name: "text",
  body: (input: { message: string }) => ({ message: input.message }),
});

const textWorkflow = createWorkflow({
  name: "text-workflow",
  mainJob: textJob,
});

const noInputJob = createWorkflowJob({
  name: "no-input",
  body: () => ({ ok: true as const }),
});

const noInputWorkflow = createWorkflow({
  name: "no-input-workflow",
  mainJob: noInputJob,
});

type PlainWorkflowA = {
  name: "plain-a";
  mainJob: {
    body: (input: { foo: number }) => { foo: number };
  };
};

type PlainWorkflowB = {
  name: "plain-b";
  mainJob: {
    body: (input: { bar: string }) => { bar: string };
  };
};

const plainWorkflowA: PlainWorkflowA = {
  name: "plain-a",
  mainJob: {
    body: (input) => ({ foo: input.foo }),
  },
};

const plainWorkflowB: PlainWorkflowB = {
  name: "plain-b",
  mainJob: {
    body: (input) => ({ bar: input.bar }),
  },
};

describe("startWorkflow API types", () => {
  test("infers arg type from workflow", () => {
    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow>>({
      workflow: calculationWorkflow,
      invoker: "admin",
      arg: { a: 1, b: 2 },
    });

    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow>>({
      workflow: calculationWorkflow,
      invoker: "admin",
      // @ts-expect-error - arg shape must match workflow input
      arg: { x: 1, y: 2 },
    });

    type CalculationArg = StartWorkflowTypedOptions<typeof calculationWorkflow>["arg"];
    expectTypeOf<CalculationArg>().toEqualTypeOf<{ a: number; b: number }>();
  });

  test("requires arg when workflow input exists", () => {
    // @ts-expect-error - arg is required for workflows with input
    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow>>({
      workflow: calculationWorkflow,
      invoker: "admin",
    });
  });

  test("does not allow arg for workflows without input", () => {
    assertType<StartWorkflowTypedOptions<typeof noInputWorkflow>>({
      workflow: noInputWorkflow,
      invoker: "admin",
    });

    assertType<StartWorkflowTypedOptions<typeof noInputWorkflow>>({
      workflow: noInputWorkflow,
      invoker: "admin",
      // @ts-expect-error - no-input workflow must not receive arg
      arg: { any: "value" },
    });
  });

  test("accepts machine user names as strings", () => {
    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow>>({
      workflow: calculationWorkflow,
      invoker: "worker",
      arg: { a: 1, b: 2 },
    });
  });

  test("keeps default generic usable when StartWorkflowTypedOptions generic is omitted", () => {
    assertType<StartWorkflowTypedOptions>({
      workflow: noInputWorkflow,
      invoker: "admin",
    });

    assertType<StartWorkflowTypedOptions>({
      workflow: calculationWorkflow,
      invoker: "admin",
      arg: { a: 1, b: 2 },
    });
  });

  test("supports union workflow types without collapsing arg type", () => {
    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow | typeof noInputWorkflow>>({
      workflow: calculationWorkflow,
      invoker: "admin",
      arg: { a: 1, b: 2 },
    });

    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow | typeof noInputWorkflow>>({
      workflow: noInputWorkflow,
      invoker: "admin",
    });
  });

  test("supports union workflow input types without collapsing arg type", () => {
    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow | typeof textWorkflow>>({
      workflow: calculationWorkflow,
      invoker: "admin",
      arg: { a: 1, b: 2 },
    });

    assertType<StartWorkflowTypedOptions<typeof calculationWorkflow | typeof textWorkflow>>({
      workflow: textWorkflow,
      invoker: "admin",
      arg: { message: "hello" },
    });

    type UnionInputArg = StartWorkflowTypedOptions<
      typeof calculationWorkflow | typeof textWorkflow
    >["arg"];
    expectTypeOf<UnionInputArg>().toEqualTypeOf<{ a: number; b: number } | { message: string }>();
  });

  test("supports plain workflow unions without collapsing arg type", () => {
    assertType<StartWorkflowTypedOptions<PlainWorkflowA | PlainWorkflowB>>({
      workflow: plainWorkflowA,
      invoker: "admin",
      arg: { foo: 1 },
    });

    assertType<StartWorkflowTypedOptions<PlainWorkflowA | PlainWorkflowB>>({
      workflow: plainWorkflowB,
      invoker: "admin",
      arg: { bar: "x" },
    });

    type PlainUnionArg = StartWorkflowTypedOptions<PlainWorkflowA | PlainWorkflowB>["arg"];
    expectTypeOf<PlainUnionArg>().toEqualTypeOf<{ foo: number } | { bar: string }>();
  });
});
