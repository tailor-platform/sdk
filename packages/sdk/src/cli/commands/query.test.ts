import { aroundEach, describe, expect, test, vi } from "vitest";
import { CLIError } from "#/cli/errors/errors";
import { queryCommand, resolveQueryCommandInput } from "./query";

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  mkdtemp: vi.fn(),
  writeFile: vi.fn(),
  rm: vi.fn(),
}));

vi.mock("#/cli/ui/editor", () => ({
  getEditorCommand: vi.fn(),
  openInEditor: vi.fn(),
}));

aroundEach(async (runTest) => {
  const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const stdoutDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
  Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });

  const { readFile } = await import("node:fs/promises");
  const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");
  vi.mocked(readFile).mockResolvedValue('select * from "User";');
  vi.mocked(getEditorCommand).mockReturnValue("vim");
  vi.mocked(openInEditor).mockResolvedValue(true);

  try {
    await runTest();
  } finally {
    for (const [stream, descriptor] of [
      [process.stdin, stdinDescriptor],
      [process.stdout, stdoutDescriptor],
    ] as const) {
      if (descriptor) {
        Object.defineProperty(stream, "isTTY", descriptor);
      } else {
        Reflect.deleteProperty(stream, "isTTY");
      }
    }
  }
});

describe("resolveQueryCommandInput", () => {
  test("accepts direct query mode", async () => {
    await expect(resolveQueryCommandInput({ query: "select 1;", engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });
  });

  test("reads query text from file", async () => {
    const { readFile } = await import("node:fs/promises");

    await expect(resolveQueryCommandInput({ file: "query.sql", engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: 'select * from "User";',
    });
    expect(readFile).toHaveBeenCalledWith("query.sql", "utf-8");
  });

  test("allows both fields at input-resolution layer", async () => {
    await expect(
      resolveQueryCommandInput({ query: "select 1;", file: "query.sql", engine: "sql" }),
    ).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });
  });

  test("defaults to repl mode when query is omitted", async () => {
    await expect(resolveQueryCommandInput({ engine: "sql" })).resolves.toEqual({
      mode: "repl",
    });
  });

  test("reads edited query from a temporary file", async () => {
    const { mkdtemp, readFile, writeFile, rm } = await import("node:fs/promises");
    const { openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("select 1;");

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });

    expect(writeFile).toHaveBeenCalledWith("/tmp/tailor-query-123/query.sql", "", "utf-8");
    expect(openInEditor).toHaveBeenCalledWith("/tmp/tailor-query-123/query.sql", "vim");
    expect(rm).toHaveBeenCalledWith("/tmp/tailor-query-123", {
      recursive: true,
      force: true,
    });
  });

  test("aborts edited query when the editor output is empty", async () => {
    const { mkdtemp, readFile } = await import("node:fs/promises");

    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("   ");

    await expect(resolveQueryCommandInput({ edit: true, engine: "gql" })).resolves.toEqual({
      mode: "abort",
    });
  });

  test("uses fallback editor when no editor environment variable is configured", async () => {
    const { mkdtemp, readFile } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("editor");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("select 1;");

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).resolves.toEqual({
      mode: "query",
      query: "select 1;",
    });
    expect(openInEditor).toHaveBeenCalledWith("/tmp/tailor-query-123/query.sql", "editor");
  });

  test("uses graphql extension for GraphQL editor mode", async () => {
    const { mkdtemp, readFile, writeFile } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    vi.mocked(readFile).mockResolvedValueOnce("query { viewer { id } }");

    await expect(resolveQueryCommandInput({ edit: true, engine: "gql" })).resolves.toEqual({
      mode: "query",
      query: "query { viewer { id } }",
    });

    expect(writeFile).toHaveBeenCalledWith("/tmp/tailor-query-123/query.graphql", "", "utf-8");
    expect(openInEditor).toHaveBeenCalledWith("/tmp/tailor-query-123/query.graphql", "vim");
  });

  test("surfaces a helpful error when the editor command fails", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    const cause = new Error("spawn editor ENOENT");
    vi.mocked(openInEditor).mockRejectedValue(cause);

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).rejects.toMatchObject({
      code: "EDITOR_FAILED",
      message: 'Failed to open query editor "vim": spawn editor ENOENT',
      cause,
    });
  });

  test("rethrows a coded editor failure unchanged", async () => {
    const { mkdtemp } = await import("node:fs/promises");
    const { getEditorCommand, openInEditor } = await import("#/cli/ui/editor");

    vi.mocked(getEditorCommand).mockReturnValue("vim");
    vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");
    const failure = CLIError({
      code: "EDITOR_FAILED",
      message: 'Editor "vim" exited with code 1.',
      context: { editor: "vim", exitCode: 1 },
    });
    vi.mocked(openInEditor).mockRejectedValue(failure);

    await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).rejects.toBe(failure);
  });

  test("rejects edit mode in non-interactive terminals", async () => {
    const stdinDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: false,
    });

    try {
      await expect(resolveQueryCommandInput({ edit: true, engine: "sql" })).rejects.toMatchObject({
        code: "QUERY_INPUT_REQUIRED",
        message: "Non-interactive terminals are not supported.",
        suggestion: "Pass -q/--query or -f/--file to run a query.",
      });
    } finally {
      if (stdinDescriptor) {
        Object.defineProperty(process.stdin, "isTTY", stdinDescriptor);
      }
    }
  });
});

describe("queryCommand args", () => {
  test.each([
    [
      "query and file",
      { query: "select 1;", file: "query.sql" },
      "Pass either -q/--query or -f/--file, not both.",
    ],
    [
      "edit and query",
      { edit: true, query: "select 1;" },
      "Pass only one of --edit, -q/--query, or -f/--file.",
    ],
    [
      "edit and file",
      { edit: true, file: "query.sql" },
      "Pass only one of --edit, -q/--query, or -f/--file.",
    ],
  ])("rejects when %s are both passed", (_label, extraArgs, expectedMessage) => {
    const result = queryCommand.args.safeParse({
      engine: "sql",
      "machine-user": "bot",
      ...extraArgs,
    });

    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("expected args parsing to fail");
    }
    expect(result.error.issues[0]?.message).toBe(expectedMessage);
  });

  test("newline-on-enter is optional and passes boolean through", () => {
    const omitted = queryCommand.args.safeParse({
      engine: "sql",
      "machine-user": "bot",
    });
    expect(omitted.success).toBe(true);
    if (!omitted.success) throw new Error("expected args parsing to succeed");
    expect(omitted.data["newline-on-enter"]).toBeUndefined();

    const disabled = queryCommand.args.safeParse({
      engine: "sql",
      "machine-user": "bot",
      "newline-on-enter": false,
    });
    expect(disabled.success).toBe(true);
    if (!disabled.success) throw new Error("expected args parsing to succeed");
    expect(disabled.data["newline-on-enter"]).toBe(false);
  });
});
