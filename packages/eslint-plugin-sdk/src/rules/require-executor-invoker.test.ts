import { describe } from "vitest";
import { runRuleTests } from "./test-helpers.js";

const RULE = "require-executor-invoker";

function missingInvoker(trigger: string): string {
  return `A \`${trigger}\` executor without an \`invoker\` runs anonymously. Set \`invoker\` to a machine user that holds only the permissions the operation needs.`;
}

const IMPORT =
  'import { createExecutor, incomingWebhookTrigger, recordCreatedTrigger, scheduleTrigger } from "@tailor-platform/sdk";';
const SCHEDULE = 'scheduleTrigger({ cron: "0 0 * * *" })';

function executor(trigger: string, operation: string, prelude = ""): string {
  return `${IMPORT}\n${prelude}\nexport default createExecutor({ name: "e", trigger: ${trigger}, operation: ${operation} });`;
}

describe.each(["function", "jobFunction", "graphql", "workflow"])("a %s operation", (kind) => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: executor(SCHEDULE, `{ kind: "${kind}" }`),
        errors: [missingInvoker("scheduleTrigger")],
      },
      {
        code: executor("incomingWebhookTrigger<{ body: string }>()", `{ kind: "${kind}" }`),
        errors: [missingInvoker("incomingWebhookTrigger")],
      },
    ],
    valid: [
      executor(SCHEDULE, `{ kind: "${kind}", invoker: "batch" }`),
      executor("recordCreatedTrigger({ type: user })", `{ kind: "${kind}" }`),
    ],
  });
});

describe("an explicit undefined invoker counts as missing", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: executor(SCHEDULE, '{ kind: "function", invoker: undefined, body: () => {} }'),
        errors: [missingInvoker("scheduleTrigger")],
      },
    ],
  });
});

describe("follows constants in the same file and import aliases", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: executor(
          "trigger",
          "operation",
          `const trigger = ${SCHEDULE};\nconst operation = { kind: "function", body: () => {} } as const;`,
        ),
        errors: [missingInvoker("scheduleTrigger")],
      },
      {
        code: 'import { createExecutor as executor, scheduleTrigger as every } from "@tailor-platform/sdk";\nexport default executor({ name: "e", trigger: every({ cron: "0 0 * * *" }), operation: { kind: "function", body: () => {} } });',
        errors: [missingInvoker("scheduleTrigger")],
      },
      {
        code: 'import * as sdk from "@tailor-platform/sdk";\nexport default sdk.createExecutor({ name: "e", trigger: sdk.scheduleTrigger({ cron: "0 0 * * *" }), operation: { kind: "function", body: () => {} } });',
        errors: [missingInvoker("scheduleTrigger")],
      },
    ],
  });
});

describe("reports on the operation", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: `${IMPORT}\nexport default createExecutor({\n  name: "e",\n  trigger: ${SCHEDULE},\n  operation: { kind: "function", body: () => {} },\n});`,
        errors: [{ message: missingInvoker("scheduleTrigger"), line: 5 }],
      },
    ],
  });
});

describe("accepts operations that take no invoker and values it cannot read", () => {
  runRuleTests(RULE, {
    valid: [
      executor(SCHEDULE, '{ kind: "webhook", url: () => "https://example.com" }'),
      executor(SCHEDULE, '{ ...shared, kind: "function" }'),
      executor(SCHEDULE, "{ kind }"),
      executor("importedTrigger", '{ kind: "function", body: () => {} }'),
      executor(SCHEDULE, '{ kind: "function", invoker }'),
      `${IMPORT}\nexport default createExecutor({ name: "e", trigger: ${SCHEDULE} });`,
      `${IMPORT}\nexport default createExecutor({ name: "e", operation: { kind: "function" } });`,
      `import { scheduleTrigger } from "@tailor-platform/sdk";\nexport default createJob({ trigger: ${SCHEDULE}, operation: { kind: "function" } });`,
      'import { createExecutor, scheduleTrigger } from "another-sdk";\nexport default createExecutor({ trigger: scheduleTrigger({}), operation: { kind: "function" } });',
    ],
  });
});
