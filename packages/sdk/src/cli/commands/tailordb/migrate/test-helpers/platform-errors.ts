import { base64Decode, BinaryWriter, WireType } from "@bufbuild/protobuf/wire";
import { Code, ConnectError } from "@connectrpc/connect";
import type { OperatorClient } from "#/cli/platform/client";

export function preconditionFailureError(
  message: string,
  violationType: string,
  subject: string,
): ConnectError {
  const violation = new BinaryWriter()
    .tag(1, WireType.LengthDelimited)
    .string(violationType)
    .tag(2, WireType.LengthDelimited)
    .string(subject)
    .finish();
  const value = new BinaryWriter().tag(1, WireType.LengthDelimited).bytes(violation).finish();
  return Object.assign(new ConnectError(message, Code.FailedPrecondition), {
    details: [{ type: "google.rpc.PreconditionFailure", value }],
  });
}

export function requiredFieldNullValuesError(): ConnectError {
  return Object.assign(
    new ConnectError(
      'field "note" cannot be updated from non-required to required when records with null values exist',
      Code.FailedPrecondition,
    ),
    {
      details: [
        {
          type: "google.rpc.PreconditionFailure",
          value: base64Decode(
            "ClEKHlJFUVVJUkVEX0ZJRUxEX0hBU19OVUxMX1ZBTFVFUxIEbm90ZRopZmllbGQgIm5vdGUiIGhhcyByZWNvcmRzIHdpdGggbnVsbCB2YWx1ZXM",
          ),
        },
      ],
    },
  );
}

/**
 * Answer the updates of a table whose rows have no value for a field it lacks: the Platform accepts
 * the field as required, and refuses to make it required once the table has it as optional.
 * @param tableName - Table whose rows have no value
 * @param fieldName - Field the table lacks, or has as optional
 * @param hasAsOptional - Whether the table already has the field as optional
 * @returns Implementation of `updateTailorDBType`
 */
export function updateOverMissingValues(
  tableName: string,
  fieldName: string,
  hasAsOptional = false,
): (request: Parameters<OperatorClient["updateTailorDBType"]>[0]) => Promise<object> {
  let optional = hasAsOptional;
  return async ({ tailordbType }) => {
    if (tailordbType?.name !== tableName) return {};
    const required = tailordbType.schema?.fields?.[fieldName]?.required;
    if (required && optional) throw requiredFieldNullValuesError();
    optional = required === false;
    return {};
  };
}

export function enumValueInUseError(): ConnectError {
  return Object.assign(
    new ConnectError(
      'field "kind" cannot remove enum values "Y", "Z" while records hold one or more of them; field "status" cannot remove enum values "B" while records hold one or more of them',
      Code.FailedPrecondition,
    ),
    {
      details: [
        {
          type: "google.rpc.PreconditionFailure",
          value: base64Decode(
            "ClIKEUVOVU1fVkFMVUVfSU5fVVNFEgRraW5kGjdmaWVsZCAia2luZCIgaGFzIHJlY29yZHMgdGhhdCBob2xkIGEgcmVtb3ZlZCBlbnVtIHZhbHVlClYKEUVOVU1fVkFMVUVfSU5fVVNFEgZzdGF0dXMaOWZpZWxkICJzdGF0dXMiIGhhcyByZWNvcmRzIHRoYXQgaG9sZCBhIHJlbW92ZWQgZW51bSB2YWx1ZQ",
          ),
        },
      ],
    },
  );
}
