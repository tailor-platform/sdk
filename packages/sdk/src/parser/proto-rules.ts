import {
  create,
  createRegistry,
  type DescField,
  type DescFile,
  type DescMessage,
  type MessageInitShape,
  setExtension,
} from "@bufbuild/protobuf";
import { FieldOptionsSchema } from "@bufbuild/protobuf/wkt";
import { createValidator, type Validator } from "@bufbuild/protovalidate";
import {
  field as fieldRules,
  FieldRulesSchema,
} from "@bufbuild/protovalidate/gen/buf/validate/validate_pb.js";
import { ScriptSchema } from "@tailor-platform/tailor-proto/resource_pb";
import { file_tailor_v1_service } from "@tailor-platform/tailor-proto/service_pb";
import { MAX_SCRIPT_LENGTH } from "#/utils/script-expr";
import type { z } from "zod";

function withDependencies(file: DescFile, seen = new Set<DescFile>()): DescFile[] {
  if (seen.has(file)) {
    return [];
  }
  seen.add(file);
  return [file, ...file.dependencies.flatMap((dependency) => withDependencies(dependency, seen))];
}

// The Platform checks this rule too, but its public API definition leaves it out.
function limitScriptLength(): void {
  const { proto } = ScriptSchema.field.expr;
  proto.options ??= create(FieldOptionsSchema);
  const string = { maxLen: BigInt(MAX_SCRIPT_LENGTH) };
  setExtension(
    proto.options,
    fieldRules,
    create(FieldRulesSchema, { type: { case: "string", value: string } }),
  );
}

let validator: Validator | undefined;

// A validator's CEL environment snapshots its registry at construction, leaving types the
// validator discovers later unresolvable in CEL. Message-level rules that name a
// fully-qualified enum — AuthOAuth2Client's `browser_client_cannot_require_dpop` — then fail
// with "unresolved attribute", so the one validator holds every type of the Platform's API.
/**
 * The validator that checks a request message against the Platform's rules for it.
 * @returns A validator shared by every request type
 */
export function requestValidator(): Validator {
  if (!validator) {
    limitScriptLength();
    validator = createValidator({
      registry: createRegistry(...withDependencies(file_tailor_v1_service)),
    });
  }
  return validator;
}

/** A field of a Platform request, by the fields leading to it from the request, outermost first. */
export type RequestFieldPath = readonly [DescField, ...DescField[]];

/** A Platform rule a value breaks when sent in a request field. */
export type RequestFieldViolation = {
  ruleId: string;
  message: string;
  /** Whether the rule is about a map key rather than its value. */
  forKey: boolean;
  /** Where below the field the rule applies: nested field names, list indices, and map keys. */
  path: (string | number)[];
};

/**
 * Check a value against the Platform's rules for the request field it is sent in.
 * @param field - The request field
 * @param value - The field's value, in the shape `create()` takes for it
 * @returns The rules of that field the value breaks; rules of other fields are left out
 */
export function requestFieldViolations(
  field: RequestFieldPath,
  value: unknown,
): RequestFieldViolation[] {
  const schema = field[0].parent;
  const init = field.reduceRight<unknown>((inner, desc) => ({ [desc.localName]: inner }), value);
  const message = create(schema, init as MessageInitShape<DescMessage>);
  const result = requestValidator().validate(schema, message);
  if (result.kind === "error") {
    throw result.error;
  }
  if (result.kind === "valid") {
    return [];
  }
  return result.violations
    .filter((violation) => field.every((desc, index) => violation.field[index] === desc))
    .map((violation) => ({
      ruleId: violation.ruleId,
      message: violation.message,
      forKey: violation.forKey,
      path: violation.field.slice(field.length).flatMap((step): (string | number)[] => {
        switch (step.kind) {
          case "field":
            return [step.localName];
          case "list_sub":
            return [step.index];
          case "map_sub":
            return [String(step.key)];
          default:
            return [];
        }
      }),
    }));
}

const patternMessage = (pattern: string) => `does not match regex pattern \`${pattern}\``;

// protovalidate states a pattern rule as the raw regex. A pattern the Platform changes is no
// longer listed and falls back to protovalidate's own message.
const RULE_DESCRIPTIONS: ReadonlyMap<string, string> = new Map([
  [
    patternMessage("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$"),
    "must be 3-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
  ],
  [
    patternMessage("^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$"),
    "must be 3-30 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
  ],
  [
    patternMessage("^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$"),
    "must be 2-63 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
  ],
  [
    patternMessage("^[A-Z][a-zA-Z0-9]{0,62}$"),
    "must be 1-63 ASCII letters or digits, starting with an uppercase letter",
  ],
  [patternMessage("^[a-z][0-9a-zA-Z]{0,62}$"), "must be a TailorDB field name"],
  [patternMessage("^[a-z][a-z0-9-]{4,28}[a-z0-9]$"), "must be a Google Cloud project ID"],
  [patternMessage("^[a-zA-Z0-9_]+$"), "must be letters, digits, or underscores"],
  [
    patternMessage("^[a-zA-Z_][a-zA-Z0-9_]{0,63}$"),
    "must be 1-64 letters, digits, or underscores, not starting with a digit",
  ],
  [
    patternMessage("^[a-z0-9][a-z0-9_:.-]{0,62}[a-z0-9*]$"),
    "must be 2-64 lowercase letters, digits, or _ : . -, starting with a letter or digit and ending with a letter, a digit, or a trailing *",
  ],
  [
    patternMessage("^https?://[a-zA-Z0-9.-]+(:[0-9]+)?$"),
    'must be an http(s) origin like "https://app.example.com" (scheme + host + optional port, no path/query/fragment) or a static-website placeholder like "<name>:url"',
  ],
  [patternMessage("^[^\\r\\n]*$"), "must not contain newline characters"],
]);

/**
 * The message to show for a violated Platform rule.
 * @param violation - The violation
 * @returns A description of the rule in words when one is known, otherwise protovalidate's message
 */
export function describeViolation(violation: RequestFieldViolation): string {
  return RULE_DESCRIPTIONS.get(violation.message) ?? violation.message;
}

/** How a config value is checked against a request field it is sent in. */
export type RequestFieldCheck<T> = {
  field: RequestFieldPath;
  /** The field's value for a config value, when it is not the config value itself. */
  toFieldValue?: ((value: T) => unknown) | undefined;
  /** Whether a violation is left to a later check. */
  skip?: ((violation: RequestFieldViolation) => boolean) | undefined;
  /** Where the config value sits in the value being refined, when it is not that value itself. */
  at?: PropertyKey[] | undefined;
  /** For a message field: the config key of each of its fields whose key differs from its name. */
  configKeys?: Readonly<Record<string, string>> | undefined;
  /** For a message field: the config key each of its message-level rules is reported at, by id. */
  ruleKeys?: Readonly<Record<string, string>> | undefined;
  /** Guidance appended to the message of a rule, by id. */
  hints?: Readonly<Record<string, string>> | undefined;
};

/**
 * Add an issue for each Platform rule a config value breaks in a request field. Field names in
 * the Platform's messages and paths are replaced by the config keys the user writes.
 * @param ctx - Refinement context of the config value
 * @param value - The config value
 * @param check - The request field and how the value reaches it
 */
export function addRequestFieldIssues<T>(
  ctx: z.RefinementCtx,
  value: T,
  check: RequestFieldCheck<T>,
): void {
  const fieldValue = check.toFieldValue ? check.toFieldValue(value) : value;
  const keyOf = (localName: string) => check.configKeys?.[localName] ?? localName;
  const subFields = check.field[check.field.length - 1]?.message?.fields ?? [];
  for (const violation of requestFieldViolations(check.field, fieldValue)) {
    if (check.skip?.(violation)) {
      continue;
    }
    const ruleKey = violation.path.length === 0 ? check.ruleKeys?.[violation.ruleId] : undefined;
    const path =
      ruleKey === undefined
        ? violation.path.map((step) => (typeof step === "string" ? keyOf(step) : step))
        : [ruleKey];
    const hint = check.hints?.[violation.ruleId];
    const described = subFields.reduce(
      (text, field) => text.replace(new RegExp(`\\b${field.name}\\b`, "g"), keyOf(field.localName)),
      describeViolation(violation),
    );
    const message = hint === undefined ? described : `${described} (${hint})`;
    ctx.addIssue({ code: "custom", path: [...(check.at ?? []), ...path], message });
  }
}

/**
 * Accept only config values the Platform accepts in a request field.
 * @param schema - Schema of the config value
 * @param field - The request field the value is sent in
 * @returns The schema with the field's rules added
 */
export function withRequestFieldRules<S extends z.ZodType>(schema: S, field: RequestFieldPath): S {
  return schema.superRefine((value, ctx) => {
    addRequestFieldIssues(ctx, value, { field });
  });
}
