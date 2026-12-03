import { describe, expect, test } from "vitest";
import { hasImplicitAllEmailDomains } from "./email-domains";

describe("hasImplicitAllEmailDomains", () => {
  test.each([
    ["the policy is omitted", undefined],
    ["the policy sets no email domains", {}],
    [
      "allowedEmailDomains is empty and useNonEmailIdentifier is false",
      { useNonEmailIdentifier: false, allowedEmailDomains: [] },
    ],
  ])("reports that %s", (_name, policy) => {
    expect(hasImplicitAllEmailDomains(policy)).toBe(true);
  });

  test.each([
    ["a hostname is listed", { allowedEmailDomains: ["example.com"] }],
    ["the all-domains entry is listed", { allowedEmailDomains: ["*"] }],
    ["useNonEmailIdentifier is true", { useNonEmailIdentifier: true }],
    [
      "useNonEmailIdentifier is true and allowedEmailDomains is empty",
      { useNonEmailIdentifier: true, allowedEmailDomains: [] },
    ],
  ])("does not report that %s", (_name, policy) => {
    expect(hasImplicitAllEmailDomains(policy)).toBe(false);
  });
});
