import {
  create,
  createRegistry,
  type DescField,
  type DescMessage,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import { usedTypes } from "@bufbuild/protobuf/reflect";
import { createValidator, type Validator } from "@bufbuild/protovalidate";

const validators = new Map<string, Validator>();

// A validator's CEL environment snapshots its registry at construction, leaving types the
// validator discovers later unresolvable in CEL. Message-level rules that name a
// fully-qualified enum — AuthOAuth2Client's `browser_client_cannot_require_dpop` — then fail
// with "unresolved attribute", so seed each schema's registry with its transitive types.
/**
 * The validator that checks a request message against the Platform's rules for it.
 * @param schema - Request message schema
 * @returns A validator cached per message type
 */
export function validatorFor(schema: DescMessage): Validator {
  const cached = validators.get(schema.typeName);
  if (cached) {
    return cached;
  }
  const validator = createValidator({ registry: createRegistry(schema, ...usedTypes(schema)) });
  validators.set(schema.typeName, validator);
  return validator;
}

/** A field of a Platform request, by the fields leading to it from the request, outermost first. */
export type RequestFieldPath = readonly [DescField, ...DescField[]];

/** A Platform rule a value breaks when sent in a request field. */
export type RequestFieldViolation = {
  message: string;
  /** Whether the rule is about a map key rather than its value. */
  forKey: boolean;
  /** The map key or list index the rule is about, when the field is a map or list. */
  key?: string | number | bigint | boolean | undefined;
};

/**
 * Check a value against the Platform's rules for the request field it is sent in.
 * @param path - The request field
 * @param value - The field's value, in the shape `create()` takes for it
 * @returns The rules of that field the value breaks; rules of other fields are left out
 */
export function requestFieldViolations(
  path: RequestFieldPath,
  value: unknown,
): RequestFieldViolation[] {
  const schema = path[0].parent;
  const init = path.reduceRight<unknown>((inner, field) => ({ [field.localName]: inner }), value);
  const message = create(schema, init as MessageInitShape<DescMessage>);
  const result = validatorFor(schema).validate(schema, message);
  if (result.kind === "error") {
    throw result.error;
  }
  if (result.kind === "valid") {
    return [];
  }
  return result.violations
    .filter((violation) => path.every((field, index) => violation.field[index] === field))
    .map((violation) => {
      const sub = violation.field[path.length];
      const key =
        sub?.kind === "map_sub" ? sub.key : sub?.kind === "list_sub" ? sub.index : undefined;
      return { message: violation.message, forKey: violation.forKey, key };
    });
}
