import { describe, expect, test } from "vitest";
import {
  IdPUserAuthPolicySchema,
  IdPSchema,
  IdPGqlOperationsSchema,
  IdPEmailConfigSchema,
} from "./schema";

const TEST_PERMISSION = {
  create: [],
  read: [],
  update: [],
  delete: [],
  sendPasswordResetEmail: [],
};

describe("IdPUserAuthPolicySchema validation", () => {
  test.each([
    [
      "valid password policy configuration",
      {
        passwordRequireUppercase: true,
        passwordRequireLowercase: true,
        passwordRequireNonAlphanumeric: true,
        passwordRequireNumeric: true,
        passwordMinLength: 10,
        passwordMaxLength: 20,
      },
    ],
    ["minimum password length", { passwordMinLength: 6 }],
    ["maximum password length", { passwordMaxLength: 4096 }],
    ["passwordMinLength at its maximum (30)", { passwordMinLength: 30 }],
    ["passwordMaxLength at its minimum (6)", { passwordMaxLength: 6 }],
  ])("accepts %s", (_name, policy) => {
    expect(() => IdPUserAuthPolicySchema.parse(policy)).not.toThrow();
  });

  test.each([
    [
      "passwordMinLength below minimum (5)",
      { passwordMinLength: 5 },
      "passwordMinLength must be 0 (default) or between 6 and 30 (write 0 by omitting passwordMinLength)",
    ],
    [
      "passwordMinLength above maximum (31)",
      { passwordMinLength: 31 },
      "passwordMinLength must be 0 (default) or between 6 and 30 (write 0 by omitting passwordMinLength)",
    ],
    [
      "passwordMaxLength below minimum (5)",
      { passwordMaxLength: 5 },
      "passwordMaxLength must be 0 (default) or between 6 and 4096 (write 0 by omitting passwordMaxLength)",
    ],
    [
      "passwordMaxLength above maximum (4097)",
      { passwordMaxLength: 4097 },
      "passwordMaxLength must be 0 (default) or between 6 and 4096 (write 0 by omitting passwordMaxLength)",
    ],
    [
      "when passwordMinLength > passwordMaxLength",
      { passwordMinLength: 20, passwordMaxLength: 10 },
      "passwordMinLength must be less than or equal to passwordMaxLength",
    ],
  ])("rejects %s", (_name, policy, message) => {
    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(message);
  });

  test("accepts when passwordMinLength equals passwordMaxLength", () => {
    const policy = {
      passwordMinLength: 10,
      passwordMaxLength: 10,
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).not.toThrow();
  });

  test("returns undefined for unspecified fields (allows platform defaults)", () => {
    const result = IdPUserAuthPolicySchema.parse({});
    expect(result).toEqual({});
    expect(result.useNonEmailIdentifier).toBeUndefined();
    expect(result.allowSelfPasswordReset).toBeUndefined();
    expect(result.passwordRequireUppercase).toBeUndefined();
    expect(result.passwordRequireLowercase).toBeUndefined();
    expect(result.passwordRequireNonAlphanumeric).toBeUndefined();
    expect(result.passwordRequireNumeric).toBeUndefined();
    expect(result.passwordMinLength).toBeUndefined();
    expect(result.passwordMaxLength).toBeUndefined();
    expect(result.allowedEmailDomains).toBeUndefined();
    expect(result.allowGoogleOauth).toBeUndefined();
    expect(result.allowMicrosoftOauth).toBeUndefined();
    expect(result.disablePasswordAuth).toBeUndefined();
  });

  test.each([
    [[], []],
    [
      ["example.com", "corp.example.com", "test.org"],
      ["example.com", "corp.example.com", "test.org"],
    ],
  ])("accepts allowedEmailDomains %j", (allowedEmailDomains, expected) => {
    const result = IdPUserAuthPolicySchema.parse({ allowedEmailDomains });
    expect(result.allowedEmailDomains).toEqual(expected);
  });

  test.each([
    ["the all-domains entry on its own", ["*"]],
    ["a single hostname", ["example.com"]],
    ["a hostname with a mixed-case label", ["Corp.Example.com"]],
    ["a single-label hostname", ["localhost"]],
    ["a hostname with digits and hyphens", ["my-corp-1.example.co.jp"]],
    ["100 entries", Array.from({ length: 100 }, (_, i) => `d${i}.example.com`)],
  ])("accepts allowedEmailDomains with %s", (_name, allowedEmailDomains) => {
    const result = IdPUserAuthPolicySchema.parse({ allowedEmailDomains });
    expect(result.allowedEmailDomains).toEqual(allowedEmailDomains);
  });

  test.each([
    [
      "a padded all-domains entry alongside a hostname",
      [" *", "example.com"],
      "must be a hostname without a trailing dot, or * to allow all email domains",
    ],
    [
      "a wildcard subdomain",
      ["*.example.com"],
      "must be a hostname without a trailing dot, or * to allow all email domains",
    ],
    [
      "a padded hostname",
      [" example.com "],
      "must be a hostname without a trailing dot, or * to allow all email domains",
    ],
    [
      "a trailing dot",
      ["example.com."],
      "must be a hostname without a trailing dot, or * to allow all email domains",
    ],
    [
      "an email address",
      ["user@example.com"],
      "must be a hostname without a trailing dot, or * to allow all email domains",
    ],
    [
      "a label starting with a hyphen",
      ["-example.com"],
      "must be a hostname without a trailing dot, or * to allow all email domains",
    ],
    ["a duplicated hostname", ["example.com", "example.com"], "must contain unique items"],
    [
      "a hostname duplicated in another case",
      ["Example.com", "example.com"],
      "entries must be unique",
    ],
    [
      "101 entries",
      Array.from({ length: 101 }, (_, i) => `d${i}.example.com`),
      "must contain no more than 100 item(s)",
    ],
  ])("rejects allowedEmailDomains with %s", (_name, allowedEmailDomains, message) => {
    expect(() => IdPUserAuthPolicySchema.parse({ allowedEmailDomains })).toThrow(message);
  });

  test.each([["allowGoogleOauth"], ["allowMicrosoftOauth"]])(
    "names the all-domains entry in the %s guidance",
    (flag) => {
      // ZodError.message serializes the issues as JSON, so the quotes in the
      // guidance survive only when read off the issue itself.
      const result = IdPUserAuthPolicySchema.safeParse({ [flag]: true, disablePasswordAuth: true });

      expect(result.success).toBe(false);
      expect(result.error?.issues.map((issue) => issue.message)).toContain(
        `allowedEmailDomains must be set when ${flag} is true (["*"] to allow every domain)`,
      );
    },
  );

  test.each([["allowGoogleOauth"], ["allowMicrosoftOauth"]])(
    "accepts %s with the all-domains entry",
    (flag) => {
      const policy = {
        [flag]: true,
        allowedEmailDomains: ["*"],
        disablePasswordAuth: true,
      };

      expect(() => IdPUserAuthPolicySchema.parse(policy)).not.toThrow();
    },
  );

  test("rejects the all-domains entry when useNonEmailIdentifier is true", () => {
    const policy = {
      useNonEmailIdentifier: true,
      allowedEmailDomains: ["*"],
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(
      "allowedEmailDomains cannot be set when useNonEmailIdentifier is true",
    );
  });

  test("accepts empty allowedEmailDomains when useNonEmailIdentifier is true", () => {
    const policy = {
      useNonEmailIdentifier: true,
      allowedEmailDomains: [],
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).not.toThrow();
  });

  test("accepts allowedEmailDomains when useNonEmailIdentifier is false", () => {
    const policy = {
      useNonEmailIdentifier: false,
      allowedEmailDomains: ["example.com"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowedEmailDomains).toEqual(["example.com"]);
  });

  test("accepts allowGoogleOauth as false", () => {
    const policy = {
      allowGoogleOauth: false,
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowGoogleOauth).toBe(false);
  });

  test("accepts allowGoogleOauth false when useNonEmailIdentifier is true", () => {
    const policy = {
      useNonEmailIdentifier: true,
      allowGoogleOauth: false,
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).not.toThrow();
  });

  test("accepts allowGoogleOauth when useNonEmailIdentifier is false", () => {
    const policy = {
      useNonEmailIdentifier: false,
      allowGoogleOauth: true,
      allowedEmailDomains: ["example.com"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowGoogleOauth).toBe(true);
  });

  test.each([[undefined], [[]]])(
    "rejects allowGoogleOauth when allowedEmailDomains is %s",
    (allowedEmailDomains) => {
      const policy = {
        allowGoogleOauth: true,
        ...(allowedEmailDomains !== undefined && { allowedEmailDomains }),
      };

      expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(
        "allowedEmailDomains must be set when allowGoogleOauth is true",
      );
    },
  );

  test("accepts allowMicrosoftOauth as false", () => {
    const policy = {
      allowMicrosoftOauth: false,
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowMicrosoftOauth).toBe(false);
  });

  test("accepts allowMicrosoftOauth false when useNonEmailIdentifier is true", () => {
    const policy = {
      useNonEmailIdentifier: true,
      allowMicrosoftOauth: false,
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).not.toThrow();
  });

  test("accepts allowMicrosoftOauth when useNonEmailIdentifier is false", () => {
    const policy = {
      useNonEmailIdentifier: false,
      allowMicrosoftOauth: true,
      allowedEmailDomains: ["example.com"],
      disablePasswordAuth: true,
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowMicrosoftOauth).toBe(true);
  });

  test.each([
    [
      "disablePasswordAuth is not set",
      { allowMicrosoftOauth: true, allowedEmailDomains: ["example.com"] },
      "allowMicrosoftOauth requires disablePasswordAuth to be enabled",
    ],
    [
      "disablePasswordAuth is false",
      {
        allowMicrosoftOauth: true,
        allowedEmailDomains: ["example.com"],
        disablePasswordAuth: false,
      },
      "allowMicrosoftOauth requires disablePasswordAuth to be enabled",
    ],
    [
      "allowedEmailDomains is not set",
      { allowMicrosoftOauth: true },
      "allowedEmailDomains must be set when allowMicrosoftOauth is true",
    ],
    [
      "allowedEmailDomains is empty",
      { allowMicrosoftOauth: true, allowedEmailDomains: [] },
      "allowedEmailDomains must be set when allowMicrosoftOauth is true",
    ],
  ])("rejects allowMicrosoftOauth when %s", (_name, policy, message) => {
    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(message);
  });

  test("accepts disablePasswordAuth as true when allowGoogleOauth is true", () => {
    const policy = {
      disablePasswordAuth: true,
      allowGoogleOauth: true,
      allowedEmailDomains: ["example.com"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.disablePasswordAuth).toBe(true);
  });

  test("accepts disablePasswordAuth as true when allowMicrosoftOauth is true", () => {
    const policy = {
      disablePasswordAuth: true,
      allowMicrosoftOauth: true,
      allowedEmailDomains: ["example.com"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.disablePasswordAuth).toBe(true);
  });

  test("accepts disablePasswordAuth as false", () => {
    const policy = {
      disablePasswordAuth: false,
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.disablePasswordAuth).toBe(false);
  });

  test.each([
    ["allowGoogleOauth is not set", { disablePasswordAuth: true }],
    ["allowGoogleOauth is false", { disablePasswordAuth: true, allowGoogleOauth: false }],
  ])("rejects disablePasswordAuth when %s", (_name, policy) => {
    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(
      "disablePasswordAuth requires allowGoogleOauth or allowMicrosoftOauth to be enabled",
    );
  });

  test.each([
    [
      "disablePasswordAuth when allowSelfPasswordReset is false",
      {
        disablePasswordAuth: true,
        allowGoogleOauth: true,
        allowedEmailDomains: ["example.com"],
        allowSelfPasswordReset: false,
      },
    ],
    [
      "allowSelfPasswordReset when disablePasswordAuth is not set",
      { allowSelfPasswordReset: true },
    ],
  ])("accepts %s", (_name, policy) => {
    const result = IdPUserAuthPolicySchema.safeParse(policy);
    expect(result.error?.issues).toBeUndefined();
    expect(result.data).toEqual(policy);
  });

  test("accepts partial password policy configuration", () => {
    const policy = {
      passwordRequireUppercase: true,
      passwordMinLength: 8,
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.passwordRequireUppercase).toBe(true);
    expect(result.passwordMinLength).toBe(8);
    expect(result.passwordRequireLowercase).toBeUndefined();
    expect(result.passwordMaxLength).toBeUndefined();
  });

  test("accepts enableMfa with allowedReturnOrigins", () => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: ["https://app.example.com"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.enableMfa).toBe(true);
    expect(result.allowedReturnOrigins).toEqual(["https://app.example.com"]);
  });

  test.each([[undefined], [[]]])(
    "rejects enableMfa with allowedReturnOrigins %s",
    (allowedReturnOrigins) => {
      const policy = {
        enableMfa: true,
        ...(allowedReturnOrigins !== undefined && { allowedReturnOrigins }),
      };

      expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(
        "enableMfa requires allowedReturnOrigins to list at least one origin",
      );
    },
  );

  test("accepts requireMfa with enableMfa and allowedReturnOrigins", () => {
    const policy = {
      enableMfa: true,
      requireMfa: true,
      allowedReturnOrigins: ["https://app.example.com"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.requireMfa).toBe(true);
  });

  test.each([
    ["without enableMfa", { requireMfa: true }],
    ["when enableMfa is false", { enableMfa: false, requireMfa: true }],
  ])("rejects requireMfa %s", (_name, policy) => {
    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow(
      "requireMfa requires enableMfa to be enabled",
    );
  });

  test("accepts allowedReturnOrigins with http origins", () => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: ["http://localhost:3000", "https://app.example.com:8443"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowedReturnOrigins).toEqual([
      "http://localhost:3000",
      "https://app.example.com:8443",
    ]);
  });

  test.each([
    ["non-http scheme", "ftp://app.example.com"],
    ["path component", "https://app.example.com/return"],
    ["query string", "https://app.example.com?foo=bar"],
    [":url placeholder followed by a path", "my-frontend:url/return"],
    ["a typo'd literal origin ending in :url", "https://app.example.com:url"],
    [":url placeholder using invalid slug", "My_Frontend:url"],
  ])("rejects allowedReturnOrigins with %s", (_name, origin) => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: [origin],
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow("must be an http(s) origin");
  });

  test("accepts allowedReturnOrigins with static-website :url placeholder", () => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: ["my-frontend:url"],
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.allowedReturnOrigins).toEqual(["my-frontend:url"]);
  });

  test("accepts mfaIssuer", () => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: ["https://app.example.com"],
      mfaIssuer: "My App",
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.mfaIssuer).toBe("My App");
  });

  test("rejects mfaIssuer exceeding 64 characters", () => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: ["https://app.example.com"],
      mfaIssuer: "a".repeat(65),
    };

    expect(() => IdPUserAuthPolicySchema.parse(policy)).toThrow("must be at most 64 characters");
  });

  test("accepts mfaIssuer at exactly 64 characters", () => {
    const policy = {
      enableMfa: true,
      allowedReturnOrigins: ["https://app.example.com"],
      mfaIssuer: "a".repeat(64),
    };

    const result = IdPUserAuthPolicySchema.parse(policy);
    expect(result.mfaIssuer).toHaveLength(64);
  });
});

describe("IdPSchema validation", () => {
  test.each([
    [true, true],
    [false, false],
    [undefined, undefined],
  ])("accepts publishEvents as %s", (publishEvents, expected) => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
      ...(publishEvents !== undefined && { publishEvents }),
    };

    const result = IdPSchema.parse(config);
    expect(result.publishEvents).toBe(expected);
  });

  test("rejects the legacy publishUserEvents key", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
      publishUserEvents: true,
    };

    expect(() => IdPSchema.parse(config)).toThrow("publishUserEvents");
  });

  test("accepts gqlOperations with all fields", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
      gqlOperations: {
        create: true,
        update: true,
        delete: true,
        read: true,
        sendPasswordResetEmail: true,
        requestMfaSettingsUrl: true,
        unenrollMfa: true,
      },
    };

    const result = IdPSchema.parse(config);
    expect(result.gqlOperations?.create).toBe(true);
    expect(result.gqlOperations?.update).toBe(true);
    expect(result.gqlOperations?.delete).toBe(true);
    expect(result.gqlOperations?.read).toBe(true);
    expect(result.gqlOperations?.sendPasswordResetEmail).toBe(true);
    expect(result.gqlOperations?.requestMfaSettingsUrl).toBe(true);
    expect(result.gqlOperations?.unenrollMfa).toBe(true);
  });

  test("accepts missing gqlOperations", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
    };

    const result = IdPSchema.parse(config);
    expect(result.gqlOperations).toBeUndefined();
  });

  test.each([
    ["the shortest name", "abc"],
    ["a name with a hyphen", "client-1"],
    ["a name starting and ending with digits", "0a0"],
    ["a 63-character name", "a".repeat(63)],
  ])("accepts %s as a client name", (_label, clientName) => {
    const config = { name: "test-idp", clients: [clientName] };

    expect(IdPSchema.parse(config).clients).toEqual([clientName]);
  });

  test.each([
    ["an empty name", ""],
    ["a one-character name", "x"],
    ["a two-character name", "c1"],
    ["a name starting with a hyphen", "-ab"],
    ["a name ending with a hyphen", "ab-"],
    ["an uppercase name", "Client"],
    ["a name with an underscore", "my_client"],
    ["a 64-character name", "a".repeat(64)],
  ])("rejects %s as a client name", (_label, clientName) => {
    const config = { name: "test-idp", clients: ["client-1", clientName] };

    expect(() => IdPSchema.parse(config)).toThrow("3-63 lowercase letters, digits, or hyphens");
  });
});

describe("IdPGqlOperationsSchema validation", () => {
  test("accepts empty object", () => {
    const result = IdPGqlOperationsSchema.parse({});
    expect(result.create).toBeUndefined();
    expect(result.update).toBeUndefined();
    expect(result.delete).toBeUndefined();
    expect(result.read).toBeUndefined();
    expect(result.sendPasswordResetEmail).toBeUndefined();
    expect(result.requestMfaSettingsUrl).toBeUndefined();
    expect(result.unenrollMfa).toBeUndefined();
  });

  test.each([true, false])("accepts all fields as %s", (value) => {
    const config = {
      create: value,
      update: value,
      delete: value,
      read: value,
      sendPasswordResetEmail: value,
      requestMfaSettingsUrl: value,
      unenrollMfa: value,
    };

    const result = IdPGqlOperationsSchema.parse(config);
    expect(result.create).toBe(value);
    expect(result.update).toBe(value);
    expect(result.delete).toBe(value);
    expect(result.read).toBe(value);
    expect(result.sendPasswordResetEmail).toBe(value);
    expect(result.requestMfaSettingsUrl).toBe(value);
    expect(result.unenrollMfa).toBe(value);
  });

  test("accepts partial configuration", () => {
    const config = {
      create: true,
      read: false,
    };

    const result = IdPGqlOperationsSchema.parse(config);
    expect(result.create).toBe(true);
    expect(result.read).toBe(false);
    expect(result.update).toBeUndefined();
    expect(result.delete).toBeUndefined();
    expect(result.sendPasswordResetEmail).toBeUndefined();
    expect(result.requestMfaSettingsUrl).toBeUndefined();
    expect(result.unenrollMfa).toBeUndefined();
  });

  test("accepts 'query' alias and normalizes to read-only mode", () => {
    const result = IdPGqlOperationsSchema.parse("query");
    expect(result.create).toBe(false);
    expect(result.update).toBe(false);
    expect(result.delete).toBe(false);
    expect(result.read).toBe(true);
    expect(result.sendPasswordResetEmail).toBe(false);
    expect(result.requestMfaSettingsUrl).toBe(true);
    expect(result.unenrollMfa).toBe(false);
  });
});

describe("IdPEmailConfigSchema validation", () => {
  test("accepts valid email config", () => {
    const result = IdPEmailConfigSchema.parse({
      fromName: "My App",
      passwordResetSubject: "Reset your password",
    });
    expect(result.fromName).toBe("My App");
    expect(result.passwordResetSubject).toBe("Reset your password");
  });

  test("accepts partial config", () => {
    const result = IdPEmailConfigSchema.parse({ fromName: "My App" });
    expect(result.fromName).toBe("My App");
    expect(result.passwordResetSubject).toBeUndefined();
  });

  test("accepts empty object", () => {
    const result = IdPEmailConfigSchema.parse({});
    expect(result.fromName).toBeUndefined();
    expect(result.passwordResetSubject).toBeUndefined();
  });

  test.each([
    ["fromName", "fromName" as const],
    ["passwordResetSubject", "passwordResetSubject" as const],
  ])("rejects %s exceeding 200 characters", (_name, field) => {
    expect(() => IdPEmailConfigSchema.parse({ [field]: "a".repeat(201) })).toThrow(
      "must be at most 200 characters",
    );
  });

  test("rejects fromName containing newline characters", () => {
    expect(() => IdPEmailConfigSchema.parse({ fromName: "My\nApp" })).toThrow(
      "must not contain newline characters",
    );
    expect(() => IdPEmailConfigSchema.parse({ fromName: "My\rApp" })).toThrow(
      "must not contain newline characters",
    );
  });

  test("rejects passwordResetSubject containing newline characters", () => {
    expect(() =>
      IdPEmailConfigSchema.parse({ passwordResetSubject: "Reset\nyour password" }),
    ).toThrow("must not contain newline characters");
  });

  test("accepts fromName at exactly 200 characters", () => {
    const result = IdPEmailConfigSchema.parse({ fromName: "a".repeat(200) });
    expect(result.fromName).toHaveLength(200);
  });
});

describe("IdPSchema emailConfig tests", () => {
  test("accepts emailConfig in IdPSchema", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
      emailConfig: {
        fromName: "My App",
        passwordResetSubject: "Reset your password",
      },
    };

    const result = IdPSchema.parse(config);
    expect(result.emailConfig?.fromName).toBe("My App");
    expect(result.emailConfig?.passwordResetSubject).toBe("Reset your password");
  });

  test("accepts missing emailConfig", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
    };

    const result = IdPSchema.parse(config);
    expect(result.emailConfig).toBeUndefined();
  });

  test("rejects invalid emailConfig in IdPSchema", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
      emailConfig: {
        fromName: "a".repeat(201),
      },
    };

    expect(() => IdPSchema.parse(config)).toThrow("must be at most 200 characters");
  });
});

describe("IdPSchema permission tests", () => {
  test("accepts permission with all 5 actions", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      permission: {
        create: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
        read: [{ conditions: [[{ user: "_loggedIn" }, "=", true]], permit: true }],
        update: [
          { conditions: [[{ newIdpUser: "name" }, "!=", { oldIdpUser: "name" }]], permit: true },
        ],
        delete: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
        sendPasswordResetEmail: [{ conditions: [], permit: true }],
        unenrollMfa: [{ conditions: [[{ user: "role" }, "=", "ADMIN"]], permit: true }],
      },
    };

    const result = IdPSchema.parse(config);
    expect(result.permission).toBeDefined();
    expect(result.permission!.create).toHaveLength(1);
    expect(result.permission!.sendPasswordResetEmail).toHaveLength(1);
  });

  test("accepts missing permission", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
    };

    const result = IdPSchema.parse(config);
    expect(result.permission).toBeUndefined();
  });

  test("accepts permission with array shorthand format", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      permission: {
        create: [[{ user: "role" }, "=", "ADMIN"]],
        read: [[{ user: "role" }, "=", "ADMIN"]],
        update: [[{ user: "role" }, "=", "ADMIN"]],
        delete: [[{ user: "role" }, "=", "ADMIN"]],
        sendPasswordResetEmail: [[{ user: "role" }, "=", "ADMIN"]],
        unenrollMfa: [[{ user: "role" }, "=", "ADMIN"]],
      },
    };

    const result = IdPSchema.parse(config);
    expect(result.permission).toBeDefined();
  });

  test("accepts permission omitting unenrollMfa when enableMfa is not set", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
        sendPasswordResetEmail: [],
      },
    };

    expect(() => IdPSchema.parse(config)).not.toThrow();
  });

  test("rejects permission omitting unenrollMfa when enableMfa is true", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      userAuthPolicy: {
        enableMfa: true,
        allowedReturnOrigins: ["https://app.example.com"],
      },
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
        sendPasswordResetEmail: [],
      },
    };

    expect(() => IdPSchema.parse(config)).toThrow(
      "permission.unenrollMfa must be set explicitly when userAuthPolicy.enableMfa is true",
    );
  });

  test("rejects enableMfa: true when permission is omitted entirely", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      userAuthPolicy: {
        enableMfa: true,
        allowedReturnOrigins: ["https://app.example.com"],
      },
    };

    expect(() => IdPSchema.parse(config)).toThrow(
      "permission.unenrollMfa must be set explicitly when userAuthPolicy.enableMfa is true",
    );
  });

  test.each([
    ["gqlOperations.unenrollMfa is false", { unenrollMfa: false }],
    ["gqlOperations is the 'query' alias", "query" as const],
  ])(
    "accepts permission omitting unenrollMfa when %s and enableMfa is true",
    (_name, gqlOperations) => {
      const config = {
        name: "test-idp",
        clients: ["client-1"],
        userAuthPolicy: {
          enableMfa: true,
          allowedReturnOrigins: ["https://app.example.com"],
        },
        gqlOperations,
        permission: {
          create: [],
          read: [],
          update: [],
          delete: [],
          sendPasswordResetEmail: [],
        },
      };

      expect(() => IdPSchema.parse(config)).not.toThrow();
    },
  );

  test("accepts permission with explicit empty unenrollMfa when enableMfa is true", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      userAuthPolicy: {
        enableMfa: true,
        allowedReturnOrigins: ["https://app.example.com"],
      },
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
        sendPasswordResetEmail: [],
        unenrollMfa: [],
      },
    };

    expect(() => IdPSchema.parse(config)).not.toThrow();
  });

  test("accepts permission with in/not in operators", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      permission: {
        create: [{ conditions: [[{ user: "role" }, "in", ["ADMIN", "MANAGER"]]], permit: true }],
        read: [{ conditions: [[{ user: "role" }, "not in", ["GUEST"]]], permit: true }],
        update: [],
        delete: [],
        sendPasswordResetEmail: [],
        unenrollMfa: [],
      },
    };

    const result = IdPSchema.parse(config);
    expect(result.permission).toBeDefined();
  });

  test("rejects permission omitting sendPasswordResetEmail when password auth is enabled", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
      },
    };

    expect(() => IdPSchema.parse(config)).toThrow(
      "permission.sendPasswordResetEmail must be set explicitly when password authentication is enabled",
    );
  });

  test("accepts permission omitting sendPasswordResetEmail when disablePasswordAuth is true", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      userAuthPolicy: {
        disablePasswordAuth: true,
        allowGoogleOauth: true,
        allowedEmailDomains: ["example.com"],
      },
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
      },
    };

    expect(() => IdPSchema.parse(config)).not.toThrow();
  });

  test("accepts permission with explicit empty sendPasswordResetEmail", () => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
        sendPasswordResetEmail: [],
      },
    };

    expect(() => IdPSchema.parse(config)).not.toThrow();
  });

  test.each([
    ["gqlOperations.sendPasswordResetEmail is false", { sendPasswordResetEmail: false }],
    ["gqlOperations is the 'query' alias", "query" as const],
  ])("accepts permission omitting sendPasswordResetEmail when %s", (_name, gqlOperations) => {
    const config = {
      name: "test-idp",
      clients: ["client-1"],
      gqlOperations,
      permission: {
        create: [],
        read: [],
        update: [],
        delete: [],
      },
    };

    expect(() => IdPSchema.parse(config)).not.toThrow();
  });
});

describe("IdPSchema gqlOperations alias tests", () => {
  test("'query' alias works with other IdP config options", () => {
    const config = {
      name: "test-idp",
      permission: TEST_PERMISSION,
      clients: ["client-1"],
      lang: "en" as const,
      publishEvents: true,
      gqlOperations: "query" as const,
    };

    const result = IdPSchema.parse(config);
    expect(result.lang).toBe("en");
    expect(result.publishEvents).toBe(true);
    expect(result.gqlOperations?.read).toBe(true);
    expect(result.gqlOperations?.create).toBe(false);
    expect(result.gqlOperations?.requestMfaSettingsUrl).toBe(true);
    expect(result.gqlOperations?.unenrollMfa).toBe(false);
  });
});

describe("IdPUserAuthPolicySchema against the Platform's rules", () => {
  const issuesOf = (policy: object) =>
    IdPUserAuthPolicySchema.safeParse({ allowedEmailDomains: ["*"], ...policy }).error?.issues.map(
      ({ path, message }) => ({ path, message }),
    );

  test.each([["123"], ["1.2.3.4"]])("rejects the email domain %s", (domain) => {
    expect(issuesOf({ allowedEmailDomains: [domain] })).toEqual([
      {
        path: ["allowedEmailDomains", 0],
        message: "must be a hostname without a trailing dot, or * to allow all email domains",
      },
    ]);
  });

  test.each([
    [
      "51 origins",
      Array.from({ length: 51 }, (_, i) => `https://app${i}.example.com`),
      { path: ["allowedReturnOrigins"], message: "must contain no more than 50 item(s)" },
    ],
    [
      "a repeated origin",
      ["https://app.example.com", "https://app.example.com"],
      { path: ["allowedReturnOrigins"], message: "repeated value must contain unique items" },
    ],
    [
      "an origin over 253 characters",
      [`https://${"a".repeat(246)}.com`],
      { path: ["allowedReturnOrigins", 0], message: "must be at most 253 characters" },
    ],
  ])("rejects allowedReturnOrigins with %s", (_name, allowedReturnOrigins, issue) => {
    expect(issuesOf({ enableMfa: true, allowedReturnOrigins })).toEqual([issue]);
  });

  test("accepts a placeholder for each of two static websites", () => {
    expect(
      issuesOf({ enableMfa: true, allowedReturnOrigins: ["site-a:url", "site-b:url"] }),
    ).toBeUndefined();
  });

  test.each([["passwordMinLength"], ["passwordMaxLength"]])(
    "rejects a %s of 0, which the Platform turns into its default",
    (key) => {
      expect(issuesOf({ [key]: 0 })).toEqual([
        { path: [key], message: `${key} must not be 0; omit it to use the default` },
      ]);
    },
  );
});

describe("IdPUserAuthPolicySchema reports each policy rule at the setting it is about", () => {
  const issue = (key: string, message: string) => ({ path: [key], message });
  const allDomains = (flag: string) =>
    `allowedEmailDomains must be set when ${flag} is true (["*"] to allow every domain)`;

  test.each([
    [
      { allowedEmailDomains: ["*"], passwordMinLength: 20, passwordMaxLength: 10 },
      [
        issue(
          "passwordMinLength",
          "passwordMinLength must be less than or equal to passwordMaxLength",
        ),
      ],
    ],
    [
      { useNonEmailIdentifier: true, allowedEmailDomains: ["example.com"] },
      [
        issue(
          "allowedEmailDomains",
          "allowedEmailDomains cannot be set when useNonEmailIdentifier is true",
        ),
      ],
    ],
    [
      { allowedEmailDomains: ["*", "example.com"] },
      [
        issue(
          "allowedEmailDomains",
          "allowedEmailDomains cannot contain other entries when * is set",
        ),
      ],
    ],
    [
      { useNonEmailIdentifier: true, allowGoogleOauth: true },
      [
        issue(
          "allowGoogleOauth",
          "allowGoogleOauth cannot be enabled when useNonEmailIdentifier is true",
        ),
        issue("allowGoogleOauth", allDomains("allowGoogleOauth")),
      ],
    ],
    [{ allowGoogleOauth: true }, [issue("allowGoogleOauth", allDomains("allowGoogleOauth"))]],
    [
      { useNonEmailIdentifier: true, allowMicrosoftOauth: true },
      [
        issue(
          "allowMicrosoftOauth",
          "allowMicrosoftOauth cannot be enabled when useNonEmailIdentifier is true",
        ),
        issue(
          "allowMicrosoftOauth",
          "allowMicrosoftOauth requires disablePasswordAuth to be enabled",
        ),
        issue("allowMicrosoftOauth", allDomains("allowMicrosoftOauth")),
      ],
    ],
    [
      { allowedEmailDomains: ["*"], disablePasswordAuth: true },
      [
        issue(
          "disablePasswordAuth",
          "disablePasswordAuth requires allowGoogleOauth or allowMicrosoftOauth to be enabled",
        ),
      ],
    ],
    [
      {
        disablePasswordAuth: true,
        allowGoogleOauth: true,
        allowedEmailDomains: ["example.com"],
        allowSelfPasswordReset: true,
      },
      [
        issue(
          "disablePasswordAuth",
          "allowSelfPasswordReset cannot be enabled when disablePasswordAuth is true",
        ),
      ],
    ],
    [
      { allowedEmailDomains: ["*"], requireMfa: true },
      [issue("requireMfa", "requireMfa requires enableMfa to be enabled")],
    ],
    [
      { allowedEmailDomains: ["*"], enableMfa: true },
      [
        issue(
          "enableMfa",
          "enableMfa requires allowedReturnOrigins to list at least one origin so /mfa/settings has a valid return target",
        ),
      ],
    ],
    [
      { allowedEmailDomains: ["*"], passwordMinLength: -1 },
      [
        issue(
          "passwordMinLength",
          "passwordMinLength must be 0 (default) or between 6 and 30 (write 0 by omitting passwordMinLength)",
        ),
      ],
    ],
  ])("%o", (policy, issues) => {
    const result = IdPUserAuthPolicySchema.safeParse(policy);

    expect(result.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual(issues);
  });
});
