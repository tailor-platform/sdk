import {
  type AstCallExpression,
  type AstNode,
  memberName,
  outermostWrapper,
  parentOf,
  unwrapExpression,
} from "./ast.js";

/** The method a call names, such as `select` in `query.select("id")`; null for other callees. */
export function methodName(call: AstCallExpression): string | null {
  return memberName(unwrapExpression(call.callee));
}

/** The object a method is called on, such as `query` in `query.select("id")`; null otherwise. */
export function callReceiver(call: AstCallExpression): AstNode | null {
  const callee = unwrapExpression(call.callee);
  return callee?.type === "MemberExpression" || callee?.type === "OptionalMemberExpression"
    ? callee.object
    : null;
}

/** The last call of the method chain that a call is part of. */
export function outermostCall(call: AstCallExpression): AstCallExpression {
  let current = call;
  for (;;) {
    const receiver = outermostWrapper(current);
    const member = parentOf(receiver);
    if (
      (member?.type !== "MemberExpression" && member?.type !== "OptionalMemberExpression") ||
      member.object !== receiver
    ) {
      return current;
    }
    const callee = outermostWrapper(member);
    const next = parentOf(callee);
    if (next?.type !== "CallExpression" || next.callee !== callee) return current;
    current = next;
  }
}

/** A call and the calls its receivers make, following a receiver held in a variable by `resolve`. */
export function chainCalls(
  call: AstNode | null | undefined,
  resolve: (node: AstNode) => AstNode | null | undefined,
): AstCallExpression[] {
  const calls: AstCallExpression[] = [];
  let current = unwrapExpression(call);
  while (current?.type === "CallExpression" && !calls.includes(current)) {
    calls.push(current);
    const receiver = callReceiver(current);
    current = receiver === null ? null : unwrapExpression(resolve(receiver));
  }
  return calls;
}
