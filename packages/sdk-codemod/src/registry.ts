import * as url from "node:url";
import * as path from "pathe";
import { gte, lt, parse, valid } from "semver";
import {
  ACTIONS_EXPRESSION,
  NOT_ACTIONS_EXPRESSION,
  TAILOR_BINARY,
  VERSION_PIN,
  tailorCommandPrefix,
} from "./command-line-pattern";
import { TAILOR_CLI_COMMANDS, TAILOR_CLI_VALUE_FLAGS } from "./tailor-cli-tokens";
import type { CodemodPackage } from "./types";

const CODEMODS_ROOT = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "codemods");

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const RENAME_BIN_SOURCE_VALUE_GUARDS = TAILOR_CLI_VALUE_FLAGS.flatMap((flag) => {
  const escaped = escapeRegExp(flag);
  return [`(?<!${escaped}\\s+)`, `(?<!${escaped}=)`];
}).join("");
const RENAME_BIN_SOURCE_COMMAND_OR_FLAG = `(?:--?[\\w-]+|${TAILOR_CLI_COMMANDS.join("|")})`;
const RENAME_BIN_SOURCE_COMMAND_TOKEN =
  "tailor-sdk(?:(?:\\.(?:cmd|ps1|exe))|(?:@[^\\s'\"`;|&)]+))?(?![\\w-])";
const RENAME_BIN_SOURCE_LEGACY_PATTERN = new RegExp(
  [
    "(?<![.\\w-])",
    "(?<![\"'])",
    "(?<!\\\\[\"'])",
    RENAME_BIN_SOURCE_VALUE_GUARDS,
    RENAME_BIN_SOURCE_COMMAND_TOKEN,
    `(?=\\s*(?:$|\\x01|${RENAME_BIN_SOURCE_COMMAND_OR_FLAG}\\b))`,
  ].join(""),
);
const RENAME_BIN_QUOTED_SOURCE_LEGACY_PATTERN = new RegExp(
  [
    "(?:^|[\\s;&|\\x00])(?:sh|bash|zsh)\\s+-\\w*c\\w*\\s+\\\\?[\"']",
    RENAME_BIN_SOURCE_COMMAND_TOKEN,
    `(?=\\s*(?:$|\\x01|${RENAME_BIN_SOURCE_COMMAND_OR_FLAG}\\b))`,
  ].join(""),
);
const RENAME_BIN_QUOTED_LEGACY_COMMAND_PATTERN = new RegExp(
  [
    RENAME_BIN_SOURCE_VALUE_GUARDS,
    "[\"']",
    RENAME_BIN_SOURCE_COMMAND_TOKEN,
    "(?=\\s*(?:apply\\b|crash-report\\b|[^\"'`]*\\s--machineuser\\b))",
  ].join(""),
);
/** `function`, unless it is an argument of `tailorctl`, another CLI that keeps `test-run`. */
const FUNCTION_COMMAND = String.raw`(?<!\btailorctl\b(?:[^\n;&|)\x60"']|["'](?!\s*[,:}\]])|[\\\x60^]\r?\n)*)\bfunction`;
const FUNCTION_TEST_RUN_PATTERN = new RegExp(
  `${tailorCommandPrefix(FUNCTION_COMMAND, [], { crossLines: true })}test-run(?![\\w.-])`,
);
// A source string may be an argv array whose option values were removed, so a value can be missing.
const FUNCTION_TEST_RUN_SOURCE_STRING_PATTERN = new RegExp(
  `${tailorCommandPrefix(FUNCTION_COMMAND, [], { crossLines: true, valuesMayBeOmitted: true })}test-run(?![\\w.-])`,
);

function shellArgumentUnit(quotedNewline: boolean): string {
  const newline = quotedNewline ? "" : String.raw`\n`;
  return String.raw`(?:"(?:[^"\\${newline}\0]|\\[^\0])*"|'[^'${newline}\0]*'|\\"(?:[^\\\n\0]|\\(?!"))*?\\"|[\x60^]\r?\n|\\(?!")[^\0]|${ACTIONS_EXPRESSION}|${NOT_ACTIONS_EXPRESSION}[^\n\0&|;"'\\])`;
}
const FUNCTION_RUN_NAME_FLAG = String.raw`(?:\r?\n[^\S\r\n]*|\s)(?:\\?["'])?(?:--name|-n)(?:\\?["'])?(?:[\s=\0\x01]|$)`;
function functionRunNamePattern(quotedNewline: boolean): RegExp {
  const unit = shellArgumentUnit(quotedNewline);
  return new RegExp(
    String.raw`\bfunction${unit}*?\s(?:run|test-run)(?![\w-])(?!\s*[({])${unit}*?${FUNCTION_RUN_NAME_FLAG}`,
  );
}
const FUNCTION_RUN_NAME_PATTERN = functionRunNamePattern(false);
const FUNCTION_RUN_NAME_DECODED_STRING_PATTERN = functionRunNamePattern(true);

const GENERATE_WATCH_FLAG_PATTERN = /\bgenerate\b[^\n]*(?:--watch\b|\s-W\b)/;
const GENERATE_WATCH_FLAG_DECODED_STRING_PATTERN =
  /\bgenerate\b(?:[\\^\x60]\r?\n|[^\n])*?(?:--watch\b|\s-W\b)/;
const GENERATE_WATCH_OPTION_PATTERNS = [/\bgenerate\s*\(/, /\bwatch\s*:/];

const TAILOR_PACKAGE_RUNNER_TARGET = `(?:${TAILOR_BINARY}|@tailor-platform\\/sdk(?:${VERSION_PIN})?)`;
const FUNCTION_SCRIPT_COMMAND_PATTERN = new RegExp(
  `${tailorCommandPrefix(TAILOR_PACKAGE_RUNNER_TARGET, ["function"], { crossLines: true })}script(?![\\w.-])`,
);
const FUNCTION_SCRIPT_SOURCE_STRING_PATTERN = new RegExp(
  `${tailorCommandPrefix(TAILOR_PACKAGE_RUNNER_TARGET, ["function"], { crossLines: true, valuesMayBeOmitted: true })}script(?![\\w.-])`,
);

const V2_NEXT_1 = "2.0.0-next.1";
const V2_NEXT_2 = "2.0.0-next.2";
const V2_NEXT_3 = "2.0.0-next.3";
const V2_NEXT_4 = "2.0.0-next.4";
const V2_NEXT_5 = "2.0.0-next.5";
const V2_NEXT_6 = "2.0.0-next.6";
const V2_NEXT_7 = "2.0.0-next.7";
const V2_NEXT_9 = "2.0.0-next.9";
const V2_NEXT_11 = "2.0.0-next.11";
/**
 * Sentinel `prereleaseUntil` for a codemod whose exact `2.0.0-next.N` release is not
 * known yet. `pnpm codemod:resolve-pending`, run in CI against the release PR, replaces
 * it with the resolved `V2_NEXT_N` constant once the version is bumped. Keep this as an
 * `export const V2_NEXT_PENDING = "pending";` declaration: resolve-pending-boundaries.ts
 * matches it (tolerating whitespace changes and an optional preceding JSDoc block like
 * this one) to find where to insert that constant, and it's exported so registry.test.ts
 * can reference the sentinel directly.
 */
export const V2_NEXT_PENDING = "pending";
/**
 * Sentinel `until` for a codemod whose shipping release is not known yet. `pnpm
 * codemod:resolve-pending`, run in CI against the release PR, replaces it with the
 * resolved stable version, so a published registry never contains it.
 */
export const NEXT_RELEASE = "NEXT_RELEASE";

/** All registered codemods, in registration order. */
export const allCodemods: CodemodPackage[] = [
  {
    id: "v2/type-only-imports",
    name: "Type-only imports → `import type`",
    description: [
      "The v2 CLI runs TypeScript by stripping types from each file in isolation,",
      "with no cross-file type information. A plain (non-`type`) import of a",
      "type-only export therefore survives stripping and fails when the module",
      "loads:",
      "",
      "```",
      "SyntaxError: The requested module './types.ts' does not provide an export named 'Row'",
      "```",
      "",
      "`tailor generate` / `tailor deploy` stop at this error before doing any work.",
      "Import types with `import type` (or the inline `type` modifier), and",
      "re-export them with `export type`, in every module the CLI loads. Generated",
      "Kysely types (`DB`, `Insertable`, `Selectable`, table row types) are almost",
      "entirely type-only, so v1 projects typically hit this in many files at once.",
      'Set `"verbatimModuleSyntax": true` in tsconfig.json to catch every violation',
      "at typecheck; projects scaffolded by v2 `tailor init` enable it by default.",
    ].join("\n"),
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_3,
    examples: [
      {
        before: 'import { DB, getDB } from "./generated/db";',
        after: 'import { type DB, getDB } from "./generated/db";',
      },
    ],
    prompt: [
      "In Tailor SDK v2 the CLI loads TypeScript by stripping types from each file",
      "in isolation, so type-only exports do not exist at runtime and plain imports",
      "of them fail to load with \"does not provide an export named '<name>'\".",
      "Migrate the project so every type-only import and re-export is marked:",
      "",
      '1. Add `"verbatimModuleSyntax": true` to compilerOptions in tsconfig.json.',
      "2. Run `tsc --noEmit` and fix every reported violation: add the `type`",
      "   modifier to type-only named imports (`import type { Row }` or",
      "   `import { type Row, marker }`) and change type-only re-exports to",
      "   `export type { ... }`.",
      "",
      "Only add `type` modifiers; do not reorder, remove, or otherwise change",
      "imports that are used as values.",
    ].join("\n"),
  },
  {
    id: "v2/define-generators-to-plugins",
    name: "defineGenerators → definePlugins",
    description:
      "Migrate defineGenerators() tuple syntax to definePlugins() with explicit plugin imports",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/define-generators-to-plugins/scripts/transform.js",
    legacyPatterns: ["defineGenerators"],
    examples: [
      {
        before: [
          'import { defineGenerators } from "@tailor-platform/sdk";',
          "",
          "export const generators = defineGenerators(",
          '  ["@tailor-platform/kysely-type", { distPath: "db.ts" }],',
          ");",
        ].join("\n"),
        after: [
          'import { definePlugins } from "@tailor-platform/sdk";',
          'import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";',
          "",
          'export const plugins = definePlugins(kyselyTypePlugin({ distPath: "db.ts" }));',
        ].join("\n"),
      },
    ],
    prompt: [
      "defineGenerators() is replaced by definePlugins() in v2, exported as `plugins` — the",
      "only export name the SDK reads plugins from. The codemod rewrites the known plugin",
      "tuples (kysely-type, enum-constants, file-utils, seed) and renames the export variable",
      "to `plugins` (left alone when the file already binds `plugins` to something else). For",
      "any remaining defineGenerators([...]) the codemod left in place — a plugin it does not",
      "know, or a non-tuple/spread form — convert it to definePlugins(pluginFn(config)),",
      "importing the matching plugin from its @tailor-platform/sdk/plugin/<name> subpath, and",
      "assign the result to `export const plugins`.",
      "Merge any remaining exported plugin arrays into `plugins`, including bindings",
      "exported separately with `export { ... }`, and update their importing files.",
      "Only tailor.config module exports are renamed automatically; preserve helper-module",
      "exports and expose their plugins under the canonical config export manually.",
    ].join("\n"),
  },
  {
    id: "v2/plugin-export-name-normalize",
    name: "generator/generators → plugins export rename",
    description:
      "Rename the plugin config export (and its imports) from generator/generators to plugins",
    since: "1.0.0",
    until: "2.22.0",
    scriptPath: "v2/plugin-export-name-normalize/scripts/transform.js",
    examples: [
      {
        before: [
          'import { definePlugins } from "@tailor-platform/sdk";',
          'import myPlugin from "./plugins/my-plugin";',
          "",
          "export const generators = definePlugins(myPlugin());",
        ].join("\n"),
        after: [
          'import { definePlugins } from "@tailor-platform/sdk";',
          'import myPlugin from "./plugins/my-plugin";',
          "",
          "export const plugins = definePlugins(myPlugin());",
        ].join("\n"),
      },
      {
        before: 'import { generator } from "./tailor.config";',
        after: 'import { plugins } from "./tailor.config";',
        caption: "Also updates other files that import the export by its old name.",
      },
    ],
    prompt: [
      "The SDK only reads plugins from an export named `plugins`; `generator`/`generators` is",
      "already `definePlugins()` but under the old name. This codemod renames the export (and",
      'any `import { generator[s] } from ".../tailor.config"` elsewhere) to `plugins`. It',
      "leaves a file untouched when it already binds `plugins` to something else, or when a",
      "bare (unaliased) import's local usages cannot be safely told apart from an unrelated",
      "same-named binding in that file — rename those by hand to `plugins`.",
      "Multiple arrays or bindings exported separately with `export { ... }` need manual",
      "consolidation into the `plugins` export; update their importing files as well.",
      "Only tailor.config module exports are renamed automatically. Review aliased SDK",
      "factory calls and helper-module re-exports manually, preserving the helper API.",
      "Indirect config exports, namespace/dynamic imports, and wildcard re-exports are",
      "conservatively reported for review; keep unrelated values and canonical references unchanged.",
    ].join("\n"),
  },
  {
    id: "v2/plugin-cli-import",
    name: "@tailor-platform/sdk/cli plugin imports → dedicated subpaths",
    description:
      "Rewrite deprecated plugin re-export imports (kyselyTypePlugin, enumConstantsPlugin, fileUtilsPlugin, seedPlugin) from `@tailor-platform/sdk/cli` to their dedicated plugin subpaths",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/plugin-cli-import/scripts/transform.js",
    examples: [
      {
        before: 'import { kyselyTypePlugin } from "@tailor-platform/sdk/cli";',
        after: 'import { kyselyTypePlugin } from "@tailor-platform/sdk/plugin/kysely-type";',
      },
    ],
  },
  {
    id: "v2/test-run-arg-input",
    name: "function test-run --arg input unwrap",
    description:
      "Strip the deprecated {input: ...} wrapper from `tailor function test-run --arg` JSON in scripts and docs",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/test-run-arg-input/scripts/transform.js",
    filePatterns: ["**/package.json", "**/*.{sh,bash,zsh}", "**/*.md"],
    examples: [
      {
        lang: "sh",
        before: 'tailor function test-run resolvers/add.ts --arg \'{"input":{"a":1}}\'',
        after: "tailor function test-run resolvers/add.ts --arg '{\"a\":1}'",
      },
    ],
  },
  {
    id: "v2/sdk-skills-shim",
    name: "tailor-sdk-skills → tailor skills add",
    description: "Replace deprecated `tailor-sdk-skills` invocations with `tailor skills add`",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/sdk-skills-shim/scripts/transform.js",
    filePatterns: ["**/package.json", "**/*.{sh,bash,zsh,yml,yaml}", "**/*.md"],
    legacyPatterns: ["tailor-sdk-skills"],
    examples: [
      {
        lang: "sh",
        before: "npx tailor-sdk-skills",
        after: "npx @tailor-platform/sdk skills add",
      },
    ],
    prompt: [
      "The standalone tailor-sdk-skills binary is removed in v2; call the skills add",
      "subcommand on the main tailor CLI instead. Replace any remaining",
      "tailor-sdk-skills invocations the codemod did not rewrite with",
      "`tailor skills add`, or `npx @tailor-platform/sdk skills add` when the",
      "invocation runs through a package runner (npx, bunx, pnpm/yarn dlx, npm exec)",
      "— those resolve a package name, and `npx tailor` reaches an unrelated",
      "`tailor` package on npm.",
    ].join("\n"),
  },
  {
    id: "v2/principal-unify",
    name: "Unify TailorUser/TailorActor/TailorActorType/TailorInvoker → TailorPrincipal",
    description:
      "Rename TailorUser/TailorActor/TailorActorType/TailorInvoker to TailorPrincipal, drop unauthenticatedTailorUser, rename resolver body `user` to `caller`, and rename TailorDB callback `user` to `invoker`",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    scriptPath: "v2/principal-unify/scripts/transform.js",
    legacyPatterns: [
      "TailorUser",
      "TailorActor",
      "TailorActorType",
      "TailorInvoker",
      "unauthenticatedTailorUser",
    ],
    suspiciousPatterns: [
      "caller?.",
      "context.user",
      "context.invoker ?? context.user",
      "ResolverContext",
    ],
    examples: [
      {
        caption: "Type references unify under `TailorPrincipal`:",
        before: 'import type { TailorUser } from "@tailor-platform/sdk";',
        after: 'import type { TailorPrincipal } from "@tailor-platform/sdk";',
      },
      {
        caption: "The resolver body `user` becomes `caller`:",
        before: "body: ({ input, user }) => user.id,",
        after: "body: ({ input, caller }) => caller.id,",
      },
    ],
    prompt: [
      "Finish the cases the codemod left for manual migration:",
      "- Rename user -> caller in resolver bodies the codemod skipped because a `caller`",
      "  binding already exists or renaming would shadow/collide with another value.",
      "- Replace member-access on the removed unauthenticatedTailorUser (e.g.",
      "  unauthenticatedTailorUser.id); the codemod only replaced standalone references",
      "  with null and left member access to surface a type error.",
      "- Review helper adapters that still accept or read `context.user`; v2 resolver",
      "  context uses nullable `caller` and `invoker`, so project-specific helper",
      "  semantics for anonymous callers and command invokers must be chosen explicitly.",
      "- Review `caller?.` values passed to APIs that require non-null values. If the",
      "  resolver requires authentication, throw or otherwise narrow before the call;",
      "  if anonymous callers are allowed, keep the nullable flow explicit.",
      "Use TailorPrincipal for the unified user/actor/invoker type.",
    ].join("\n"),
  },
  {
    id: "v2/auth-attributes-rename",
    name: "AttributeMap → Attributes",
    description:
      "Rename auth attribute module augmentation and related SDK type names from `AttributeMap` to `Attributes`",
    since: "1.0.0",
    until: "2.0.0",
    scriptPath: "v2/auth-attributes-rename/scripts/transform.js",
    legacyPatterns: [
      "AttributeMap",
      "interface AttributeMap",
      "UserAttributeMap",
      "InferredAttributeMap",
    ],
    examples: [
      {
        caption: "Module augmentation uses `Attributes`:",
        before:
          'declare module "@tailor-platform/sdk" {\n  interface AttributeMap {\n    role: string;\n  }\n}',
        after:
          'declare module "@tailor-platform/sdk" {\n  interface Attributes {\n    role: string;\n  }\n}',
      },
    ],
    prompt: [
      "In Tailor SDK v2, the auth attribute type API is renamed from `AttributeMap`",
      "to `Attributes`; related SDK types are renamed to `UserAttributes` and",
      "`InferredAttributes`. The codemod rewrites SDK imports, re-exports,",
      "namespace-qualified references, import() type references, and module",
      "augmentations. Review any remaining matches manually and leave unrelated",
      "local names or deploy/proto wire field names unchanged.",
    ].join("\n"),
  },
  {
    id: "v2/apply-to-deploy",
    name: "tailor-sdk apply → tailor-sdk deploy",
    description:
      "Rewrite `tailor-sdk apply` invocations in package.json scripts, shell scripts, CI configs, and docs to the canonical v2 `tailor-sdk deploy` command",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/apply-to-deploy/scripts/transform.js",
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,yml,yaml}",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      "**/*.md",
    ],
    examples: [
      {
        lang: "sh",
        before: "tailor-sdk apply --profile prod",
        after: "tailor-sdk deploy --profile prod",
      },
    ],
  },
  {
    id: "v2/cli-rename",
    name: "v2 CLI rename",
    description:
      "Rewrite `tailor-sdk crash-report` to `tailor-sdk crashreport` and `--machineuser` to `--machine-user` across package.json scripts, shell scripts, CI configs, and docs",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/cli-rename/scripts/transform.js",
    filePatterns: ["**/package.json", "**/*.{sh,bash,zsh,yml,yaml}", "**/*.md"],
    legacyPatterns: ["tailor-sdk crash-report", "--machineuser"],
    examples: [
      {
        lang: "sh",
        before: "tailor-sdk crash-report list\ntailor-sdk login --machineuser",
        after: "tailor-sdk crashreport list\ntailor-sdk login --machine-user",
      },
    ],
    prompt: [
      "Apply the v2 CLI renames the codemod did not reach (only `tailor-sdk`-prefixed",
      "invocations are rewritten): `tailor-sdk crash-report` -> `tailor-sdk crashreport`",
      "and the `--machineuser` option -> `--machine-user`. Leave unrelated commands that",
      "happen to use `--machineuser` alone.",
    ].join("\n"),
  },
  {
    id: "v2/env-var-rename",
    name: "SDK environment variable rename",
    description:
      "Rewrite unambiguous removed SDK environment variable names to their v2 `TAILOR_*` names and flag generic names for manual review",
    since: "1.0.0",
    until: "2.0.0",
    scriptPath: "v2/env-var-rename/scripts/transform.js",
    filePatterns: [
      "**/package.json",
      "**/.env",
      "**/.env.*",
      "**/*.{env,sh,bash,zsh,yml,yaml,json,md}",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
    ],
    legacyPatterns: [
      "TAILOR_PLATFORM_SDK_CONFIG_PATH",
      "TAILOR_PLATFORM_SDK_DTS_PATH",
      "TAILOR_PLATFORM_SDK_ALLOW_CI_ID_INJECTION",
      "TAILOR_PLATFORM_SDK_BUILD_ONLY",
      "TAILOR_SDK_OUTPUT_DIR",
      "TAILOR_SDK_SKILLS_SOURCE",
      "TAILOR_SDK_VERSION",
      "PLATFORM_URL",
      "PLATFORM_OAUTH2_CLIENT_ID",
      "TAILOR_ENABLE_INLINE_SOURCEMAP",
      "TAILOR_PLATFORM_QUERY_NEWLINE_ON_ENTER",
      "LOG_LEVEL",
      "TAILOR_TOKEN",
    ],
    sourceStringLegacyPatterns: ["PLATFORM_URL", "PLATFORM_OAUTH2_CLIENT_ID", "LOG_LEVEL"],
    examples: [
      {
        lang: "sh",
        before: "TAILOR_PLATFORM_SDK_BUILD_ONLY=true tailor-sdk deploy",
        after: "TAILOR_DEPLOY_BUILD_ONLY=true tailor-sdk deploy",
      },
      {
        before: "const token = process.env.TAILOR_TOKEN;",
        after: "const token = process.env.TAILOR_PLATFORM_TOKEN;",
      },
    ],
    prompt: [
      "Review any remaining removed SDK environment variable names after the codemod",
      "runs. The codemod intentionally leaves generic names such as `LOG_LEVEL`,",
      "`PLATFORM_URL`, and `PLATFORM_OAUTH2_CLIENT_ID` for manual review because",
      "they can configure non-SDK tools. Replace only actual SDK usages with their",
      "v2 names. If a remaining match is an unrelated local identifier, fixture",
      "label, or historical documentation that intentionally does not configure the",
      "SDK, leave it unchanged.",
    ].join("\n"),
  },
  {
    id: "v2/auth-invoker-call-unwrap",
    name: 'auth.invoker("name") → "name"',
    description:
      'Replace statically identified SDK `auth.invoker("name")` option values with the bare `"name"` string while preserving the `authInvoker` key for SDK versions before the option rename.',
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/auth-invoker-call-unwrap/scripts/transform.js",
    suspiciousPatterns: ["auth.invoker"],
    reviewSupersededBy: ["v2/auth-invoker-unwrap"],
    prompt: [
      "In Tailor SDK v2 the auth.invoker() helper is removed; an invoker is now the",
      "machine user name passed directly as a string. The codemod already rewrote the",
      'statically identified SDK option form authInvoker: auth.invoker("name") to authInvoker: "name". These files still contain',
      "auth.invoker(...) calls that need manual review.",
      "",
      "For each remaining auth.invoker(<expr>) call:",
      "1. Replace the whole call with <expr> only where the target option expects a",
      "   machine user name string; platform/runtime authInvoker payloads still expect",
      "   the object form.",
      "2. Keep the authInvoker key when targeting SDK versions before the invoker",
      "   option rename; later v2 targets run a separate codemod for that key rename.",
      "3. After removing every auth.invoker usage in a file, delete the now-unused auth",
      "   import (keeping it pulls Node-only config modules into runtime bundles); leave",
      "   the import if auth is still referenced elsewhere.",
      "",
      "Do not change behavior beyond the auth.invoker() removal.",
    ].join("\n"),
    examples: [
      {
        before: 'createResolver({ authInvoker: auth.invoker("manager") });',
        after: 'createResolver({ authInvoker: "manager" });',
      },
    ],
  },
  {
    id: "v2/auth-invoker-unwrap",
    name: 'auth.invoker("name") → invoker: "name"',
    description:
      'Rename statically identified SDK `authInvoker` options to `invoker`, replace `auth.invoker("name")` there with the bare `"name"` string, and drop the `auth` import when no other reference remains. Ambiguous workflow `.start()` calls are left for manual review. The `auth.invoker()` helper is removed in v2 because importing `auth` from `tailor.config.ts` into runtime files pulls Node-only modules into the bundle.',
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    scriptPath: "v2/auth-invoker-unwrap/scripts/transform.js",
    suspiciousPatterns: [
      "auth.invoker",
      "authInvoker:",
      "authInvoker :",
      "authInvoker?",
      "{ authInvoker",
      ", authInvoker",
      "\n  authInvoker",
      "\n    authInvoker",
      "\n      authInvoker",
      '"authInvoker":',
      '"authInvoker" :',
      '"authInvoker"?',
      "'authInvoker':",
      "'authInvoker' :",
      "'authInvoker'?",
    ],
    prompt: [
      "In Tailor SDK v2 the auth.invoker() helper is removed; an invoker is now the",
      "machine user name passed directly as a string. The codemod already rewrote the",
      'statically identified SDK option form authInvoker: auth.invoker("name") to invoker: "name" and renamed supported authInvoker option keys. These files still contain',
      "auth.invoker(...) calls or authInvoker keys that need manual review.",
      "",
      "For each remaining auth.invoker(<expr>) call:",
      "1. Replace the whole call with <expr> only where the target option expects a",
      "   machine user name string; platform/runtime authInvoker payloads still expect",
      "   the object form.",
      "2. Rename remaining authInvoker option keys to invoker only for SDK resolver,",
      "   executor, workflow.start(), or startWorkflow() options. Keep platform/runtime",
      "   payload keys such as tailor.workflow.startWorkflow(..., { authInvoker: ... }).",
      "3. After removing every auth.invoker usage in a file, delete the now-unused auth",
      "   import (keeping it pulls Node-only config modules into runtime bundles); leave",
      "   the import if auth is still referenced elsewhere.",
      "",
      "Do not change behavior beyond the SDK option rename and auth.invoker() removal.",
    ].join("\n"),
    examples: [
      {
        before: 'createResolver({ invoker: auth.invoker("manager") });',
        after: 'createResolver({ invoker: "manager" });',
      },
    ],
  },
  {
    id: "v2/auth-connection-token-helper",
    name: "auth.getConnectionToken() → runtime authconnection",
    description:
      "The deprecated `auth.getConnectionToken()` helper returned by `defineAuth()` is removed in v2. Use `authconnection.getConnectionToken(...)` from `@tailor-platform/sdk/runtime` in resolvers, executors, and workflows instead.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    scriptPath: "v2/auth-connection-token-helper/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before:
          'import { auth } from "../tailor.config";\n\nconst token = await auth.getConnectionToken("google");',
        after:
          'import { authconnection } from "@tailor-platform/sdk/runtime";\n\nconst token = await authconnection.getConnectionToken("google");',
      },
    ],
    prompt: [
      "In Tailor SDK v2 the auth.getConnectionToken() helper returned by defineAuth()",
      "is removed. Runtime code should call authconnection.getConnectionToken(...) from",
      "@tailor-platform/sdk/runtime instead of importing auth from tailor.config.ts.",
      "",
      "For each getConnectionToken usage where <receiver> is a defineAuth() result",
      "imported from tailor.config.ts:",
      "1. Replace <receiver>.getConnectionToken(<expr>) calls with",
      "   authconnection.getConnectionToken(<expr>).",
      "2. Update non-call references, including <receiver>.getConnectionToken,",
      '   <receiver>["getConnectionToken"], and destructuring from <receiver>, to',
      "   reference authconnection instead.",
      '3. Add or reuse `import { authconnection } from "@tailor-platform/sdk/runtime"`.',
      "4. Remove the auth import from tailor.config.ts only when no other auth reference",
      "   remains in the file.",
      "",
      "Leave usages unchanged when the receiver is already the runtime authconnection",
      "wrapper or global tailor.authconnection.",
    ].join("\n"),
  },
  {
    id: "v2/runtime-subpath-namespace",
    name: "Runtime subpath imports use namespace objects",
    description:
      "Rewrite `@tailor-platform/sdk/runtime/*` namespace-star and flat value imports to self-named namespace imports, and aggregate `file.deleteFile` calls to `file.delete`. `TailorContextAPI` and `TailorWorkflowAPI` now describe SDK wrappers; direct platform globals use `PlatformContextAPI` and `PlatformWorkflowAPI`.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_4,
    scriptPath: "v2/runtime-subpath-namespace/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    legacyPatterns: [
      "@tailor-platform/sdk/runtime/iconv",
      "@tailor-platform/sdk/runtime/secretmanager",
      "@tailor-platform/sdk/runtime/authconnection",
      "@tailor-platform/sdk/runtime/idp",
      "@tailor-platform/sdk/runtime/workflow",
      "@tailor-platform/sdk/runtime/context",
      "@tailor-platform/sdk/runtime/file",
      "@tailor-platform/sdk/runtime/aigateway",
    ],
    examples: [
      {
        before:
          'import * as iconv from "@tailor-platform/sdk/runtime/iconv";\niconv.convert(value, "UTF-8", "Shift_JIS");',
        after:
          'import { iconv } from "@tailor-platform/sdk/runtime/iconv";\niconv.convert(value, "UTF-8", "Shift_JIS");',
      },
      {
        before:
          'import { get } from "@tailor-platform/sdk/runtime/aigateway";\nconst gateway = await get("main");',
        after:
          'import { aigateway } from "@tailor-platform/sdk/runtime/aigateway";\nconst gateway = await aigateway.get("main");',
      },
      {
        before:
          'import { file } from "@tailor-platform/sdk/runtime";\nawait file.deleteFile("ns", "Doc", "blob", "record-id");',
        after:
          'import { file } from "@tailor-platform/sdk/runtime";\nawait file.delete("ns", "Doc", "blob", "record-id");',
      },
    ],
    prompt: [
      "In Tailor SDK v2, runtime subpath modules export only a self-named namespace",
      "object (for example, `iconv` from `@tailor-platform/sdk/runtime/iconv`).",
      "Default and flat value imports such as",
      '`import { get } from "@tailor-platform/sdk/runtime/aigateway"` are removed.',
      "The codemod rewrites straightforward namespace-star imports and flat named value",
      "imports. It also rewrites direct `file.deleteFile` calls on the aggregate runtime",
      "namespace to `file.delete`. Destructured aggregate `deleteFile` references require",
      "manual migration. Review any remaining runtime imports manually, especially when",
      "a local binding or nested scope shadows an imported value, or when",
      "type-position namespace member references need explicit top-level type imports.",
      "For direct platform globals, replace `TailorContextAPI` and `TailorWorkflowAPI`",
      "type references with `PlatformContextAPI` and `PlatformWorkflowAPI` respectively.",
    ].join("\n"),
  },
  {
    id: "v2/tailordb-namespace",
    name: "Tailordb → tailordb (lowercase ambient namespace)",
    description:
      'Rewrite references to the removed capital-cased `Tailordb` ambient namespace (`Tailordb.QueryResult`, `Tailordb.CommandType`, `Tailordb.Client`, `typeof Tailordb.Client`) to the lowercase `tailordb.*` namespace exposed by `@tailor-platform/sdk/runtime/globals`. Because v2 no longer activates ambient declarations automatically, each file that contains `tailordb.*` references after the rewrite must also add `import "@tailor-platform/sdk/runtime/globals"`.',
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/tailordb-namespace/scripts/transform.js",
    legacyPatterns: ["Tailordb."],
    examples: [
      {
        before: 'const command: Tailordb.CommandType = "SELECT";',
        after:
          'import "@tailor-platform/sdk/runtime/globals";\nconst command: tailordb.CommandType = "SELECT";',
      },
    ],
    prompt: [
      "The capital-cased Tailordb ambient namespace is removed in v2; use the lowercase",
      "tailordb.* namespace from @tailor-platform/sdk/runtime/globals. The codemod rewrites",
      "the known members (QueryResult, CommandType, Client). Rewrite any other remaining",
      "Tailordb.* reference to its tailordb.* equivalent (and confirm the member still",
      "exists on the lowercase namespace).",
      'Also add `import "@tailor-platform/sdk/runtime/globals"` at the top of each file',
      "that contains any tailordb.* type reference — v2 no longer activates ambient",
      "declarations automatically on SDK import.",
    ].join("\n"),
  },
  {
    id: "v2/db-type-to-table",
    name: "db.type() → db.table()",
    description:
      "Rename TailorDB schema builder calls from `db.type()` to `db.table()`. TailorDB schema definitions now use table terminology in SDK projects.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_4,
    scriptPath: "v2/db-type-to-table/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    legacyPatterns: ["db.type"],
    examples: [
      {
        before:
          'import { db } from "@tailor-platform/sdk";\n\nexport const user = db.type("User", {\n  name: db.string(),\n});',
        after:
          'import { db } from "@tailor-platform/sdk";\n\nexport const user = db.table("User", {\n  name: db.string(),\n});',
      },
    ],
    prompt: [
      "In Tailor SDK v2, TailorDB schema definitions use db.table(...) instead of",
      "db.type(...). The codemod rewrites member accesses on db imported from",
      "@tailor-platform/sdk, including aliases such as `import { db as schema }`.",
      "It flags destructured builder aliases such as `const { type } = db` and",
      "local builder aliases such as `const schema = db`, `schema = db`, or",
      "`function make(schema = db) { ... }` for manual review because the local",
      "alias may require call-site renaming.",
      "Review any remaining db.type references and rename SDK TailorDB schema builder",
      "calls to db.table. Leave unrelated local objects with a .type() method unchanged.",
    ].join("\n"),
  },
  {
    id: "v2/forward-relation-name",
    name: "TailorDB forward relation names derive from field names",
    description:
      "Review TailorDB relations that omit `toward.as`. Their forward GraphQL field names now derive from the relation field name with a trailing `ID`, `Id`, or `id` removed, instead of from the target table name.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_5,
    scriptPath: "v2/forward-relation-name/scripts/transform.js",
    reviewOnly: true,
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [
      /\.relation\b(?!\s*\()/,
      /\{[^}\n]*\brelation\b[^}\n]*\}\s*=/,
      /\[\s*["']relation["']\s*\]/,
    ],
    examples: [
      {
        caption: "Preserve the v1 GraphQL field name by making it explicit:",
        before: [
          "ownerId: db.uuid().relation({",
          '  type: "n-1",',
          "  toward: { type: user },",
          "}),",
        ].join("\n"),
        after: [
          "ownerId: db.uuid().relation({",
          '  type: "n-1",',
          '  toward: { table: user, as: "user" },',
          "}),",
        ].join("\n"),
      },
    ],
    prompt: [
      "Tailor SDK v2 derives a default forward GraphQL relation name from the source",
      "field name by removing a trailing ID, Id, or id. V1 derived it from the target",
      "table name. Review each reported non-self relation that omits toward.as.",
      "",
      "If consumers must keep using the v1 GraphQL field name, inspect the v1 schema and",
      "copy that exact field name into toward.as. Otherwise, update GraphQL operations",
      "and consumer code to use the new field-based name. No change is needed when the old",
      "and new names are identical. Relations with a guaranteed non-empty toward.as,",
      "self-relations, and keyOnly relations are unchanged. For an empty or dynamic",
      "toward.as, determine whether its runtime value can be falsy; if so, treat the",
      "relation as using the default name.",
      "",
      "A relation field without a trailing ID, Id, or id would default to its own scalar",
      "field name and therefore conflict. Give that relation an explicit toward.as.",
    ].join("\n"),
  },
  {
    id: "v2/execute-script-arg",
    name: "executeScript arg JSON.stringify → value",
    description:
      "Unwrap `JSON.stringify(...)` passed as the `executeScript` `arg` option. In v2 `arg` takes a JSON-serializable value and is serialized internally, so a pre-stringified argument double-encodes.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    scriptPath: "v2/execute-script-arg/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,mjs,cjs,js}"],
    suspiciousPatterns: [
      ["executeScript", "JSON.stringify", /\barg\s*[:=]|["']arg["']\s*(?::|\]\s*[:=])/],
    ],
    prompt: [
      "In Tailor SDK v2 the executeScript() arg option takes a JSON-serializable value",
      "and is serialized internally, so a pre-stringified argument double-encodes. The",
      "codemod already rewrote the direct form arg: JSON.stringify(X) to arg: X. Review",
      "the executeScript calls in these files for cases it could not rewrite — where the",
      "arg value is reached indirectly, for example:",
      "- a variable holding a JSON.stringify(...) result (const s = JSON.stringify(x); ... arg: s)",
      "- JSON.stringify(x, null, 2) or another multi-argument form",
      "- an options object built or spread dynamically",
      "",
      "For each such call, pass the underlying value directly as arg (drop the",
      "JSON.stringify wrapper) so executeScript serializes it once. Leave calls that",
      "already pass a plain value unchanged.",
    ].join("\n"),
    examples: [
      {
        before: "await executeScript({ ...opts, arg: JSON.stringify({ a: 1 }) });",
        after: "await executeScript({ ...opts, arg: { a: 1 } });",
      },
    ],
  },
  {
    id: "v2/idp-publish-events-rename",
    name: "defineIdp publishUserEvents → publishEvents",
    description:
      "Rename the `defineIdp` option `publishUserEvents` to `publishEvents`, matching the field name that TailorDB tables, resolvers, and workflows already use.",
    since: "1.5.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_11,
    // No legacyPatterns: a shorthand rewrite keeps `publishUserEvents` as the
    // value identifier, so the token survives a successful migration. What the
    // transform cannot reach is reported by reviewFindings instead.
    scriptPath: "v2/idp-publish-events-rename/scripts/transform.js",
    examples: [
      {
        before:
          'import { defineIdp } from "@tailor-platform/sdk";\n\nexport const idp = defineIdp("my-idp", {\n  clients: ["my-client"],\n  publishUserEvents: true,\n});',
        after:
          'import { defineIdp } from "@tailor-platform/sdk";\n\nexport const idp = defineIdp("my-idp", {\n  clients: ["my-client"],\n  publishEvents: true,\n});',
      },
      {
        caption: "A shorthand option keeps reading the same local:",
        before: 'defineIdp("my-idp", { clients, publishUserEvents });',
        after: 'defineIdp("my-idp", { clients, publishEvents: publishUserEvents });',
      },
    ],
    prompt: [
      "In Tailor SDK v2, the IdP option `publishUserEvents` is renamed to",
      "`publishEvents`, so all four services that publish events use one field name.",
      "The codemod rewrites the option key on `defineIdp` calls whose callee resolves",
      "to the SDK export, including aliased and namespace imports, and rewrites a",
      "shorthand `{ publishUserEvents }` to `{ publishEvents: publishUserEvents }` so",
      "it keeps reading the same local.",
      "",
      "Also review, and migrate by hand:",
      "- An options object built in a variable or spread into the call — the codemod",
      "  only rewrites object literals passed directly to `defineIdp`.",
      "- A computed key (e.g. `[key]: value`) that resolves to `publishUserEvents`.",
      "- Type annotations or interfaces that declare the option themselves.",
      "- A file where a local declaration shadows the `defineIdp` import; the codemod",
      "  skips it because the call may not be the SDK export.",
    ].join("\n"),
  },
  {
    id: "v2/wait-point-rename",
    name: "defineWaitPoint/defineWaitPoints → createWaitPoint/createWaitPoints",
    description:
      "Rename `defineWaitPoint` and `defineWaitPoints` to `createWaitPoint` and `createWaitPoints`. The functions create runtime instances with `.wait()` / `.resolve()` methods, so the `create*` prefix is used consistently.",
    since: "1.0.0",
    until: "2.0.0",
    scriptPath: "v2/wait-point-rename/scripts/transform.js",
    legacyPatterns: ["defineWaitPoint", "defineWaitPoints"],
    examples: [
      {
        before:
          'import { defineWaitPoints } from "@tailor-platform/sdk";\n\nexport const { approval } = defineWaitPoints((define) => ({\n  approval: define<{ message: string }, { approved: boolean }>(),\n}));',
        after:
          'import { createWaitPoints } from "@tailor-platform/sdk";\n\nexport const { approval } = createWaitPoints((define) => ({\n  approval: define<{ message: string }, { approved: boolean }>(),\n}));',
      },
    ],
  },
  {
    id: "v2/workflow-trigger-rename",
    name: "workflow.triggerWorkflow/triggerJobFunction/resumeWorkflow → startWorkflow/execJobFunction/resumeWorkflowExecution",
    description:
      "Rename tailor.workflow call sites from the pre-alignment triggerWorkflow/triggerJobFunction/resumeWorkflow names to the canonical startWorkflow/execJobFunction/resumeWorkflowExecution names, on both the ambient tailor.workflow global and a workflow value imported from @tailor-platform/sdk/runtime(/workflow). For a renamed triggerWorkflow call, also renames a literal `invoker` option key to `authInvoker` — startWorkflow's options expect the platform shape directly, unlike the removed triggerWorkflow wrapper, which converted invoker to authInvoker internally.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_6,
    scriptPath: "v2/workflow-trigger-rename/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    legacyPatterns: ["triggerWorkflow", "triggerJobFunction", "resumeWorkflow"],
    examples: [
      {
        before:
          'import { workflow } from "@tailor-platform/sdk/runtime";\n\nawait workflow.triggerWorkflow("myWorkflow", { data: "value" });',
        after:
          'import { workflow } from "@tailor-platform/sdk/runtime";\n\nawait workflow.startWorkflow("myWorkflow", { data: "value" });',
      },
      {
        caption: "A literal invoker option is renamed to authInvoker:",
        before:
          'await workflow.triggerWorkflow("myWorkflow", { data: "value" }, { invoker: myInvoker });',
        after:
          'await workflow.startWorkflow("myWorkflow", { data: "value" }, { authInvoker: myInvoker });',
      },
    ],
    prompt: [
      "The pre-alignment tailor.workflow names triggerWorkflow, triggerJobFunction, and",
      "resumeWorkflow are removed from the SDK's type surface in v2; use the canonical",
      "startWorkflow, execJobFunction, and resumeWorkflowExecution names instead. The",
      "codemod rewrites direct member-access call sites on the ambient tailor.workflow",
      "global and on a workflow value imported from @tailor-platform/sdk/runtime or",
      "@tailor-platform/sdk/runtime/workflow (including aliased imports). It skips a",
      "file entirely when a local declaration shadows the workflow import or the",
      "ambient tailor name, to avoid rewriting an unrelated same-named value — review",
      "those manually.",
      "",
      "For a renamed triggerWorkflow call, the codemod also renames a literal invoker",
      "option key (including shorthand { invoker }) to authInvoker, since startWorkflow",
      "expects the platform's authInvoker shape directly while triggerWorkflow's removed",
      "wrapper converted invoker to authInvoker internally.",
      "",
      "Also review, and migrate by hand:",
      "- Destructured references (e.g. const { triggerWorkflow } = workflow) — the",
      "  codemod only rewrites direct member-access calls.",
      "- Imported TriggerWorkflowOptions / TriggerJobFunctionOptions types — rename",
      "  them to StartWorkflowOptions / ExecJobFunctionOptions.",
      "- An invoker option passed via a variable or spread (not a literal object) —",
      "  the codemod only inspects literal object arguments; rename the invoker key",
      "  to authInvoker in the options object's own definition.",
      "- A renamed triggerJobFunction call whose target is another workflow job —",
      "  rewrite it further to that job's own .start() method (e.g. worker.start(args)).",
      "  Calling execJobFunction directly is not detected as a build-time dependency",
      "  and fails the build.",
    ].join("\n"),
  },
  {
    id: "v2/exec-job-function-rename",
    name: "workflow.startJobFunction → execJobFunction",
    description:
      "`tailor.workflow.startJobFunction` and the `StartJobFunctionOptions` type are removed in v2. Use the canonical `execJobFunction` / `ExecJobFunctionOptions`: `Exec*` blocks and returns the job's result, while `Start*` returns only an execution ID. The codemod rewrites member-access call sites on the ambient `tailor.workflow` global and on a `workflow` value imported from @tailor-platform/sdk/runtime(/workflow), and renames `StartJobFunctionOptions` imports along with the type references that resolve to them.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_11,
    scriptPath: "v2/exec-job-function-rename/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    legacyPatterns: ["startJobFunction", "StartJobFunctionOptions"],
    examples: [
      {
        before:
          'import { workflow } from "@tailor-platform/sdk/runtime";\n\nconst result = workflow.startJobFunction("myJob", { data: "value" });',
        after:
          'import { workflow } from "@tailor-platform/sdk/runtime";\n\nconst result = workflow.execJobFunction("myJob", { data: "value" });',
      },
    ],
    prompt: [
      "startJobFunction is removed from the SDK's workflow runtime surface in v2;",
      "execJobFunction is the canonical name for a blocking job call that returns the",
      "job's result. The codemod rewrites direct member-access calls on the ambient",
      "tailor.workflow global and on a workflow value imported from",
      "@tailor-platform/sdk/runtime or @tailor-platform/sdk/runtime/workflow (including",
      "aliased imports), and renames the StartJobFunctionOptions type. It skips a file",
      "entirely when a local declaration shadows the workflow import or the ambient",
      "tailor name, to avoid rewriting an unrelated same-named value.",
      "",
      "Also review, and migrate by hand:",
      "- Destructured references (e.g. const { startJobFunction } = workflow) — the",
      "  codemod only rewrites direct member-access calls.",
      "- mockWorkflow().startJobFunction in tests — assert on the execJobFunction vi.fn",
      "  instead; the alias was the same mock function.",
      "- A file that already imports ExecJobFunctionOptions alongside the removed type —",
      "  rename the remaining references by hand and drop the duplicate specifier.",
      "- A renamed call whose target is another workflow job — rewrite it further to",
      "  that job's own .start() method (e.g. worker.start(args)). Calling",
      "  execJobFunction directly is not detected as a build-time dependency and fails",
      "  the build.",
    ].join("\n"),
  },
  {
    id: "v3/remove-workflow-exec-job-function",
    name: "workflow.execJobFunction (imported) removed — use job.start()",
    description:
      "`execJobFunction` on the `workflow` value imported from @tailor-platform/sdk/runtime(/workflow) is removed in v3. Calling it directly from a workflow job body to reach another job is not detected as a build-time dependency and has no working use; the target job's own `.start()` method is the only supported way to call it. This does not affect the ambient `tailor.workflow.execJobFunction` global, which remains fully supported — `.start()` itself compiles down to `globalThis.tailor.workflow.execJobFunction` at build time.",
    since: "1.0.0",
    until: "3.0.0",
    // No scriptPath: rewriting a call site requires resolving the job-name
    // string to the WorkflowJob binding in scope, which is not mechanically
    // decidable in general — this is a codemod-less ("manual") migration.
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: ["execJobFunction"],
    examples: [
      {
        before:
          'import { workflow } from "@tailor-platform/sdk/runtime";\n\nawait workflow.execJobFunction("worker", { id: 1 });',
        after: 'import { worker } from "./jobs/worker";\n\nawait worker.start({ id: 1 });',
      },
    ],
    prompt: [
      "workflow.execJobFunction — the value imported from",
      "@tailor-platform/sdk/runtime or @tailor-platform/sdk/runtime/workflow — is",
      "removed in v3. Replace each call with the target job's own .start() method:",
      "import the WorkflowJob the call names and call <job>.start(args, options)",
      'instead of workflow.execJobFunction("<job-name>", args, options).',
      "",
      "This only removes the re-export from @tailor-platform/sdk/runtime. It does",
      "not affect the ambient tailor.workflow.execJobFunction global, which stays",
      "fully supported; .start() itself compiles down to",
      "globalThis.tailor.workflow.execJobFunction at build time.",
      "This codemod does not rewrite ambient tailor.workflow.execJobFunction(...)",
      "call sites, since removing the import re-export does not affect them — but",
      "if such a call site sits inside workflow job source and calls another job",
      "by name, a separate build-time check already rejects it; migrate that call",
      "to the target job's own .start() method too.",
      "",
      "If the job name passed to execJobFunction is not a string literal (a truly",
      "dynamic dispatch), there is currently no supported replacement — .start()",
      "only targets a statically known job. Flag this case for a human instead of",
      "guessing a rewrite.",
    ].join("\n"),
  },
  {
    id: "v2/open-download-stream",
    name: "openDownloadStream → downloadStream",
    description:
      "The deprecated `openDownloadStream` file-streaming API is removed in v2. Use `downloadStream` for streamed file downloads. The generated file utilities now emit `downloadFileStream` (which calls `downloadStream` and returns `FileDownloadStreamResponse`) instead of the removed `openFileDownloadStream` helper.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    // No scriptPath: this is a codemod-less ("manual") migration.
    filePatterns: ["**/*.{ts,tsx,mts,cts,mjs,cjs,js}"],
    suspiciousPatterns: ["openDownloadStream", "openFileDownloadStream"],
    examples: [
      {
        before: "const res = await openDownloadStream(namespace, typeName, fieldName, recordId);",
        after: "const res = await downloadStream(namespace, typeName, fieldName, recordId);",
      },
    ],
    prompt: [
      "The openDownloadStream file-streaming API is removed in v2. Replace every call to",
      "openDownloadStream with downloadStream (same arguments). If you used the generated",
      "openFileDownloadStream helper, switch to downloadFileStream, which calls",
      "downloadStream and returns FileDownloadStreamResponse.",
    ].join("\n"),
  },
  {
    id: "v2/runtime-globals-opt-in",
    name: "Ambient runtime globals are opt-in",
    description:
      'Importing `@tailor-platform/sdk` no longer activates the ambient `tailor.*` / `tailordb.*` global declarations. The codemod rewrites simple direct `new tailor.idp.Client(...)` calls to the typed `idp.Client` wrapper from `@tailor-platform/sdk/runtime`; broader runtime global usage remains review-only. Only if you relied on the ambient globals directly, add `import "@tailor-platform/sdk/runtime/globals"`. (The capital-cased `Tailordb.*` namespace is removed separately — see the `Tailordb → tailordb` codemod.)',
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    scriptPath: "v2/runtime-globals-opt-in/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [
      "tailor.context",
      "tailor.iconv",
      "tailor.idp",
      "tailor.secretmanager",
      "tailor.authconnection",
      "tailor.workflow",
      "tailor[",
      "tailordb.Client",
      "tailordb.CommandType",
      "tailordb.QueryResult",
      "tailordb.file",
      "tailordb[",
      "TailorDBFileError",
      "TailorErrorItem",
      "TailorErrorMessage",
      "TailorErrors",
    ],
    sourceStringSuspiciousPatterns: [
      /\bnew\s+tailor\.idp\.Client\b/,
      /[=(:,[]\s*tailor\.idp\.Client\b/,
      /(?:(?:=>|[=(:,<{]|\[)\s*|\b(?:return|await|typeof)\s+)tailor\.(?:authconnection|context|iconv|idp|secretmanager|workflow)(?:\.[A-Za-z_$][\w$]*)?\b/,
      /\btailor\.(?:authconnection|context|iconv|idp|secretmanager|workflow)\.[A-Za-z_$][\w$]*\s*\(/,
      "tailor[",
      /\btailordb\.file\.[A-Za-z_$][\w$]*\s*\(/,
      /(?:(?:=>|[=(:,<{]|\[)\s*|\b(?:return|await|typeof)\s+)tailordb\.file\b/,
      /(?:\bnew\s+|(?:=>|[=(:,<{]|\[)\s*|\b(?:return|await|typeof)\s+)tailordb\.(?:Client|CommandType|QueryResult)\b/,
      /<\s*tailordb\.(?:Client|CommandType|QueryResult)\b/,
      "tailordb[",
      /(?:\bnew\s+|\bthrow\s+|\binstanceof\s+)Tailor(?:DBFileError|Errors|ErrorMessage)\b/,
      /(?:[:=<]\s*|\bas\s+)Tailor(?:DBFileError|Errors|ErrorMessage|ErrorItem)\b/,
      /[:<]\s*TailorErrorItem\b/,
    ],
    examples: [
      {
        caption:
          "Preferred: switch to the typed wrappers from `@tailor-platform/sdk/runtime` and drop the ambient globals:",
        before: "const client = new tailor.idp.Client();",
        after:
          'import { idp } from "@tailor-platform/sdk/runtime";\nconst client = new idp.Client({ namespace: "my-namespace" });',
      },
      {
        caption:
          "Fallback: only if you must keep referencing the bare `tailor.*` names, opt into the global declarations:",
        before: "const client = new tailor.idp.Client();",
        after:
          'import "@tailor-platform/sdk/runtime/globals";\nconst client = new tailor.idp.Client();',
      },
    ],
    prompt: [
      "The v2 SDK no longer enables ambient Tailor runtime globals from",
      "`@tailor-platform/sdk`. For each flagged file that uses `tailor.*`,",
      "`tailordb.*`, or Tailor runtime error globals, prefer migrating to the",
      "typed wrappers from `@tailor-platform/sdk/runtime`. The codemod already",
      "rewrites direct `new tailor.idp.Client(...)` calls to `new idp.Client(...)`",
      "when the file has no conflicting `tailor` or `idp` binding. For any remaining",
      "`tailor.idp.Client` references, either resolve the binding collision and use",
      "`idp.Client`, or keep the ambient global deliberately.",
      "",
      "Only when the file must keep referencing the bare `tailor.*` names directly,",
      "opt into the global declarations instead by adding one of these:",
      '- per-file: `import "@tailor-platform/sdk/runtime/globals";`',
      '- project-wide: `"types": ["@tailor-platform/sdk/runtime/globals"]` in',
      "  the relevant tsconfig compilerOptions",
      "",
      "Leave files unchanged when the matching name is local, imported from another",
      "module, or appears only in comments or prose strings. Embedded code strings",
      "that use runtime globals are review-only findings; do not insert imports inside",
      "string literals.",
    ].join("\n"),
  },
  {
    id: "v2/workflow-trigger-dispatch",
    name: "Workflow job start() and start tests",
    description:
      "Workflow job `.start()` (previously `.trigger()`) now aligns with the platform runtime: it returns the job result directly instead of a Promise wrapper, and tests no longer run job bodies locally. Mock start responses with `mockWorkflow()` (`setJobHandler` / `enqueueResult`, assert via `startedJobs`), or use `runWorkflowLocally()` for a full-chain local run.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    suspiciousPatterns: [".trigger("],
    examples: [
      {
        caption: "Tests must mock the workflow runtime instead of running bodies locally:",
        before: 'const result = await orderJob.start({ id });\nexpect(result.status).toBe("done");',
        after:
          'using wf = mockWorkflow();\nwf.setJobHandler((jobName) => (jobName === "order-job" ? { status: "done" } : null));\nconst result = await orderJob.start({ id });\nexpect(result.status).toBe("done");',
      },
    ],
    prompt: [
      "Workflow job .start() now uses the platform workflow runtime instead of running",
      "the job body locally. In tests, acquire `using wf = mockWorkflow()` and provide",
      "start responses (setJobHandler / enqueueResult), or use runWorkflowLocally() for a",
      "full-chain local run; an unmocked start now throws. Outside tests, treat the",
      "start result as the job output directly (no Promise wrapper to unwrap).",
    ].join("\n"),
  },
  {
    id: "v2/workflow-start-rename",
    name: "Workflow.trigger()/WorkflowJob.trigger() → .start()",
    description:
      "Rename `Workflow.trigger()` (returned by `createWorkflow()`) and `WorkflowJob.trigger()` (returned by `createWorkflowJob()`) to `.start()`, aligning the SDK's ergonomic verb with the platform's `start*` RPC vocabulary. No codemod ships for this rename: distinguishing a workflow/job `.trigger()` call from an unrelated object's own `.trigger()` method requires resolving the receiver back to a `createWorkflow`/`createWorkflowJob` result across files, which the SDK's own CLI bundler already does for build-time rewriting. Reusing that logic in a standalone script is a nontrivial lift, and — unlike the bundler, which fails loudly when it cannot rewrite a call — a codemod false positive would silently rewrite an unrelated `.trigger()` call with no error. For the call-site volume this rename typically involves, manual review guided by the prompt below is the safer trade-off.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_7,
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [".trigger("],
    examples: [
      {
        before: [
          "const inventory = checkInventory.trigger({ orderId: input.orderId });",
          'const workflowRunId = await orderProcessingWorkflow.trigger(args, { invoker: "manager" });',
        ].join("\n"),
        after: [
          "const inventory = checkInventory.start({ orderId: input.orderId });",
          'const workflowRunId = await orderProcessingWorkflow.start(args, { invoker: "manager" });',
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v2, the ergonomic .trigger() method on a createWorkflow() or",
      "createWorkflowJob() result is renamed to .start(). This is unrelated to the",
      "separate tailor.workflow.triggerWorkflow/triggerJobFunction/resumeWorkflow removal",
      "(see the workflow-trigger-rename codemod) — this rename targets the SDK's own",
      "ergonomic wrapper, not the low-level platform call.",
      "",
      "For each flagged `.trigger(` call in these files:",
      "1. Confirm the receiver is a workflow or job object — typically a local const",
      "   assigned from createWorkflow(...)/createWorkflowJob(...), a named import of one,",
      "   or the default import of a workflow module. Skip receivers that are unrelated",
      "   objects with their own .trigger() method (state machines, event emitters, etc.).",
      "2. Rename the call from .trigger(...) to .start(...); the argument list is unchanged.",
      "3. Update any mock/test code that reads WorkflowJob['trigger'] / Workflow['trigger']",
      "   as a type, or that mocks the ergonomic method via a wrapper — for example,",
      "   `wf.job(definition)` / `wf.workflow(definition)` from mockWorkflow() now return a",
      "   mock of the `.start` method.",
      '4. Update prose/docs/comments that say "trigger the workflow/job" to "start" only',
      "   where they describe this SDK verb specifically, not unrelated event terminology.",
    ].join("\n"),
  },
  {
    id: "v2/publish-events-recomputed-per-deploy",
    name: "publishEvents recomputed from the executors in each deploy",
    description:
      "An unset `publishEvents` is recomputed on every `deploy` from the executors taking part in the run, in both directions: adding a subscribing trigger turns publishing on, and removing the last one turns it back off. Previously a workflow or job kept publishing once it had been enabled, so a workflow whose subscribing trigger is already gone stops publishing on the next `deploy` — declare `publishEvents: true` on it if something outside this project consumes those events. `deploy` also stops instead of applying when a subscription cannot be satisfied: when a trigger names a resource no config in the run declares, when a workflow or job combines `publishEvents: false` with a subscribing trigger, and when a config that resolves without an `id` subscribes across configs. Each of those errors names the resource and both ways to resolve it.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_11,
    notice: true,
  },
  {
    id: "v2/cli-token-keyring-storage",
    name: "CLI tokens stored in the OS keyring",
    description:
      "CLI login tokens are stored in the OS keyring by default when available, falling back to the platform config file when it is not. No source change is required; re-login if you need tokens moved into the keyring.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    notice: true,
  },
  {
    id: "v2/cli-users-by-subject",
    name: "CLI users keyed by subject ID",
    description:
      "The CLI stores human users by their stable subject ID instead of email (email is kept for display). Legacy email-keyed entries are migrated automatically on the next login or token refresh. No source change is required.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    notice: true,
  },
  {
    id: "v2/function-logs-content-hash",
    name: "function logs require a content hash for source mapping",
    description:
      "`tailor function logs` maps stack traces against the function bundle only when the execution recorded a `contentHash`. Executions without one now show raw stack traces instead of mapped frames. No source change is required.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_1,
    notice: true,
  },
  {
    id: "v2/tailordb-timestamps-required",
    name: "`db.fields.timestamps()`: `updatedAt` becomes required",
    description:
      'The `updatedAt` field from `db.fields.timestamps()` changes from optional to required (non-null): it defaults to the current time and keeps refreshing automatically on every update, though a value you provide explicitly is still respected. Applying this change to a table that already has rows with `updatedAt: null` makes `deploy` fail with `field "updatedAt" cannot be updated from non-required to required when records with null values exist`. Backfill those rows first, e.g. `UPDATE <table> SET "updatedAt" = "createdAt" WHERE "updatedAt" IS NULL` for each affected table — see [TailorDB migration operations](../services/tailordb/migration-operations.md#performance-and-large-tables) for splitting a large backfill across primary-key ranges if a single `UPDATE` times out.',
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_2,
    notice: true,
  },
  {
    id: "v2/rename-bin",
    name: "tailor-sdk binary → tailor",
    description:
      "Rename the CLI binary from `tailor-sdk` to `tailor` in package.json scripts, shell scripts, CI workflows, source files, generated declaration comments, and documentation. Does not rename `.tailor-sdk` directory paths or the `create-tailor-sdk` scaffolding package. Note: v2 also changes the default generated output directory from `.tailor-sdk/` to `.tailor/` and the setup lock file from `.github/tailor-sdk.lock` to `.github/tailor.lock`. Run `mv .tailor-sdk .tailor` to migrate the generated output directory (preserves auth connection state and other local files). Run `git mv .github/tailor-sdk.lock .github/tailor.lock` if the old lock file exists; without it `tailor setup check` will treat all managed workflows as missing. Exact ignore-file entries for `.tailor-sdk/` are handled by the generated-output ignore codemod. If your CI workflows were generated by `tailor setup`, re-run `tailor setup` afterwards so they pin tailor-platform/actions v2 — the v1 actions invoke the removed `tailor-sdk` bin.",
    since: "1.0.0",
    until: "2.0.0",
    scriptPath: "v2/rename-bin/scripts/transform.js",
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,yml,yaml}",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      "**/*.md",
    ],
    legacyPatterns: ["tailor-sdk"],
    sourceStringLegacyPatterns: [
      RENAME_BIN_SOURCE_LEGACY_PATTERN,
      RENAME_BIN_QUOTED_SOURCE_LEGACY_PATTERN,
      RENAME_BIN_QUOTED_LEGACY_COMMAND_PATTERN,
    ],
    sourceTextLegacyPatterns: [
      RENAME_BIN_SOURCE_LEGACY_PATTERN,
      RENAME_BIN_QUOTED_SOURCE_LEGACY_PATTERN,
      RENAME_BIN_QUOTED_LEGACY_COMMAND_PATTERN,
    ],
    examples: [
      {
        lang: "sh",
        before: "tailor-sdk deploy\nnpx tailor-sdk@latest login",
        after: "tailor deploy\nnpx @tailor-platform/sdk@latest login",
      },
    ],
    prompt: [
      "Rename any remaining `tailor-sdk` binary invocations to `tailor`. Only rewrite",
      "the binary name — leave `.tailor-sdk` directory paths and `create-tailor-sdk`",
      "package references unchanged.",
    ].join("\n"),
  },
  {
    id: "v2/tailor-output-ignore-dir",
    name: ".tailor-sdk ignore entries → .tailor",
    description:
      "Rewrite exact ignore-file entries for the v1 generated output directory from `.tailor-sdk` to the v2 `.tailor` directory. Other `.tailor-sdk` paths and prose are left unchanged.",
    since: "1.0.0",
    until: "2.0.0",
    scriptPath: "v2/tailor-output-ignore-dir/scripts/transform.js",
    filePatterns: [
      "**/.gitignore",
      "**/.npmignore",
      "**/.dockerignore",
      "**/gitignore",
      "**/npmignore",
      "**/dockerignore",
      "**/_gitignore",
      "**/_npmignore",
      "**/_dockerignore",
      "**/__dot__gitignore",
      "**/__dot__npmignore",
      "**/__dot__dockerignore",
      "**/*.gitignore",
      "**/*.npmignore",
      "**/*.dockerignore",
    ],
    examples: [
      {
        lang: "gitignore",
        before: ".tailor-sdk/",
        after: ".tailor/",
      },
    ],
  },
  {
    id: "v2/tailordb-validate-simplify",
    name: "ValidateFn simplification and type-level validate",
    description:
      "Field-level `ValidateFn` is simplified from `(args: { value, data, invoker }) => boolean` to `(args: { value }) => string | void` — the function now returns the error message directly instead of a separate `[fn, message]` tuple. The `ValidateConfig` tuple form and `Validators<F>` record syntax on `db.type().validate()` are removed. Type-level validation uses `db.type().validate((args, issues) => void)` with `{ newRecord, oldRecord, invoker }` args and an `issues(field, message)` callback for cross-field rules.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_5,
    suspiciousPatterns: ["ValidateConfig", "Validators<", "ValidatorsBase", ".validate("],
    examples: [
      {
        caption:
          "Field-level validate: return an error message string instead of a boolean (tuple form removed):",
        before:
          '.validate(\n  [({ value }) => value.length > 5, "Name must be longer than 5 characters"],\n)',
        after:
          '.validate(({ value }) =>\n  value.length <= 5 ? "Name must be longer than 5 characters" : undefined,\n)',
      },
      {
        caption:
          "Type-level validate: per-field record syntax replaced by a single function with `issues()` callback:",
        before:
          '.validate({\n  name: [({ value }) => value.length > 5, "Name must be longer than 5"],\n})',
        after:
          '.validate(({ newRecord }, issues) => {\n  if (newRecord.name && newRecord.name.length <= 5) {\n    issues("name", "Name must be longer than 5");\n  }\n})',
      },
    ],
    prompt: [
      "The v2 SDK simplifies field validation and introduces type-level validation.",
      "",
      "Field-level `.validate()` changes:",
      "- Signature: `(args: { value, data, invoker }) => boolean` → `(args: { value }) => string | void`",
      "- The function now returns the error message string directly (or undefined/void to pass)",
      "  instead of returning a boolean with the message in a separate tuple.",
      "- The `[fn, errorMessage]` tuple form (`ValidateConfig`) is removed.",
      "- `data` and `invoker` are no longer available in field-level validators.",
      "  Use type-level `.validate()` for cross-field or invoker-dependent rules.",
      "",
      "Type-level `.validate()` on `db.type()` changes:",
      "- Old: `.validate({ fieldName: fn | [fn, msg] | fn[] })` (per-field record, `Validators<F>` type)",
      "- New: `.validate((args, issues) => void)` (single function, `TypeValidateFn<F>` type)",
      "- Args: `{ newRecord, oldRecord, invoker }` — `newRecord` is the record after hooks run",
      "- Call `issues(field, message)` to report validation errors; `field` supports dotted paths",
      "- Move per-field validators that need `data`/`invoker` to the type-level function",
      "",
      "For each remaining `ValidateConfig`, `Validators<`, or old-signature `.validate()` usage:",
      "1. Rewrite field-level validators to return the error string directly",
      "2. Move cross-field / invoker-dependent validators to the type-level function",
      "3. Remove unused `ValidateConfig` / `Validators` type imports",
    ].join("\n"),
  },
  {
    id: "v2/tailordb-hook-redesign",
    name: "TailorDB hook redesign: field-level args and type-level hooks",
    description:
      "Field-level `HookFn` args change from `{ value, data, invoker }` to create `{ input, invoker, now }` / update `{ input, oldValue, invoker, now }` — `value` is renamed to `input`, matching the `input` arg on type-level hooks (same pre-hook data, narrowed to one field); `data` (the full record) is removed; `oldValue` (previous field value) is added for update hooks only; `now` (operation timestamp) is shared across all hooks. Type-level hooks on `db.type().hooks()` change from per-field mapping `{ fieldName: { create, update } }` (`Hooks<F>`) to a single `{ create, update }` object (`TypeHook<F>`) — create hooks take `{ input, invoker, now }`, update hooks take `{ input, oldRecord, invoker, now }` (oldRecord is always non-null). Both return partial field overrides.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_5,
    suspiciousPatterns: ["Hooks<", "HookFn<", "Hook<", ".hooks("],
    examples: [
      {
        caption:
          "Field-level hooks: `value` renamed to `input`, `data` replaced by `oldValue` and `now`; use `now` instead of `new Date()`:",
        before:
          "db.datetime().hooks({\n  create: ({ value }) => value ?? new Date(),\n  update: () => new Date(),\n})",
        after:
          "db.datetime().hooks({\n  create: ({ input, now }) => input ?? now,\n  update: ({ now }) => now,\n})",
      },
      {
        caption:
          "Type-level hooks: per-field mapping replaced by single create/update functions; an update's `input` holds only the fields the update sets, so read the others from `oldRecord`:",
        before:
          ".hooks({\n  fullAddress: {\n    create: ({ data }) => `${data.postalCode} ${data.address}`,\n    update: ({ data }) => `${data.postalCode} ${data.address}`,\n  },\n})",
        after:
          ".hooks({\n  create: ({ input }) => ({\n    fullAddress: `${input.postalCode} ${input.address}`,\n  }),\n  update: ({ input, oldRecord }) => ({\n    fullAddress: `${input.postalCode ?? oldRecord.postalCode} ${input.address ?? oldRecord.address}`,\n  }),\n})",
      },
    ],
    prompt: [
      "The v2 SDK redesigns TailorDB hooks at both field and type levels.",
      "",
      "Field-level `.hooks()` on individual fields:",
      "- Create args: `{ value, data, invoker }` → `{ input, invoker, now }` (no `oldValue`)",
      "- Update args: `{ value, data, invoker }` → `{ input, oldValue, invoker, now }`",
      "- `value` is renamed to `input`, matching the type-level hook's `input` arg — both are",
      "  the same pre-hook data, at different granularity",
      "- `data` (full record) is removed; update hooks get `oldValue` (previous field value) instead",
      "- `now` provides the operation timestamp — use `now` instead of `new Date()`",
      "- If a field-level hook needs the full record (other fields), move it to a type-level hook",
      "",
      "Type-level `.hooks()` on `db.type()`:",
      "- Old: `.hooks({ fieldName: { create: fn, update: fn } })` (per-field mapping, `Hooks<F>` type)",
      "- New: `.hooks({ create: fn, update: fn })` (single object, `TypeHook<F>` type)",
      "- Each function: `({ input, oldRecord, invoker, now }) => ({ fieldName: value, ... })`",
      "- `input` is the pre-hook input (may have nullish values for optional/defaulted fields)",
      "- Create hooks do not receive `oldRecord`; update hooks receive `oldRecord` (always non-null)",
      "- Update hooks' `input` holds only the fields the update sets; read any other field as",
      "  `input.<field> ?? oldRecord.<field>`",
      "- `??` also falls back to the old value when the update sets the field to `null`; for a field the",
      '  update may clear, test the key instead: `"<field>" in input ? input.<field> : oldRecord.<field>`',
      "- Return an object with only the fields to override; unmentioned fields are unchanged",
      "",
      "Migration steps for each `.hooks()` call on a `db.type()`:",
      "1. If the old per-field hooks only use `value`/`invoker` and don't reference `data`,",
      "   convert them to field-level hooks with the new args (`value` → `input`, plus `oldValue`, `now`)",
      "2. If the old hooks reference `data` (cross-field access), convert to a type-level hook",
      "   using `input`/`oldRecord`",
      "3. Remove unused `Hooks<F>` / `HookFn<>` type imports",
    ].join("\n"),
  },
  {
    id: "v2/erd-site-to-plugin",
    name: "`db.<namespace>.erdSite` → `tailordbErdPlugin({ sites })`",
    description:
      "Move the TailorDB `erdSite` setting from `db.<namespace>` in tailor.config.ts into `tailordbErdPlugin({ sites })` from `@tailor-platform/sdk-plugin-tailordb-erd`, registered via definePlugins(). The core config schema no longer accepts `erdSite`; the `tailor tailordb erd` commands read the target static website from the plugin configuration and validate each site name against `staticWebsites`. Install `@tailor-platform/sdk-plugin-tailordb-erd` as a dev dependency: the migrated config imports it, so config loading fails with a module-not-found error until it is installed.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_9,
    scriptPath: "v2/erd-site-to-plugin/scripts/transform.js",
    legacyPatterns: ["erdSite:"],
    // Quoted keys ("erdSite": ...) survive only as string fragments after
    // masking, so they need the sourceString variants to be detected at all.
    sourceStringLegacyPatterns: ["erdSite"],
    // erdSite matching uses property-key shapes only, so an unrelated
    // `erdSite` variable (e.g. a defineStaticWebSite binding) is not
    // re-flagged after a clean transform. tailordbErdPlugin flags every
    // migrated config so the LLM verifies the new package is installed.
    suspiciousPatterns: ["erdSite:", /\berdSite\s*[,}]/, "tailordbErdPlugin"],
    sourceStringSuspiciousPatterns: ["erdSite"],
    examples: [
      {
        before: [
          "export default defineConfig({",
          "  db: {",
          "    tailordb: {",
          '      files: ["./tailordb/*.ts"],',
          '      erdSite: "my-erd-site",',
          "    },",
          "  },",
          "});",
        ].join("\n"),
        after: [
          'import { tailordbErdPlugin } from "@tailor-platform/sdk-plugin-tailordb-erd";',
          "",
          "export default defineConfig({",
          "  db: {",
          "    tailordb: {",
          '      files: ["./tailordb/*.ts"],',
          "    },",
          "  },",
          "});",
          "",
          "export const plugins = definePlugins(",
          '  tailordbErdPlugin({ sites: { tailordb: "my-erd-site" } }),',
          ");",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v2 the TailorDB `erdSite` setting is removed from the core config",
      "schema; the ERD deploy target is configured on the ERD CLI plugin instead. The",
      "codemod rewrites literal `db.<namespace>.erdSite` entries inside top-level",
      "defineConfig() calls into a `tailordbErdPlugin({ sites: { <namespace>: <value> } })`",
      "argument of definePlugins(), importing it from @tailor-platform/sdk-plugin-tailordb-erd.",
      "",
      "First, for every config that now registers tailordbErdPlugin, make sure",
      "@tailor-platform/sdk-plugin-tailordb-erd is installed as a dev dependency — the",
      "migrated config imports it, so config loading fails with ERR_MODULE_NOT_FOUND",
      "until it is installed.",
      "",
      "For any remaining `erdSite` config keys the codemod did not rewrite — a db config",
      "built dynamically or passed via a variable, quoted or computed keys, spread",
      "properties, a defineConfig() call inside a factory function, or a file that",
      "already registers tailordbErdPlugin — move the namespace → static-website-name",
      "mapping into tailordbErdPlugin({ sites }) and delete the `erdSite` key. For",
      "factory-built configs, keep any referenced parameters or locals in scope when",
      "moving the value to the module-level definePlugins() export. Each site name",
      "must match a static website defined in staticWebsites. Leave unrelated",
      "identifiers that merely contain the name (e.g. a defineStaticWebSite variable",
      "named erdSite) unchanged.",
    ].join("\n"),
  },
  {
    id: "v2/generate-watch-flag",
    name: "generate --watch flag removed",
    description:
      "Review and remove `tailor generate --watch` / `-W` invocations and the `watch` option on `GenerateOptions`. The flag, its dependency watcher, and the self-restart-on-change logic are removed; `generate` now always performs a single generation pass.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_6,
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,yml,yaml}",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      "**/*.md",
    ],
    suspiciousPatterns: [GENERATE_WATCH_FLAG_PATTERN, GENERATE_WATCH_OPTION_PATTERNS],
    jsonStringSuspiciousPatterns: [
      GENERATE_WATCH_FLAG_DECODED_STRING_PATTERN,
      GENERATE_WATCH_OPTION_PATTERNS,
    ],
    examples: [
      {
        lang: "sh",
        caption: "The --watch/-W flag no longer exists; re-run generate after each change:",
        before: "tailor generate --watch",
        after: "tailor generate",
      },
    ],
    prompt: [
      "Tailor SDK v2 removes the `generate --watch` (`-W`) flag along with the",
      "dependency watcher and self-restart logic that powered it. `tailor generate`",
      "now always runs a single generation pass and exits.",
      "",
      "For each flagged `tailor generate ... --watch` / `-W` invocation (package.json",
      "scripts, shell scripts, CI configs, or docs), drop the flag and re-run",
      "`tailor generate` after each change instead. If automatic regeneration on file",
      "change is still needed, wrap the command with a general-purpose file watcher",
      "(e.g. `chokidar-cli`, `nodemon`) at the project level.",
      "",
      "For programmatic use of `generate()` from `@tailor-platform/sdk/cli`, remove the",
      "`watch` field from the `GenerateOptions` argument — the function now performs a",
      "single generation pass and resolves once it completes.",
    ].join("\n"),
  },
  {
    id: "v2/seed-exec-to-cli-plugin",
    name: "Generated seed exec.mjs → tailor seed CLI plugin",
    description:
      "`seedPlugin` no longer generates the `exec.mjs` seed runner. Seeding and validation move to the `tailor seed` commands provided by the `@tailor-platform/sdk-plugin-seed` CLI plugin: install it as a devDependency, replace `node <distPath>/exec.mjs` invocations with `tailor seed apply` and `node <distPath>/exec.mjs validate` with `tailor seed validate`, and delete the stale generated `<distPath>/exec.mjs` file. Seed data and schema generation (`data/*.jsonl`, `data/*.schema.ts`) is unchanged, and the `tailor seed apply` options mirror the old script (`--machine-user`, `--namespace`, `--skip-idp`, `--truncate`, `--yes`, entity-name arguments), plus a new `--upsert` flag to update existing rows instead of failing on duplicate ids.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_9,
    scriptPath: "v2/seed-exec-to-cli-plugin/scripts/transform.js",
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,yml,yaml}",
      "**/*.md",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
    ],
    // The transform declines `fork()` call sites, which need the surrounding
    // async plumbing unwound; `reviewFindings` points at those exact lines.
    // Outside source files `exec.mjs` alone is a generic script name, so the
    // directory-qualified path keeps unrelated runners from being flagged.
    suspiciousPatterns: [/[\w./@~${}-]+\/exec\.mjs/],
    // Source strings keep the bare filename: a forked runner is often assembled
    // (`fork(path.join(distPath, "exec.mjs"))`), leaving no path to match, and
    // `reviewFindings` only reports quoted literal paths.
    sourceStringSuspiciousPatterns: ["exec.mjs"],
    examples: [
      {
        before: '"seed": "node ./seed/exec.mjs",\n"seed:validate": "node ./seed/exec.mjs validate"',
        after: '"seed": "tailor seed apply",\n"seed:validate": "tailor seed validate"',
        lang: "jsonc",
      },
    ],
    prompt: [
      "seedPlugin no longer generates the exec.mjs seed runner in v2. The tailor seed",
      "CLI plugin (@tailor-platform/sdk-plugin-seed) replaces it:",
      "",
      "- Install @tailor-platform/sdk-plugin-seed as a devDependency next to",
      "  @tailor-platform/sdk.",
      "- Replace `node <distPath>/exec.mjs [options] [types...]` invocations with",
      "  `tailor seed apply [options] [entities...]` (same options: --machine-user/-m,",
      "  --namespace/-n, --skip-idp, --truncate, --yes, and entity-name arguments,",
      "  plus a new --upsert flag to update existing rows instead of failing on",
      "  duplicate ids).",
      "- Replace `node <distPath>/exec.mjs validate [path]` with",
      "  `tailor seed validate [path]`.",
      '- Rewrite `fork("<distPath>/exec.mjs", ...)` call sites (test setup files',
      "  typically fork the runner and await a hand-rolled Promise around",
      '  `child.on("close", ...)`). The plugin is a CLI-dispatched binary rather',
      "  than a forkable JS module, so call it synchronously instead —",
      '  `execSync("npx @tailor-platform/sdk seed apply", { env, stdio: "inherit" })` — keeping',
      "  the original `env` and `stdio` forwarding, and unwind the surrounding",
      "  Promise wrapper (drop the now-unused `await`, and the `async` keyword when",
      "  nothing else in the function awaits). Note that `execSync` throws on a",
      "  nonzero exit, replacing the wrapper's explicit reject.",
      "- Delete the stale generated `<distPath>/exec.mjs` file; keep the data/",
      "  directory (JSONL data and generated schemas) as-is. Nothing removes it",
      "  automatically, and a leftover runner keeps working while no longer being",
      "  regenerated.",
    ].join("\n"),
  },
  {
    id: "v2/sdk-test-mocks-to-vitest",
    name: "@tailor-platform/sdk/test global mocks → @tailor-platform/sdk/vitest",
    description:
      "The global platform mocks exported from `@tailor-platform/sdk/test` (`setupTailordbMock`, `setupWorkflowMock`, `setupWaitPointMock`, `setupInvokerMock`, `setupTailorErrorsMock`) and the bundled-output helper `createImportMain` are removed in v2. Use the `tailor-runtime` environment from `@tailor-platform/sdk/vitest` together with `mockTailordb` / `mockWorkflow`: the environment injects `TailorErrors` for you, `setWaitHandler` / `setResolveHandler` replace the wait-point stubs, and the invoker is driven through `globalThis.tailor.context.getInvoker` (or passed directly to `.body()` when testing the TypeScript source). No codemod ships for this migration: it replaces per-test global stubs with a Vitest environment plus disposable mocks, which changes the Vitest config, the setup shape, and the assertions of every affected test. Two other `@tailor-platform/sdk/test` exports are also removed: `WORKFLOW_TEST_ENV_KEY` (use `mockWorkflow().setEnv(...)`, or set `env` in `runWorkflowLocally()`'s options), and `unauthenticatedTailorUser` (`v2/principal-unify` replaces its standalone references with `null`). `createTailorDBHook` and `createStandardSchema` are unchanged.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_11,
    suspiciousPatterns: [
      "setupTailordbMock",
      "setupWorkflowMock",
      "setupWaitPointMock",
      "setupInvokerMock",
      "setupTailorErrorsMock",
      "createImportMain",
    ],
    examples: [
      {
        caption: "Job mocks move from a global stub to a disposable mock:",
        before:
          'import { setupWorkflowMock } from "@tailor-platform/sdk/test";\n\nconst { startedJobs } = setupWorkflowMock(() => ({ ok: true }));',
        after:
          'import { mockWorkflow } from "@tailor-platform/sdk/vitest";\n\nusing wf = mockWorkflow();\nwf.setJobHandler(() => ({ ok: true }));\n// wf.startedJobs replaces the returned startedJobs array',
      },
    ],
    prompt: [
      "The global platform mocks from @tailor-platform/sdk/test are removed in v2.",
      "Migrate each affected test to the tailor-runtime Vitest environment:",
      "",
      "1. Add the environment for the test files that need platform globals — set",
      '   environment: "tailor-runtime" in the Vitest project config, or add the',
      "   // @vitest-environment tailor-runtime docblock to the file. The environment",
      "   ships in @tailor-platform/sdk/vitest and installs TailorErrors and the base",
      "   tailor/tailordb globals, so setupTailorErrorsMock has no replacement — delete it.",
      "2. Replace setupTailordbMock(resolver) with using db = mockTailordb() and",
      "   configure query results on that mock; read its recorded calls instead of the",
      "   returned executedQueries / createdClients arrays.",
      "3. Replace setupWorkflowMock(handler) with using wf = mockWorkflow() plus",
      "   wf.setJobHandler(handler) (or wf.enqueueResult(...) for order-based results),",
      "   and read wf.startedJobs.",
      "4. Replace setupWaitPointMock({ onWait, onResolve }) with the same mockWorkflow()",
      "   handle: wf.setWaitHandler / wf.setResolveHandler, asserting on wf.waitCalls /",
      "   wf.resolveCalls.",
      "5. Replace setupInvokerMock(invoker) with",
      '   vi.spyOn(globalThis.tailor.context, "getInvoker").mockReturnValue(raw) for a',
      "   bundled test, or pass invoker directly to .body() when unit-testing a",
      "   resolver/executor/workflow job against the TypeScript source.",
      "6. Drop createImportMain and the tests that import bundled output through it.",
      "   Bundling integrity is the SDK's responsibility: unit-test the TypeScript",
      "   source and cover deployed behavior with E2E tests instead.",
      "",
      "See the SDK testing guide for the full environment setup.",
    ].join("\n"),
  },
  {
    id: "v2/cli-typed-options",
    name: "Programmatic CLI name options → workflow/executor definitions",
    description:
      'The name-keyed option types exported from `@tailor-platform/sdk/cli` — `GetWorkflowOptions`, `StartWorkflowOptions`, `ListWorkflowExecutionsOptions`, `GetExecutorOptions`, `TriggerExecutorOptions`, `ListExecutorJobsOptions`, `GetExecutorJobOptions`, `WatchExecutorJobOptions` — are removed in v2, together with the function overloads that accepted them. Pass the workflow or executor definition itself instead: `{ workflow: myWorkflow, invoker: "admin" }` / `{ executor: myExecutor }`, matching the `*TypedOptions` shape that types `arg` from the definition and accepts `payload` only for an executor with an incoming webhook trigger. No codemod ships for this migration: rewriting a name string into a definition requires importing the module that defines the workflow or executor, which a source-local transform cannot resolve.',
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_11,
    suspiciousPatterns: [
      ["@tailor-platform/sdk/cli", "executorName"],
      ["@tailor-platform/sdk/cli", "workflowName"],
      ["@tailor-platform/sdk/cli", "GetWorkflowOptions"],
      ["@tailor-platform/sdk/cli", "StartWorkflowOptions"],
      ["@tailor-platform/sdk/cli", "ListWorkflowExecutionsOptions"],
      ["@tailor-platform/sdk/cli", "GetExecutorOptions"],
      ["@tailor-platform/sdk/cli", "TriggerExecutorOptions"],
      ["@tailor-platform/sdk/cli", "ListExecutorJobsOptions"],
      ["@tailor-platform/sdk/cli", "GetExecutorJobOptions"],
      ["@tailor-platform/sdk/cli", "WatchExecutorJobOptions"],
    ],
    examples: [
      {
        before:
          'import { startWorkflow } from "@tailor-platform/sdk/cli";\n\nconst { executionId } = await startWorkflow({ name: "user-sync", machineUser: "admin" });',
        after:
          'import { startWorkflow } from "@tailor-platform/sdk/cli";\nimport userSync from "./workflows/userSync";\n\nconst { executionId } = await startWorkflow({ workflow: userSync, invoker: "admin" });',
      },
      {
        caption: "Executor commands take the executor definition:",
        before: 'const result = await watchExecutorJob({ executorName: "daily-sync", jobId });',
        after: "const result = await watchExecutorJob({ executor: dailySync, jobId });",
      },
    ],
    prompt: [
      "The programmatic CLI functions in @tailor-platform/sdk/cli no longer accept a",
      "workflow or executor name; they take the definition object instead. For each",
      "flagged call site:",
      "",
      "1. Import the workflow or executor definition — the module whose default export",
      "   is createWorkflow(...) or whose export is createExecutor(...) with that name.",
      '2. Replace name: "my-workflow" with workflow: myWorkflow, and',
      '   executorName: "my-executor" with executor: myExecutor. For',
      "   listWorkflowExecutions, workflowName becomes workflow.",
      "3. startWorkflow's machine user moves from machineUser to the required",
      "   invoker, typed against the machine users declared in tailor.config.ts.",
      "4. Replace imported option types with the *TypedOptions equivalent",
      "   (e.g. GetWorkflowOptions → GetWorkflowTypedOptions<typeof myWorkflow>).",
      "   Note that arg (startWorkflow) is now typed from the definition, so a",
      "   mistyped argument becomes a type error. Passing payload to",
      "   triggerExecutor is a type error unless the executor has an incoming",
      "   webhook trigger.",
      "",
      "When the name is only known at runtime (read from argv or an environment",
      "variable), the CLI command itself — `tailor workflow start <name>` /",
      "`tailor executor trigger <name>` — remains the name-keyed entry point.",
    ].join("\n"),
  },
  {
    id: "v2/node-minimum-22-15-0",
    name: "Node.js minimum version raised to 22.15.0",
    description:
      "v2 requires Node.js **22.15.0** or later. This is the first version that includes `module.registerHooks()`, which the SDK uses to register its TypeScript loader hook synchronously in the main thread. The floor was later raised to **22.18.0**: Node 22.15.0–22.17.x has a bug that crashes `tailor seed validate` when requiring `node:`-scheme-only builtins such as `node:sqlite`, fixed upstream by [nodejs/node#58612](https://github.com/nodejs/node/pull/58612) in 22.18.0. Current v2 releases require Node.js 22 (22.22.2 or later), 24 (24.15.0 or later), or 26 and later, the versions the CLI's interactive prompt dependencies support. No source change is required; ensure your environment runs one of these versions.",
    since: "1.0.0",
    until: "2.0.0",
    notice: true,
  },
  {
    id: "v2/remove-legacy-bundle-cleanup",
    name: "Legacy bundle artifact cleanup removed from deploy",
    description:
      "`tailor deploy` no longer deletes on-disk bundle artifacts (`.entry.js` files, workflow-job bundles, and the `hooks-validate-scripts/` directory) left in the SDK output directory (`.tailor` by default) by SDK versions that predate the current in-memory bundling approach. Current bundlers no longer write these files. No source change is required; if such stale files remain from a very old SDK version, delete only those specific files/directories manually — do not delete the output directory itself, since it also holds deploy state (e.g. `secrets-state/`, `*.context.json`) that existing secrets and Auth Connections depend on.",
    since: "1.0.0",
    until: "2.0.0",
    notice: true,
  },
  {
    id: "v2/tailordb-script-hash-migration-sync",
    name: "First v2 deploy to a v1-deployed environment needs migration sync",
    description:
      "The pre-v2 CLI never wrote a script hash into deployed schemas, so the first `tailor deploy` against an environment last deployed with it reports `Remote schema drift detected` with every scripted type showing `has no script hash on remote`. Run `tailor tailordb migration sync <current migration number>` once for that environment to write the missing hashes, then `tailor deploy` as usual. Preview/PR workspaces don't hit this, since they're built with v2 from the start. No source change is required.",
    since: "1.0.0",
    until: "2.0.0",
    notice: true,
  },
  {
    id: "v2/dts-env-value-types",
    name: "tailor.d.ts Env uses value types instead of literal values",
    description:
      "The `Env` interface in `tailor.d.ts` is generated from the type of each `defineConfig({ env })` value (`string`, `number`, or `boolean`) instead of the value itself, so the generated file no longer carries whatever the config resolved to when it was generated. Keys that aren't valid TypeScript identifiers are quoted, which previously produced a file that failed to parse. Run `tailor generate` to refresh the file, then widen any code that depended on the old literal types. If a `tailor.d.ts` you already committed contains a sensitive value, treat that value as exposed and rotate it; keep secrets in Secret Manager rather than `env`.",
    since: "1.0.0",
    until: "2.0.0",
    prereleaseUntil: V2_NEXT_11,
    examples: [
      {
        lang: "ts",
        caption: "An env value can no longer stand in for a literal union; narrow it explicitly:",
        before: 'const stage: "production" | "staging" = env.STAGE;',
        after: 'const stage = env.STAGE === "staging" ? "staging" : "production";',
      },
    ],
    prompt: [
      "Tailor SDK v2 generates the `Env` interface in `tailor.d.ts` from the type of",
      "each `defineConfig({ env })` value (`string`, `number`, `boolean`) instead of",
      "the resolved value, so `Env` properties no longer carry literal types.",
      "",
      "Run `tailor generate` first to refresh `tailor.d.ts`, then review the places",
      "that depended on the old literal types:",
      "",
      "- An env value assigned or passed where a literal union is required, e.g.",
      '  `const stage: "production" | "staging" = env.STAGE`. Narrow it with a',
      "  comparison or a validation helper instead of relying on the declared type.",
      "- A generic argument, conditional type, or template-literal type parameterized",
      "  by an env value.",
      "- `as const` / `satisfies` assertions that assumed one specific literal.",
      "",
      'Plain comparisons (`env.STAGE === "production"`) and arithmetic on numeric env',
      "values keep working and need no change. Do not restore the old behavior by",
      "editing `tailor.d.ts`: it is generated and will be overwritten, and embedding",
      "env values there is what leaked configured secrets into version control.",
    ].join("\n"),
  },
  {
    id: "v3/function-test-run-rename",
    name: "function test-run → function run",
    description:
      "Rename `tailor function test-run` invocations to `tailor function run`. `test-run` remains as a deprecated alias until it is removed in v3.",
    since: "1.22.0",
    until: "3.0.0",
    scriptPath: "v3/function-test-run-rename/scripts/transform.js",
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,ps1,cmd,bat,yml,yaml}",
      "**/*.md",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
    ],
    legacyPatterns: [FUNCTION_TEST_RUN_PATTERN],
    sourceStringLegacyPatterns: [FUNCTION_TEST_RUN_SOURCE_STRING_PATTERN],
    examples: [
      {
        lang: "sh",
        before: 'tailor function test-run resolvers/add.ts --arg \'{"a":1,"b":2}\'',
        after: 'tailor function run resolvers/add.ts --arg \'{"a":1,"b":2}\'',
      },
    ],
    prompt: [
      "The `tailor function test-run` subcommand is renamed to `tailor function run`;",
      "the old name is removed in v3. Replace any remaining `function test-run`",
      "invocations the codemod did not rewrite (e.g. wrapped across lines or invoked",
      "through a package runner such as `npx @tailor-platform/sdk`) with",
      "`function run`. Leave prose that merely mentions the old subcommand name",
      "unchanged unless it documents a command to type.",
    ].join("\n"),
  },
  {
    id: "v3/function-script-rename",
    name: "function script → function scaffold",
    description:
      "Rename `tailor function script` invocations to `tailor function scaffold`. `script` remains as a deprecated alias until it is removed in v3.",
    since: "2.5.0",
    until: "3.0.0",
    scriptPath: "v3/function-script-rename/scripts/transform.js",
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,ps1,cmd,bat,yml,yaml}",
      "**/*.md",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
    ],
    legacyPatterns: [FUNCTION_SCRIPT_COMMAND_PATTERN],
    sourceStringLegacyPatterns: [FUNCTION_SCRIPT_SOURCE_STRING_PATTERN],
    examples: [
      {
        lang: "sh",
        before: "tailor function script scripts/fix-prices.ts --namespace tailordb",
        after: "tailor function scaffold scripts/fix-prices.ts --namespace tailordb",
      },
    ],
    prompt: [
      "The `tailor function script` subcommand is renamed to `tailor function scaffold`;",
      "the old name is removed in v3. Replace any remaining `function script`",
      "invocations the codemod did not rewrite (e.g. wrapped across lines or invoked",
      "through a package runner such as `npx @tailor-platform/sdk`) with",
      "`function scaffold`. Leave prose that merely mentions the old subcommand name",
      "unchanged unless it documents a command to type, and leave `tailordb migrate",
      "script` and other commands named `script` as they are.",
    ].join("\n"),
  },
  {
    id: "v3/relation-toward-table",
    name: "relation() toward.type → toward.table",
    description:
      'Rename the `.relation()` option `toward.type` to `toward.table`, matching the `db.type()` → `db.table()` rename. The relation\'s own `type` (its cardinality, e.g. `"n-1"`) is unchanged — only the target-table reference nested under `toward` moves.',
    since: "1.0.0",
    until: "3.0.0",
    scriptPath: "v3/relation-toward-table/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before: [
          "customerId: db.uuid().relation({",
          '  type: "n-1",',
          "  toward: { type: customer },",
          "}),",
        ].join("\n"),
        after: [
          "customerId: db.uuid().relation({",
          '  type: "n-1",',
          "  toward: { table: customer },",
          "}),",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, `.relation()`'s `toward.type` option is renamed to",
      "`toward.table` (it names a target table, not a TypeScript/GraphQL type).",
      "Rename any remaining `toward.type` the codemod did not rewrite (e.g. a",
      "`toward` object reached through a shared variable, spread, or computed",
      "key) to `toward.table`. Do not touch the relation's own outer `type`",
      'property, which is the relation\'s cardinality (e.g. "n-1", "1-1",',
      '"keyOnly") and keeps its name.',
    ].join("\n"),
  },
  {
    id: "v3/define-config-build-options",
    name: "defineConfig inlineSourcemap / logLevel → buildOptions",
    description:
      "Move the top-level `inlineSourcemap` and `logLevel` of `defineConfig()` into `buildOptions`, which groups the settings that control how functions are bundled. The top-level fields keep working until they are removed in v3; setting the same option in both places is rejected.",
    since: "1.19.0",
    until: "3.0.0",
    scriptPath: "v3/define-config-build-options/scripts/transform.js",
    filePatterns: ["**/*.{ts,mts,cts,js,mjs,cjs}"],
    examples: [
      {
        before: [
          "export default defineConfig({",
          '  name: "my-app",',
          "  inlineSourcemap: false,",
          '  logLevel: "WARN",',
          "});",
        ].join("\n"),
        after: [
          "export default defineConfig({",
          '  name: "my-app",',
          "  buildOptions: {",
          "    inlineSourcemap: false,",
          '    logLevel: "WARN",',
          "  },",
          "});",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the top-level `inlineSourcemap` and `logLevel` options of",
      "`defineConfig()` from `@tailor-platform/sdk` are removed in favor of",
      "`buildOptions.inlineSourcemap` and `buildOptions.logLevel`. For each flagged",
      "config, move those two properties into a `buildOptions` object (create it if",
      "it does not exist) without changing their values. When the config is built",
      "from a variable or a spread, move them in the object that actually defines",
      "them. If an option is set both at the top level and in `buildOptions`, keep",
      "the value that the deployed app should use and delete the other; the build",
      "rejects a config that sets both. Leave `logLevel` options of other tools",
      "(for example a Vite or Vitest config) unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/files-config-relative",
    name: "Service `files` patterns relative to the config's directory",
    description:
      "In v3, relative `files` patterns of the `db` and `resolver` namespaces and of `executor`, `workflow`, and `httpAdapter` resolve only against the directory of the config file the CLI loads. v2 resolved them, and `ignores`, against the directory the command ran from when none of a service's `files` patterns matched under the config's directory, and warned. For a config outside the project directory `tailor upgrade` runs on (`--path`, the current directory by default), the codemod rewrites `files` and `ignores` patterns written as string literals, or as template literals without substitutions, that match files only from that project directory so that they name the same files relative to the config's directory, before `v3/files-ignores-to-negation` moves `ignores` into `files`. It follows a value held in a `const` of the config file that the config uses once and nothing else reads. It reports for review configs it cannot rewrite, patterns it cannot glob, patterns that match no files from either directory, `defineConfig()` calls other than the module's default export whose patterns it would rewrite or report, and configs that a source file outside both the config's directory and the project directory default-exports, directly or through modules that pass the config on, including with `export *`, when their patterns would need a rewrite or a report from that file's directory. It does not follow tsconfig `paths` aliases, workspace package specifiers, or CommonJS `require`. It does not follow a namespace (`import * as`, `export * as`, `import()`) either, so it reports, instead of rewriting, a config that a module that exports a value takes as a namespace when the config's patterns would need a rewrite or a report from that module's directory, unless it is the project directory, or, when no source file default-exports the config, from the config's own. It leaves a config alone when only source files in the project directory default-export it, since its patterns already resolve against the project directory there. It neither rewrites nor reports a config in the project directory, even when a source file in another directory loads it, so rewrite such a config's patterns by hand.",
    since: "0.8.0",
    until: "3.0.0",
    scriptPath: "v3/files-config-relative/scripts/transform.js",
    filePatterns: ["**/*.{ts,mts,cts,js,mjs,cjs}"],
    examples: [
      {
        caption: "`apps/a/tailor.config.ts`, with `tailor upgrade` run from the repository root",
        before: [
          "export default defineConfig({",
          '  name: "a",',
          '  db: { main: { files: ["apps/a/tailordb/*.ts"] } },',
          '  executor: { files: ["apps/a/executors/*.ts", "!apps/a/executors/draft.ts"] },',
          "});",
        ].join("\n"),
        after: [
          "export default defineConfig({",
          '  name: "a",',
          '  db: { main: { files: ["tailordb/*.ts"] } },',
          '  executor: { files: ["executors/*.ts", "!executors/draft.ts"] },',
          "});",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, relative `files` patterns of the `db` and `resolver`",
      "namespaces and of `executor`, `workflow`, and `httpAdapter` resolve only",
      "against the directory of the config file the CLI loads. v2 resolved them,",
      "and `ignores`, against the directory the command ran from when none of a",
      "service's `files` patterns matched under the config's directory. For each",
      "flagged service, rewrite every relative `files` and `ignores` pattern so that",
      "it names the same files relative to the directory of the config file the CLI",
      "loads, which is the flagged file unless the finding says another config file",
      "loads it: for `apps/a/tailor.config.ts` deployed from the",
      "repository root, `apps/a/tailordb/*.ts` becomes `tailordb/*.ts`, and a leading",
      "`!` stays in front. When the finding names several files that load it from",
      "different directories, no one set of relative patterns fits them all: check",
      "which of them the CLI loads, or give each its own patterns. When the finding",
      "names files that import or re-export the config through a namespace, find",
      "the config file that the CLI loads the config through, if any, and use its",
      "directory.",
      "Leave absolute patterns, and patterns that already name",
      "their files that way, unchanged. When the patterns are",
      "built from a variable, a spread, or a helper, change them where they are",
      "defined. When the patterns match no files from either directory, check whether",
      "the files are generated later or the patterns point at the wrong directory.",
    ].join("\n"),
  },
  {
    id: "v3/tsconfig-cwd-fallback-removed",
    name: "No tsconfig fallback to the directory the command runs from",
    description:
      'In v3, bundling no longer falls back to the `tsconfig.json` found from the directory the command runs from when none is found from the config\'s directory upward. v2 used that fallback and warned `No tsconfig found from "<dir>"`. If you saw that warning, add a `tsconfig.json` to the directory it names; it can `extends` the tsconfig you used.',
    since: "0.8.0",
    until: "3.0.0",
    notice: true,
  },
  {
    id: "v3/files-ignores-to-negation",
    name: "Service `ignores` → `!` patterns in `files`",
    description:
      "The `ignores` option of the `db` and `resolver` namespaces and of `executor`, `workflow`, and `httpAdapter` is removed in v3, together with the implicit exclusion of `**/*.test.ts` and `**/*.spec.ts`. Write exclusions as `!` patterns in `files` instead: for each file, the last `files` pattern that matches it decides. The codemod appends each `ignores` pattern to `files` with a `!`, also in a `const` of the config file that the config uses once and nothing else reads. For a service that had no `ignores`, it inserts `!**/*.test.ts` and `!**/*.spec.ts` after the last `files` pattern that neither starts with `!` nor ends in `.test.ts` or `.spec.ts`, so test files stay excluded while later patterns ending in `.test.ts` or `.spec.ts` keep including them. In v2 such a pattern included test files wherever it sat, so the codemod flags one placed before that point for a manual migration. A second run cannot tell a service whose `ignores` it removed from one that never had `ignores`, so it also inserts those two patterns there and excludes test files the original config loaded: revert the changes of the first run before running `tailor upgrade` again, for example after a codemod failed.",
    since: "0.8.0",
    until: "3.0.0",
    scriptPath: "v3/files-ignores-to-negation/scripts/transform.js",
    filePatterns: ["**/*.{ts,mts,cts,js,mjs,cjs}"],
    examples: [
      {
        before: [
          "export default defineConfig({",
          '  name: "my-app",',
          "  executor: {",
          '    files: ["executors/**/*.ts"],',
          '    ignores: ["executors/**/*.draft.ts"],',
          "  },",
          "  workflow: {",
          '    files: ["workflows/**/*.ts"],',
          "  },",
          "});",
        ].join("\n"),
        after: [
          "export default defineConfig({",
          '  name: "my-app",',
          "  executor: {",
          '    files: ["executors/**/*.ts", "!executors/**/*.draft.ts"],',
          "  },",
          "  workflow: {",
          '    files: ["workflows/**/*.ts", "!**/*.test.ts", "!**/*.spec.ts"],',
          "  },",
          "});",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, `defineConfig()` no longer accepts `ignores` on the `db` and",
      "`resolver` namespaces or on `executor`, `workflow`, and `httpAdapter`, and test",
      "files (`**/*.test.ts`, `**/*.spec.ts`) are no longer excluded implicitly. For",
      "each flagged service config, append every `ignores` pattern to the end of",
      "`files` with a leading `!` and delete `ignores`; if it had `ignores: []`, only",
      "delete it. Append at the end: for each file, the last `files` pattern that",
      "matches it decides, so a `!` pattern only excludes files that patterns before",
      'it matched. If the service had no `ignores`, insert `"!**/*.test.ts"` and',
      '`"!**/*.spec.ts"` after the last `files` pattern that neither starts with `!`',
      "nor ends in `.test.ts` or `.spec.ts` and after the `!` patterns that directly",
      "follow it, so later patterns ending in `.test.ts` or `.spec.ts` keep including",
      "test files; if every pattern starts with `!` or ends in one of those, insert",
      "nothing. In v2 a pattern ending in `.test.ts` or `.spec.ts` included test",
      "files wherever it sat, so move one that comes before the inserted patterns to",
      "right after them, and after it add each `!` pattern between it and them",
      'narrowed to test files, for example `"!e2e/legacy/**/*.test.ts"` for',
      '`"!e2e/legacy/**"`. When `files` or `ignores` is built from a variable, a',
      "spread, or a helper, make the change where it is defined.",
      "",
      "`!` patterns resolve relative to the config's directory, like the other",
      "`files` patterns. When a service had no `ignores` and one of its `files`",
      "patterns that comes before the inserted ones and does not end in `.test.ts` or",
      "`.spec.ts` reaches outside that directory (an absolute path or one whose `..`",
      "segments lead above it), also add `!` patterns that cover the test files there",
      'next to the inserted ones, for example `"!../shared/**/*.test.ts"`. Leave the',
      "`ignores` of other tools (for example an ESLint flat config) unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/file-upload-encoding",
    name: "String file uploads → explicit encoding",
    description:
      'String inputs to the SDK `file.upload` and generated `uploadFile` require an explicit `encoding` in v3. Add `encoding: "utf8"` to preserve the previous behavior; use `"base64"` only when decoding the input is intended. Byte inputs are unchanged. This migration requires checking the input type and regenerating file helpers, so it provides review guidance instead of rewriting calls automatically.',
    since: "1.51.0",
    until: "3.0.0",
    scriptPath: "v3/file-upload-encoding/scripts/transform.js",
    reviewOnly: true,
    examples: [
      {
        before: 'await file.upload(ns, table, field, id, text, { contentType: "text/plain" });',
        after:
          'await file.upload(ns, table, field, id, text, { contentType: "text/plain", encoding: "utf8" });',
      },
    ],
    prompt: [
      "Inspect calls to the imported SDK file.upload (including aliases and destructured upload)",
      "and generated uploadFile helpers, including shared wrappers and option objects.",
      "For string inputs, add encoding: utf8 to preserve existing text storage behavior.",
      "Choose encoding: base64 only if decoding is explicitly intended; never infer it from",
      "the string contents or contentType. Preserve all existing upload options.",
      "Leave byte-only inputs unchanged. For string | byte unions, supplying encoding: utf8",
      "preserves behavior because byte input ignores encoding. Narrow shared options types",
      "so TypeScript can see that encoding is present for strings.",
      "Run tailor generate to regenerate uploadFile helpers instead of editing generated files.",
      "The global tailordb.file.upload does not support this encoding option; switch to the",
      "file import from @tailor-platform/sdk/runtime before using it.",
      "Do not change unrelated upload APIs or already explicit encodings.",
      "Each finding names only the first such use in its file: check the rest of the file too.",
    ].join("\n"),
  },
  {
    id: "v3/secrets-get-to-secretmanager",
    name: "secrets.get()/getAll() (defineSecretManager) removed — use secretmanager from @tailor-platform/sdk/runtime",
    description:
      "The `get()`/`getAll()` methods on the object `defineSecretManager()` returns are removed in v3. Importing that object into a resolver, executor, or workflow file bundles the raw values passed to `defineSecretManager()` into that function's deployed code, which fails to build once any value comes from `process.env`. `secretmanager.getSecret()`/`getSecrets()` from `@tailor-platform/sdk/runtime` read the same secrets without importing the config object.",
    since: "1.25.0",
    until: "3.0.0",
    // No scriptPath: getAll()'s array return (values in call order) has no
    // context-free rewrite to getSecrets()'s partial-record-by-name return,
    // and safely adding/removing the import requires tracing the `secrets`
    // binding back to defineSecretManager() to avoid rewriting an unrelated
    // same-named variable.
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [
      /\b\w*secret\w*\s*\??\.\s*get(?:All)?\b/i,
      /\{[^{}]*\bget(?:All)?\b[^{}]*\}\s*=\s*\w*secret\w*\b/i,
      /\b\w*secrets\s+as\s+\w+/i,
      /(?<!\}\s*)=\s*\w*secrets\b(?!\s*(?:\[|\(|\??\.))/i,
    ],
    examples: [
      {
        before:
          'import { secrets } from "../tailor.config";\n\nconst apiKey = await secrets.get("api-keys", "stripe-secret-key");',
        after:
          'import { secretmanager } from "@tailor-platform/sdk/runtime";\n\nconst apiKey = await secretmanager.getSecret("api-keys", "stripe-secret-key");',
      },
      {
        before:
          'import { secrets } from "../tailor.config";\n\nconst [apiKey, webhookSecret] = await secrets.getAll("api-keys", [\n  "sendgrid-api-key",\n  "stripe-secret-key",\n]);',
        after:
          'import { secretmanager } from "@tailor-platform/sdk/runtime";\n\nconst { "sendgrid-api-key": apiKey, "stripe-secret-key": webhookSecret } =\n  await secretmanager.getSecrets("api-keys", ["sendgrid-api-key", "stripe-secret-key"]);',
      },
    ],
    prompt: [
      "`secrets.get()`/`getAll()` on the object `defineSecretManager()` returns are removed in v3.",
      'Replace the import with `import { secretmanager } from "@tailor-platform/sdk/runtime";` and',
      "call `secretmanager.getSecret(vault, name)` in place of `secrets.get(vault, name)`.",
      "",
      "`getAll()` needs more than a rename: `secrets.getAll(vault, names)` returned an array of",
      "values in the same order as `names`, while `secretmanager.getSecrets(vault, names)` returns",
      "a partial record keyed by each requested name (a name with no value is omitted instead of",
      "being `undefined` at its index). Rewrite positional destructuring (`const [a, b] = await",
      'secrets.getAll(v, ["A", "B"])`) into keyed destructuring (`const { A: a, B: b } = await',
      'secretmanager.getSecrets(v, ["A", "B"])`).',
      "",
      "The object may have any name, such as `mailSecrets`, but only names that contain `secret` are",
      "flagged: search for the other names given to a `defineSecretManager()` object. Leave `.get()`",
      "on an object that does not come from it, such as a `Map`. In a test that mocks the object,",
      "mock `secretmanager` instead. Also review: the object re-exported or re-assigned to another",
      "name before use, and a file that already imports something else named `secretmanager`",
      "(rename one of the two on conflict).",
    ].join("\n"),
  },
  {
    id: "v3/kysely-type-temporal-default",
    name: "`temporal` of kyselyTypePlugin defaults to `true`",
    description:
      "In v3, `kyselyTypePlugin()` maps date/datetime fields and top-level time fields to `Temporal.PlainDate`, `Temporal.Instant`, and `Temporal.PlainTime` columns unless `temporal` is `false`; v2 did so only with `temporal: true`. To keep the `Date` and string columns, the codemod adds `temporal: false` to calls that leave the option out: in the `const` of the same file that holds the options when only such calls read it and it is not exported, and in the call otherwise. It reports calls whose options it cannot read, options with a type annotation or `satisfies` that only such calls read, a `temporal` that may be `undefined`, which v3 reads as `true`, and uses of the function other than a call. It leaves other calls that set `temporal` as they are: it cannot tell whether an import, a parameter, a `let`, a function's result, a `const` that is destructured or not at the top level of the file, a member its object does not set, or one that a spread or computed key it cannot read may set is `undefined`. It does not see a call through a re-export, an `import()`, or a `require()`.",
    // The option came later, but v2/define-generators-to-plugins turns the 1.x generator into
    // this plugin in the same run.
    since: "1.0.0",
    until: "3.0.0",
    scriptPath: "v3/kysely-type-temporal-default/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before: 'kyselyTypePlugin({ distPath: "./generated/tailordb.ts" });',
        after: 'kyselyTypePlugin({ temporal: false, distPath: "./generated/tailordb.ts" });',
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `temporal` option of `kyselyTypePlugin()` defaults to",
      "`true`, so date/datetime fields and top-level time fields become",
      "`Temporal.PlainDate`, `Temporal.Instant`, and `Temporal.PlainTime` columns, and",
      "the generated `getDB` reads them back as those values. For each flagged use,",
      "find the options the plugin receives. When they do not set `temporal`, add",
      "`temporal: false` to them, which keeps the `Date` and string columns that the",
      "project's code expects; when other code reads the same options, add it in the",
      "call. When they set it to a value that may be `undefined`, make it `false` in",
      "that case; otherwise leave them.",
      "Do not switch a project to `temporal: true` in this upgrade: that changes the",
      "values its queries return.",
    ].join("\n"),
  },
  {
    id: "v3/resolver-default-permission",
    name: "Resolvers without `permission` closed to callers who are not logged in",
    description:
      'In v3, callers who are not logged in cannot call a resolver unless the resolver allows it with `permission` or its namespace with `defaultPermission`; in v2, anyone can call a resolver when neither is set. To keep those callers, the codemod adds `defaultPermission: "allowAnonymous"` to each resolver namespace of `defineConfig()`, `defineApp()`, and `defineWorkspace()` that sets none, and reports each one with the resolvers it keeps open, so that you can replace the default with the access you want. When a `const` that is one namespace is exported or read by other code too, it writes the default where the config uses the namespace, so that the other code does not get it; a namespace inside a larger `const`, such as the whole `resolver` map, gets it in that `const`. It leaves a namespace as it is when another config owns it (`external`), and when it can tell that each of its resolvers sets `permission`, because the default would open resolvers you add later. When it cannot tell, such as when a pattern matches no file, the namespace has a spread it cannot read, or a plugin that is not from the SDK may generate resolvers, it adds the default and reports what it could not check. It changes nothing and reports the place when it cannot read the config, its `resolver`, or a namespace, such as one imported from another file, when the default would go into a value with a type annotation or `satisfies`, when the file also takes the namespace out of a larger `const`, as in `resolver.main` or `const { main } = resolver`, and when its `defaultPermission` may be `undefined` or cannot be read, such as when a later spread or computed key it cannot read may replace it. It does not see a config written without one of these functions, a `permission` or `defaultPermission` that may be `undefined` where it is imported, or comes from a parameter, a `let`, a destructured `const`, or a function call, either of them read from an object that does not set it, or where a spread or computed key it cannot read may set it, a namespace taken out of a larger `const` in another file, in a function that receives the `const`, or through another expression, such as a conditional, `plugins` exported from another file than the call, a resolver a CommonJS file exports, or resolvers that a plugin installed from a package generates into a namespace the config does not declare.',
    since: "1.0.0",
    until: "3.0.0",
    scriptPath: "v3/resolver-default-permission/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [
      [/\bon(?:Table|Type|TailorDBNamespace|Namespace)Loaded\b/, /\bresolvers\b/],
    ],
    examples: [
      {
        before: 'resolver: { main: { files: ["./resolvers/**/*.ts"] } }',
        after:
          'resolver: { main: { defaultPermission: "allowAnonymous", files: ["./resolvers/**/*.ts"] } }',
      },
    ],
    prompt: [
      "In Tailor SDK v3, callers who are not logged in cannot call a resolver unless the",
      "resolver allows it with `permission` or its namespace with `defaultPermission`.",
      "",
      'Where the codemod wrote `defaultPermission: "allowAnonymous"`, access is as it was in',
      "v2: anyone can call the resolvers the finding names. Ask who should be able to call",
      'them, set `permission: "allowAnonymous"` on each resolver that is public on purpose,',
      "and replace the default with the access the others need. Do not remove the default",
      "before that: callers who are not logged in would then be denied in v3.",
      "",
      "Where the codemod changed nothing, find the resolver namespaces the config ends up",
      "with. For each one that has a resolver without `permission` and no",
      "`defaultPermission`, or one that may be `undefined`, set `defaultPermission` the same",
      "way, after each spread or computed key that may replace it. When other code reads the",
      "`const` that holds the namespace, set it in a copy where the config uses the namespace,",
      "such as `main: { ...shared.main, defaultPermission: … }`.",
      "",
      "A flagged file with a plugin hook such as `onTableLoaded` may return `resolvers`.",
      "Those have no `permission` and go to the resolver namespace named like the TailorDB",
      "namespace of the hook. When the config declares no such namespace, declare it with",
      "`files: []` and a `defaultPermission`.",
    ].join("\n"),
  },
  {
    id: "v3/seed-subpath-to-plugin",
    name: "@tailor-platform/sdk/seed → @tailor-platform/sdk-plugin-seed/schema",
    description:
      "The `@tailor-platform/sdk/seed` subpath is removed in v3. Generated seed schema files import `defineSchema` (and `fillIdpUserPassword` for the IdP user) from `@tailor-platform/sdk-plugin-seed/schema` instead: run `tailor generate` again to regenerate them, and change the import path anywhere else. `validateSeedData`, `fillSeedData` and `hookSeedRows` have no replacement import; the `tailor seed validate`, `tailor seed fill` and `tailor seed apply` commands run them.",
    since: "1.25.0",
    until: "3.0.0",
    scriptPath: "v3/seed-subpath-to-plugin/scripts/transform.js",
    reviewOnly: true,
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before: 'import { defineSchema } from "@tailor-platform/sdk/seed";',
        after: 'import { defineSchema } from "@tailor-platform/sdk-plugin-seed/schema";',
      },
    ],
    prompt: [
      "The `@tailor-platform/sdk/seed` subpath is removed in v3.",
      "",
      "A `*.schema.ts` file under the seed data directory is generated: do not edit it by hand.",
      "Run `tailor generate` again, which writes the import from",
      "`@tailor-platform/sdk-plugin-seed/schema` and needs `@tailor-platform/sdk-plugin-seed`",
      "installed at the release that adds the `./schema` entry, as the `tailor seed` commands do.",
      "Update the plugin first if the project has an older one: with it, `tailor seed validate`",
      "cannot load the regenerated files and `tsc` reports TS2307.",
      "",
      "In any other file, change the import path of `defineSchema`, `fillIdpUserPassword`,",
      "`ForeignKeyDefinition` and `IndexDefinition` to `@tailor-platform/sdk-plugin-seed/schema`.",
      "",
      "`validateSeedData`, `fillSeedData` and `hookSeedRows` have no replacement import. Call",
      "`tailor seed validate`, `tailor seed fill` or `tailor seed apply` instead, and flag a use",
      "that needs the function itself for a human. Each finding names only the first import in its",
      "file: check the rest of the file too.",
    ].join("\n"),
  },
  {
    id: "v3/tailordb-namespace-loaded-rename",
    name: "Plugin hook onNamespaceLoaded → onTailorDBNamespaceLoaded",
    description:
      "The plugin hook `onNamespaceLoaded` is renamed to `onTailorDBNamespaceLoaded`, which says that it runs once for each TailorDB namespace, and the types `PluginNamespaceProcessContext` and `NamespacePluginOutput` are renamed to `TailorDBNamespaceLoadedContext` and `TailorDBNamespacePluginOutput`. The old names keep working until they are removed in v3; a plugin that defines both hook names is rejected. In files that import from @tailor-platform/sdk, the codemod renames the hook wherever it appears as a property or method name, and renames the two types imported or re-exported from @tailor-platform/sdk.",
    since: "1.12.0",
    until: "3.0.0",
    scriptPath: "v3/tailordb-namespace-loaded-rename/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    legacyPatterns: [
      // A shorthand `{ onNamespaceLoaded }` is rewritten to `{ onTailorDBNamespaceLoaded: onNamespaceLoaded }`,
      // so match the name only where it is a member, not where it is a local binding.
      /\.onNamespaceLoaded\b/,
      /(?:^|[{,;])\s*(?:(?:async|static|readonly|public|private|protected)\s+)*onNamespaceLoaded\s*\??\s*[(:=]/m,
      /[{,]\s*onNamespaceLoaded\s*[,}]/,
      "PluginNamespaceProcessContext",
      "NamespacePluginOutput",
    ],
    examples: [
      {
        before: [
          'import type { Plugin, PluginNamespaceProcessContext } from "@tailor-platform/sdk";',
          "",
          "export const auditLogPlugin: Plugin = {",
          '  id: "@example/audit-log",',
          '  description: "Adds an audit log table",',
          '  importPath: "@example/audit-log",',
          "  onNamespaceLoaded(context: PluginNamespaceProcessContext) {",
          "    return { tables: {} };",
          "  },",
          "};",
        ].join("\n"),
        after: [
          'import type { Plugin, TailorDBNamespaceLoadedContext } from "@tailor-platform/sdk";',
          "",
          "export const auditLogPlugin: Plugin = {",
          '  id: "@example/audit-log",',
          '  description: "Adds an audit log table",',
          '  importPath: "@example/audit-log",',
          "  onTailorDBNamespaceLoaded(context: TailorDBNamespaceLoadedContext) {",
          "    return { tables: {} };",
          "  },",
          "};",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the plugin hook `onNamespaceLoaded` is removed in favor of",
      "`onTailorDBNamespaceLoaded`, and the types `PluginNamespaceProcessContext` and",
      "`NamespacePluginOutput` from `@tailor-platform/sdk` are removed in favor of",
      "`TailorDBNamespaceLoadedContext` and `TailorDBNamespacePluginOutput`. The hook",
      "behaves the same under its new name. For each flagged plugin object or class",
      "that defines both hook names, move the body of `onNamespaceLoaded` into",
      "`onTailorDBNamespaceLoaded` (or delete it if the two do the same thing) and",
      "delete `onNamespaceLoaded`; the SDK rejects a plugin that defines both. The",
      "codemod renames nothing else in such a file, so then rename its remaining",
      "`onNamespaceLoaded` references too. Also rename any remaining",
      '`onNamespaceLoaded` property, method, or `Plugin["onNamespaceLoaded"]`',
      "reference in files that do not import from `@tailor-platform/sdk`, which the",
      "codemod leaves alone.",
    ].join("\n"),
  },
  {
    id: "v3/cli-apply-to-deploy",
    name: "@tailor-platform/sdk/cli apply() → deploy()",
    description:
      "The `apply()` and `ApplyOptions` exports of `@tailor-platform/sdk/cli` are removed in v3 in favor of `deploy()` and `DeployOptions`, which they alias. In files that import from `@tailor-platform/sdk/cli`, the codemod imports `deploy` and `DeployOptions` in their place and renames their uses, re-exports them under the names the file re-exported, and rewrites `cli.apply` and `cli.ApplyOptions` on a namespace import that no local binding shadows. An import of `apply` or `ApplyOptions` in a file that already binds `deploy` or `DeployOptions`, or binds the old name again, a dynamic or type `import()` of the module in a file that names `apply` or `ApplyOptions`, a shadowed namespace import or one used other than as `cli.member`, an `export *` of the module, and any other call that names the module, such as a test mock or `vi.importActual()`, in a file that names `apply` or `ApplyOptions` or whose `apply` the codemod rewrote are reported for a manual change. The codemod does not read JSDoc types, imports inside `declare module`, or manual mock files.",
    since: "0.8.0",
    until: "3.0.0",
    scriptPath: "v3/cli-apply-to-deploy/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before: [
          'import { apply, type ApplyOptions } from "@tailor-platform/sdk/cli";',
          "",
          "const options: ApplyOptions = { dryRun: true };",
          "await apply(options);",
        ].join("\n"),
        after: [
          'import { deploy, type DeployOptions } from "@tailor-platform/sdk/cli";',
          "",
          "const options: DeployOptions = { dryRun: true };",
          "await deploy(options);",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, `apply()` and `ApplyOptions` are removed from",
      "`@tailor-platform/sdk/cli`. They were aliases of `deploy()` and `DeployOptions`,",
      "which behave the same. For each flagged line:",
      "",
      "- An import of `apply` or `ApplyOptions` in a file that already binds `deploy`",
      "  or `DeployOptions`, or binds the old name again: replace `apply` in this import",
      "  with `deploy` (and `ApplyOptions` with `DeployOptions`), under another name",
      "  where this file already binds the new name, and rename the uses of the old",
      "  name that read it.",
      "- A dynamic `import()` or a type `import()` of `@tailor-platform/sdk/cli` in a",
      "  file that names `apply` or `ApplyOptions`:",
      "  where the file reads them through this import, directly or through the name",
      "  it binds, read `deploy` or `DeployOptions` instead. Leave unrelated uses such",
      "  as `fn.apply()` alone.",
      '- `export * from "@tailor-platform/sdk/cli"`: modules that import `apply` or',
      "  `ApplyOptions` through this file break in v3; change them to `deploy` and",
      "  `DeployOptions`.",
      "- Another call that names `@tailor-platform/sdk/cli` in a file that names",
      "  `apply` or `ApplyOptions`, such as a test mock (`vi.mock()`, `jest.mock()`,",
      "  `mock.module()`, ...) or `vi.importActual()`: where the mock defines `apply`,",
      "  define `deploy` instead, since the import now reads `deploy`; where the file",
      "  reads `apply` or `ApplyOptions` through the call, read `deploy` or",
      "  `DeployOptions` instead.",
      "- A call that names `@tailor-platform/sdk/cli` in a file whose `apply` the",
      "  codemod rewrote: where the call's mock factory, defined outside the call, or a",
      "  manual mock of the module defines `apply`, define `deploy` there instead.",
      "- A namespace import of `@tailor-platform/sdk/cli` whose name a local binding",
      "  shadows: rewrite `<name>.apply` and `<name>.ApplyOptions` to `deploy` and",
      "  `DeployOptions` only where the name refers to this import.",
      "- A namespace import used other than as `<name>.member` (destructured,",
      "  subscripted, or passed to `vi.spyOn()` and the like): where that use reaches",
      "  `apply` or `ApplyOptions`, use `deploy` or `DeployOptions` instead.",
    ].join("\n"),
  },
  {
    id: "v3/cli-option-names",
    name: "deploy() options yes / noValidate / noCache → confirm / validate / cache, comma-separated configPath → array",
    description:
      "The `yes`, `noValidate`, and `noCache` options of `deploy()` from `@tailor-platform/sdk/cli` (and of its alias `apply()`) are removed in v3 in favor of `confirm`, `validate`, and `cache`. In the options object literal passed to `deploy()` or `apply()` through a named, renamed, or namespace import of the module (`import * as` or `import ... = require()`), directly or as a `const` the call names, and in an object literal checked with `satisfies` or annotated as `DeployOptions`, `ApplyOptions`, or `BuildOnlyDeployOptions`, the codemod rewrites `yes: true` to `confirm: () => true`, removes `yes: false`, and rewrites `noValidate: X` and `noCache: X` to `validate: !X` and `cache: !X`, folding `true` and `false`. It reports for a manual change a `yes` not written as `true` or `false`, an options object with a spread or a computed key (a spread of a `const` object literal counts only when the object sets one of these options, or the file exports it or uses it other than in spreads, as these options, in types, or to read or write other keys), an option set next to its replacement, an option defined as a method or accessor, options a call passes that it cannot see, a variable holding the options that the file also uses in another way, and an import of `deploy`, `apply`, or the module whose name the file binds again. It rewrites an exported options object and reports it, for the modules that read the old names from it. It also reports what it cannot follow: a re-export of `deploy`, `apply`, or the whole module, including a value the file exports that holds a namespace import of the module; a file that names `deploy` or `apply` and loads the module with `import()` or `require()`; `deploy` or `apply` used other than by calling it, such as held in a variable, passed on, or called through `.call()`; and, in a file that names `deploy` or `apply`, a namespace import of the module used other than as `<name>.member`, such as passed on, destructured, or subscripted. It does not follow CommonJS `module.exports`, a value the file exports that holds what `import()` or `require()` returns, or a call other than `import()` and `require()` that loads the module, such as `vi.importActual()` or a function `createRequire()` returns. A `configPath` string that lists several configs separated by commas is deprecated too, since v3 reads a string as one path: in the same options objects, and in a `const` object literal spread into them, the codemod rewrites a `configPath` written as a string literal or a template literal without substitutions that contains a comma to an array of its trimmed, non-empty parts, keeping the quotes. It reports for a manual change a `configPath` built as a template literal with substitutions or a `+` concatenation whose literal text has a comma, a variable holding such options that the file also uses in another way, and such an object spread into the options that the file exports or uses other than in spreads, as options, in types, or to read or write keys other than `configPath`, and reports an exported options object whose `configPath` it rewrote. It does not report a `configPath` given as another expression, such as a variable or a call. Its reports on options it cannot see or follow (an options object with a spread or a computed key, options a call passes, re-exports, `import()` or `require()`, `deploy` or `apply` or a namespace import used other than as above, and a name the file binds again) cover a comma-separated `configPath` too.",
    since: "0.9.0",
    until: "3.0.0",
    scriptPath: "v3/cli-option-names/scripts/transform.js",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before: [
          'import { deploy } from "@tailor-platform/sdk/cli";',
          "",
          "await deploy({ yes: true, noValidate: true, noCache: skipCache });",
        ].join("\n"),
        after: [
          'import { deploy } from "@tailor-platform/sdk/cli";',
          "",
          "await deploy({ confirm: () => true, validate: false, cache: !skipCache });",
        ].join("\n"),
      },
      {
        before: [
          'import { deploy } from "@tailor-platform/sdk/cli";',
          "",
          'await deploy({ configPath: "apps/a/tailor.config.ts,apps/b/tailor.config.ts" });',
        ].join("\n"),
        after: [
          'import { deploy } from "@tailor-platform/sdk/cli";',
          "",
          'await deploy({ configPath: ["apps/a/tailor.config.ts", "apps/b/tailor.config.ts"] });',
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `yes`, `noValidate`, and `noCache` options of `deploy()`",
      "(and its alias `apply()`) from `@tailor-platform/sdk/cli` are removed, and a",
      "`configPath` string is read as one path:",
      "",
      "- `yes` becomes `confirm`, a function that receives the deploy plan and returns",
      "  whether to go ahead. `yes: true` is the same as `confirm: () => true`; `yes: false`",
      "  is the same as leaving both out, where a deploy that needs a confirmation throws",
      "  `DEPLOY_CONFIRMATION_REQUIRED`.",
      "- `noValidate` becomes `validate` and `noCache` becomes `cache`, each its negation:",
      "  both default to `true`, so `noValidate: X` is `validate: !X`.",
      "- A `configPath` string that lists several configs separated by commas",
      '  (`"a/tailor.config.ts,b/tailor.config.ts"`) no longer deploys each of them: pass',
      '  the configs as an array (`["a/tailor.config.ts", "b/tailor.config.ts"]`).',
      "",
      "For each flagged line, rewrite the options that reach `deploy()` or `apply()`:",
      "",
      "- `yes` not written as `true` or `false` (a variable, an expression, or `{ yes }`):",
      "  pass `confirm: () => true` where its value is true, and leave both out where it",
      "  is false.",
      "- An options object with a spread or a computed key: where it sets `yes`,",
      "  `noValidate`, `noCache`, or a `configPath` string that lists configs, rewrite",
      "  them where they are set.",
      "- An option set next to its replacement (`yes` with `confirm`, `noValidate` with",
      "  `validate`, `noCache` with `cache`): delete the old one, and keep in the new one",
      "  the value the call should use.",
      "- An option defined as a method or accessor (`noValidate() { ... }`,",
      "  `get yes() { ... }`): replace it with the new option, set to the value the old",
      "  one gives the call.",
      "- Options the codemod cannot see (a parameter, a value from another module, a",
      "  function's result): rewrite them where they are built.",
      "- A `configPath` built with a comma in a template literal or a `+` concatenation:",
      "  build an array with one config path per element instead.",
      "- A variable holding the options that the file also uses in another way: rewrite",
      "  its options, and update the code that reads `yes`, `noValidate`, `noCache`, or",
      "  `configPath` from it.",
      "- A `configPath` in an object spread into the options that the file exports or also",
      "  uses in another way: pass the configs as an array, and update the code that reads",
      "  `configPath` from the object, in this file or in the modules that import it.",
      "- An import of `deploy`, `apply`, or the module whose name the file binds again:",
      "  rewrite the options of the calls that reach the import.",
      "- An exported options object the codemod rewrote: update the modules that import it",
      "  and read `yes`, `noValidate`, or `noCache` from it to read `confirm`, `validate`,",
      "  or `cache`, negating `noValidate` and `noCache`, and those that read its",
      "  `configPath` as a string to accept an array.",
      "- A re-export of `deploy`, `apply`, or the module, an `import()` or `require()` of",
      "  the module, or `deploy`, `apply`, or a namespace import of the module used other",
      "  than by calling it (held in a variable, passed on, called through `.call()`,",
      "  destructured, or subscripted): find the calls it reaches, in this file or in the",
      "  modules that import it, and rewrite their options there.",
      "",
      "Leave the options of other functions unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/cli-static-website-show-progress",
    name: "deployStaticWebsite() showProgress argument → onProgress",
    description:
      "The boolean fifth argument of `deployStaticWebsite()` from `@tailor-platform/sdk/cli`, `showProgress`, is removed in v3. Until then, `true` prints the upload progress to stderr. Leaving the argument out printed it too until the release that deprecated `showProgress`, and prints nothing since; pass an options object with `onProgress` as the fifth argument to receive the progress as events. The codemod finds calls by the name `deployStaticWebsite`, not by the module it is imported from, so that it also reports calls through a module that re-exports it or through `require()`; it therefore also reports a call or other use of another function of that name, which needs no change.",
    since: "2.0.0",
    until: "3.0.0",
    scriptPath: "v3/cli-static-website-show-progress/scripts/transform.js",
    reviewOnly: true,
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    examples: [
      {
        before: 'await deployStaticWebsite(client, workspaceId, "web", "./dist", true);',
        after: [
          'await deployStaticWebsite(client, workspaceId, "web", "./dist", {',
          "  onProgress: (event) => console.error(event),",
          "});",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the boolean fifth argument of `deployStaticWebsite()` from",
      "`@tailor-platform/sdk/cli`, `showProgress`, is removed. Until then, `true` prints the",
      "upload progress to stderr. Leaving the argument out printed it too until the release",
      "that deprecated `showProgress`, and prints nothing since. For each call of",
      "`deployStaticWebsite()`, under whatever name the file imports it, that passes a",
      "boolean fifth argument:",
      "",
      "- Delete the fifth argument.",
      "- If it could be `true` and the caller relies on the printed progress, pass",
      "  `{ onProgress }` as the fifth argument instead and print the",
      "  `StaticWebsiteDeployProgressEvent` events it needs.",
      "",
      "Leave a fifth argument that is already an options object or `undefined`, such as",
      "`{ onProgress }` or a variable or conditional holding one, unchanged.",
      "",
      "The codemod finds calls by the name `deployStaticWebsite`, so it also flags a",
      "call or other use of another function of that name, such as one the file",
      "declares or one read from an object other than `@tailor-platform/sdk/cli`'s",
      "exports: leave those unchanged.",
      "",
      "A flagged call that spreads its arguments, and a flagged use of",
      "`deployStaticWebsite` other than a call (a re-export, an export, a variable or",
      "property holding it, or `.call()`), hide the fifth argument: find the calls that",
      "pass it, in this file or in the modules that import it, and change them as above.",
    ].join("\n"),
  },
  {
    id: "v3/workspace-sdk-version-warning-details",
    name: "workspaceSdkVersionNotRecorded warning details → context.error",
    description:
      "The `details` field of the `workspaceSdkVersionNotRecorded` warning, which `deploy()` from `@tailor-platform/sdk/cli` lists in its result's `warnings` and in a failure's `context.warnings`, and `tailor deploy --json` prints, is removed in v3. Read the failure's message from `context.error` instead, which holds the same string. Files that name the warning's type, or read `details` in a file that also reads `warnings`, are reported for a manual change.",
    since: "2.48.0",
    until: "3.0.0",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [["warnings", "details"]],
    sourceStringSuspiciousPatterns: ["workspaceSdkVersionNotRecorded"],
    examples: [
      {
        before: [
          'if (warning.type === "workspaceSdkVersionNotRecorded") {',
          "  console.error(warning.details);",
          "}",
        ].join("\n"),
        after: [
          'if (warning.type === "workspaceSdkVersionNotRecorded") {',
          "  console.error(warning.context.error);",
          "}",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `details` field of a `workspaceSdkVersionNotRecorded` warning",
      "is removed. `deploy()` from `@tailor-platform/sdk/cli` lists that warning in its",
      "result's `warnings` and in a failure's `context.warnings`, and `tailor deploy --json`",
      "prints it. For each flagged file that reads `details` from such a warning, including",
      "through destructuring or from parsed `tailor deploy --json` output, read",
      "`context.error` instead: it holds the same message. Leave `details` read from",
      "other objects, such as an error's `details`, unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/plugin-context-auths",
    name: "Generation hook context auth → auths",
    description:
      "The `auth` field of the context that `onTailorDBReady`, `onResolverReady`, and `onExecutorReady` receive is replaced by `auths`, which holds every Auth service of the config keyed by its name. `auth` keeps returning the config's Auth service until it is removed in v3, but reading it fails when the config has several Auth services. Plugins that read `auth` are reported for a manual change.",
    since: "1.18.0",
    until: "3.0.0",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [
      "onTailorDBReady",
      "onResolverReady",
      "onExecutorReady",
      "TailorDBReadyContext",
      "ResolverReadyContext",
      "ExecutorReadyContext",
    ],
    examples: [
      {
        before: [
          "async onTailorDBReady(ctx) {",
          "  const machineUsers = Object.keys(ctx.auth?.machineUsers ?? {});",
          "  return { files: [] };",
          "}",
        ].join("\n"),
        after: [
          "async onTailorDBReady(ctx) {",
          "  const machineUsers = Object.values(ctx.auths).flatMap((auth) =>",
          "    Object.keys(auth.machineUsers ?? {}),",
          "  );",
          "  return { files: [] };",
          "}",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `auth` field of the context passed to the plugin hooks",
      "`onTailorDBReady`, `onResolverReady`, and `onExecutorReady` (types",
      "`TailorDBReadyContext`, `ResolverReadyContext`, `ExecutorReadyContext`) is",
      "removed in favor of `auths`, a record of every Auth service of the config keyed",
      "by its name. For each flagged plugin that reads `auth` from such a context,",
      "including through destructuring, read `auths` instead: iterate",
      "`Object.values(ctx.auths)` when the plugin should handle every Auth service, or",
      "pick one by name when it needs a specific one. An empty `auths` means the",
      "config has no Auth service, as an undefined `auth` did. Leave files that only",
      "define these hooks without reading `auth` unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/plugin-context-application",
    name: "onDeployed context application → applications / staticWebsites",
    description:
      "The `application` field of the context that `onDeployed` receives is removed in v3. Read the static websites of the registering config, which the plugin can publish, from `staticWebsites`, and the deployed applications from `applications`. `application` keeps returning the registering application until then, but reading it fails when the config deploys several applications. Plugins that read `application` are reported for a manual change.",
    since: "2.25.0",
    until: "3.0.0",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: [
      "onDeployed",
      "DeployedContext",
      "frontendPlugin",
      "FrontendEnvContext",
      "FrontendBuildContext",
    ],
    examples: [
      {
        before: [
          "async onDeployed(ctx) {",
          '  await ctx.application.staticWebsites["web"]?.publish(dir);',
          "  return { outputs: { url: ctx.application.url } };",
          "}",
        ].join("\n"),
        after: [
          "async onDeployed(ctx) {",
          '  await ctx.staticWebsites["web"]?.publish(dir);',
          "  const [app] = ctx.applications.filter(({ configPath }) => configPath === ctx.configPath);",
          "  return { outputs: { url: app?.url } };",
          "}",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `application` field of the context passed to the plugin hook",
      "`onDeployed` (type `DeployedContext`) is removed; `application` in the context of",
      "`frontendPlugin`'s `env` and `build` callbacks (`FrontendEnvContext`,",
      "`FrontendBuildContext`) is deprecated as well. For each flagged file that reads",
      "`application` from such a context, including through destructuring: read a static website of the registering",
      "config, including one to `publish` to, from `staticWebsites` keyed by its name; read",
      "an application's `url`, `domain`, `id`, `auth`, or `aiGateways` from its `applications`",
      "entry: the registering config's own applications are those whose `configPath` equals",
      "the context's `configPath`, or pick one by `name`. Leave files that only define these hooks",
      "without reading `application` unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/idp-array-to-single",
    name: "defineConfig idp array → single IdP",
    description:
      "Write the `idp` of `defineConfig()` as a single IdP, `idp: myIdp`, instead of an array, `idp: [myIdp]`. A config takes one IdP in v3, so the array form is removed; both forms work until then. The codemod rewrites an array that holds one IdP, whether the config owns it or declares it as external, and removes an empty array. An array with two or more IdPs has no replacement in `defineConfig()`; on the upgrade to v3, `v3/config-to-app` and `v3/config-to-workspace` convert such a config to `defineWorkspace()`, or report it when they cannot.",
    since: "0.8.0",
    until: "3.0.0",
    scriptPath: "v3/idp-array-to-single/scripts/transform.js",
    reviewSupersededBy: ["v3/config-to-app"],
    filePatterns: ["**/*.{ts,mts,cts,js,mjs,cjs}"],
    examples: [
      {
        before: [
          "export default defineConfig({",
          '  name: "backoffice",',
          "  idp: [backofficeIdp],",
          "});",
        ].join("\n"),
        after: [
          "export default defineConfig({",
          '  name: "backoffice",',
          "  idp: backofficeIdp,",
          "});",
        ].join("\n"),
      },
      {
        before: [
          "export default defineConfig({",
          '  name: "shop",',
          '  idp: [{ name: "shared-idp", external: true }],',
          "});",
        ].join("\n"),
        after: [
          "export default defineConfig({",
          '  name: "shop",',
          '  idp: { name: "shared-idp", external: true },',
          "});",
        ].join("\n"),
        caption: "An external declaration is a single IdP too.",
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `idp` option of `defineConfig()` takes a single IdP, and",
      "an array of IdPs is removed. For each flagged config, write the IdP itself as",
      "the value of `idp`.",
      "",
      "A config that declares two or more IdPs cannot be rewritten mechanically,",
      "because a config can declare only one. Keep the IdP that the config's `auth`",
      "uses (`idProvider`), or ask which one the config should keep, and declare each",
      "of the others in the config of the app that should own it, deployed together",
      "with this one. When one entry of the array is an external declaration",
      "(`{ name, external: true }`) next to the config's own IdP, check what the",
      "external declaration is used for before removing it: it puts that IdP's GraphQL",
      "operations into this app, and code that calls them depends on it. If it only",
      "exists so that an executor can subscribe to that IdP's user events, remove it",
      "and pass the IdP name as `idp` in the executor's `idpUser` trigger, with",
      "`external: true` next to it when the generated `IdpName` type rejects the name.",
      "",
      "When `idp` is built from a variable, a spread, or a helper, change it where the",
      "array is defined. Leave the `idp` options of other tools unchanged.",
    ].join("\n"),
  },
  {
    id: "v3/function-run-name-to-workflow-run",
    name: "function run --name → workflow run --job",
    description:
      "Replace `tailor function run <file> --name <job>` with `tailor workflow run <file> --job <job>`. `--name` is deprecated and removed in v3. It has no mechanical replacement: `function run --name` runs only the job's body and skips the jobs it starts with `.start()`, while `workflow run` runs those jobs too and accepts only a JSON object or `null` as its argument, so `tailor upgrade` reports each use for a manual change.",
    since: "1.22.0",
    until: "3.0.0",
    filePatterns: [
      "**/package.json",
      "**/*.{sh,bash,zsh,ps1,cmd,bat,yml,yaml}",
      "**/*.md",
      "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
    ],
    suspiciousPatterns: [FUNCTION_RUN_NAME_PATTERN],
    sourceStringSuspiciousPatterns: [FUNCTION_RUN_NAME_DECODED_STRING_PATTERN],
    jsonStringSuspiciousPatterns: [FUNCTION_RUN_NAME_DECODED_STRING_PATTERN],
    examples: [
      {
        before: "tailor function run workflows/sample.ts --name validate-order",
        after: "tailor workflow run workflows/sample.ts --job validate-order",
        lang: "sh",
        caption:
          "The jobs that `validate-order` starts with `.start()` now run too, and `--arg` must be a JSON object or `null`.",
      },
    ],
    prompt: [
      "`tailor function run --name` (and `function test-run --name`) is removed in v3.",
      "Replace each flagged invocation with `tailor workflow run <file> --job <job>`.",
      "",
      "Check these differences before replacing:",
      "- `function run --name` runs only the job's body; the jobs it starts with",
      "  `.start()` are not executed. `workflow run` runs those jobs as well, so a",
      "  script that relied on the started jobs being skipped now runs them.",
      "- `workflow run` accepts only a JSON object or `null` as its `--arg` /",
      "  `--arg-file`. A number, string, boolean, or array is refused; wrap it in an",
      "  object and read it from the job's input.",
      "- `workflow run` has no `--watch`. Replace a `function run --watch --name`",
      "  call with a file watcher that runs `workflow run` after each change.",
      "- Leave `--name` of other commands unchanged (`function get`, `workspace`,",
      "  and so on).",
    ].join("\n"),
  },
  {
    id: "v3/config-to-app",
    name: "defineConfig → defineApp",
    description: [
      "In v3, `defineConfig()` is removed.",
      "A `tailor.config.ts` that deploys one application on its own uses `defineApp()`, which takes the same settings without `id` and without services declared `external`.",
      "The codemod converts each config that shares no service with another config of the project and is not deployed together with one: it renames the call, removes `id`, and in `.github/tailor.lock` moves the config from `appIds` to `workspaces`.",
      "A config whose `idp` lists several IdPs becomes a `defineWorkspace()` config with one application instead, which keeps every IdP and exposes the first in its GraphQL API, as before.",
      "It reports for a manual change a config that declares as `external` a service no config of the project defines, since a workspace config uses only the services it defines; a config whose external service is defined by a config the codemod cannot merge; a config deployed together with a config outside the upgraded directory, or with one it cannot read; a config that a command may deploy together with others after a `cd` whose target it cannot read; a config whose `idp` it cannot read or that has a spread; a config not written as `export default defineConfig({ ... })`; and any other file that calls `defineConfig()`, when the codemod does not find it named as a config by `-c <path>` or `TAILOR_CONFIG_PATH` in a package.json script or workflow, after any `cd` to a relative path in the same script or step that is sure to run, by `TAILOR_CONFIG_PATH` in a `.env` file, or by a `tailor setup ci` target.",
      "Configs of one project that deploy to one workspace separately, sharing no service, each become a `defineApp()` config, which cannot share a workspace: merge them into one `defineWorkspace()` config by hand, or give each its own workspace.",
      "The first `tailor deploy` after the conversion asks to take over the resources the config deployed: check its plan with `tailor deploy --dry-run`, then run it where it can prompt, or pass `--yes`.",
    ].join(" "),
    since: "0.8.0",
    until: "3.0.0",
    scriptPath: "v3/config-to-app/scripts/transform.js",
    examples: [
      {
        before: [
          'import { defineConfig } from "@tailor-platform/sdk";',
          "",
          "export default defineConfig({",
          '  id: "8b1f4c1e-2f6a-4c55-9a43-5d1f0c3e7a21",',
          '  name: "shop",',
          '  db: { main: { files: ["./db/**/*.ts"] } },',
          "});",
        ].join("\n"),
        after: [
          'import { defineApp } from "@tailor-platform/sdk";',
          "",
          "export default defineApp({",
          '  name: "shop",',
          '  db: { main: { files: ["./db/**/*.ts"] } },',
          "});",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, `defineConfig()` is removed. A config that deploys one",
      "application on its own becomes `defineApp()`, the same settings without `id`;",
      "configs that deploy to one workspace together become one `defineWorkspace()`",
      "config. The codemod left the flagged configs as they were.",
      "",
      "- A service declared `external` that no config of the project defines: a",
      "  workspace config uses only the services it defines, so an application can no",
      "  longer share a workspace with services another repository, Terraform, or the",
      "  console manages. If this project deploys those services from a config outside",
      "  the upgraded directory, run the upgrade from a directory that holds both. If",
      "  not, move the application to a workspace of its own, or define the services in",
      "  this config, before converting it to `defineApp()` by hand.",
      "- A service declared `external` that a config the codemod cannot merge defines:",
      "  find which config owns the service in the workspace this config deploys to,",
      "  and merge the two into one `defineWorkspace()` config by hand.",
      "- A config deployed together with a config outside the upgraded directory, or",
      "  with one the codemod cannot read: run the upgrade from a directory that holds",
      "  all of them, or merge them into one `defineWorkspace()` config by hand.",
      "- A config that a command may deploy together with others after a `cd` the",
      "  codemod cannot read, or that may not run: find the directory the command runs",
      "  in. When it deploys this config from there, undo the changes of the upgrade,",
      "  reach the directory with a `cd` to a relative path, with none of the forms the",
      "  message lists before it, and run the upgrade again, or merge the configs it",
      "  deploys into one `defineWorkspace()` config by hand. When it deploys other",
      "  configs with the same names, convert this one on its own.",
      "- A config not written as `export default defineConfig({ ... })`, with a spread,",
      "  or with an `idp` the codemod cannot read: rewrite it to pass an object literal",
      "  to `defineApp()`, remove `id`, and in `.github/tailor.lock` move its path from",
      "  `appIds` to `workspaces`. `defineApp()` takes one IdP; a config with several",
      "  becomes a `defineWorkspace()` config with one application that lists the first",
      "  in `apps.<name>.idp` and keeps every IdP under `idp`.",
      "- A file the codemod did not find named as a config: when someone deploys it by",
      "  hand, or a script or workflow does in a form the codemod does not follow (a",
      "  `cd` to a variable or an absolute path, `working-directory`, a shell script),",
      "  undo the changes of the upgrade, add a package.json script with that",
      "  `tailor deploy -c <file>` command, and run the upgrade again. When it is a test",
      "  fixture, or a helper or shared module the configs import, rewrite its",
      "  `defineConfig()` call with the configs that use it.",
    ].join("\n"),
  },
  {
    id: "v3/config-to-workspace",
    name: "defineConfig configs deployed together → one defineWorkspace config",
    description: [
      "In v3, `defineConfig()` is removed, and one `tailor.config.ts` with `defineWorkspace()` describes everything a workspace holds: the workspace owns each service, and each entry of `apps` lists the services that application exposes.",
      "The codemod merges the configs that deploy to one workspace into `tailor.config.ts` of the upgraded directory, and deletes them.",
      "It finds them as a config declaring as `external` a service another defines, or as configs deployed together by `tailor deploy -c a,b` in a package.json script or workflow step, by `TAILOR_CONFIG_PATH` in a package.json script, workflow, or `.env` file, or by a `tailor setup ci` target. When a command names them after a `cd` whose target it cannot read, such as a variable other than `$GITHUB_WORKSPACE`, or one that may not run, such as in a branch, loop, or function, or after `||`, it leaves the configs of every directory the command may run in as they are and reports them. It does not follow `working-directory`, `pushd`, or `pnpm -C`, nor a `cd` in a step that gets `TAILOR_CONFIG_PATH` from `env:`, and reads the paths from the directory the step or script starts in: check a merge of configs that such a command names.",
      "A config that uses `auth.asExternal()` goes with the config that holds the same `defineAuth()` call. When several configs define an external service, or one may define it under a name or in a value the codemod cannot read, also in a config it cannot merge, it uses the config that is deployed together with the one that declares it, or that defines another service that one uses; when that does not leave exactly one, it leaves all of them as they are and reports them. A file that the codemod does not find named as a config counts as an owner only when a command may name it after a `cd` whose target it cannot read or that may not run. A spread at the top level of a config does not count.",
      "Each config becomes an entry of `apps`; its services, `env` keys, and plugins move to the workspace; `files` patterns, `migration.directory`, plugin `distPath` options, frontendPlugin's `workingDir` (added where it was left to default), and imports, including ones through a tsconfig `paths` alias the new config does not share, are rewritten to name the same files from the new config; and a top-level name two configs declare differently is renamed after its application.",
      "Where the merge makes a name ambiguous, it names what the config used: a string `invoker` of an executor operation, a `createResolver()` config, or a workflow's `.start()` options that names a machine user several Auth services define becomes `{ namespace, machineUserName }`, an `idpUser*Trigger()` or `authAccessToken*Trigger()` without `idp` or `auth` gets the config's IdP or Auth service, a GraphQL operation without `appName` gets the config's application, and a migration without `migration.machineUser` gets the machine user it ran as.",
      "A migration is reported when its `migration` is not an object literal or has a spread, a migration or such an `invoker` when the codemod cannot tell whether several Auth services define the machine user it runs as, and an `invoker` elsewhere that names such a machine user instead of being rewritten, since it may not set one. An object with an operation `kind` that is only the input of `.start()`, `.startWorkflow()`, or `.execJobFunction()`, also through variables of the same file, is left as it is and not reported.",
      "A trigger without `idp` or `auth` is reported when its options are not an object literal or have a spread or computed key, and a GraphQL operation without `appName` when it has a spread or computed key or may be the input of a workflow or job instead.",
      "In `.github/tailor.lock`, the configs leave `appIds`, the new config is recorded under `workspaces`, and the `tailor setup ci` targets that deployed them deploy it instead: run `tailor setup update` to regenerate their workflows.",
      "The codemod leaves the configs as they are and reports them when they set one `env` key, `maintenanceMode`, `defaultDateRepresentation`, or `buildOptions` differently, when one uses an `external` service none of them defines, when `httpAdapter` would serve several applications, when seedPlugin would seed several built-in IdPs, when several of their Auth services define the machine user a migration runs as, when a `files` or `ignores` pattern, or the `migration.directory` of a config that moves, is not written as a literal in the config's object, or when the `buildOptions` of configs that move sets `inlineSourcemapProjectSources`, or may set it through a variable or a spread.",
      "It deletes the type definitions `tailor generate` wrote next to the old configs (run `tailor generate` again), and reports the scripts, workflows, `.env` files, and code that name a deleted config, a plugin `distPath` or `workingDir` that is not a literal, a frontendPlugin definition that is not an object literal, other plugin options written as `./` or `../` paths, a seedPlugin `machineUserName` written as a name that several Auth services may define, or seedPlugin options without one that are not an object literal or have a spread or computed key, a TailorDB type name that two namespaces repeat, which record triggers, `userProfile`, and seed data files have to name with its namespace, a resolver name that two namespaces repeat, or that the codemod cannot read, when an executor uses `resolverExecutedTrigger()`, a package that only an old config's package.json declares, a `#` subpath import of an old config's package.json, and an old config whose tsconfig does not load. It does not see a TailorDB type whose name is written another way than as a string or a `const` that holds one, or a resolver that a CommonJS file exports.",
      "The first `tailor deploy` of the new config asks to take over the resources the old configs deployed: check its plan with `tailor deploy --dry-run`, then run it where it can prompt, or pass `--yes`.",
    ].join(" "),
    since: "0.8.0",
    until: "3.0.0",
    scriptPath: "v3/config-to-workspace/scripts/transform.js",
    examples: [
      {
        caption:
          "`apps/user/tailor.config.ts` and `apps/admin/tailor.config.ts` before, `tailor.config.ts` after:",
        before: [
          "// apps/user/tailor.config.ts",
          'export const sharedDb = "shared-db";',
          "",
          "export default defineConfig({",
          '  name: "user",',
          '  db: { [sharedDb]: { files: ["./db/**/*.ts"] } },',
          "});",
          "",
          "// apps/admin/tailor.config.ts",
          'import { sharedDb } from "../user/tailor.config";',
          "",
          "export default defineConfig({",
          '  name: "admin",',
          "  db: {",
          "    [sharedDb]: { external: true },",
          '    "admin-db": { files: ["./db/**/*.ts"] },',
          "  },",
          "});",
        ].join("\n"),
        after: [
          'export const sharedDb = "shared-db";',
          "",
          "export default defineWorkspace({",
          "  db: {",
          '    [sharedDb]: { files: ["./apps/user/db/**/*.ts"] },',
          '    "admin-db": { files: ["./apps/admin/db/**/*.ts"] },',
          "  },",
          "  apps: {",
          "    user: { db: [sharedDb] },",
          '    admin: { db: [sharedDb, "admin-db"] },',
          "  },",
          "});",
        ].join("\n"),
      },
    ],
    prompt: [
      "In Tailor SDK v3, `defineConfig()` is removed, and the configs that deploy to one",
      "workspace become one `tailor.config.ts` with `defineWorkspace()`: the workspace",
      "owns each service (`db`, `resolver`, `executor`, `workflow`, `auth`, `idp`,",
      "`env`, ...), and each entry of `apps` lists the `db`, `resolver`, `auth`, and",
      "`idp` that application exposes. Finish what the codemod flagged:",
      "",
      "- Configs left unmerged because they set one `env` key differently: undo the",
      "  changes of the upgrade, rename the key in one of the configs and in the",
      "  functions that read it, and run the upgrade again. `env` holds one root value",
      "  per key. A resolver namespace (`resolver: { name: { files, env } }`) can",
      "  override it for its own resolvers, but `executor` and `workflow` are one entry",
      "  for the whole workspace, so an override there also changes the value for the",
      "  other application. Do not copy secret values into logs or comments.",
      "- Configs left unmerged because they set `maintenanceMode`,",
      "  `defaultDateRepresentation`, or `buildOptions` differently: write the",
      "  workspace config by hand.",
      "- Configs left unmerged because the codemod cannot tell which config defines an",
      "  external service: find out which workspace the config that declares it deploys",
      "  to, from its deploy commands or by asking. Then undo the changes of the",
      "  upgrade, add a package.json script that deploys it together with the config",
      "  that owns the service there, and run the upgrade again, or merge those two by",
      "  hand, which is the only way when the message says the codemod cannot merge the",
      "  owner. Do not pick one by its name or path.",
      "- Configs left unmerged because a command names them after a `cd` the codemod",
      "  cannot read, or that may not run: find the directory the command runs in, and",
      "  merge only the configs it deploys from there. Undo the changes of the upgrade,",
      "  reach the directory with a `cd` to a relative path, with none of the forms the",
      "  message lists before it, and run the upgrade again, or merge them by hand.",
      "  Convert the reported configs that it does not deploy on their own, to",
      "  `defineApp()`, unless another command deploys them together.",
      "- Configs left unmerged for another reason: the message says what blocks the",
      "  merge; change that, then merge the configs by hand into one",
      "  `defineWorkspace()` config, delete them, and record the new config under",
      "  `workspaces` in `.github/tailor.lock` in place of their `appIds` entries.",
      "- A script, workflow, setting, or file that names a deleted config: point it at",
      "  the new `tailor.config.ts`. One `tailor deploy` deploys the whole workspace, so",
      "  scripts that deployed one application each become one.",
      "- A TailorDB type name two namespaces repeat: add `namespace` to the record",
      "  triggers and `userProfile` that name it, and move its seed data to the files",
      "  named `<namespace>.<Type>.jsonl`. A resolver name two namespaces repeat: add",
      "  `namespace` to the `resolverExecutedTrigger()` calls that name it. A resolver",
      "  whose `name` the codemod cannot read: find the name, and do the same when",
      "  another namespace defines it too.",
      "- A plugin registered more than once: keep one in `plugins`, since a workspace",
      "  config runs each plugin once for all its namespaces.",
      "- A path relative to the old config (a plugin option, `import.meta`,",
      "  `__dirname`): check that it names the same location from the new config.",
      "- An import the new config resolves through another package.json: declare the",
      "  package in the package.json above the new config, or import a `#` subpath by",
      "  a relative path.",
      "- An old config whose tsconfig does not load: check that its imports that do",
      "  not start with `./` or `../` resolve from the new config.",
      "- A trigger, invoker, GraphQL operation, or migration the codemod could not",
      "  attribute to one config: set its `idp`, `auth`, `{ namespace, machineUserName }`,",
      "  `appName`, or `migration.machineUser` to the service that config used.",
      "- A migration machine user the codemod could not check against the Auth",
      "  services: check that only one Auth service of the new config defines it,",
      "  since `migration.machineUser` takes only a name.",
    ].join("\n"),
  },
  {
    id: "v3/attribute-list-to-attributes",
    name: "attributeList → attributes",
    description: [
      "In v3, `attributeList` is removed from `userProfile`, from machine users, and from the runtime principal.",
      "Put what you read from a signed-in user's `attributeList` into `attributes` instead: list a field of the user table in `userProfile.attributes`, and read it from the runtime principal's `attributes` by name.",
      "A machine user's `attributeList` has no `attributes` counterpart that keeps its order, so give each value a name in the machine user's `attributes` and read it by that name. With `userProfile`, a machine user's `attributes` accepts only the user table fields enabled in `userProfile.attributes`, so enable a field there for each name; any other name fails to compile.",
      "No transform rewrites this: which name each position gets is yours to choose, so the codemod only flags the places that use `attributeList`.",
    ].join(" "),
    since: "0.8.0",
    until: "3.0.0",
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: ["attributeList", "UserAttributeListKey"],
    sourceStringSuspiciousPatterns: ["attributeList", "UserAttributeListKey"],
    examples: [
      {
        caption: "Whether a signed-in user holds a role, read from `attributeList`:",
        before: "const isAdmin = context.caller?.attributeList.includes(ADMIN_ROLE_ID);",
        after: "const isAdmin = context.caller?.attributes.roleIds?.includes(ADMIN_ROLE_ID);",
      },
      {
        caption:
          "Enable the user table field in `userProfile.attributes` instead of listing it in `attributeList`:",
        before:
          '  userProfile: { type: user, usernameField: "email", attributeList: ["roleIds"] },',
        after:
          '  userProfile: { type: user, usernameField: "email", attributes: { roleIds: true } },',
      },
    ],
    prompt: [
      "In Tailor SDK v3, `attributeList` is removed from `userProfile`, from machine users, and",
      "from the runtime principal. The codemod only flagged where it is used.",
      "",
      "- `userProfile.attributeList`: it held only UUID array fields, merged in no fixed order.",
      "  List the user-table fields you need in",
      "  `userProfile.attributes` and read them by name from `attributes`.",
      "- A machine user's `attributeList`: name each UUID in the machine user's `attributes` and",
      "  read it by that name. With `userProfile`, the machine user's `attributes` accepts only the",
      "  user table fields enabled in `userProfile.attributes`: enable a field there for each name,",
      "  or the config fails to compile.",
      "- Code that reads the runtime principal's `attributeList` by position or with `includes`:",
      "  switch it to the named attribute it stands for.",
    ].join("\n"),
  },
  {
    id: "v3/cli-wait-show-progress",
    name: "showProgress on CLI waits → onProgress",
    description:
      "The `showProgress` option of `waitWorkflowExecution()`, `watchExecutorJob()`, and the `wait()` method of the handle that `startWorkflow()` and `resumeWorkflow()` return is removed in v3. Until then, `showProgress: true` prints the progress to stderr and leaving it out prints nothing; pass `onProgress` to receive the progress as events.",
    since: "0.19.0",
    until: "3.0.0",
    // No scriptPath: what a call printed is the caller's to decide, so dropping the
    // option is left for review.
    filePatterns: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    suspiciousPatterns: ["showProgress"],
    examples: [
      {
        before: "await waitWorkflowExecution({ executionId, showProgress: true });",
        after:
          'await waitWorkflowExecution({\n  executionId,\n  onProgress: (event) => {\n    if (event.type === "statusChanged") console.error(`Status: ${event.status}`);\n  },\n});',
      },
    ],
    prompt: [
      "In Tailor SDK v3, the `showProgress` option of `waitWorkflowExecution()`,",
      "`watchExecutorJob()`, and the `wait()` method of the handle that `startWorkflow()`",
      "and `resumeWorkflow()` return is removed. From the release that deprecated it,",
      "`showProgress: true` printed the progress to stderr and leaving it out printed",
      "nothing. Earlier releases printed it from `waitWorkflowExecution()` and",
      "`watchExecutorJob()` unless `showProgress` was `false`, or it was left out and the",
      "output was JSON, and from `wait()` only when it was `true`. For each `showProgress`",
      "passed to one of them:",
      "",
      "- Delete the option.",
      "- If it could be `true` and the caller relies on the printed progress, pass",
      "  `onProgress` and print the events it needs: `WorkflowWaitProgressEvent` for the",
      "  workflow waits and `ExecutorJobWatchProgressEvent` for `watchExecutorJob()`.",
      "",
      "Leave `showProgress` passed to other functions, such as `deployStaticWebsite()`,",
      "to their own migrations.",
    ].join("\n"),
  },
];

/**
 * Resolve the absolute path to a codemod script.
 * @param scriptPath - Relative path from the codemods root
 * @returns Absolute path to the script file
 */
export function resolveCodemodScript(scriptPath: string): string {
  return path.resolve(CODEMODS_ROOT, scriptPath);
}

function reachesCodemodBoundary(toVersion: string, codemod: CodemodPackage): boolean {
  if (gte(toVersion, codemod.until)) {
    return true;
  }
  if (
    codemod.prereleaseUntil === undefined ||
    codemod.prereleaseUntil === V2_NEXT_PENDING ||
    !gte(toVersion, codemod.prereleaseUntil)
  ) {
    return false;
  }

  const target = parse(toVersion)!;
  const boundary = parse(codemod.until)!;

  return (
    target.prerelease.length > 0 &&
    target.major === boundary.major &&
    target.minor === boundary.minor &&
    target.patch === boundary.patch
  );
}

/**
 * The version a codemod's migration is due by: its `prereleaseUntil` while that
 * names a concrete prerelease, and `until` otherwise.
 * @param codemod - The registered codemod
 * @returns The version its boundary sits at
 */
export function effectiveCodemodBoundary(codemod: CodemodPackage): string {
  if (codemod.prereleaseUntil === V2_NEXT_PENDING) {
    return codemod.until;
  }
  return codemod.prereleaseUntil ?? codemod.until;
}

function assertCodemodBoundaries(codemods: CodemodPackage[]): void {
  for (const codemod of codemods) {
    if (valid(codemod.since) === null) {
      throw new Error(
        `Codemod ${codemod.id} since must be a valid semver version: ${codemod.since}`,
      );
    }
    if (codemod.until === NEXT_RELEASE) {
      if (codemod.prereleaseUntil !== undefined) {
        throw new Error(
          `Codemod ${codemod.id} cannot combine until: NEXT_RELEASE with prereleaseUntil`,
        );
      }
      continue;
    }
    const boundary = parse(codemod.until);
    if (boundary === null) {
      throw new Error(
        `Codemod ${codemod.id} until must be a valid semver version: ${codemod.until}`,
      );
    }
    if (boundary.prerelease.length > 0) {
      throw new Error(`Codemod ${codemod.id} until must be a stable version: ${codemod.until}`);
    }
    if (codemod.prereleaseUntil === undefined || codemod.prereleaseUntil === V2_NEXT_PENDING) {
      assertNonEmptyRange(codemod);
      continue;
    }

    const prereleaseBoundary = parse(codemod.prereleaseUntil);
    if (prereleaseBoundary === null) {
      throw new Error(
        `Codemod ${codemod.id} prereleaseUntil must be a valid semver version: ${codemod.prereleaseUntil}`,
      );
    }
    if (prereleaseBoundary.prerelease.length === 0) {
      throw new Error(
        `Codemod ${codemod.id} prereleaseUntil must be a prerelease version: ${codemod.prereleaseUntil}`,
      );
    }
    if (
      prereleaseBoundary.major !== boundary.major ||
      prereleaseBoundary.minor !== boundary.minor ||
      prereleaseBoundary.patch !== boundary.patch
    ) {
      throw new Error(
        `Codemod ${codemod.id} prereleaseUntil must target the same version as until: ${codemod.prereleaseUntil}`,
      );
    }
    assertNonEmptyRange(codemod);
  }
}

/**
 * A codemod applies while `since <= from < boundary`, so a `since` at or past the
 * boundary leaves an empty range and the codemod can never apply. The boundary is
 * `prereleaseUntil` once that names a concrete prerelease, which is earlier than
 * `until` — comparing against `until` alone would let that case through.
 * @param codemod - The registered codemod, with its boundaries already validated
 */
function assertNonEmptyRange(codemod: CodemodPackage): void {
  const boundary = effectiveCodemodBoundary(codemod);
  if (!lt(codemod.since, boundary)) {
    throw new Error(
      `Codemod ${codemod.id} since must be older than the boundary it applies up to: ${codemod.since} >= ${boundary}`,
    );
  }
}

/**
 * Get codemod packages applicable for a version range.
 * A codemod applies when: since <= fromVersion < boundary <= toVersion.
 * A target prerelease reaches `until` only when the codemod declares `prereleaseUntil`.
 * @param fromVersion - Current SDK version (semver)
 * @param toVersion - Target SDK version (semver)
 * @returns Array of applicable codemod packages in registration order
 */
export function getApplicableCodemods(fromVersion: string, toVersion: string): CodemodPackage[] {
  if (!valid(fromVersion)) {
    throw new Error(`Invalid fromVersion: ${fromVersion}`);
  }
  if (!valid(toVersion)) {
    throw new Error(`Invalid toVersion: ${toVersion}`);
  }
  assertCodemodBoundaries(allCodemods);

  return allCodemods.filter(
    (codemod) =>
      codemod.until !== NEXT_RELEASE &&
      gte(fromVersion, codemod.since) &&
      lt(fromVersion, effectiveCodemodBoundary(codemod)) &&
      reachesCodemodBoundary(toVersion, codemod),
  );
}
