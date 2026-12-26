import { ScalarType } from "@bufbuild/protobuf";
import { arg } from "@politty/zod";
import { z } from "zod";
import { configArg, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { loadConfigFile, type LoadedConfigFile } from "#/cli/config/config-loader";
import { idpConfigList } from "#/cli/config/idp-config";
import { CLIError } from "#/cli/errors/errors";
import { tryLoadWorkspaceId } from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { apiCall } from "./api-call";
import { inspectCommand } from "./inspect";
import { listCommand } from "./list";
import {
  enumerateAllFieldCompletions,
  extractMethodName,
  getMethodDescriptor,
  listMethodChoices,
  resolveLeafField,
} from "./proto-reflect";
import type { DescField } from "@bufbuild/protobuf";

export { apiCall, type ApiCallOptions, type ApiCallResult } from "./api-call";

type NamespacedService = "auth" | "idp" | "db" | "resolver";

function namespacedServiceOf(methodName: string): NamespacedService | undefined {
  if (/Auth|UserProfile/.test(methodName)) return "auth";
  if (/IdP/.test(methodName)) return "idp";
  if (/TailorDB/.test(methodName)) return "db";
  if (/Pipeline/.test(methodName)) return "resolver";
  return undefined;
}

function namespaceCandidates(service: NamespacedService, loaded: LoadedConfigFile): string[] {
  if (loaded.kind === "workspace") return Object.keys(loaded.workspace[service]);
  const { config } = loaded;
  switch (service) {
    case "auth":
      return config.auth ? [config.auth.name] : [];
    case "idp":
      return idpConfigList(config.idp).map(({ name }) => name);
    case "db":
      return Object.keys(config.db ?? {});
    case "resolver":
      return Object.keys(config.resolver ?? {});
  }
}

function resolveNamespaceName(methodName: string, loaded: LoadedConfigFile): string | undefined {
  const service = namespacedServiceOf(methodName);
  if (!service) return undefined;
  const [only, ...others] = namespaceCandidates(service, loaded);
  return others.length === 0 ? only : undefined;
}

/**
 * Parse a JSON body string as a plain object for field injection.
 * Returns undefined for invalid JSON or non-object values (null, arrays, primitives),
 * so callers can fall back to sending the raw string unchanged.
 * @param body - Raw body string
 * @returns Parsed object or undefined
 */
function parseBodyAsObject(body: string): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Set a dotted path on a body object, replacing non-object intermediates as
 * needed. `--field` takes precedence over `--body`, so collisions overwrite.
 * @param obj - The body object to mutate
 * @param path - Dot-split path segments (e.g. ["application", "name"])
 * @param value - Value to assign at the leaf
 */
function setNestedPath(obj: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const key = assertDefined(path[i], "path segment missing");
    const next = cursor[key];
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[assertDefined(path[path.length - 1], "path last segment missing")] = value;
}

/**
 * Coerces a raw `--field` string value to match the leaf proto type so the
 * JSON body sends a properly typed value. Today we only coerce bool — the
 * completion candidates explicitly suggest `=true`/`=false`, so sending the
 * literal string "true" would be a visible mismatch. Other scalars are left
 * as strings: proto JSON accepts string forms for ints/floats/int64/etc.,
 * and we'd rather pass through what the user typed than silently coerce.
 * @param field - The resolved leaf field descriptor, or undefined when the path didn't resolve
 * @param raw - The raw string value after `=`
 * @returns The value to write into the body object
 */
function coerceFieldValue(field: DescField | undefined, raw: string): unknown {
  if (field && field.fieldKind === "scalar" && field.scalar === ScalarType.BOOL) {
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw CLIError({
      code: "API_FIELD_VALUE_INVALID",
      message: `Invalid value for bool field: '${raw}'. Expected 'true' or 'false'.`,
      command: "api",
    });
  }
  return raw;
}

interface ParsedField {
  path: string[];
  value: string;
}

/**
 * Collapse top-level body keys that address a known input field by its
 * protobuf name (snake_case) or JSON name to the field's `localName`. protojson
 * accepts every alias, so converging them here lets the presence checks below
 * reason in a single namespace — otherwise a `--body` written as
 * `{"workspace_id": ...}` slips past the camelCase check and we inject a second
 * `workspaceId`, which the server rejects as a duplicate field. When both forms
 * are present the canonical key wins and the alias is dropped.
 * @param body - The parsed body object to mutate
 * @param fields - The target endpoint's input fields
 * @returns Whether any key was rewritten
 */
export function normalizeBodyFieldKeys(
  body: Record<string, unknown>,
  fields: readonly DescField[],
): boolean {
  const aliasToLocal = new Map<string, string>();
  for (const f of fields) {
    aliasToLocal.set(f.name, f.localName);
    aliasToLocal.set(f.jsonName, f.localName);
  }
  let changed = false;
  for (const key of Object.keys(body)) {
    const local = aliasToLocal.get(key);
    if (!local || local === key) continue;
    if (!Object.hasOwn(body, local)) body[local] = body[key];
    delete body[key];
    changed = true;
  }
  return changed;
}

// Prototype-pollution sinks: `setNestedPath` walks `cursor[key]`, so a
// segment that resolves on `Object.prototype` (e.g. `__proto__`) would let an
// untrusted dotted key mutate the runtime prototype instead of the body.
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

const fieldArg = z.string().transform((val, ctx): ParsedField => {
  const eq = val.indexOf("=");
  if (eq < 0) {
    ctx.addIssue({
      code: "custom",
      message: `Invalid field format: '${val}'. Expected format: 'key=value' or 'a.b.c=value'`,
    });
    return z.NEVER;
  }
  const key = val.slice(0, eq);
  if (key.length === 0) {
    ctx.addIssue({ code: "custom", message: "Field key cannot be empty" });
    return z.NEVER;
  }
  const segments = key.split(".");
  if (segments.some((seg) => seg.length === 0)) {
    ctx.addIssue({
      code: "custom",
      message: `Invalid field key: '${key}'. Dotted segments cannot be empty`,
    });
    return z.NEVER;
  }
  const forbidden = segments.find((seg) => FORBIDDEN_SEGMENTS.has(seg));
  if (forbidden) {
    ctx.addIssue({
      code: "custom",
      message: `Invalid field key: '${key}'. Segment '${forbidden}' is not allowed.`,
    });
    return z.NEVER;
  }
  return { path: segments, value: val.slice(eq + 1) };
});

export const apiCommand = defineAppCommand({
  name: "api",
  description: "Call Tailor Platform API endpoints directly.",
  notes: `Use \`tailor api list\` to enumerate invocable methods and \`tailor api inspect <endpoint>\` to print an endpoint's input message tree (combine with \`--json\` for machine-readable output).

The request body is inferred from the target endpoint's request schema, and commonly required fields are auto-injected so they can be omitted from \`--body\`:

- \`workspaceId\` — resolved from \`-w\` / \`TAILOR_PLATFORM_WORKSPACE_ID\` / the selected profile.
- \`namespaceName\` — resolved from \`tailor.config.ts\` based on the endpoint's service:
  - Auth / UserProfile endpoints use \`auth.name\`.
  - IdP / TailorDB / Pipeline endpoints use the sole configured namespace when exactly one is defined.

Values already present in \`--body\` are never overridden. If no workspace is selected, or no namespace can be resolved (e.g. no config found), the field is left out and the server-side validation error takes precedence. A workspace selection that cannot be used, such as a profile that does not exist, stops the command.

Use \`--field key=value\` (repeatable) to set request body fields without writing JSON. Dotted keys (e.g. \`application.name=foo\`) build nested objects. \`--field\` overrides matching fields in \`--body\` and tab-completes from the endpoint's request schema.`,
  examples: [
    {
      cmd: 'GetApplication -b \'{"applicationName":"app-1"}\'',
      desc: "Call an endpoint; workspaceId is auto-injected.",
    },
    {
      cmd: "GetApplication -f applicationName=app-1",
      desc: "Same as above, using --field instead of --body.",
    },
    {
      cmd: "list",
      desc: "List all invocable OperatorService methods.",
    },
    {
      cmd: "inspect GetApplication",
      desc: "Show the input message tree for an endpoint.",
    },
  ],
  subCommands: {
    list: listCommand,
    inspect: inspectCommand,
  },
  args: z.strictObject({
    ...workspaceArgs,
    ...configArg,
    body: arg(z.string().default("{}"), {
      alias: "b",
      description: "Request body as JSON.",
    }),
    field: arg(fieldArg.array().optional(), {
      alias: "f",
      description:
        "Set a body field as `key=value` (repeatable; dotted keys nest). Overrides --body.",
      completion: {
        custom: {
          expand: {
            dependsOn: ["endpoint"],
            enumerate: ({ endpoint }) =>
              enumerateAllFieldCompletions(extractMethodName(endpoint ?? "")),
          },
        },
      },
    }),
    endpoint: arg(z.string(), {
      positional: true,
      description:
        "API endpoint to call (e.g., 'GetApplication' or 'tailor.v1.OperatorService/GetApplication').",
      completion: { custom: { choices: listMethodChoices() } },
    }),
  }),
  run: async (args) => {
    // Direct API calls can target any OperatorService method, including
    // Create/Update/Delete. Block all of them under a readonly profile rather
    // than try to classify endpoints by name.
    await assertWritable({ profile: args.profile });
    const methodName = extractMethodName(args.endpoint);
    const method = getMethodDescriptor(methodName);

    const parsedBody = parseBodyAsObject(args.body);
    let mutated = false;

    if (args.field && args.field.length > 0) {
      if (!parsedBody) {
        throw CLIError({
          code: "API_OPTIONS_INVALID",
          message: "--field requires --body to be a JSON object (or omitted).",
          command: "api",
        });
      }
      for (const f of args.field) {
        const leaf = method ? resolveLeafField(method.input, f.path) : undefined;
        setNestedPath(parsedBody, f.path, coerceFieldValue(leaf, f.value));
      }
      mutated = true;
    }

    if (parsedBody && method) {
      // Converge any snake_case / JSON aliases to each field's localName first,
      // so the presence checks below operate in a single (camelCase) namespace.
      if (normalizeBodyFieldKeys(parsedBody, method.input.fields)) {
        mutated = true;
      }

      const fieldNames = method.input.fields.map((f) => f.localName);

      if (fieldNames.includes("workspaceId") && !Object.hasOwn(parsedBody, "workspaceId")) {
        const workspaceId = await tryLoadWorkspaceId({
          workspaceId: args["workspace-id"],
          profile: args.profile,
        });
        if (workspaceId) {
          parsedBody.workspaceId = workspaceId;
          mutated = true;
        }
      }

      if (fieldNames.includes("namespaceName") && !Object.hasOwn(parsedBody, "namespaceName")) {
        try {
          const ns = resolveNamespaceName(methodName, await loadConfigFile(args.config));
          if (ns) {
            parsedBody.namespaceName = ns;
            mutated = true;
          }
        } catch {
          // Config not available — skip
        }
      }
    }

    const result = await apiCall({
      profile: args.profile,
      endpoint: args.endpoint,
      body: mutated && parsedBody ? JSON.stringify(parsedBody) : args.body,
    });

    logger.out(JSON.stringify(result.data, null, 2));
  },
});
