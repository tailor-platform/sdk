import {
  createPermissionNormalizer,
  loggedInValue,
  TAILORDB_PERMISSION_OPERATORS,
} from "@tailor-platform/shared/permission";
import { Linter } from "eslint";
import { describe, expect, test } from "vitest";
import plugin from "../index.js";
import { runRuleTests } from "./test-helpers.js";

const RULE = "no-unconditional-permit";
const UNCONDITIONAL_ENTRY =
  "This permission entry permits access without any conditions; add conditions or remove it.";

const LOGGED_IN = '[[{ user: "_loggedIn" }, "=", true]]';

function loggedInWrite(actions: string): string {
  return `This GraphQL permission entry and the record permission let every logged-in user ${actions} any record; limit this entry, or the record permission's allow entry, to the users who may, since a deny entry stops only what its conditions match.`;
}

function sharedLoggedInWrite(actions: string): string {
  return `This GraphQL permission entry lets every logged-in user ${actions} any record of a table that uses it, unless the table's \`.permission()\` limits them; limit this entry to the users who may, since a deny entry stops only what its conditions match.`;
}

function unsafeConstant(name: string): string {
  return `${name} grants access unconditionally; define restrictive permission conditions instead.`;
}

describe.each([
  "unsafeAllowAllTypePermission",
  "unsafeAllowAllGqlPermission",
  "unsafeAllowAllIdPPermission",
])("rejects any use of %s", (name) => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: `import { ${name} } from "@tailor-platform/sdk";\nexport const defaultPermission = ${name};`,
        errors: [unsafeConstant(name)],
      },
    ],
  });
});

describe("rejects an unsafe constant re-exported from the module once", () => {
  const code =
    'import { unsafeAllowAllTypePermission as permission } from "@tailor-platform/sdk";\nexport { permission };';

  runRuleTests(RULE, {
    invalid: [{ code, errors: [unsafeConstant("unsafeAllowAllTypePermission")] }],
  });

  test("under ESLint", () => {
    const messages = new Linter().verify(
      code,
      [{ plugins: { "tailor-sdk": plugin }, rules: { [`tailor-sdk/${RULE}`]: "error" } }],
      { filename: "fixture.js" },
    );

    expect(messages.map(({ message }) => message)).toEqual([
      unsafeConstant("unsafeAllowAllTypePermission"),
    ]);
  });
});

describe("rejects unconditional entries in defineIdp permissions", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: 'import { defineIdp } from "@tailor-platform/sdk";\nexport const idp = defineIdp("my-idp", { clients: [], permission: { create: [], read: [], update: [], delete: [], sendPasswordResetEmail: [{ conditions: [], permit: true }] } });',
        errors: [UNCONDITIONAL_ENTRY],
      },
    ],
  });
});

describe.each(["type", "table"])("on db.%s", (factory) => {
  describe("rejects the unsafe constants through aliases and namespaces", () => {
    runRuleTests(RULE, {
      invalid: [
        {
          code: `import { db, unsafeAllowAllTypePermission as allowAll } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission(allowAll);`,
          errors: [unsafeConstant("unsafeAllowAllTypePermission")],
        },
        {
          code: 'import * as sdk from "@tailor-platform/sdk";\nexport const permission = sdk.unsafeAllowAllGqlPermission;',
          errors: [unsafeConstant("unsafeAllowAllGqlPermission")],
        },
      ],
    });
  });

  describe("rejects unconditional entries in database permissions", () => {
    runRuleTests(RULE, {
      invalid: [
        {
          code: `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [{ conditions: [], permit: true }], read: [], update: [], delete: [] });`,
          errors: [UNCONDITIONAL_ENTRY],
        },
      ],
    });
  });

  describe("rejects unconditional gql policies on chained calls", () => {
    runRuleTests(RULE, {
      invalid: [
        {
          code: `import { db } from "@tailor-platform/sdk";\nconst gql = [{ conditions: [], actions: "all", permit: true }];\nexport const user = db.${factory}("User", {}).features({ gqlOperations: "query" }).gqlPermission(gql);`,
          errors: [UNCONDITIONAL_ENTRY],
        },
      ],
    });
  });

  describe("rejects unconditional entries via same-file constants and stored receivers", () => {
    runRuleTests(RULE, {
      invalid: [
        {
          code: `import { db } from "@tailor-platform/sdk";\nconst permission = { create: [{ conditions: [], permit: true }], read: [], update: [], delete: [] };\nconst user = db.${factory}("User", {});\nexport const typed = user.permission(permission);`,
          errors: [UNCONDITIONAL_ENTRY],
        },
      ],
    });
  });

  describe.each([
    [
      "permission",
      "{ create: [{ conditions: [], permit: true }], read: [], update: [], delete: [] }",
    ],
    ["gqlPermission", '[{ conditions: [], actions: "all", permit: true }]'],
  ])("rejects unconditional %s entries through aliases and namespaces", (method, permission) => {
    runRuleTests(RULE, {
      invalid: [
        {
          code: `import { db as database } from "@tailor-platform/sdk";\nexport const user = database.${factory}("User", {}).features({ gqlOperations: "query" }).${method}(${permission});`,
          errors: [UNCONDITIONAL_ENTRY],
        },
        {
          code: `import * as sdk from "@tailor-platform/sdk";\nexport const user = sdk.db.${factory}("User", {}).${method}(${permission});`,
          errors: [UNCONDITIONAL_ENTRY],
        },
      ],
    });
  });

  describe("rejects unconditional shorthand entries", () => {
    runRuleTests(RULE, {
      invalid: [
        {
          code: `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [[]], read: [], update: [], delete: [] });`,
          errors: [UNCONDITIONAL_ENTRY],
        },
        {
          code: `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [[true]], read: [], update: [], delete: [] });`,
          errors: [UNCONDITIONAL_ENTRY],
        },
      ],
    });
  });

  describe("accepts conditional shorthand entries and empty action lists", () => {
    runRuleTests(RULE, {
      valid: [
        `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [[{ user: "role" }, "=", "MANAGER"]], read: [], update: [], delete: [] });`,
        `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [[false]], read: [], update: [], delete: [] });`,
        `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).gqlPermission([]);`,
      ],
    });
  });

  describe("accepts conditional and deny entries", () => {
    runRuleTests(RULE, {
      valid: [
        `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [{ conditions: [[{ user: "role" }, "=", "MANAGER"]], permit: true }], read: [], update: [], delete: [] });`,
        `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [{ conditions: [], permit: false }], read: [], update: [], delete: [] });`,
        `import { db } from "@tailor-platform/sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [{ conditions: [] }], read: [], update: [], delete: [] });`,
      ],
    });
  });

  describe("ignores unrelated APIs and other packages", () => {
    runRuleTests(RULE, {
      valid: [
        `import { db } from "another-sdk";\nexport const user = db.${factory}("User", {}).permission({ create: [{ conditions: [], permit: true }], read: [], update: [], delete: [] });`,
        'import { client } from "@tailor-platform/sdk";\nexport const value = client.permission({ conditions: [], permit: true });',
        'import { unsafeAllowAllTypePermission } from "another-sdk";\nexport const permission = unsafeAllowAllTypePermission;',
      ],
    });
  });
});

describe("rejects unconditional entries in exported permissions", () => {
  const RECORD = "{ create: [{ conditions: [], permit: true }], read: [], update: [], delete: [] }";
  const GQL = '[{ conditions: [], actions: "all", permit: true }]';

  runRuleTests(RULE, {
    invalid: [
      `export const permission = ${RECORD} as const;`,
      `export const permission = ${GQL} as const;`,
      `const permission = ${RECORD};\nexport { permission as shared };`,
      `const permission = ${GQL};\nexport default permission;`,
      `export default ${RECORD};`,
      "const open = [{ conditions: [], permit: true }] as const;\nexport const permission = { create: open, read: list, update: [...shared], delete: make() };",
      `import { db } from "@tailor-platform/sdk";\nexport const permission = ${RECORD};\nexport const user = db.table("User", {}).permission(permission);\nexport const post = db.table("Post", {}).permission(permission);`,
    ].map((code) => ({ code, errors: [UNCONDITIONAL_ENTRY] })),
    valid: [
      `const permission = ${RECORD};`,
      `export function permission() { return ${RECORD}; }`,
      'export { permission } from "./permissions";',
      "export const rule = { create: [{ conditions: [], permit: true }] };",
      "export const rules = [{ conditions: [], permit: true }];",
      "export const list = [];",
    ],
  });
});

describe("rejects logged-in-only GraphQL writes on open tables", () => {
  const OPEN = `{ create: [${LOGGED_IN}], read: [${LOGGED_IN}], update: [${LOGGED_IN}], delete: [${LOGGED_IN}] }`;
  const table = (record: string, gql: string, rest = "") =>
    `import { db } from "@tailor-platform/sdk";\nconst role = [{ user: "role" }, "=", "admin"];\nexport const user = db.table("User", {}).permission(${record}).gqlPermission(${gql})${rest};`;
  const entry = (actions: string, conditions = LOGGED_IN) =>
    `[{ conditions: ${conditions}, actions: ${actions}, permit: true }]`;

  runRuleTests(RULE, {
    invalid: [
      { code: table(OPEN, entry('"all"')), errors: [loggedInWrite("create, update, and delete")] },
      {
        code: table(
          `{ create: [${LOGGED_IN}, shared], read: [], update: [], delete: [] }`,
          entry('"all"'),
        ),
        errors: [loggedInWrite("create")],
      },
      {
        code: table(
          '{ create: [[{ user: "_loggedIn" }, "=", true], [{ oldRecord: "locked" }, "=", false]], read: [], update: [], delete: [] }',
          entry('"all"'),
        ),
        errors: [loggedInWrite("create")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: ${LOGGED_IN}, actions: ["bulkUpsert"], permit: false }]`,
        ),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: ["bulkUpsert"], permit: true }, { conditions: ${LOGGED_IN}, actions: ["create", "update"], permit: false }]`,
        ),
        errors: [loggedInWrite("create and update")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: [[{ user: "_loggedIn" }, "=", false]], actions: "all", permit: false }]`,
        ),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          '{ create: [[{ user: "_loggedIn" }, "=", true], [{ user: "_loggedIn" }, "!=", true, false]], read: [], update: [], delete: [] }',
          entry('"all"'),
        ),
        errors: [loggedInWrite("create")],
      },
      {
        code: table(OPEN, entry('"all"'), ".features({ aggregation: true })"),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: ${LOGGED_IN}, actions: ["delete"], permit: false }]`,
        ),
        errors: [loggedInWrite("create and update")],
      },
      { code: table(OPEN, entry('["read", "update"]')), errors: [loggedInWrite("update")] },
      {
        code: table(
          '{ create: [[{ user: "_loggedIn" }, "=", true]], read: [], update: [], delete: [] }',
          entry('"all"'),
        ),
        errors: [loggedInWrite("create")],
      },
      {
        code: table(
          "{ create: [{ conditions: [], permit: true }], read: [], update: [[]], delete: [] }",
          entry('"all"'),
        ),
        errors: [UNCONDITIONAL_ENTRY, UNCONDITIONAL_ENTRY, loggedInWrite("create and update")],
      },
      {
        code: `import { db } from "@tailor-platform/sdk";\nexport const gql = ${entry('"all"')};\nexport const user = db.table("User", {}).permission(${OPEN}).gqlPermission(gql);`,
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(OPEN, entry('["bulkUpsert"]')),
        errors: [loggedInWrite("create and update")],
      },
      {
        code: table(OPEN, entry('"all"', '[[true, "=", { user: "_loggedIn" }]]')),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(OPEN, entry('"all"', '[[{ user: "_loggedIn" }, "!=", false]]')),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          `{ create: [{ conditions: ${LOGGED_IN}, permit: true }], read: [], update: [[role]], delete: [[role]] }`,
          entry('"all"'),
        ),
        errors: [loggedInWrite("create")],
      },
      {
        code: table(
          '{ create: [[[{ user: "_loggedIn" }, "=", true], true]], read: [], update: [[{ user: "_loggedIn" }, "=", true, true]], delete: [[{ user: "_loggedIn" }, "=", true, false]] }',
          entry('"all"'),
        ),
        errors: [loggedInWrite("create and update")],
      },
      {
        code: table(OPEN, entry('"all"'), ".features({ gqlOperations: { delete: false } })"),
        errors: [loggedInWrite("create and update")],
      },
      {
        code: `import { db } from "@tailor-platform/sdk";\nconst base = db.table("User", {}).permission(${OPEN});\nexport const user = base.gqlPermission(${entry('"all"')});`,
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: [role], actions: "all", permit: false }]`,
        ),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          `{ create: [${LOGGED_IN}, { conditions: [role], permit: false }], read: [], update: [${LOGGED_IN}, [[{ user: "role" }, "=", "guest"], false]], delete: [] }`,
          entry('"all"'),
        ),
        errors: [loggedInWrite("create and update")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: [[true, "=", true]], actions: ["delete"], permit: false }]`,
        ),
        errors: [loggedInWrite("create and update")],
      },
      {
        code: table(
          OPEN,
          `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: [[true, "=", false]], actions: ["delete"], permit: false }]`,
        ),
        errors: [loggedInWrite("create, update, and delete")],
      },
      {
        code: table(
          `{ create: [], read: [], update: [${LOGGED_IN}, { conditions: [role, [{ oldRecord: "locked" }, "=", true]], permit: false }], delete: [] }`,
          entry('"all"'),
        ),
        errors: [loggedInWrite("update")],
      },
      {
        code: table(
          `{ create: [], read: [], update: [${LOGGED_IN}, [[{ newRecord: "ownerId" }, "!=", { user: "id" }], false]], delete: [] }`,
          entry('"all"'),
        ),
        errors: [loggedInWrite("update")],
      },
      {
        code: table(OPEN, entry('"all"', '[[false, "!=", true]]')),
        errors: [loggedInWrite("create, update, and delete")],
      },
    ],
    valid: [
      table(OPEN, entry('["read", "aggregate"]')),
      table(OPEN, entry('"all"', "[role]")),
      table(OPEN, entry('"all"', '[[{ user: "_loggedIn" }, "=", true], role]')),
      table(OPEN, entry('"all"', '[[{ user: "_loggedIn" }, "=", false]]')),
      table(OPEN, entry('"all"', '[[{ user: "role" }, "!=", "guest"]]')),
      table(OPEN, entry('"all"', '[[true, "=", { user: "isStaff" }]]')),
      table(OPEN, entry('"all"', "shared")),
      table(
        '{ create: [[[{ user: "_loggedIn" }, "not in", [shared]]]], read: [], update: [], delete: [] }',
        entry('"all"'),
      ),
      table(OPEN, `[{ conditions: ${LOGGED_IN}, actions: "all", permit: false }]`),
      table(OPEN, `[{ conditions: ${LOGGED_IN}, actions: "all" }]`),
      table(OPEN, entry('"all"'), '.features({ gqlOperations: "query" })'),
      table(OPEN, entry('["delete"]'), ".features({ gqlOperations: { delete: false } })"),
      table(OPEN, entry('"all"'), ".features(shared)"),
      table(OPEN, entry('"all"'), ".features({ ...shared })"),
      table(OPEN, entry('"all"'), ".features({ gqlOperations: shared })"),
      table(OPEN, entry('"all"'), ".features({ gqlOperations: { ...shared } })"),
      table(
        OPEN,
        entry('"all"'),
        ".features({ gqlOperations: { create: enabled, update: false, delete: false } })",
      ),
      table(OPEN.replace(/ \}$/, ", ...shared }"), entry('"all"')),
      table(
        OPEN,
        `[{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: [[true, "=", true]], actions: "all", permit: false }]`,
      ),
      table(
        `{ create: [${LOGGED_IN}, { conditions: [[true, "=", true]], permit: false }], read: [], update: [], delete: [] }`,
        entry('"all"'),
      ),
      table(
        '{ create: [[role]], read: [], update: [[{ oldRecord: "id" }, "=", { user: "id" }]], delete: [] }',
        entry('"all"'),
      ),
      table(
        `{ create: [], read: [], update: [${LOGGED_IN}, [[{ user: "id" }, "!=", { oldRecord: "ownerId" }], false]], delete: [] }`,
        entry('"all"'),
      ),
      table("imported", entry('"all"')),
      table(OPEN, `[{ conditions: ${LOGGED_IN}, actions: "all", permit: enabled }]`),
      table(OPEN, entry('"all"', '[[{ user: "_loggedIn" }, "=", true], imported]')),
      table(OPEN, entry('"all"', '[[{ user: "isAdmin" }, "=", true]]')),
      table("{ create: [[...shared]], read: [], update: [], delete: [] }", entry('"all"')),
    ],
  });
});

describe("rejects logged-in-only GraphQL writes in exported permissions", () => {
  runRuleTests(RULE, {
    invalid: [
      {
        code: `const loggedIn = [{ user: "_loggedIn" }, "=", true] as const;\nexport const gql: TailorTypeGqlPermission = [{ conditions: [loggedIn], actions: "all", permit: true }, { conditions: [loggedIn], actions: ["read"], permit: true }];`,
        errors: [sharedLoggedInWrite("create, update, and delete")],
      },
      {
        code: `export const gql = [{ conditions: ${LOGGED_IN}, actions: "all", permit: true }, { conditions: [shared], actions: "all", permit: false }];`,
        errors: [sharedLoggedInWrite("create, update, and delete")],
      },
    ],
    valid: [
      `export const gql = [{ conditions: ${LOGGED_IN}, actions: ["read"], permit: true }];`,
      `export const record = { create: [${LOGGED_IN}], read: [], update: [], delete: [] };`,
    ],
  });
});

describe("reads permissions as the SDK does", () => {
  const { normalizeActionPermission, normalizeGqlPolicy } = createPermissionNormalizer<
    keyof typeof TAILORDB_PERMISSION_OPERATORS,
    readonly unknown[]
  >(TAILORDB_PERMISSION_OPERATORS);
  type Normalized = ReturnType<typeof normalizeActionPermission>;
  const admitsLoggedIn = (entry: Normalized) =>
    entry.permit === "allow" && entry.conditions.every((c) => loggedInValue(c) === true);
  const deniesEveryLoggedIn = (entry: Normalized) =>
    entry.permit === "deny" && entry.conditions.every((c) => loggedInValue(c) === true);
  const isOperand = (side: unknown, keys: string[]) =>
    typeof side === "object" && side !== null && keys.some((key) => key in side);
  const isOwnerCheck = (condition: readonly unknown[]) =>
    condition[1] === "ne" &&
    [condition[0], condition[2]].some((side) => isOperand(side, ["user"])) &&
    [condition[0], condition[2]].some((side) => isOperand(side, ["record", "oldRecord"]));
  const limitsEveryLoggedIn = (entry: Normalized) =>
    entry.permit === "deny" &&
    entry.conditions.every((c) => loggedInValue(c) === true || isOwnerCheck(c));
  const isOpen = (entries: Normalized[]) =>
    !entries.some(limitsEveryLoggedIn) && entries.some(admitsLoggedIn);
  const isUnconditional = (entry: Normalized) =>
    entry.permit === "allow" && entry.conditions.length === 0;

  type Condition = readonly [unknown, keyof typeof TAILORDB_PERMISSION_OPERATORS, unknown];
  const allowLoggedIn: Condition = [{ user: "_loggedIn" }, "=", true];
  const conditions: Condition[] = [
    allowLoggedIn,
    [true, "=", { user: "_loggedIn" }],
    [{ user: "_loggedIn" }, "!=", false],
    [{ user: "_loggedIn" }, "in", [true]],
    [{ user: "_loggedIn" }, "in", [true, false]],
    [{ user: "_loggedIn" }, "not in", [false]],
    [{ user: "_loggedIn" }, "=", false],
    [false, "=", { user: "_loggedIn" }],
    [{ user: "_loggedIn" }, "in", [false]],
    [{ user: "_loggedIn" }, "not in", [true]],
    [{ user: "role" }, "=", "ADMIN"],
    [{ user: "role" }, "!=", "ADMIN"],
    [{ record: "locked" }, "=", false],
    [{ record: "status" }, "!=", "draft"],
    [{ record: "ownerId" }, "!=", { user: "id" }],
    [{ record: "ownerId" }, "=", { user: "id" }],
  ];
  const recordEntries: unknown[] = [
    ...conditions.flatMap((c) => [
      c,
      [...c, true],
      [...c, false],
      [c],
      [c, false],
      { conditions: [c], permit: true },
      { conditions: c, permit: true },
      { conditions: [c], permit: false },
      { conditions: [c] },
    ]),
    [],
    [true],
    [false],
    { conditions: [], permit: true },
    { conditions: [], permit: false },
    { conditions: [] },
  ];
  const source = (record: object, gql: unknown[]) =>
    `import { db } from "@tailor-platform/sdk";\nexport const user = db.table("User", {}).permission(${JSON.stringify(record)}).gqlPermission(${JSON.stringify(gql)});`;
  const gqlAll = [{ conditions: [allowLoggedIn], actions: "all", permit: true }];
  const recordCase = (create: unknown[]) => {
    const normalized = create.map((entry) => normalizeActionPermission(entry));
    const errors = [
      ...normalized.filter(isUnconditional).map(() => UNCONDITIONAL_ENTRY),
      ...(isOpen(normalized) ? [loggedInWrite("create")] : []),
    ];
    return { code: source({ create, read: [], update: [], delete: [] }, gqlAll), errors };
  };
  const gqlPolicies = conditions.flatMap((c) =>
    [true, false, undefined].map((permit) => ({ conditions: [c], actions: "all", permit })),
  );
  const gqlCase = (gql: { conditions: Condition[]; permit?: boolean }[]) => {
    const normalized = gql.map((policy) => normalizeGqlPolicy(policy));
    const denied = normalized.some(deniesEveryLoggedIn);
    const allOpen = {
      create: [[allowLoggedIn]],
      read: [],
      update: [[allowLoggedIn]],
      delete: [[allowLoggedIn]],
    };
    const code = source(allOpen, gql);
    const errors = denied
      ? []
      : normalized.filter(admitsLoggedIn).map(() => loggedInWrite("create, update, and delete"));
    return { code, errors };
  };
  const cases = [
    ...recordEntries.flatMap((entry) => [
      recordCase([entry]),
      recordCase([[allowLoggedIn], entry]),
    ]),
    ...gqlPolicies.flatMap((policy) => [gqlCase([policy]), gqlCase([gqlAll[0]!, policy])]),
  ];

  runRuleTests(RULE, {
    valid: cases.filter(({ errors }) => errors.length === 0).map(({ code }) => code),
    invalid: cases.filter(({ errors }) => errors.length > 0),
  });
});
