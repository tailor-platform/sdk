// Local oxlint JS plugin — bundles every rule we need that oxlint does not
// (yet) provide natively. Loaded by oxlint as a JS plugin (alpha). See
// packages/sdk/.oxlintrc.json `jsPlugins`.

import path from "node:path";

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

// The CLI command a path under the last `src/cli/commands/` belongs to:
// `deploy` for `src/cli/commands/deploy/label`, `remove` for `src/cli/commands/remove.ts`.
function commandOf(file) {
  return /^(?:.*\/)?src\/cli\/commands\/([^/]+?)(?:\.[cm]?[jt]s)?(?:\/|$)/.exec(file)?.[1];
}

// Visitors calling `check` with the source of each import, re-export, `import()`,
// and `import("...")` type: a string literal, or `null` or another expression for a
// local export or a computed `import()`.
function importSourceVisitors(check) {
  return {
    ImportDeclaration: (node) => check(node.source),
    ExportNamedDeclaration: (node) => check(node.source),
    ExportAllDeclaration: (node) => check(node.source),
    ImportExpression: (node) => check(node.source),
    TSImportType: (node) => check(node.source),
  };
}

// The CLI layers, lowest first, keyed by the first segment of a path under
// `src/cli/` (a directory, or a file's name without its extension). A segment
// no layer lists belongs to the feature layer.
const CLI_LAYERS = [
  {
    name: "foundation",
    segments: [
      "args",
      "crashreport",
      "errors",
      "platform",
      "process",
      "telemetry",
      "ts-hook",
      "ui",
    ],
  },
  { name: "project", segments: ["bundler", "cache", "config", "services"] },
  { name: "feature", segments: [] },
  { name: "command", segments: ["commands"] },
  { name: "entry point", segments: ["lib", "main"] },
];
const FEATURE_LAYER = CLI_LAYERS.findIndex((layer) => layer.name === "feature");

// The layer index and first segment of a path under the last `src/cli/`, or
// undefined for a path outside it.
function cliLayerOf(file) {
  const rest = /^(?:.*\/)?src\/cli\/(.+)$/.exec(file)?.[1];
  if (rest === undefined) return undefined;
  const segment = rest.split("/")[0].replace(/\.[cm]?[jt]s$/, "");
  const listed = CLI_LAYERS.findIndex((layer) => layer.segments.includes(segment));
  return { index: listed === -1 ? FEATURE_LAYER : listed, segment };
}

export default {
  meta: { name: "local" },
  rules: {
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
        const functionTypes = new Set([
          "FunctionDeclaration",
          "FunctionExpression",
          "ArrowFunctionExpression",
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
          const viMocked =
            mocked?.type === "CallExpression" &&
            mocked.callee.type === "MemberExpression" &&
            mocked.callee.object.name === "vi" &&
            mocked.callee.property.name === "mocked";
          return { target: viMocked ? mocked.arguments[0] : mocked, viMocked };
        }
        function isMockedClientFactory(callee) {
          if (callee?.type !== "MemberExpression") return false;
          const { target, viMocked } = mockedTarget(callee.object);
          return viMocked && clientFactories.has(exportedName(target));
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
            "Require logger mock factories in tests to take importOriginal, so the mock keeps the logger module's other exports.",
        },
        messages: {
          factory:
            "Take importOriginal in the logger mock factory and spread its result; a factory without it drops the logger module's other exports, which modules this test imports indirectly may read.",
        },
        schema: [],
      },
      create(context) {
        const loggerModule = "src/cli/ui/logger";
        function specifier(node) {
          const literal = node?.type === "ImportExpression" ? node.source : node;
          return literal?.type === "Literal" && typeof literal.value === "string"
            ? literal.value
            : undefined;
        }
        function isLoggerModule(spec) {
          const imported = importedPath(context, spec);
          return (
            imported !== undefined &&
            (imported === loggerModule || imported.endsWith(`/${loggerModule}`))
          );
        }
        return {
          CallExpression(node) {
            const { callee } = node;
            if (
              callee.type !== "MemberExpression" ||
              callee.computed ||
              callee.object.type !== "Identifier" ||
              callee.object.name !== "vi" ||
              (callee.property.name !== "mock" && callee.property.name !== "doMock")
            ) {
              return;
            }
            const [target, factory] = node.arguments;
            const spec = specifier(target);
            if (spec === undefined || !isLoggerModule(spec)) return;
            if (
              (factory?.type === "ArrowFunctionExpression" ||
                factory?.type === "FunctionExpression") &&
              factory.params.length === 0
            ) {
              context.report({ node: factory, messageId: "factory" });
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
            "Create the directory with tempDir() or tempDirForTest() from @tailor-platform/shared/test-helpers/temp-dir, which give its real path and remove it; pass { parent } for a directory inside the package, and use makeTempDir() only for a directory that outlives the test or sits inside one these helpers remove.",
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
    "no-cross-command-imports": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban importing a module of a CLI command from outside that command, so commands do not depend on each other.",
        },
        messages: {
          crossCommand:
            "This import reaches into the `{{command}}` command. Move the code other modules use out of cli/commands/ into cli/{{command}}/.",
        },
        schema: [],
      },
      create(context) {
        const ownCommand = commandOf(context.filename.replaceAll("\\", "/"));
        function check(source) {
          if (typeof source?.value !== "string") return;
          const imported = importedPath(context, source.value);
          const command = imported === undefined ? undefined : commandOf(imported);
          if (command !== undefined && command !== ownCommand) {
            context.report({ node: source, messageId: "crossCommand", data: { command } });
          }
        }
        return importSourceVisitors(check);
      },
    },
    "cli-layers": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Ban importing a module of a higher CLI layer, so foundation and project-loading code do not depend on features, and features not on commands or entry points.",
        },
        messages: {
          upward:
            "cli/{{from}} is in the {{fromLayer}} layer and must not import cli/{{to}} from the higher {{toLayer}} layer. Move the code both need into a layer both may import.",
        },
        schema: [],
      },
      create(context) {
        const own = cliLayerOf(context.filename.replaceAll("\\", "/"));
        function check(source) {
          if (own === undefined || typeof source?.value !== "string") return;
          const target = cliLayerOf(importedPath(context, source.value) ?? "");
          if (target === undefined || target.index <= own.index) return;
          // local/no-cross-command-imports reports imports into cli/commands/.
          if (target.segment === "commands") return;
          context.report({
            node: source,
            messageId: "upward",
            data: {
              from: own.segment,
              fromLayer: CLI_LAYERS[own.index].name,
              to: target.segment,
              toLayer: CLI_LAYERS[target.index].name,
            },
          });
        }
        return importSourceVisitors(check);
      },
    },
  },
};
