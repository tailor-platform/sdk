import { createHash } from "node:crypto";
import { assertParsableExpression } from "#/utils/script-expr";
import { tailorPrincipalMap } from "./field";
import { PRINCIPAL_VAR } from "./hook-args-object";

// Platform-injected record map for table-level hook/validate scripts.
const INPUT = "_input";
const NEW_RECORD = "_newRecord";
const OLD_RECORD = "_oldRecord";
// Shared operation timestamp bound once per script execution.
const NOW = "_now";

const SOURCE_HASH_PREFIX = "// @sdk-source-hash:";

// The Platform stores a date or time only from a `YYYY-MM-DD` or `HH:mm` string.
const NOW_EXPRESSIONS = new Map([
  ["datetime", NOW],
  ["date", `${NOW}.toISOString().slice(0, 10)`],
  ["time", `${NOW}.toISOString().slice(11, 16)`],
]);

type HookOperation = "create" | "update";

interface ScriptRef {
  expr: string;
}

/**
 * Minimal structural shape shared by parser `OperatorFieldConfig` and migration
 * `SnapshotFieldConfig`. Only the parts needed to aggregate table-level scripts.
 */
export interface ScriptFieldConfig {
  type: string;
  required?: boolean | undefined;
  array?: boolean | undefined;
  hooks?:
    | {
        create?: ScriptRef | undefined;
        update?: ScriptRef | undefined;
      }
    | undefined;
  validate?: { script?: ScriptRef | undefined; errorMessage: string }[] | undefined;
  default?: unknown;
  fields?: Record<string, ScriptFieldConfig> | undefined;
}

export interface TypeScripts {
  typeHook?: { create?: ScriptRef | undefined; update?: ScriptRef | undefined } | undefined;
  typeValidate?: { create?: ScriptRef | undefined; update?: ScriptRef | undefined } | undefined;
}

const key = (name: string) => JSON.stringify(name);

const isNestedType = (config: ScriptFieldConfig): boolean =>
  config.type === "nested" && config.fields !== undefined;

const HAS = "__has";
const HAS_DECL = ` const ${HAS} = (o, k) => Object.prototype.hasOwnProperty.call(o, k);`;
const FILL = "__fill";
const FILL_DECL = ` const ${FILL} = (r, s) => { const o = Object.assign({}, r); for (const [k, f, a] of s) { let v = Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined; if (v === undefined) v = null; else if (f && v !== null) v = a ? (Array.isArray(v) ? v.map((e) => (e == null ? e : ${FILL}(e, f))) : v) : ${FILL}(v, f); Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true }); } return o; };`;

type RecordShape = [name: string, fields?: RecordShape, array?: boolean][];

function recordShape(fields: Record<string, ScriptFieldConfig>): RecordShape {
  return Object.entries(fields).map(([name, config]): RecordShape[number] =>
    isNestedType(config) && config.fields
      ? [name, recordShape(config.fields), !!config.array]
      : [name],
  );
}

function filledRecordExpr(recordExpr: string, fields: Record<string, ScriptFieldConfig>): string {
  const shape = recordShape(fields);
  if (!Object.hasOwn(fields, "id")) shape.unshift(["id"]);
  return `(${recordExpr} == null ? null : ${FILL}(${recordExpr}, ${JSON.stringify(shape)}))`;
}

function collectFieldScriptSources(fields: Record<string, ScriptFieldConfig>): [string, unknown][] {
  const entries: [string, unknown][] = [];

  for (const [name, config] of Object.entries(fields).toSorted(([a], [b]) =>
    a.localeCompare(b, "en"),
  )) {
    const data: Record<string, unknown> = {};

    if (config.hooks?.create?.expr) data.hc = config.hooks.create.expr;
    if (config.hooks?.update?.expr) data.hu = config.hooks.update.expr;
    if (config.validate?.some((v) => v.script?.expr)) {
      data.v = config.validate
        .filter((v) => v.script?.expr)
        .map((v) => [v.script?.expr, v.errorMessage]);
    }
    if (config.default !== undefined) {
      data.d = config.default instanceof Date ? config.default.toISOString() : config.default;
      data.t = config.type;
    }

    if (config.fields) {
      const nested = collectFieldScriptSources(config.fields);
      if (nested.length > 0) {
        data.f = nested;
        data.a = !!config.array;
      }
    }

    if (Object.keys(data).length > 0) {
      entries.push([name, data]);
    }
  }

  return entries;
}

interface ComputeSourceScriptHashOptions {
  typeHookExpr?: { create?: string | undefined; update?: string | undefined } | undefined;
  typeValidateExpr?: string | undefined;
}

export function computeSourceScriptHash(
  fields: Record<string, ScriptFieldConfig>,
  options?: ComputeSourceScriptHashOptions,
): string | undefined {
  const fieldSources = collectFieldScriptSources(fields);
  const hasTypeScripts =
    fieldSources.length > 0 ||
    options?.typeHookExpr?.create ||
    options?.typeHookExpr?.update ||
    options?.typeValidateExpr;

  if (!hasTypeScripts) return undefined;

  const payload: unknown[] = [fieldSources];
  if (options?.typeHookExpr?.create) payload.push(["thc", options.typeHookExpr.create]);
  if (options?.typeHookExpr?.update) payload.push(["thu", options.typeHookExpr.update]);
  if (options?.typeValidateExpr) payload.push(["tve", options.typeValidateExpr]);

  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

export function extractSourceScriptHash(expr: string): string | undefined {
  const match = expr.match(/\/\/ @sdk-source-hash:([0-9a-f]+)\s*$/);
  return match?.[1];
}

function serializeDefault(value: unknown, fieldType: string): string {
  const nowExpression = NOW_EXPRESSIONS.get(fieldType);
  if (value === "now" && nowExpression !== undefined) return nowExpression;
  if (value instanceof Date) return `new Date(${JSON.stringify(value.toISOString())})`;
  return JSON.stringify(value);
}

/**
 * Build the object literal that reconstructs one record level with hook
 * overrides and defaults applied.  For create, defaults are appended as
 * `?? defaultValue` after the hook expression (field hook → default).
 * Returns null when no field under this level has a hook or default for
 * the operation.
 * @param {Record<string, ScriptFieldConfig>} fields - Field configurations
 * @param {string} accessExpr - JS expression to access the parent object
 * @param {string} oldAccessExpr - JS expression to access the old record parent
 * @param {HookOperation} operation - Hook operation type
 * @param {boolean} nested - Whether building inside a nested field (rejects defaults)
 * @param {string} recordAccessExpr - Parent record after applying input replacements
 * @returns {string | null} Object literal expression or null
 */
function buildHookObject(
  fields: Record<string, ScriptFieldConfig>,
  accessExpr: string,
  oldAccessExpr: string,
  operation: HookOperation,
  nested = false,
  recordAccessExpr = accessExpr,
): string | null {
  const parts: string[] = [];

  for (const [name, config] of Object.entries(fields)) {
    const access = `${accessExpr}[${key(name)}]`;
    const oldAccess = `${oldAccessExpr}?.[${key(name)}]`;
    if (isNestedType(config) && config.fields) {
      const recordAccess = `${recordAccessExpr}[${key(name)}]`;
      if (config.array) {
        const inner = buildHookObject(
          config.fields,
          operation === "update" ? "(__arrInput === undefined ? {} : __el)" : "__el",
          operation === "update" ? "(__arrInput === undefined ? __el : undefined)" : "undefined",
          operation,
          true,
          "__el",
        );
        if (inner !== null) {
          const mapped = `${recordAccess}.map((__el) => Object.assign({}, __el, ${inner}))`;
          // Replacement arrays have no element identity; only omitted arrays retain prior elements.
          const result = operation === "update" ? `((__arrInput) => ${mapped})(${access})` : mapped;
          parts.push(`${key(name)}: ${recordAccess} == null ? ${recordAccess} : ${result}`);
        }
      } else {
        const inner = buildHookObject(
          config.fields,
          `(${access} || {})`,
          oldAccess,
          operation,
          true,
          `(${recordAccess} || {})`,
        );
        if (inner !== null) {
          parts.push(
            `${key(name)}: ${recordAccess} == null ? ${recordAccess} : Object.assign({}, ${recordAccess}, ${inner})`,
          );
        }
      }
      continue;
    }

    const hook = config.hooks?.[operation];
    if (nested && config.default !== undefined) {
      throw new Error(`.default() cannot be used on nested inner field "${name}"`);
    }
    const hasDefault = operation === "create" && config.default !== undefined;

    if (hook && hasDefault) {
      parts.push(
        `${key(name)}: ((_value) => (${hook.expr}))(${access}) ?? ${serializeDefault(config.default, config.type)}`,
      );
    } else if (hook && operation === "create") {
      parts.push(`${key(name)}: ((_value) => (${hook.expr}))(${access})`);
    } else if (hook) {
      parts.push(
        `${key(name)}: ((_value, _oldValue) => (${hook.expr}))(${access}, ${oldAccess} ?? null)`,
      );
    } else if (hasDefault) {
      parts.push(`${key(name)}: ${access} ?? ${serializeDefault(config.default, config.type)}`);
    }
  }

  if (parts.length === 0) return null;
  return `{ ${parts.join(", ")} }`;
}

/**
 * Build validation statements for one record level.
 * Each leaf field with validators contributes a block that runs every
 * validator and records all failing messages keyed by dotted field path.
 * @param {Record<string, ScriptFieldConfig>} fields - Field configurations
 * @param {string} accessExpr - JS expression to access the parent object
 * @param {string} keyPrefix - JavaScript expression for the error-key prefix
 * @param {number} arrayDepth - Array nesting depth used to name index variables
 * @returns {string[]} Array of validation statement strings
 */
function buildValidateStatements(
  fields: Record<string, ScriptFieldConfig>,
  accessExpr: string,
  keyPrefix: string,
  arrayDepth = 0,
): string[] {
  const statements: string[] = [];

  for (const [name, config] of Object.entries(fields)) {
    const access = `${accessExpr}[${key(name)}]`;
    const present = `${HAS}(${accessExpr}, ${key(name)})`;
    const fieldPath = keyPrefix ? `${keyPrefix} + ${key(`.${name}`)}` : key(name);

    const validators = (config.validate ?? []).filter((v) => v.script?.expr);
    if (validators.length > 0) {
      const checks = validators
        .map(
          (v) =>
            `{ const __r = (${v.script?.expr}); if (typeof __r === "string") { __errs[${fieldPath}] = __r; } }`,
        )
        .join("\n");
      // The Platform reports a required field's null itself, after these scripts run.
      const runs = config.required === false ? present : `${present} && ${access} != null`;
      statements.push(`if (${runs}) { const _value = ${access};\n${checks}\n}`);
    }

    if (isNestedType(config) && config.fields) {
      if (config.array) {
        const indexVar = arrayDepth === 0 ? "__idx" : `__idx${arrayDepth}`;
        const elementPath = `${fieldPath} + "[" + ${indexVar} + "]"`;
        const innerParts = buildValidateStatements(
          config.fields,
          "__el",
          elementPath,
          arrayDepth + 1,
        );
        if (innerParts.length > 0) {
          statements.push(
            `if (${present}) (${access} || []).forEach((__el, ${indexVar}) => {\n${innerParts.join("\n")}\n});`,
          );
        }
      } else {
        const nested = buildValidateStatements(config.fields, access, fieldPath, arrayDepth);
        if (nested.length > 0) {
          statements.push(`if (${present} && ${access} != null) {\n${nested.join("\n")}\n}`);
        }
      }
    }
  }

  return statements;
}

function principalDeclIfReferenced(...exprs: (string | undefined)[]): string {
  return exprs.some((expr) => expr?.includes(PRINCIPAL_VAR))
    ? ` const ${PRINCIPAL_VAR} = (${tailorPrincipalMap});`
    : "";
}

function fillDeclIfReferenced(...exprs: string[]): string {
  return exprs.some((expr) => expr.includes(`${FILL}(`)) ? FILL_DECL : "";
}

function wrapHook(objectExpr: string): string {
  return `((_invoker) => { const ${NOW} = new Date();${principalDeclIfReferenced(objectExpr)}${fillDeclIfReferenced(objectExpr)} return ${objectExpr}; })(typeof _invoker !== "undefined" ? _invoker : undefined)`;
}

function wrapValidate(statements: string[], typeValidateExpr?: string): string {
  const issuesFn = typeValidateExpr ? " const __issues = (f, m) => { __errs[f] = m; };" : "";
  const principalDecl = principalDeclIfReferenced(typeValidateExpr, ...statements);
  const hasDecl = statements.length > 0 ? HAS_DECL : "";
  const typeValidateStmt = typeValidateExpr ? ` ${typeValidateExpr};` : "";
  return `((_invoker) => { const __errs = {};${issuesFn}${principalDecl}${hasDecl}${fillDeclIfReferenced(typeValidateStmt)}\n${statements.join("\n")}${typeValidateStmt}\nreturn __errs; })(typeof _invoker !== "undefined" ? _invoker : undefined)`;
}

/**
 * Bind `_newRecord` and `_oldRecord` for a table-level validate or update hook
 * expression to copies holding null for every field the record lacks.
 * @param expr - Table-level validate or update hook expression
 * @param fields - Field configurations of the table
 * @param names - Record variables the expression reads
 * @returns Expression reading the filled records
 */
function withFilledRecords(
  expr: string,
  fields: Record<string, ScriptFieldConfig>,
  names: readonly string[],
): string {
  const args = names.map((name) => filledRecordExpr(name, fields));
  return `((${names.join(", ")}) => ${expr})(${args.join(", ")})`;
}

interface BuildTypeScriptsOptions {
  typeHookExpr?: { create?: string | undefined; update?: string | undefined } | undefined;
  typeValidateExpr?: string | undefined;
  /** Original fields to hash when execution requires compatibility transformations. */
  sourceFields?: Record<string, ScriptFieldConfig> | undefined;
}

/**
 * Aggregate every field's create/update hook, default, and validate into
 * table-level scripts.  Hooks compute a single shared timestamp (`now`) per
 * operation, so all fields touched in one create/update observe the same
 * instant.  Defaults are applied after hooks on create only.  Validators
 * run with the same rules on create and update.
 * @param fields - Per-field script configuration
 * @param options - Optional table-level hook/validate expressions
 * @returns Aggregated table-level scripts
 */
export function buildTypeScripts(
  fields: Record<string, ScriptFieldConfig>,
  options?: BuildTypeScriptsOptions,
): TypeScripts {
  const result: TypeScripts = {};
  const typeHookExpr = options?.typeHookExpr;
  const typeValidateExpr = options?.typeValidateExpr;

  const hash = computeSourceScriptHash(options?.sourceFields ?? fields, options);
  const hashSuffix = hash ? ` ${SOURCE_HASH_PREFIX}${hash}` : "";

  const hook: { create?: ScriptRef | undefined; update?: ScriptRef | undefined } = {};
  for (const operation of ["create", "update"] as const) {
    const perFieldExpr = buildHookObject(
      fields,
      INPUT,
      OLD_RECORD,
      operation,
      false,
      operation === "update" ? `Object.assign({}, ${OLD_RECORD}, ${INPUT})` : INPUT,
    );
    const rawTypeLevelExpr = typeHookExpr?.[operation];
    const typeLevelExpr =
      rawTypeLevelExpr && operation === "update"
        ? withFilledRecords(rawTypeLevelExpr, fields, [OLD_RECORD])
        : rawTypeLevelExpr;
    let expr: string | undefined;
    if (perFieldExpr !== null && typeLevelExpr) {
      const principalDecl = principalDeclIfReferenced(perFieldExpr, typeLevelExpr);
      expr = `((_invoker) => { const ${NOW} = new Date();${principalDecl}${fillDeclIfReferenced(typeLevelExpr)} const __fl = ${perFieldExpr}; return Object.assign({}, __fl, ((${INPUT}) => ${typeLevelExpr})(Object.assign({}, ${INPUT}, __fl))); })(typeof _invoker !== "undefined" ? _invoker : undefined)`;
    } else if (typeLevelExpr) {
      expr = wrapHook(typeLevelExpr);
    } else if (perFieldExpr !== null) {
      expr = wrapHook(perFieldExpr);
    }

    if (expr) {
      hook[operation] = { expr: assertParsableExpression(expr, "table hook") + hashSuffix };
    }
  }
  if (hook.create || hook.update) {
    result.typeHook = hook;
  }

  const statements = buildValidateStatements(fields, NEW_RECORD, "");
  if (statements.length > 0 || typeValidateExpr) {
    const filledTypeValidateExpr =
      typeValidateExpr && withFilledRecords(typeValidateExpr, fields, [NEW_RECORD, OLD_RECORD]);
    const expr =
      assertParsableExpression(wrapValidate(statements, filledTypeValidateExpr), "table validate") +
      hashSuffix;
    result.typeValidate = { create: { expr }, update: { expr } };
  }

  return result;
}
