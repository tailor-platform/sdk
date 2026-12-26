import { describe, expect, test } from "vitest";
import { getApplicableCodemods } from "./registry";
import { createProject, runOnProject } from "./test-helpers/project";

const ID = "v3/resolver-default-permission";
const DEFAULT = 'defaultPermission: "allowAnonymous"';
const SDK_IMPORT =
  'import { createResolver, defineApp, defineConfig, definePlugins, defineWorkspace } from "@tailor-platform/sdk";';
const OPEN = resolver("open");
const CLOSED = resolver("closed", "permission: LOGGED_IN");

function lines(...source: string[]): string {
  return `${source.join("\n")}\n`;
}

function resolver(name: string, option = ""): string {
  return lines(SDK_IMPORT, `export default createResolver({ name: "${name}", ${option} });`);
}

function config(namespace: string, ...rest: string[]): string {
  return lines(
    SDK_IMPORT,
    `export default defineConfig({ name: "app", resolver: { main: ${namespace} } });`,
    ...rest,
  );
}

async function run(files: Record<string, string>, ids = [ID]) {
  const project = createProject({ "resolvers/open.ts": OPEN, ...files });
  const { llmReviews, appliedCodemodIds } = await runOnProject(ids, project);
  const findings = llmReviews
    .filter(({ codemodId }) => codemodId === ID)
    .flatMap((review) => review.findings ?? []);
  return {
    project,
    config: project.read("tailor.config.ts"),
    findings,
    applied: [...appliedCodemodIds],
  };
}

describe("v3/resolver-default-permission", () => {
  test("keeps the resolvers without `permission` open and names them", async () => {
    const before = lines(
      SDK_IMPORT,
      "export default defineConfig({",
      '  name: "app",',
      "  resolver: {",
      '    "main-resolver": {',
      "      // Loaded in order.",
      '      files: ["./resolvers/**/*.ts"],',
      "    },",
      "  },",
      "});",
    );

    const { project, findings } = await run({
      "tailor.config.ts": before,
      "resolvers/closed.ts": CLOSED,
      "resolvers/method.ts": resolver("method", "body() {}"),
      "resolvers/maybe.ts": resolver("maybe", "permission: isDev ? undefined : LOGGED_IN"),
      "resolvers/maybe-held.ts": lines(
        "const permission = isDev ? LOGGED_IN : undefined;",
        resolver("held", "permission"),
      ),
      "resolvers/maybe-left.ts": lines(
        "const none = undefined;",
        resolver("left", "permission: none && LOGGED_IN"),
      ),
      "resolvers/maybe-member.ts": lines(
        "const none = undefined;",
        "const own = { admin: isDev ? (LOGGED_IN ?? none) : LOGGED_IN };",
        "const policies = { ...own };",
        resolver("member", "permission: policies.admin"),
      ),
      "resolvers/maybe-nested.ts": lines(
        "const policies = { roles: { admin: isDev ? LOGGED_IN : undefined } };",
        resolver("nested", 'permission: policies.roles!["admin"]'),
      ),
      "resolvers/maybe-optional.ts": resolver("optional", "permission: policies?.admin"),
      "resolvers/maybe-renamed.ts": lines(
        "const policies = { roles: { admin: isDev ? LOGGED_IN : undefined } };",
        "const roles = policies.roles;",
        "const own = { roles };",
        resolver("renamed", "permission: own.roles.admin"),
      ),
      "resolvers/maybe-replaced.ts": lines(
        "const dev = { admin: undefined };",
        "const policies = { admin: LOGGED_IN, ...(isDev ? dev : {}) };",
        resolver("replaced", "permission: policies.admin"),
      ),
      "resolvers/maybe-unset.ts": lines(
        "const policies = { ...(isDev && { admin: LOGGED_IN }) };",
        resolver("unset", "permission: policies.admin"),
      ),
      "resolvers/unnamed.ts": resolver("x").replace('name: "x"', "name: NAME"),
    });

    expect(project.read("tailor.config.ts")).toBe(
      before.replace("      // Loaded", `      ${DEFAULT},\n      // Loaded`),
    );
    expect(findings).toEqual([
      {
        file: "tailor.config.ts",
        line: 5,
        excerpt: '"main-resolver": {',
        message:
          'The codemod wrote `defaultPermission: "allowAnonymous"` on resolver namespace `main-resolver`, so that callers who are not logged in can still call its resolvers in v3. Resolvers without `permission`: held, left, member, nested, optional, renamed, replaced, unset, maybe, method, open, resolvers/unnamed.ts. Replace the default with the access you want.',
      },
    ]);

    await runOnProject([ID], project);
    expect(project.read("tailor.config.ts")?.split(DEFAULT)).toHaveLength(2);
  });

  test("leaves a namespace whose every resolver declares `permission`", async () => {
    const source = config(
      "{ ...shared, ...(isDev ? { external: true } : {}) }",
      'import { seedPlugin } from "@tailor-platform/sdk-plugin-seed";',
      'const shared = { files: ["./closed/**/*.ts"] };',
      "const plugins = definePlugins(seedPlugin({}));",
      "export { plugins };",
    ).replace(
      "resolver: {",
      "resolver: { other: { defaultPermission: LOGGED_IN, ...late(), ...(isDev ? { defaultPermission: undefined } : {}), ...shared }, admin: { ...shared, ...(isDev ? { defaultPermission: LOGGED_IN } : {}) },",
    );

    const result = await run({
      "tailor.config.ts": source,
      "closed/built.ts": resolver("built", 'permission: policyFor("admin", undefined)'),
      "closed/filled.ts": lines(
        "const policies: Record<string, Policy> = {};",
        "Object.assign(policies, base);",
        resolver("filled", "permission: policies.admin"),
      ),
      "closed/constant.ts": CLOSED,
      "closed/computed.ts": lines(
        "const policies = { none: undefined };",
        resolver("computed", "permission: policies[role]"),
      ),
      "closed/held.ts": lines(
        "const none = undefined;",
        "const isTest = process.env.TEST !== undefined;",
        'const LOCAL = [{ conditions: [["undefined", "=", none]], permit: true }];',
        "const policies = { none, admin: isTest || none !== undefined ? LOCAL : none ?? LOCAL };",
        "const permission = none || (LOCAL && policies.admin);",
        resolver("held", "permission"),
      ),
      "closed/method.ts": resolver("method", "permission: LOGGED_IN, body() {}"),
      "closed/namespace.ts": lines(
        'import * as sdk from "@tailor-platform/sdk";',
        'export default sdk.createResolver({ name: "namespace", permission: LOGGED_IN });',
      ),
      "closed/public.ts": resolver("public", 'permission: "allowAnonymous"'),
      "closed/shorthand.ts": resolver("shorthand", "permission"),
      "closed/replaced.ts": lines(
        "const policies = {",
        "  admin: LOGGED_IN,",
        "  ...(process.env.TEST !== undefined ? { admin: LOCAL } : {}),",
        "  ...(isDev ? { guest: undefined, admin: LOCAL } : {}),",
        "};",
        resolver("replaced", "permission: policies.admin"),
      ),
      "closed/getter.ts": lines(
        "const policies = { get admin() { return LOGGED_IN; } };",
        resolver("getter", "permission: policies.admin"),
      ),
      "closed/imported.ts": lines(
        'import { base } from "./policies";',
        "const policies = { ...base, [GUEST]: LOGGED_IN };",
        resolver("imported", "permission: policies.admin"),
      ),
      "closed/helper.ts": lines("export const LOGGED_IN = [];", 'export * from "./constant";'),
      "closed/run.test.ts": lines('import "./helper";'),
    });

    expect(result).toMatchObject({ config: source, findings: [], applied: [] });
  });

  test.each(["app [old]", "x {a,b}"])(
    "reads the files of a project directory named %s",
    async (dir) => {
      const source = config('{ files: ["./resolvers/*.ts", "!./resolvers/open.ts"] }');
      const project = createProject({
        [`${dir}/tailor.config.ts`]: source,
        [`${dir}/resolvers/closed.ts`]: CLOSED,
        [`${dir}/resolvers/open.ts`]: OPEN,
      });

      const { llmReviews } = await runOnProject([ID], project, dir);

      expect(project.read(`${dir}/tailor.config.ts`)).toBe(source);
      expect(llmReviews).toEqual([]);
    },
  );

  test.each<{ what: string; namespace?: string; files?: Record<string, string>; reason: string }>([
    {
      what: "`files` that are not string literals",
      namespace: '{ files: ["./closed/*.ts", ...more] }',
      reason: "`files` is not an array of string literals",
    },
    {
      what: "a pattern that matches no file",
      namespace: '{ files: ["./generated/*.ts"] }',
      reason: "`./generated/*.ts` matches no file",
    },
    {
      what: "files without a resolver",
      namespace: '{ files: ["./helpers/*.ts"] }',
      files: { "helpers/a.ts": "export const a = 1;\n" },
      reason: "`files` leads to no resolver",
    },
    {
      what: "an empty `files`",
      namespace: "{ files: [] }",
      reason: "`files` leads to no resolver",
    },
    {
      what: "default exports of other functions",
      files: {
        "closed/app.ts": CLOSED.replace("default createResolver", "default defineApp"),
        "closed/built.ts": CLOSED.replace("default createResolver", "default buildResolver"),
      },
      reason:
        "`closed/app.ts` does not default-export a `createResolver()` call it can read; `closed/built.ts` does not default-export a `createResolver()` call it can read",
    },
    {
      what: "a function of the project named createResolver",
      files: { "closed/own.ts": CLOSED.replace("@tailor-platform/sdk", "../lib") },
      reason: "`closed/own.ts` does not default-export a `createResolver()` call it can read",
    },
    {
      what: "a default export by name",
      files: {
        "closed/named.ts": lines(
          SDK_IMPORT,
          'const r = createResolver({ name: "r" });',
          "export { r as default };",
        ),
        "closed/quoted.ts": 'export { r as "default" } from "./named";\n',
        "closed/held.ts": "const r = build();\nexport default r;\n",
      },
      reason:
        "`closed/held.ts` does not default-export a `createResolver()` call it can read; `closed/named.ts` does not default-export a `createResolver()` call it can read; `closed/quoted.ts` does not default-export a `createResolver()` call it can read",
    },
    {
      what: "a spread in a resolver's options",
      files: { "closed/spread.ts": resolver("spread", "permission: LOGGED_IN, ...options") },
      reason: "`closed/spread.ts` does not default-export a `createResolver()` call it can read",
    },
    {
      what: "a directory a pattern matches",
      namespace: '{ files: ["./closed/*"] }',
      files: { "closed/nested/": "" },
      reason: "`closed/nested` does not default-export a `createResolver()` call it can read",
    },
    {
      what: "a spread in the namespace",
      namespace: '{ ...shared, files: ["./closed/*.ts"] }',
      reason:
        "the namespace has a spread or computed key (if that sets `defaultPermission`, remove the written one; otherwise move the written one after it)",
    },
    {
      what: "`files` that depend on a condition",
      namespace:
        '{ files: ["./closed/*.ts"], ...(isDev ? {} : { files: ["./dev/*.ts"], defaultPermission: LOGGED_IN }) }',
      reason: "the namespace has a spread or getter that may set `files`",
    },
    {
      what: "a plugin from elsewhere",
      files: { "tailor.config.ts": "export const plugins = definePlugins(auditPlugin());" },
      reason: "a plugin may generate resolvers without `permission`",
    },
    {
      what: "plugins outside definePlugins()",
      files: { "tailor.config.ts": "export const plugins = [auditPlugin()];" },
      reason: "a plugin may generate resolvers without `permission`",
    },
    {
      what: "plugins outside a `const`",
      files: { "tailor.config.ts": "export let plugins = definePlugins();" },
      reason: "a plugin may generate resolvers without `permission`",
    },
    {
      what: "plugins from another file",
      files: { "tailor.config.ts": 'export { plugins } from "./plugins";' },
      reason: "a plugin may generate resolvers without `permission`",
    },
  ])("writes the default when it cannot read $what", async ({ namespace, files, reason }) => {
    const source = namespace ?? '{ files: ["./closed/*"] }';

    const result = await run({
      "closed/closed.ts": CLOSED,
      ...files,
      "tailor.config.ts": config(source, files?.["tailor.config.ts"] ?? ""),
    });

    expect(result.config).toContain(`{ ${DEFAULT}, ${source.slice(2)}`);
    expect(result.findings.map(({ message }) => message)).toEqual([
      `The codemod wrote \`${DEFAULT}\` on resolver namespace \`main\`, so that callers who are not logged in can still call its resolvers in v3. It could not check every resolver: ${reason}. Replace the default with the access you want.`,
    ]);
  });

  test.each([
    { patterns: ["./closed/**/*.ts", "!./closed/legacy/**"], opens: [] },
    {
      patterns: ["./closed/**/*.ts", "!./closed/legacy/**", "./closed/legacy/*.ts"],
      opens: ["legacy"],
    },
    {
      patterns: ["./dist/*.ts", "./closed/legacy/*.ts", "../closed/legacy/*.ts"],
      opens: ["legacy, dist, outside"],
    },
  ])("reads the files $patterns select", async ({ patterns, opens }) => {
    const project = createProject({
      "app/tailor.config.ts": config(`{ files: ${JSON.stringify(patterns)} }`),
      "app/closed/closed.ts": CLOSED,
      "app/closed/legacy/open.ts": resolver("legacy"),
      "app/dist/open.ts": resolver("dist"),
      "closed/legacy/open.ts": resolver("outside"),
    });

    const { llmReviews } = await runOnProject([ID], project, "app");

    expect(project.read("app/tailor.config.ts")?.includes(DEFAULT)).toBe(opens.length > 0);
    const listed = llmReviews
      .flatMap(({ findings }) => findings ?? [])
      .map(({ message }) => /without `permission`: (.*?)\. /u.exec(message)?.[1]);
    expect(listed).toEqual(opens);
  });

  const NAMESPACE = '{ files: ["./resolvers/*.ts"] }';
  const CLOSED_FILES = 'files: ["./closed/*.ts"]';
  const WRITTEN = `{ ${DEFAULT}, files: ["./resolvers/*.ts"] }`;
  const WRITTEN_CONST = WRITTEN.replace('"allowAnonymous"', '"allowAnonymous" as const');
  const AT_USE = (name: string) => `{ ${DEFAULT}, ...${name} }`;
  test.each<{ form: string; sdk?: string; before: string[]; after: string[]; names?: string[] }>([
    {
      form: "defineApp()",
      sdk: 'import { defineApp } from "@tailor-platform/sdk";',
      before: [`export default defineApp({ name: "app", resolver: { main: ${NAMESPACE} } });`],
      after: [`export default defineApp({ name: "app", resolver: { main: ${WRITTEN} } });`],
    },
    {
      form: "defineWorkspace() of a namespace import",
      sdk: 'import * as sdk from "@tailor-platform/sdk";',
      before: [
        `export default sdk.defineWorkspace({ apps: [], resolver: { main: ${NAMESPACE} } });`,
      ],
      after: [`export default sdk.defineWorkspace({ apps: [], resolver: { main: ${WRITTEN} } });`],
    },
    {
      form: "constants",
      before: [
        `const main = ${NAMESPACE};`,
        "const resolver = { main };",
        'export default defineConfig({ name: "app", resolver });',
      ],
      after: [
        `const main = ${WRITTEN_CONST};`,
        "const resolver = { main };",
        'export default defineConfig({ name: "app", resolver });',
      ],
    },
    {
      form: "spreads",
      before: [
        `const shared = { main: ${NAMESPACE} };`,
        "const inner = { resolver: { ...shared } };",
        "const base = { ...inner };",
        'export default defineConfig({ ...extra(), ...base, name: "app" });',
      ],
      after: [
        `const shared = { main: ${WRITTEN_CONST} };`,
        "const inner = { resolver: { ...shared } };",
        "const base = { ...inner };",
        'export default defineConfig({ ...extra(), ...base, name: "app" });',
      ],
    },
    {
      form: "a spread that sets one on a condition",
      before: [
        'const open = { defaultPermission: "allowAnonymous" };',
        'export default defineConfig({ name: "app", resolver: { main: { files: ["./resolvers/*.ts"], ...(isPublic && open) } } });',
      ],
      after: [
        'const open = { defaultPermission: "allowAnonymous" };',
        `export default defineConfig({ name: "app", resolver: { main: { ${DEFAULT}, files: ["./resolvers/*.ts"], ...(isPublic && open) } } });`,
      ],
    },
    {
      form: "a constant two configs share",
      before: [
        `const main = ${NAMESPACE};`,
        'export const admin = defineConfig({ name: "admin", resolver: { main, other: main } });',
        'export default defineConfig({ name: "app", resolver: { main } });',
      ],
      after: [
        `const main = ${WRITTEN_CONST};`,
        'export const admin = defineConfig({ name: "admin", resolver: { main, other: main } });',
        'export default defineConfig({ name: "app", resolver: { main } });',
      ],
      names: ["`main` and `other`"],
    },
    {
      form: "a map constant two configs share",
      before: [
        `export const resolver = { main: ${NAMESPACE} };`,
        "const tools = { resolver, names: Object.keys(resolver), self: () => tools };",
        'export const admin = defineConfig({ name: "admin", resolver });',
        "export const adminName = admin.name;",
        'export default defineConfig({ name: "app", resolver: { ...resolver } });',
      ],
      after: [
        `export const resolver = { main: ${WRITTEN_CONST} };`,
        "const tools = { resolver, names: Object.keys(resolver), self: () => tools };",
        'export const admin = defineConfig({ name: "admin", resolver });',
        "export const adminName = admin.name;",
        'export default defineConfig({ name: "app", resolver: { ...resolver } });',
      ],
    },
    {
      form: "a constant another namespace spreads",
      before: [
        `const base = ${NAMESPACE};`,
        `export default defineConfig({ name: "app", resolver: { main: base, admin: { ...base, ${CLOSED_FILES} } } });`,
      ],
      after: [
        `const base = ${NAMESPACE};`,
        `export default defineConfig({ name: "app", resolver: { main: ${AT_USE("base")}, admin: { ...base, ${CLOSED_FILES} } } });`,
      ],
    },
    {
      form: "a constant spread after the default of another namespace",
      before: [
        `const main = ${NAMESPACE};`,
        'export default defineConfig({ name: "app", resolver: {',
        "  main,",
        "  admin: { defaultPermission: LOGGED_IN, ...main },",
        "  other: main,",
        "} });",
      ],
      after: [
        `const main = ${NAMESPACE};`,
        'export default defineConfig({ name: "app", resolver: {',
        `  main: ${AT_USE("main")},`,
        "  admin: { defaultPermission: LOGGED_IN, ...main },",
        `  other: ${AT_USE("main")},`,
        "} });",
      ],
      names: ["`main`", "`other`"],
    },
    {
      form: "an exported constant with a type annotation",
      before: [
        `export const main: { files: string[] } = ${NAMESPACE};`,
        'export default defineConfig({ name: "app", resolver: { main } });',
      ],
      after: [
        `export const main: { files: string[] } = ${NAMESPACE};`,
        `export default defineConfig({ name: "app", resolver: { main: ${AT_USE("main")} } });`,
      ],
    },
    {
      form: "a shared constant used in another constant",
      before: [
        `const base = ${NAMESPACE};`,
        `const resolver = { main: base, admin: { ...base, ${CLOSED_FILES} } };`,
        'export default defineConfig({ name: "app", resolver });',
      ],
      after: [
        `const base = ${NAMESPACE};`,
        `const resolver = { main: { ${DEFAULT} as const, ...base }, admin: { ...base, ${CLOSED_FILES} } };`,
        'export default defineConfig({ name: "app", resolver });',
      ],
    },
  ])(
    "writes the default through $form",
    async ({ sdk = SDK_IMPORT, before, after, names = ["`main`"] }) => {
      const result = await run({
        "closed/closed.ts": CLOSED,
        "tailor.config.ts": lines(sdk, ...before),
      });

      expect(result.config).toBe(lines(sdk, ...after));
      expect(result.findings.map(({ message }) => message)).toEqual(
        names.map((name) => expect.stringContaining(` on resolver namespace ${name}, so`)),
      );
      for (const { line } of result.findings) {
        expect(result.config?.split("\n")[line - 1]).toContain(DEFAULT);
      }
      expect((await runOnProject([ID], result.project)).filesModified).toEqual([]);
    },
  );

  test("writes no TypeScript syntax to a JavaScript config", async () => {
    const source = lines(
      SDK_IMPORT,
      `const main = ${NAMESPACE};`,
      'export default defineConfig({ name: "app", resolver: { main } });',
    );

    const { project } = await run({ "tailor.config.js": source });

    expect(project.read("tailor.config.js")).toBe(source.replace(NAMESPACE, WRITTEN));
  });

  test.each([
    ["a default of its own", `{ files: ["./resolvers/*.ts"], defaultPermission: LOGGED_IN }`],
    [
      "a default that depends on a condition",
      '{ files: ["./resolvers/*.ts"], defaultPermission: isDev !== undefined ? LOGGED_IN : ADMIN }',
    ],
    ["a default in a spread", '{ ...shared, files: ["./resolvers/*.ts"] }'],
    [
      "a default that later spreads leave or replace with another",
      '{ ...early(), defaultPermission: LOGGED_IN, ...(isDev ? { files: ["./resolvers/*.ts"] } : {}), ...(isPublic ? { defaultPermission: "allowAnonymous" } : {}) }',
    ],
    ["another config as its owner", "{ ...owned }"],
  ])("leaves a namespace with %s", async (_, namespace) => {
    const source = config(
      namespace,
      "const shared = { defaultPermission: LOGGED_IN };",
      "const owned = { external: true };",
    );

    expect(await run({ "tailor.config.ts": source })).toMatchObject({
      config: source,
      findings: [],
    });
  });

  const TAKEN =
    "resolver namespace `main` is in a `const` that other code takes it from, and a default there would reach that code too, so set it in a copy of the namespace where the config uses it";
  test.each([
    {
      form: "`resolver` from a call",
      source: ['export default defineConfig({ name: "app", resolver: build() });'],
      line: 2,
      reason: "`resolver` is not an object literal or a `const` of this file",
    },
    {
      form: "a namespace from a call",
      source: ['export default defineConfig({ name: "app", resolver: { main: build() } });'],
      line: 2,
      reason: "resolver namespace `main` is not an object literal or a `const` of this file",
    },
    {
      form: "an imported namespace",
      source: [
        'import { main } from "./main";',
        'export default defineConfig({ name: "app", resolver: { main } });',
      ],
      line: 3,
      reason: "resolver namespace `main` is not an object literal or a `const` of this file",
    },
    {
      form: "a namespace from a parameter named like a constant",
      source: [
        `const main = ${NAMESPACE};`,
        'export const make = (main) => defineConfig({ name: "app", resolver: { main } });',
      ],
      line: 3,
      reason: "resolver namespace `main` is not an object literal or a `const` of this file",
    },
    {
      form: "a config from elsewhere",
      source: ["export default defineApp(build());"],
      line: 2,
      reason: "the defineApp() argument is not an object literal",
    },
    {
      form: "a config with an unreadable spread",
      source: ['export default defineConfig({ name: "app", ...base });'],
      line: 2,
      reason: "this spread or computed key may set `resolver`",
    },
    {
      form: "an unreadable spread after `resolver`",
      source: [
        "export default defineConfig({",
        "  ...early,",
        "  resolver: { main: { external: true } },",
        "  ...(late ?? {}),",
        "});",
      ],
      line: 5,
      reason: "this spread or computed key may set `resolver`",
    },
    {
      form: "a conditional spread with `resolver`",
      source: [
        "export default defineConfig({",
        "  resolver: { main: { external: true } },",
        `  ...(isDev ? { resolver: { main: ${NAMESPACE} } } : {}),`,
        "});",
      ],
      line: 4,
      reason: "this spread or computed key may set `resolver`",
    },
    {
      form: "a constant with a type annotation",
      source: [
        `const resolver: Record<string, { files: string[] }> = { main: ${NAMESPACE} };`,
        'export default defineConfig({ name: "app", resolver });',
      ],
      line: 2,
      reason:
        "resolver namespace `main` is held in a value with a type annotation or `satisfies`, which may not allow the option",
    },
    {
      form: "a constant with `satisfies`",
      source: [
        `const main = ${NAMESPACE} satisfies { files: string[] };`,
        'export default defineConfig({ name: "app", resolver: { main } });',
      ],
      line: 2,
      reason:
        "resolver namespace `main` is held in a value with a type annotation or `satisfies`, which may not allow the option",
    },
    {
      form: "a default that may be undefined",
      source: [
        'export default defineConfig({ name: "app", resolver: { main: { files: ["./resolvers/*.ts"], defaultPermission: undefined } } });',
      ],
      line: 2,
      reason: "`defaultPermission` of resolver namespace `main` may be `undefined`",
    },
    {
      form: "a default held in a constant that may be undefined",
      source: [
        "const defaultPermission = isDev ? undefined : LOGGED_IN;",
        'export default defineConfig({ name: "app", resolver: { main: { files: ["./resolvers/*.ts"], defaultPermission } } });',
      ],
      line: 3,
      reason: "`defaultPermission` of resolver namespace `main` may be `undefined`",
    },
    {
      form: "a default that a later spread may set to undefined",
      source: [
        'export default defineConfig({ name: "app", resolver: { main: { files: ["./resolvers/*.ts"], defaultPermission: [], ...(isPublic ? { defaultPermission: undefined } : {}) } } });',
      ],
      line: 2,
      reason: "`defaultPermission` of resolver namespace `main` may be `undefined`",
    },
    {
      form: "a default that an unreadable spread may replace",
      source: [
        'export default defineConfig({ name: "app", resolver: { main: { files: ["./resolvers/*.ts"], defaultPermission: LOGGED_IN, ...late() } } });',
      ],
      line: 2,
      reason:
        "a later spread or computed key may replace `defaultPermission` of resolver namespace `main`, so put it after that entry",
    },
    {
      form: "a default from a getter",
      source: [
        'export default defineConfig({ name: "app", resolver: { main: { files: ["./resolvers/*.ts"], get defaultPermission() { return load(); } } } });',
      ],
      line: 2,
      reason: "it cannot read `defaultPermission` of resolver namespace `main`",
    },
    {
      form: "a shared constant in a constant with `satisfies`",
      source: [
        `const base = ${NAMESPACE};`,
        "const resolver = { main: base, admin: { ...base, defaultPermission: LOGGED_IN } } satisfies object;",
        'export default defineConfig({ name: "app", resolver });',
      ],
      line: 3,
      reason:
        "resolver namespace `main` is held in a value with a type annotation or `satisfies`, which may not allow the option",
    },
    {
      form: "a config constant whose namespace other code takes",
      source: [
        `const app = { resolver: { main: ${NAMESPACE} } };`,
        "const main = app.resolver.main;",
        'export default defineConfig({ name: "app", ...app });',
      ],
      line: 2,
      reason: TAKEN,
    },
    {
      form: "a shared constant in a config constant whose namespace other code takes",
      source: [
        `const base = ${NAMESPACE};`,
        "const resolver = { main: base };",
        "const app = { resolver };",
        'const legacy = { ...base, ...app!["resolver"].main };',
        'export default defineConfig({ name: "app", ...app });',
      ],
      line: 3,
      reason: TAKEN,
    },
  ])("reports $form", async ({ source, line, reason }) => {
    const before = lines(SDK_IMPORT, ...source);

    const result = await run({ "tailor.config.ts": before });

    expect(result.config).toBe(before);
    expect(result.findings).toEqual([
      expect.objectContaining({
        line,
        message: `The codemod changed nothing here: ${reason}. From v3, callers who are not logged in cannot call a resolver unless the resolver or its namespace allows it. Set \`defaultPermission\` on each namespace that has a resolver without \`permission\`; \`"allowAnonymous"\` keeps it open.`,
      }),
    ]);
  });

  const reading = (read: string) =>
    lines(
      SDK_IMPORT,
      `const resolver = { main: ${NAMESPACE}, admin: { ${CLOSED_FILES} } };`,
      'const app = { name: "app", resolver };',
      read,
      "export default defineConfig({ ...app });",
    );

  test.each([
    "use(resolver.main);",
    'use((resolver!)["main"]);',
    "use(resolver[key]);",
    "use(app.resolver);",
    "use(app.resolver.main);",
    "const { main } = resolver;",
    'const { "main": open } = resolver;',
    "const { main = {} } = resolver;",
    "const { admin, ...rest } = resolver;",
    "const { [key]: found } = resolver;",
    "const { resolver: map } = app;",
    "const { main: nested } = app.resolver;",
    "const apps = [app]; apps.map(({ resolver: { main } }) => use(main));",
    "const preview = (apps) => [apps.map(({ resolver }) => resolver), resolver.main];",
    "const apps = { staging: () => { const map = resolver; return map.main; } };",
  ])("reports a namespace that other code takes out of its constant by %s", async (read) => {
    const { config, findings } = await run({
      "closed/closed.ts": CLOSED,
      "tailor.config.ts": reading(read),
    });

    expect(config).toBe(reading(read));
    expect(findings.map(({ message }) => message)).toEqual([expect.stringContaining(TAKEN)]);
  });

  test.each([
    "use(resolver, app);",
    'use(app.name, resolver["admin"], app.resolver.admin);',
    "use(resolver.main.files, app.resolver.main[key]);",
    "list.map((resolver) => ids.map((id) => use(resolver.main, id)));",
    "const { admin } = resolver;",
    "const { admin: { files }, name = 1 } = resolver;",
    "const { files } = resolver.main;",
    "const files = resolver.main.files; use(files[0]);",
    "const meta = { title: app.name }; use(meta.title);",
  ])("writes the default in a constant that other code reads by %s", async (read) => {
    const { config } = await run({ "closed/closed.ts": CLOSED, "tailor.config.ts": reading(read) });

    expect(config).toBe(reading(read).replace(NAMESPACE, WRITTEN_CONST));
  });

  test("reads a namespace with a computed key as any member of its constant", async () => {
    const source = reading("use(resolver.main);").replace("main:", "[NAME]:");

    const { config, findings } = await run({
      "closed/closed.ts": CLOSED,
      "tailor.config.ts": source,
    });

    expect(config).toBe(source);
    expect(findings).toHaveLength(1);
  });

  test("reports each spread it cannot read among the namespaces", async () => {
    const source = lines(
      SDK_IMPORT,
      'export default defineConfig({ name: "app", resolver: { ...first(), ...second() } });',
    );

    const { findings } = await run({ "tailor.config.ts": source });

    expect(findings.map(({ excerpt }) => excerpt)).toEqual(["...first()", "...second()"]);
  });

  test("writes the default where the conversion to a workspace config carries it", async () => {
    const app = (name: string, db: string) =>
      lines(
        'import { defineConfig } from "@tailor-platform/sdk";',
        "export default defineConfig({",
        `  name: "${name}",`,
        `  db: { "shared-db": ${db} },`,
        "  resolver: {",
        `    "${name}-api": {`,
        '      files: ["./resolvers/*.ts"],',
        "    },",
        "  },",
        "});",
      );
    const project = createProject({
      "package.json": JSON.stringify({
        scripts: { deploy: "tailor deploy -c user/tailor.config.ts,admin/tailor.config.ts" },
      }),
      "user/tailor.config.ts": app("user", '{ files: ["./db/*.ts"] }'),
      "user/resolvers/closed.ts": CLOSED,
      "admin/tailor.config.ts": app("admin", "{ external: true }"),
      "admin/resolvers/open.ts": OPEN,
    });
    const ids = [ID, "v3/config-to-app", "v3/config-to-workspace"];

    const { llmReviews } = await runOnProject(ids, project);

    const merged = project.read("tailor.config.ts") ?? "";
    expect(merged.split(DEFAULT)).toHaveLength(2);
    expect(merged.split("\n").findIndex((line) => line.includes('"admin-api": {')) + 1).toBe(
      llmReviews.find(({ codemodId }) => codemodId === ID)?.findings?.[0]?.line,
    );
    expect(merged).toContain(`"admin-api": {\n      ${DEFAULT},`);
    expect((await runOnProject(ids, project)).filesModified).toEqual([]);
  });

  test.each([
    'name: "app", ...{ db: {} }',
    "...early, resolver: { main: { external: true } }, ...(isCi ? {} : { executor })",
    "...(isDev && { ...local, ...(isCi ? local : {}) })",
    "resolver: { ...held, main: { defaultPermission: LOGGED_IN, ...held.main } }",
    `inner: wrap((none) => defineConfig({ name: "inner", resolver: { main: { files: ["./resolvers/*.ts"], defaultPermission: none } } }))`,
  ])("says nothing about the config { %s }", async (entries) => {
    const source = lines(
      SDK_IMPORT,
      "const local = { executor: {} };",
      "const none = undefined;",
      `const held = { main: ${NAMESPACE} };`,
      `export default defineConfig({ ${entries} });`,
    );

    expect(await run({ "tailor.config.ts": source })).toMatchObject({
      config: source,
      findings: [],
    });
  });

  test("leaves the calls to other functions", async () => {
    const source = lines(
      'import * as sdk from "@tailor-platform/sdk";',
      'import * as other from "./defineConfig";',
      `sdk.defineAuth({ resolver: { main: ${NAMESPACE} } });`,
      `export default other.defineConfig({ resolver: { main: ${NAMESPACE} } });`,
    );

    expect(await run({ "tailor.config.ts": source })).toMatchObject({
      config: source,
      findings: [],
    });
  });

  test("flags a plugin that generates resolvers", async () => {
    const { llmReviews } = await runOnProject(
      [ID],
      createProject({
        "audit.ts": "export const audit = { onTableLoaded: () => ({ resolvers: [list] }) };\n",
        "stamp.ts": "export const stamp = { onTableLoaded: () => ({ extends: {} }) };\n",
      }),
    );

    expect(llmReviews.map(({ files }) => files)).toEqual([["audit.ts"]]);
  });

  test("reads the `files` patterns the earlier codemods rewrite", () => {
    const ids = ["v3/files-config-relative", "v3/files-ignores-to-negation", ID];

    expect(
      getApplicableCodemods("1.10.0", "3.0.0")
        .map(({ id }) => id)
        .filter((id) => ids.includes(id)),
    ).toEqual(ids);
  });
});
