import {
  type AstCallExpression,
  namedProperty,
  literalProperties,
  staticString,
} from "../lib/ast.js";
import { configureImportTracker, type ImportTracker, resolveValue } from "../lib/sdk-bindings.js";
import type { Rule } from "eslint";

const TRIGGERS_WITHOUT_ACTOR: ReadonlySet<string> = new Set([
  "incomingWebhookTrigger",
  "scheduleTrigger",
]);
const INVOKER_OPERATIONS: ReadonlySet<string> = new Set([
  "function",
  "graphql",
  "jobFunction",
  "workflow",
]);

function checkExecutor(
  context: Rule.RuleContext,
  imports: ImportTracker,
  call: AstCallExpression,
): void {
  const executor = literalProperties(resolveValue(context, call.arguments[0]));
  const operation = namedProperty(executor, "operation");
  const trigger = resolveValue(context, namedProperty(executor, "trigger")?.value);
  if (operation === null || trigger?.type !== "CallExpression") return;
  const triggerName = imports.callName(trigger);
  if (triggerName === null || !TRIGGERS_WITHOUT_ACTOR.has(triggerName)) return;

  const properties = literalProperties(resolveValue(context, operation.value));
  const kind = staticString(resolveValue(context, namedProperty(properties, "kind")?.value));
  if (kind === null || !INVOKER_OPERATIONS.has(kind)) return;
  const invoker = resolveValue(context, namedProperty(properties, "invoker")?.value);
  const missing = invoker === null || invoker === undefined;
  if (!missing && !(invoker.type === "Identifier" && invoker.name === "undefined")) return;
  context.report({ node: operation, messageId: "missingInvoker", data: { trigger: triggerName } });
}

const rule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Require `invoker` on executors whose trigger has no actor, which otherwise run anonymously.",
    },
    messages: {
      missingInvoker:
        "A `{{trigger}}` executor without an `invoker` runs anonymously. Set `invoker` to a machine user that holds only the permissions the operation needs.",
    },
    schema: [],
  },
  create(context) {
    const imports = configureImportTracker(context);
    const calls: AstCallExpression[] = [];

    return {
      ImportDeclaration: (node) => imports.track(node),
      CallExpression: (node) => calls.push(node),
      "Program:exit"() {
        for (const call of calls) {
          if (imports.callName(call) === "createExecutor") checkExecutor(context, imports, call);
        }
      },
    };
  },
} satisfies Rule.RuleModule;

export default rule;
