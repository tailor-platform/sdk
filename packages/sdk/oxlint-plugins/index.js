// Local oxlint JS plugin — bundles every rule we need that oxlint does not
// (yet) provide natively. Loaded by oxlint as a JS plugin (alpha). See
// packages/sdk/.oxlintrc.json `jsPlugins`.

import path from "node:path";
import { importBoundaries } from "./import-boundaries.js";

function jsdocBlockBefore(sourceCode, node) {
  const comments = sourceCode.getCommentsBefore(node);
  if (!comments?.length) return null;
  const last = comments[comments.length - 1];
  if (last.type !== "Block" || !last.value.startsWith("*")) return null;
  return last;
}

function jsdocParamNames(block) {
  const names = [];
  for (const line of block.value.split("\n")) {
    const head = line.match(/^\s*\*?\s*@param\s+/);
    if (!head) continue;
    // After `@param `, the remainder may begin with a `{...}` type that
    // contains nested braces (e.g. `{Record<string, { name: ... }>}`). Skip a
    // balanced brace block before parsing the parameter name.
    let rest = line.slice(head[0].length);
    if (rest.startsWith("{")) {
      let depth = 0;
      let i = 0;
      for (; i < rest.length; i++) {
        if (rest[i] === "{") depth++;
        else if (rest[i] === "}" && --depth === 0) {
          i++;
          break;
        }
      }
      rest = rest.slice(i).replace(/^\s+/, "");
    }
    const nameMatch = rest.match(/^\[?([\w$.]+)(?:=[^\]]*)?\]?/);
    if (nameMatch) names.push(nameMatch[1]);
  }
  return names;
}

function paramNamesFromJsdoc(block) {
  const names = new Set();
  for (const full of jsdocParamNames(block)) {
    // Record both the full dotted form (`obj.id`) and the leaf identifier
    // (`id`) so the lookup matches either documentation style.
    names.add(full);
    const leaf = full.includes(".") ? full.split(".").pop() : full;
    if (leaf) names.add(leaf);
  }
  return names;
}

function isThisParam(param) {
  return param.type === "Identifier" && param.name === "this";
}

// Returns one [{ astNode, names: string[] }] entry per function parameter
// other than `this`. `names` is the set of identifier names that must be
// documented in JSDoc:
// the parameter itself for plain identifiers, the destructured leaves for
// object/array patterns (matching the repo JSDoc convention of one
// `@param obj.prop` per leaf).
function functionParamSlots(node) {
  function collect(target) {
    if (target.type === "Identifier") return [target.name];
    if (target.type === "RestElement") return collect(target.argument);
    if (target.type === "AssignmentPattern") return collect(target.left);
    if (target.type === "ObjectPattern") {
      const names = [];
      for (const prop of target.properties) {
        if (prop.type === "RestElement") {
          names.push(...collect(prop.argument));
        } else if (prop.value && prop.value.type !== "Identifier") {
          names.push(...collect(prop.value));
        } else if (prop.key && prop.key.type === "Identifier") {
          names.push(prop.key.name);
        }
      }
      return names;
    }
    if (target.type === "ArrayPattern") {
      const names = [];
      for (const el of target.elements) {
        if (el) names.push(...collect(el));
      }
      return names;
    }
    return [];
  }
  return node.params.filter((p) => !isThisParam(p)).map((p) => ({ astNode: p, names: collect(p) }));
}

// Find the nearest enclosing node that the JSDoc block could be
// attached to. For `function foo() {}` that's the function itself;
// for `export const foo = () => {}` it's the VariableDeclaration (or
// the wrapping ExportNamedDeclaration); for `class C { m() {} }`
// it's the MethodDefinition; for `{ m() {} }` it's the Property.
function jsdocCarrier(node, ancestors) {
  let target = node;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const parent = ancestors[i];
    const wraps =
      (parent.type === "VariableDeclarator" && parent.init === target) ||
      (parent.type === "VariableDeclaration" && parent.declarations.includes(target)) ||
      (parent.type === "ExportNamedDeclaration" && parent.declaration === target) ||
      (parent.type === "ExportDefaultDeclaration" && parent.declaration === target) ||
      (parent.type === "MethodDefinition" && parent.value === target) ||
      (parent.type === "Property" && parent.value === target) ||
      (parent.type === "PropertyDefinition" && parent.value === target);
    if (!wraps) break;
    target = parent;
  }
  return target;
}

function isCallArgument(node, parent) {
  return (
    (parent?.type === "CallExpression" || parent?.type === "NewExpression") &&
    parent.callee !== node
  );
}

function objectLiteralType(annotation) {
  if (annotation?.type === "TSTypeLiteral") return annotation;
  if (annotation?.type !== "TSUnionType") return undefined;
  const rest = annotation.types.filter(
    (type) => type.type !== "TSUndefinedKeyword" && type.type !== "TSNullKeyword",
  );
  return rest.length === 1 && rest[0].type === "TSTypeLiteral" ? rest[0] : undefined;
}

const functionTypes = new Set([
  "ArrowFunctionExpression",
  "FunctionExpression",
  "FunctionDeclaration",
]);

function propertyName(member) {
  return member.computed ? member.property.value : member.property.name;
}

function memberKeyName(member) {
  if (member.computed) return undefined;
  if (member.key?.type === "Identifier") return member.key.name;
  if (typeof member.key?.value === "string") return member.key.value;
  return undefined;
}

function resolveVariable(context, node, name) {
  for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(name);
    if (variable) return variable;
  }
  return undefined;
}

// The path a `#/` or relative import specifier names, without its extension:
// `src/...` for `#/`, absolute for a relative one, undefined for a package.
function importedPath(context, spec) {
  let resolved;
  if (spec.startsWith("#/")) resolved = `src/${spec.slice(2)}`;
  else if (spec.startsWith(".")) resolved = path.resolve(path.dirname(context.filename), spec);
  else return undefined;
  return resolved.replaceAll("\\", "/").replace(/\.[cm]?[jt]s$/, "");
}

function importsModule(context, spec, module) {
  const imported = importedPath(context, spec);
  return imported !== undefined && (imported === module || imported.endsWith(`/${module}`));
}

function isViCall(node, names) {
  const callee = node?.type === "CallExpression" ? node.callee : undefined;
  return (
    callee?.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "vi" &&
    names.includes(callee.property.name)
  );
}

// The string a `vi.mock` target names, given as a literal or as `import("...")`.
function specifier(node) {
  const literal = node?.type === "ImportExpression" ? node.source : node;
  return literal?.type === "Literal" && typeof literal.value === "string"
    ? literal.value
    : undefined;
}

export default {
  meta: { name: "local" },
  rules: {
    "import-boundaries": importBoundaries,
    // CLI modules must fail through CLIError({ code, ... }) so `--json`
    // output carries a stable code, or through internalError() for SDK
    // invariant violations. A bare `new Error()` surfaces as UNEXPECTED_ERROR.
    "no-plain-error": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban `new Error()` and Error subclasses in CLI modules in favour of CLIError({ code }) or internalError().",
        },
        messages: {
          plainError:
            "Use CLIError({ code, ... }) for user-actionable failures or internalError() for SDK invariant violations; a plain Error is reported as UNEXPECTED_ERROR under --json.",
          errorSubclass:
            "Do not subclass Error in CLI modules; throw CLIError({ code, ... }) and branch on error.code instead.",
        },
        schema: [],
      },
      create(context) {
        function check(node) {
          if (node.callee.type === "Identifier" && node.callee.name === "Error") {
            context.report({ node, messageId: "plainError" });
          }
        }
        function checkClass(node) {
          if (node.superClass?.type === "Identifier" && node.superClass.name === "Error") {
            context.report({ node: node.superClass, messageId: "errorSubclass" });
          }
        }
        return {
          NewExpression: check,
          CallExpression: check,
          ClassDeclaration: checkClass,
          ClassExpression: checkClass,
        };
      },
    },

    // A ZodError reaching the top level is reported as UNEXPECTED_ERROR. Schemas are
    // recognised by name (`z`, `*Schema`), so a destructured `{ error }` or a parse
    // result returned by a helper goes unreported.
    "no-raw-zod-error": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban throwing Zod parses and rethrown safeParse errors in CLI modules in favour of CLIError({ code }) or internalError().",
        },
        messages: {
          throwingParse:
            "Use safeParse() and throw CLIError({ code, ... }) for user input (see cli/errors/validation-errors.ts), or internalError() for SDK or Platform data; a ZodError is reported as UNEXPECTED_ERROR under --json.",
          rethrow:
            "Wrap the issues in CLIError({ code, ... }) (see cli/errors/validation-errors.ts) or internalError() instead of rethrowing the ZodError.",
        },
        schema: [],
      },
      create(context) {
        const throwingMethods = new Set([
          "parse",
          "parseAsync",
          "decode",
          "decodeAsync",
          "encode",
          "encodeAsync",
        ]);
        const safeMethods = new Set([
          "safeParse",
          "safeParseAsync",
          "safeDecode",
          "safeDecodeAsync",
          "safeEncode",
          "safeEncodeAsync",
        ]);

        function methodName(callee) {
          return callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.property.type === "Identifier"
            ? callee.property.name
            : undefined;
        }

        function isSchemaChain(node) {
          let current = node;
          while (current.type === "CallExpression" || current.type === "MemberExpression") {
            current = current.type === "CallExpression" ? current.callee : current.object;
          }
          return (
            current.type === "Identifier" &&
            (current.name === "z" || /[sS]chema$/.test(current.name))
          );
        }

        function isSafeParseCall(node) {
          const call = node?.type === "AwaitExpression" ? node.argument : node;
          return call?.type === "CallExpression" && safeMethods.has(methodName(call.callee));
        }

        return {
          CallExpression(node) {
            if (throwingMethods.has(methodName(node.callee)) && isSchemaChain(node.callee.object)) {
              context.report({ node, messageId: "throwingParse" });
            }
          },
          ThrowStatement(node) {
            const thrown = node.argument;
            if (
              thrown?.type !== "MemberExpression" ||
              methodName(thrown) !== "error" ||
              thrown.object.type !== "Identifier"
            ) {
              return;
            }
            const variable = resolveVariable(context, node, thrown.object.name);
            if (variable?.defs.some((def) => isSafeParseCall(def.node.init))) {
              context.report({ node, messageId: "rethrow" });
            }
          },
        };
      },
    },

    "no-deprecated-type-matcher": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban deprecated vitest type matchers like toMatchTypeOf in favour of toEqualTypeOf / toMatchObjectType / toExtend.",
        },
        messages: {
          banned:
            "toMatchTypeOf is deprecated. Use toEqualTypeOf, toMatchObjectType, or toExtend instead.",
        },
        schema: [],
      },
      create(context) {
        return {
          CallExpression(node) {
            const callee = node.callee;
            if (
              callee.type === "MemberExpression" &&
              callee.property.type === "Identifier" &&
              callee.property.name === "toMatchTypeOf"
            ) {
              context.report({ node: callee.property, messageId: "banned" });
            }
          },
        };
      },
    },

    // Strict re-implementation of eslint-plugin-jsdoc's `require-param`.
    // oxlint's native rule has a bug where inner functions inherit the outer
    // function's JSDoc, causing false positives on nested helpers. This rule
    // only checks JSDoc attached directly to the function node.
    "require-param-strict": {
      meta: {
        type: "suggestion",
        docs: {
          description:
            "Require @param tags for every parameter when a JSDoc block is attached directly to the function (mirrors eslint-plugin-jsdoc semantics).",
        },
        messages: {
          missing: "Missing JSDoc `@param` tag for parameter '{{name}}'.",
        },
        schema: [],
      },
      create(context) {
        function checkFunction(node) {
          const ancestors = context.sourceCode.getAncestors(node);
          const carrier = jsdocCarrier(node, ancestors);
          const block = jsdocBlockBefore(context.sourceCode, carrier);
          if (!block) return;
          const documented = paramNamesFromJsdoc(block);
          for (const slot of functionParamSlots(node)) {
            // A slot with no extractable names (e.g. a constructor parameter
            // property) is treated as documented.
            if (slot.names.length === 0) continue;
            const missing = slot.names.find((n) => !documented.has(n));
            if (missing) {
              context.report({
                node: slot.astNode,
                messageId: "missing",
                data: { name: missing },
              });
              return;
            }
          }
        }

        return {
          FunctionDeclaration: checkFunction,
          FunctionExpression: checkFunction,
          ArrowFunctionExpression: checkFunction,
        };
      },
    },

    "require-named-param-type": {
      meta: {
        type: "suggestion",
        docs: {
          description:
            "Require a named type for an object parameter unless the function's JSDoc documents each of its properties.",
        },
        messages: {
          inline:
            "Extract the type of parameter '{{name}}' into a named type or interface, or, when every property has a name, document each with `@param {{name}}.<property>`.",
          destructured:
            "Take a single parameter of a named type and destructure it inside the function, or, when every property has a name, document the parameter with a `@param <name>` tag at its position and each property with `@param <name>.<property>`.",
        },
        schema: [],
      },
      create(context) {
        function checkFunction(node) {
          const ancestors = context.sourceCode.getAncestors(node);
          const parent = ancestors[ancestors.length - 1];
          // A callback written inline, alone or as a property of an object argument, carries no JSDoc.
          if (isCallArgument(node, parent)) return;
          if (
            parent?.type === "Property" &&
            parent.value === node &&
            isCallArgument(ancestors[ancestors.length - 2], ancestors[ancestors.length - 3])
          ) {
            return;
          }
          const params = node.params.filter((param) => !isThisParam(param));
          const targets = params.map((param) => {
            const declared = param.type === "TSParameterProperty" ? param.parameter : param;
            return declared.type === "AssignmentPattern" ? declared.left : declared;
          });
          const identifierNames = new Set(
            targets.filter((target) => target.type === "Identifier").map((target) => target.name),
          );
          let documented;
          let roots;
          for (const [index, target] of targets.entries()) {
            const destructured = target.type !== "Identifier";
            const literal = objectLiteralType(target.typeAnnotation?.typeAnnotation);
            if (!literal) continue;
            if (!documented) {
              const block = jsdocBlockBefore(context.sourceCode, jsdocCarrier(node, ancestors));
              const names = block ? jsdocParamNames(block) : [];
              documented = new Set(names);
              roots = names.filter((name) => !name.includes(".") && name !== "this");
            }
            // As in eslint-plugin-jsdoc, a destructured parameter takes the root `@param` at its position.
            const root = destructured ? roots[index] : target.name;
            const covered =
              !(destructured && identifierNames.has(root)) &&
              literal.members.every((member) => {
                const key = memberKeyName(member);
                return key !== undefined && documented.has(`${root}.${key}`);
              });
            if (!covered) {
              context.report(
                destructured
                  ? { node: params[index], messageId: "destructured" }
                  : { node: params[index], messageId: "inline", data: { name: root } },
              );
            }
          }
        }

        return {
          FunctionDeclaration: checkFunction,
          FunctionExpression: checkFunction,
          ArrowFunctionExpression: checkFunction,
        };
      },
    },

    "typed-operator-client-mock": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require operator client mocks in tests to go through mockOperatorClient() and keep their requests and responses type-checked.",
        },
        messages: {
          cast: "Build the operator client mock with mockOperatorClient(); a cast leaves its requests and responses unchecked.",
          response:
            "Give the mocked operator client method a response of its RPC's type; an `as never` or `as any` response goes unchecked.",
          request:
            "Leave the mocked operator client method's request parameter unannotated so it takes the RPC's request type.",
        },
        schema: [],
      },
      create(context) {
        const clientFactories = new Set([
          "initOperatorClient",
          "createPatOperatorClient",
          "loadOperatorWorkspaceContext",
        ]);
        function exportedName(node) {
          switch (node?.type) {
            case "Identifier": {
              const definition = resolveVariable(context, node, node.name)?.defs[0];
              return definition?.type === "ImportBinding"
                ? (definition.node.imported?.name ?? node.name)
                : node.name;
            }
            case "TSQualifiedName":
              return node.right.name;
            case "MemberExpression":
              return node.computed ? undefined : node.property.name;
            case "TSImportType":
              return node.qualifier?.name;
            default:
              return undefined;
          }
        }
        function namesOperatorClient(type) {
          if (
            (type?.type === "TSTypeReference" &&
              exportedName(type.typeName) === "OperatorClient") ||
            (type?.type === "TSImportType" && exportedName(type) === "OperatorClient")
          ) {
            return true;
          }
          if (type?.type === "TSTypeQuery" && clientFactories.has(exportedName(type.exprName))) {
            return true;
          }
          if (type?.type === "TSIndexedAccessType") {
            return type.indexType.literal?.value === "client";
          }
          if (type?.type === "TSIntersectionType" || type?.type === "TSUnionType") {
            return type.types.some(namesOperatorClient);
          }
          return (type?.typeArguments?.params ?? []).some(namesOperatorClient);
        }
        const responseSetters = new Set([
          "mockResolvedValue",
          "mockResolvedValueOnce",
          "mockReturnValue",
          "mockReturnValueOnce",
        ]);
        const implementationSetters = new Set(["mockImplementation", "mockImplementationOnce"]);
        const methodMocksArgument = new Map([
          ["mockOperatorClient", 0],
          ["withOperatorClientMocks", 1],
        ]);
        function calledMember(callee) {
          return callee?.type === "MemberExpression" && !callee.computed
            ? callee.property.name
            : undefined;
        }
        function mockedTarget(node) {
          let mocked = node;
          while (
            mocked?.type === "CallExpression" &&
            /^mock[A-Z]/.test(calledMember(mocked.callee))
          ) {
            mocked = mocked.callee.object;
          }
          const viMocked = isViCall(mocked, ["mocked"]);
          return { target: viMocked ? mocked.arguments[0] : mocked, viMocked };
        }
        function isMockedClientFactory(callee) {
          if (callee?.type !== "MemberExpression") return false;
          const { target, viMocked } = mockedTarget(callee.object);
          const injected =
            target?.type === "MemberExpression" && /^mock[A-Z]/.test(calledMember(callee));
          return (viMocked || injected) && clientFactories.has(exportedName(target));
        }
        function isFakeDepsClient(property) {
          const call = property.parent?.parent;
          return (
            !property.computed &&
            property.key.name === "client" &&
            call?.type === "CallExpression" &&
            call.arguments[0] === property.parent &&
            exportedName(call.callee) === "fakeCliDeps"
          );
        }
        function isClientMethod(node) {
          const { target } = mockedTarget(node);
          if (target?.type !== "MemberExpression" || target.computed) return false;
          if (clientFactories.has(target.property.name)) return false;
          const receiver =
            target.object.type === "MemberExpression" ? target.object.property : target.object;
          return receiver.type === "Identifier" && /client$/i.test(receiver.name);
        }
        function isMethodMocks(node) {
          const call = node?.parent;
          return (
            node.type === "ObjectExpression" &&
            call?.type === "CallExpression" &&
            call.arguments[methodMocksArgument.get(exportedName(call.callee))] === node
          );
        }
        function isMockImplementation(fn) {
          const parent = fn?.parent;
          if (parent?.type === "Property") {
            return parent.value === fn && isMethodMocks(parent.parent);
          }
          return (
            parent?.type === "CallExpression" &&
            parent.arguments.includes(fn) &&
            implementationSetters.has(calledMember(parent.callee)) &&
            isClientMethod(parent.callee.object)
          );
        }
        function enclosingFunction(node) {
          let current = node.parent;
          while (current && !functionTypes.has(current.type)) current = current.parent;
          return current;
        }
        function isUncheckedCast(node) {
          return (
            node.type === "TSAsExpression" &&
            (node.typeAnnotation.type === "TSNeverKeyword" ||
              node.typeAnnotation.type === "TSAnyKeyword")
          );
        }
        function checkCast(node) {
          if (namesOperatorClient(node.typeAnnotation)) {
            context.report({ node, messageId: "cast" });
          }
        }
        function checkResponse(node) {
          let response = node;
          while (response?.type === "ParenthesizedExpression") response = response.expression;
          if (response && isUncheckedCast(response)) {
            context.report({ node: response, messageId: "response" });
          }
        }
        function checkImplementation(fn) {
          if (!isMockImplementation(fn)) return;
          for (const param of fn.params) {
            if ((param.type === "AssignmentPattern" ? param.left : param).typeAnnotation) {
              context.report({ node: param, messageId: "request" });
            }
          }
          if (fn.body.type !== "BlockStatement") checkResponse(fn.body);
        }
        function checkReturned(node) {
          if (isMockImplementation(enclosingFunction(node))) checkResponse(node.argument);
        }
        return {
          TSAsExpression: checkCast,
          TSTypeAssertion: checkCast,
          CallExpression(node) {
            if (isMockedClientFactory(node.callee)) {
              for (const argument of node.arguments.filter(isUncheckedCast)) {
                context.report({ node: argument, messageId: "cast" });
              }
            } else if (
              responseSetters.has(calledMember(node.callee)) &&
              isClientMethod(node.callee.object)
            ) {
              checkResponse(node.arguments[0]);
            }
          },
          Property(node) {
            if (isMethodMocks(node.parent)) checkResponse(node.value);
            else if (isFakeDepsClient(node) && isUncheckedCast(node.value)) {
              context.report({ node: node.value, messageId: "cast" });
            }
          },
          ArrowFunctionExpression: checkImplementation,
          FunctionExpression: checkImplementation,
          ReturnStatement: checkReturned,
          YieldExpression: checkReturned,
        };
      },
    },

    "logger-mock-import-original": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require logger mock factories in tests to take importOriginal, so the mock keeps the logger module's other exports, and to take a mocked logger from mockCliLogger, so it keeps the logger's other members.",
        },
        messages: {
          factory:
            "Take importOriginal in the logger mock factory and spread its result; a factory without it drops the logger module's other exports, which modules this test imports indirectly may read.",
          handBuilt:
            "Build the mocked logger with mockCliLogger from @tailor-platform/shared/test-helpers/cli-logger in vi.hoisted; a hand-built logger lacks every member it does not list, such as jsonMode and verbose, which the code under test may read.",
        },
        schema: [],
      },
      create(context) {
        const loggerModule = "src/cli/ui/logger";
        const pluginLoggerModule = "@tailor-platform/sdk/cli";
        const helper = "mockCliLogger";
        function unwrap(node) {
          let current = node;
          while (
            current?.type === "TSAsExpression" ||
            current?.type === "TSSatisfiesExpression" ||
            current?.type === "TSNonNullExpression" ||
            current?.type === "TSTypeAssertion" ||
            current?.type === "ParenthesizedExpression" ||
            current?.type === "AwaitExpression"
          ) {
            current = current.type === "AwaitExpression" ? current.argument : current.expression;
          }
          return current;
        }
        function isHelperCall(node) {
          return (
            node?.type === "CallExpression" &&
            node.callee.type === "Identifier" &&
            node.callee.name === helper
          );
        }
        function containsHelperCall(node) {
          if (node === null || typeof node !== "object") return false;
          if (Array.isArray(node)) return node.some(containsHelperCall);
          if (isHelperCall(node)) return true;
          return Object.entries(node).some(
            ([key, child]) => key !== "parent" && containsHelperCall(child),
          );
        }
        function ownReturns(node, found) {
          if (node === null || typeof node !== "object") return found;
          if (Array.isArray(node)) {
            for (const child of node) ownReturns(child, found);
            return found;
          }
          if (functionTypes.has(node.type)) return found;
          if (node.type === "ReturnStatement") found.push(node.argument);
          for (const [key, child] of Object.entries(node)) {
            if (key !== "parent") ownReturns(child, found);
          }
          return found;
        }
        function loggerProperties(factory) {
          const returned =
            factory.body.type === "BlockStatement"
              ? ownReturns(factory.body.body, [])
              : [factory.body];
          return returned
            .map(unwrap)
            .filter((node) => node?.type === "ObjectExpression")
            .flatMap((object) => object.properties)
            .filter(
              (property) => property.type === "Property" && memberKeyName(property) === "logger",
            );
        }
        function isHelperLogger(value) {
          const node = unwrap(value);
          if (isHelperCall(node)) return true;
          if (node?.type !== "Identifier") return false;
          const declarator = resolveVariable(context, node, node.name)?.defs[0]?.node;
          if (declarator?.type !== "VariableDeclarator") return false;
          const init = unwrap(declarator.init);
          return isViCall(init, ["hoisted"]) && containsHelperCall(init.arguments[0]);
        }
        return {
          CallExpression(node) {
            if (!isViCall(node, ["mock", "doMock"])) return;
            const [target, factory] = node.arguments;
            const spec = specifier(target);
            if (spec === undefined) return;
            const sdkLogger = importsModule(context, spec, loggerModule);
            if (!sdkLogger && spec !== pluginLoggerModule) return;
            if (
              factory?.type !== "ArrowFunctionExpression" &&
              factory?.type !== "FunctionExpression"
            ) {
              return;
            }
            if (sdkLogger && factory.params.length === 0) {
              context.report({ node: factory, messageId: "factory" });
            }
            for (const property of loggerProperties(factory)) {
              if (!isHelperLogger(property.value)) {
                context.report({ node: property, messageId: "handBuilt" });
              }
            }
          },
        };
      },
    },

    "no-platform-module-mock": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Reject module mocks of the CLI's Platform access modules in tests, which pass a fake client through CLI deps and seed the login instead.",
        },
        messages: {
          mock: "Pass a fake client with fakeCliDeps and seed the login with platformLoginForTest instead of mocking a Platform access module, as docs/testing.md describes.",
        },
        schema: [],
      },
      create(context) {
        const platformModules = [
          "src/cli/platform/client",
          "src/cli/platform/context",
          "src/cli/platform/operator-context",
          "src/cli/platform/deps",
          "src/cli/args/readonly-guard",
        ];
        return {
          CallExpression(node) {
            if (!isViCall(node, ["mock", "doMock"])) return;
            const spec = specifier(node.arguments[0]);
            if (spec === undefined) return;
            if (platformModules.some((module) => importsModule(context, spec, module))) {
              context.report({ node: node.arguments[0], messageId: "mock" });
            }
          },
        };
      },
    },

    "no-hand-built-context-args": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban writing the --profile, --workspace-id, and env-file flags of a suggested command by hand in CLI modules.",
        },
        messages: {
          handBuilt:
            "Append the run's env files, workspace, and profile with recoveryContextArgs() from #/cli/args/args, so a suggested command keeps all of them.",
        },
        schema: [],
      },
      create(context) {
        const flags = [
          "--profile",
          "-p",
          "--workspace-id",
          "-w",
          "--env-file",
          "-e",
          "--env-file-if-exists",
        ];
        const flagEnd = new RegExp(`(^|\\s)(${flags.join("|")})[ =]$`);
        const writesFlag = (text) =>
          flags.includes(text) ||
          flags.some((flag) => text.startsWith(`${flag}=`)) ||
          flagEnd.test(text);
        return {
          Literal(node) {
            if (typeof node.value === "string" && writesFlag(node.value)) {
              context.report({ node, messageId: "handBuilt" });
            }
          },
          TemplateLiteral(node) {
            const texts = node.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw);
            if (texts.some(writesFlag)) {
              context.report({ node, messageId: "handBuilt" });
            }
          },
        };
      },
    },

    "no-direct-mkdtemp": {
      meta: {
        type: "suggestion",
        docs: {
          description:
            "Ban creating a test's temporary directory with mkdtemp in favour of the shared temp-dir helpers.",
        },
        messages: {
          mkdtemp:
            "Create the directory with tempDir() or tempDirForTest() from @tailor-platform/shared/test-helpers/temp-dir, which give its real path and remove it; pass { parent } for a directory inside the package, and use makeTempDir() only for a directory that outlives the test or sits inside one of the directories these helpers remove.",
        },
        schema: [],
      },
      create(context) {
        const mkdtempNames = new Set([
          "mkdtemp",
          "mkdtempSync",
          "mkdtempDisposable",
          "mkdtempDisposableSync",
        ]);
        function calleeName(callee) {
          if (callee.type === "Identifier") return callee.name;
          if (callee.type === "MemberExpression") return callee.property.name;
        }
        return {
          CallExpression(node) {
            if (mkdtempNames.has(calleeName(node.callee))) {
              context.report({ node, messageId: "mkdtemp" });
            }
          },
        };
      },
    },

    "no-direct-tailor-env": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban reading, writing, deleting, or destructuring a TAILOR_* variable on process.env outside the CLI environment variable registry. An env object reached under another name, and `in` or `Object.hasOwn` checks, are left to review.",
        },
        messages: {
          direct:
            "Read CLI environment variables through the accessors in #/cli/args/env-vars (readStringEnv, readBooleanEnv, ...), and register a new variable in cliEnvVars there.",
        },
        schema: [],
      },
      create(context) {
        const isTailorName = (name) => typeof name === "string" && name.startsWith("TAILOR_");
        const wrappers = new Set([
          "ChainExpression",
          "TSAsExpression",
          "TSNonNullExpression",
          "TSSatisfiesExpression",
        ]);
        function unwrap(node) {
          let target = node;
          while (wrappers.has(target.type)) target = target.expression;
          return target;
        }
        function keyName(key, computed) {
          if (!computed && key.type === "Identifier") return key.name;
          if (key.type === "Literal") return key.value;
          if (key.type === "TemplateLiteral" && key.expressions.length === 0) {
            return key.quasis[0].value.cooked;
          }
        }
        function isProcess(node) {
          const target = unwrap(node);
          if (target.type === "Identifier") return target.name === "process";
          if (target.type !== "MemberExpression") return false;
          return (
            unwrap(target.object).name === "globalThis" &&
            keyName(target.property, target.computed) === "process"
          );
        }
        function isProcessEnv(node) {
          const target = unwrap(node);
          return (
            target.type === "MemberExpression" &&
            keyName(target.property, target.computed) === "env" &&
            isProcess(target.object)
          );
        }
        function sourceKind(node) {
          if (!node) return undefined;
          if (isProcessEnv(node)) return "env";
          if (isProcess(node)) return "process";
        }
        function checkPattern(pattern, kind) {
          const target = pattern.type === "AssignmentPattern" ? pattern.left : pattern;
          if (target.type !== "ObjectPattern") return;
          for (const property of target.properties) {
            if (property.type !== "Property") continue;
            const name = keyName(property.key, property.computed);
            if (kind === "env" && isTailorName(name)) {
              context.report({ node: property, messageId: "direct" });
            } else if (kind === "process" && name === "env") {
              checkPattern(property.value, "env");
            }
          }
        }
        function checkDestructuring(pattern, source) {
          checkPattern(pattern, sourceKind(source));
        }
        return {
          MemberExpression(node) {
            if (isProcessEnv(node.object) && isTailorName(keyName(node.property, node.computed))) {
              context.report({ node, messageId: "direct" });
            }
          },
          VariableDeclarator(node) {
            checkDestructuring(node.id, node.init);
          },
          AssignmentExpression(node) {
            checkDestructuring(node.left, node.right);
          },
          AssignmentPattern(node) {
            checkDestructuring(node.left, node.right);
          },
        };
      },
    },

    "no-await-in-abort-guarded-call": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban an await nested in a call, `new`, or tagged template of the statement right after `<signal>.throwIfAborted()` in CLI modules, so the call it guards starts as soon as the check passes. Left to review: a call in a later statement than the one right after the check, a check that is not itself a statement of its block (`if (x) signal.throwIfAborted()`), a check written as `if (signal.aborted)`, and an await inside a callback.",
        },
        messages: {
          nested:
            "Await this before the abort check: it runs after the check passed, so the call goes ahead even when the signal aborts while it waits. When the awaited call is the request itself, assign its result to a variable first.",
        },
        schema: [],
      },
      create(context) {
        const callTypes = new Set(["CallExpression", "NewExpression", "TaggedTemplateExpression"]);
        const reported = new WeakSet();
        function isAbortCheck(statement) {
          if (statement.type !== "ExpressionStatement") return false;
          let call = statement.expression;
          if (call.type === "ChainExpression") call = call.expression;
          if (call.type !== "CallExpression" || call.arguments.length > 0) return false;
          return (
            call.callee.type === "MemberExpression" &&
            propertyName(call.callee) === "throwIfAborted"
          );
        }
        function reportNestedAwaits(node, insideCall) {
          if (Array.isArray(node)) {
            for (const child of node) reportNestedAwaits(child, insideCall);
            return;
          }
          if (!node || typeof node.type !== "string" || functionTypes.has(node.type)) return;
          if (node.type === "AwaitExpression" && insideCall && !reported.has(node)) {
            reported.add(node);
            context.report({ node, messageId: "nested" });
          }
          const childInsideCall = insideCall || callTypes.has(node.type);
          for (const [key, value] of Object.entries(node)) {
            if (key !== "parent" && value && typeof value === "object") {
              reportNestedAwaits(value, childInsideCall);
            }
          }
        }
        function checkStatements(statements) {
          statements.forEach((statement, index) => {
            if (isAbortCheck(statement)) reportNestedAwaits(statements[index + 1], false);
          });
        }
        return {
          Program: (node) => checkStatements(node.body),
          BlockStatement: (node) => checkStatements(node.body),
          SwitchCase: (node) => checkStatements(node.consequent),
        };
      },
    },

    "no-computed-abort-timeout": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban AbortSignal.timeout with a delay that is not a constant in CLI modules, so a read bounded by a deadline goes through readWithinDeadline(). connect's timeoutMs call option, an AbortController aborted by setTimeout, and AbortSignal reached under another name are left to review.",
        },
        messages: {
          computed:
            "Bound a read by a deadline with readWithinDeadline() from #/cli/platform/read-within-deadline, which tells the deadline's abort apart from the read's own failures. Call AbortSignal.timeout directly only with a numeric literal or a const holding one.",
        },
        schema: [],
      },
      create(context) {
        function unwrap(node) {
          let target = node;
          while (target?.type === "TSAsExpression") target = target.expression;
          return target;
        }
        function isAbortSignal(node) {
          const target = unwrap(node);
          if (target.type === "Identifier") return target.name === "AbortSignal";
          if (target.type !== "MemberExpression") return false;
          return (
            unwrap(target.object).name === "globalThis" && propertyName(target) === "AbortSignal"
          );
        }
        function isLiteral(node) {
          return node?.type === "Literal";
        }
        function isConstant(node) {
          if (isLiteral(node)) return true;
          if (node?.type !== "Identifier") return false;
          const definition = resolveVariable(context, node, node.name)?.defs[0];
          return definition?.parent?.kind === "const" && isLiteral(definition.node.init);
        }
        return {
          CallExpression(node) {
            const callee = unwrap(node.callee);
            if (callee.type !== "MemberExpression" || propertyName(callee) !== "timeout") return;
            if (isAbortSignal(callee.object) && !isConstant(node.arguments[0])) {
              context.report({ node, messageId: "computed" });
            }
          },
        };
      },
    },

    // Matched by name, so an internal callback is not named `onProgress` or `onEvent`. A listener
    // reached through `.call`/`.apply`, a computed key, or a wrapper around the callee such as
    // `as` is left to review.
    "guard-progress-listener": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Require a caller's `onProgress` / `onEvent` listener in CLI modules to be called through a local bound by `const <name> = guardProgressListener(...)`, so what the listener throws or changes cannot reach the operation.",
        },
        messages: {
          unguarded:
            "Call `{{name}}` through a local bound by `const {{name}} = guardProgressListener(...)` (#/cli/ui/progress-listener) in this function or one enclosing it; rename a callback that is not a caller's listener.",
        },
        schema: [],
      },
      create(context) {
        const listenerNames = new Set(["onProgress", "onEvent"]);
        function isGuard(callee) {
          if (callee?.type !== "Identifier") return false;
          const definition = resolveVariable(context, callee, callee.name)?.defs[0];
          return (
            definition?.type === "ImportBinding" &&
            definition.node.imported?.name === "guardProgressListener" &&
            /(^|\/)progress-listener$/.test(definition.parent.source.value)
          );
        }
        function isGuarded(identifier) {
          const definition = resolveVariable(context, identifier, identifier.name)?.defs[0];
          return (
            definition?.type === "Variable" &&
            definition.parent?.kind === "const" &&
            definition.node.init?.type === "CallExpression" &&
            isGuard(definition.node.init.callee)
          );
        }
        return {
          CallExpression(node) {
            let callee = node.callee;
            while (callee.type === "TSNonNullExpression") callee = callee.expression;
            const name =
              callee.type === "MemberExpression" && !callee.computed
                ? callee.property.name
                : callee.type === "Identifier"
                  ? callee.name
                  : undefined;
            if (!listenerNames.has(name)) return;
            if (callee.type === "Identifier" && isGuarded(callee)) return;
            context.report({ node, messageId: "unguarded", data: { name } });
          },
        };
      },
    },
  },
};
