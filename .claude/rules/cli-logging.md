---
paths:
  - "packages/sdk/src/cli/**/*.ts"
  - "packages/sdk-plugin-*/src/**/*.ts"
  - "packages/shared/src/plugin-error.ts"
---

# CLI Logging Guidelines

The CLI module uses a unified logging system. Always use `logger` and `styles` from `src/cli/ui/logger.ts`.

**Imports:**

```typescript
import { logger, styles } from "#/cli/ui/logger";
```

In plugin packages (`packages/sdk-plugin-*`), import these helpers from `@tailor-platform/sdk/cli`; anything named below applies there only once that entry point exports it. `packages/shared/src/plugin-error.ts` cannot import the SDK: it takes the plugin's `logger` and the SDK functions it needs as arguments.

**Logger Methods:**

- `logger.info(message, opts?)` - Informational messages (output to stderr)
- `logger.success(message, opts?)` - Success messages (output to stderr)
- `logger.warn(message, opts?)` - Warning messages (output to stderr)
- `logger.error(message, opts?)` - Error messages (output to stderr)
- `logger.log(message)` - Raw output without prefix (output to stderr)
- `logger.debug(message)` - Debug messages in dim color (output to stderr)
- `logger.out(data)` - Primary output for stdout (string, object, or object[])
- `logger.out(data, { text: (data) => string })` - Primary output with a human rendering: the data as JSON in JSON mode, the text otherwise
- `logger.jsonMode` - Whether JSON output is on. Read JSON mode here, not from `args.json`
- `logger.registerSecret(value)` - Registers a value to be redacted (`<redacted>`) from stderr diagnostic output (`info`/`success`/`warn`/`error`/`log`/`debug` and spinner lines). Does not affect `out()`. Call this as soon as a secret value (token, client secret, etc.) enters the process, not at each call site that later logs it.
- `plainRedacted(text)` / `renderRedacted(stream, text)` - Strip colors from styled text, or prepare it for a stream, with registered secrets redacted even when inline colors split them. Use these instead of `stripVTControlCharacters` / `renderFor`, which lint rejects in `packages/sdk/src/cli` outside `logger.ts`.

**LogMode Options:**

```typescript
type LogMode = "default" | "stream" | "plain";

logger.info("message", { mode: "default" }); // Symbol prefix, no timestamp (default)
logger.info("message", { mode: "stream" }); // Timestamp prefix (for watch/polling)
logger.info("message", { mode: "plain" }); // No prefix (for list items)
```

| Mode      | Symbol | Timestamp | Color | Use Case                           |
| --------- | ------ | --------- | ----- | ---------------------------------- |
| `default` | ✅     | ❌        | ✅    | Normal output (command results)    |
| `stream`  | ✅     | ✅        | ✅    | Log streams (watch mode, polling)  |
| `plain`   | ❌     | ❌        | ✅    | Subdued info (list items, details) |

Colors in plain mode are semantic (success=green, error=red, info=cyan, warn=yellow)
and provide important visual distinction without structural decoration (icons/timestamps).

**Styles for Text Formatting:**

```typescript
styles.success(text); // Green
styles.error(text); // Red
styles.warning(text); // Yellow
styles.info(text); // Cyan
styles.dim(text); // Gray
styles.bold(text); // Bold
```

**stdout vs stderr (following [clig.dev](https://clig.dev/#output) guidelines):**

| Stream   | Method                                     | Use Case                              |
| -------- | ------------------------------------------ | ------------------------------------- |
| `stdout` | `logger.out()`                             | Primary program output (data, tables) |
| `stderr` | `logger.info/success/warn/error/log/debug` | Logs, diagnostics, progress messages  |

This separation allows piping data to other commands without log messages interfering.

**Rules:**

1. ❌ Do NOT use `console.log()` or `process.stdout.write()` directly - use `logger.out()` for stdout
2. ✅ Use `logger` for all CLI output
3. ✅ Use `styles` for inline text coloring
4. ✅ Use `logger.out()` for structured data output (handles JSON mode automatically)

## Output Placement: default vs `--verbose` vs `--json`

This section and the spinners in it apply to the command's `run` handler. Code a `lib.ts` export reaches returns its outcome and reports progress through `onProgress` instead, apart from the known exceptions in [Programmatic API](../../docs/programmatic-api.md).

The method you call decides who sees a line. `logger.debug()` is gated on `logger.verbose` (see the
Verbose Output section of `packages/sdk/docs/cli-reference.md`); everything else is unconditional.

`--json` is an orthogonal format axis, not a fourth verbosity level. It swaps a human rendering for
its structured equivalent — the deploy plan text, a formatted error. Aim to keep the two paths
informationally equal: when you add something to the human path, give it a JSON counterpart rather
than leaving the machine caller worse off. Some paths do not meet that bar yet (a real deploy's
`--json` leaves out the owner conflicts and takeovers it confirmed, and `function logs --json`
omits the sourcemapped stack), so treat it as the target for new work, not as a description of
today's output.

Decide the stream first: if the line is the command's primary result, it is `logger.out()` on
stdout and none of the rows below apply. They cover stderr diagnostics only. "Default" below means
"not verbose-gated", not "call `info()`".

| Content                                                                  | Goes to                     |
| ------------------------------------------------------------------------ | --------------------------- |
| The command's primary result data                                        | `logger.out()` (stdout)     |
| The outcome, and the counts or totals that let a caller verify it        | default (`info`/`success`)  |
| A change set the user must review or approve                             | default                     |
| Anything the user must act on: warnings, remediation flags, failed items | default (`warn`/`error`)    |
| Indented detail lines under a preceding heading                          | `logger.log()` (plain mode) |
| Stability notices: beta, deprecation, upcoming removal                   | default (`warn`), once      |
| Per-item progress: each file loaded, type parsed, item skipped           | `logger.debug()`            |
| Resolved paths, timings, extracted configuration dumps                   | `logger.debug()`            |
| Status transitions while polling or following                            | `mode: "stream"`            |

**Decision rule:** keep per-item output in default only when omitting that specific item would
change what the user does next. A line the user cannot act on is progress even when it is a
`warn` — an unblocking validator failure stays a warning because the deploy continues, while a
list of fields needing `--expand-contract`, or a per-resource deploy plan, is the decision the
command exists to support and stays in default output however long it runs.

Three things this does not cover. Inherently streaming commands (`function logs --follow`,
workflow waiters) emit an unbounded feed by design — the per-event lines are the product, carried
by `logger.log()` because they already have their own remote timestamps; reserve `mode: "stream"`
for the surrounding status changes. A stack trace that came back from a _remote_ execution is
result data the user asked for; only the CLI's own internal traces are verbose-gated. And spinners
and progress meters are TTY affordances rather than a level: they self-disable off a TTY, so never
let one carry information that is not also emitted as a line.

Interactive prompts are not an output level either. `canPrompt()` is false under `--json`, in CI,
and on non-TTY stdin, so every prompt needs a non-interactive path (an explicit option or `--yes`)
rather than relying on the prompt being reached. A programmatic API function that `lib.ts` exports,
and the code it calls, asks nothing: the command asks before calling it, or passes a callback when
the question depends on what the function computes (see
[Programmatic API](../../docs/programmatic-api.md)).

### Errors under `--json`

A failure is serialized into `{ error: { … } }` on stderr. `code` and `message` are always
present and every other field is optional, so a `throw new Error(...)` reaching the top level
becomes `UNEXPECTED_ERROR` with the whole explanation flattened into one prose string. Callers can
branch on that code, but it says only that the CLI did not name the condition, so never leave a
nameable condition to that path.

There are two ways to give a failure structure: throw a `CLIError` when you are raising it
yourself, or wrap an error you did not construct with `withErrorDiagnostics()`, whose fields
override the defaults but are limited to `code`, `suggestion`, `context`, and `causes` — reach for
`CLIError` instead when a failure needs `details`, `next`, or `command`. Split the failure across
these fields:

- `code` — a specific, stable identifier for the condition, typed as a key of `cliErrorCodes`
  (`cli/errors/codes.ts`). A new code gets an entry there with its user-facing description, and
  `pnpm docs:update` regenerates `docs/cli/error-codes.md` from it. A code that a release reported is
  not deleted: move it to `removedCliErrorCodes`, which `check:error-codes` enforces against the
  latest release.
- `message` — what failed, and nothing else; keep remediation out of it. Multiple independent
  failures may span lines, but do not use it for anything the fields below own.
- `suggestion` — the remediation, as its own field.
- `details` — supplementary prose that does not belong in `message`.
- `next` — an executable recovery action (`{ command, args }`), so the caller can run it rather
  than parse for it. A suggested `tailor` command, here or in `formatCommandHint()`, takes the
  run's env files, workspace, and profile from `recoveryContextArgs()`;
  `local/no-hand-built-context-args` rejects writing those flags by hand, but not leaving them out.
  `recoveryContextArgs()` passes on only the env files a command line gave, so code a `lib.ts`
  export reaches may call it, and follows [Programmatic API](../../docs/programmatic-api.md) for
  `suggestion` and `next`.
- `command` — the owning command path, serialized as an `error.help` action targeting its `--help`.
- `context` — the machine-usable facts behind the failure (resource names, per-phase causes),
  never secrets. Values that name a kind or type reuse the stable identifier strings the code
  already has: for a deploy resource, its `ManagedResourceType`
  (`resourceType: "tailordb.service"`), not its `resourceLabel` ("TailorDB namespace"). Display
  labels belong in the prose fields (`message`, `suggestion`, `details`).
- `causes` — `withErrorDiagnostics()` only, for a failure that aggregates others: each entry is
  serialized as its own error envelope and merged into `context` under that key, so a caller reads
  the nested failures instead of parsing them out of `message`.

A schema validation failure on user input lists its issues in `message` and carries them as
`context.issues`: `parseOptions()` does this for options (`OPTIONS_INVALID`), and
`cli/errors/validation-errors.ts` for a config file (`CONFIG_INVALID`) or an SDK definition
(`DEFINITION_INVALID`); build other cases from `flattenZodIssues()` and `formatIssueList()` in
`cli/errors/zod-issues.ts`. A config rejection that is not a single schema failure, such as a
credential in `env`, a missing default export, or the issues collected across `plugins` items, is
reported the same way through `configIssuesError()`. Data the SDK or the
Platform produced goes through `invalidDataError()`, an `internalError()`.
`local/no-raw-zod-error` rejects a throwing `.parse()` or a rethrown `safeParse` error under
`packages/sdk/src/cli`, and `local/no-plain-error` rejects `new Error()` and `Error` subclasses there:
raise a `CLIError`, or an `internalError()` for an SDK invariant no user action can fix. rolldown
rejects a build with an error of its own, so a `CLIError` raised inside a rolldown hook is kept with
`createHookFailures()` (`cli/services/hook-failures.ts`) and thrown after the build.

A warning that code a `lib.ts` export reaches prints goes through `reportWarning()`
(`cli/errors/warnings.ts`), not `logger.warn()`: it prints the `message` and then the
`suggestion`, and records the warning so the export can return it (see
[Programmatic API](../../docs/programmatic-api.md)). Its `type` is a key of `cliWarningTypes`
(`cli/errors/warning-types.ts`), whose description `pnpm docs:update` renders into
`docs/cli/error-codes.md`; a type that a release reported moves to `removedCliWarningTypes`
instead of being deleted. Its `context` follows the rules for an error's `context` above. A warning
that reaches the user another way, such as a progress event the command prints or a line it prints
in `stream` mode, is recorded with `recordWarning()`.

A failure that points at a file carries it as its `location` (`locatedCLIError()` for a `CLIError`
you raise, which also puts the file in `context.file`; the `cli/errors/validation-errors.ts`
factories, `atUserModule()`, `withSourceLocation()`), and its `message` leaves the file out: the
printers put `<file>[:<line>]: ` before the message through `locatedMessage()`.

The terminal error printer is the `cleanup` in `cli/main.ts`, and `reportPluginError()`
(`packages/shared/src/plugin-error.ts`), which every CLI plugin's `cleanup` calls, mirrors it; change
them together.
