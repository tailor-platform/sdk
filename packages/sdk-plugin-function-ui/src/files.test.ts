import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { createSyncedFiles, type FileChange } from "./files";

let base: string;
let dir: string;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-files-")));
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(base, "case-"));
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

const collapseSpaces = async (code: string) =>
  code.includes("broken") ? undefined : code.replace(/\s+/g, " ").trim();

function setup(
  options: {
    starter?: string;
    starterArg?: string;
    existingCode?: string;
    pollMs?: number;
    onError?: (error: unknown) => void;
  } = {},
) {
  const file = path.join(dir, "studio", "function.ts");
  const argFile = path.join(dir, "studio", "function.arg.json5");
  const runArgFile = path.join(dir, "run", "arg.json");
  if (options.existingCode !== undefined) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, options.existingCode);
  }
  const files = createSyncedFiles({
    file,
    argFile,
    runArgFile,
    starter: options.starter,
    starterArg: options.starterArg,
    formatCode: collapseSpaces,
    pollMs: options.pollMs ?? 0,
    onError: options.onError,
  });
  const changes: FileChange[] = [];
  files.subscribe((change) => changes.push(change));
  return { files, file, argFile, runArgFile, changes };
}

describe("init", () => {
  test("creates the function file from the starter and an empty argument file when they are missing", async () => {
    const { files, file, argFile, runArgFile } = setup({ starter: "export default 1;\n" });

    await files.init();

    expect([
      fs.readFileSync(file, "utf8"),
      fs.readFileSync(argFile, "utf8"),
      fs.readFileSync(runArgFile, "utf8"),
    ]).toEqual(["export default 1;\n", "", "{}"]);
  });

  test("creates the argument file from the starter argument, and hands the run its plain JSON", async () => {
    const { files, argFile, runArgFile } = setup({ starter: "x", starterArg: "{a: 1, b: 2}\n" });

    await files.init();

    expect([fs.readFileSync(argFile, "utf8"), fs.readFileSync(runArgFile, "utf8")]).toEqual([
      "{a: 1, b: 2}\n",
      '{"a":1,"b":2}',
    ]);
  });

  test("leaves an existing function file as it is", async () => {
    const { files, file } = setup({ starter: "starter", existingCode: "mine" });

    await files.init();

    expect([fs.readFileSync(file, "utf8"), files.read().code]).toEqual(["mine", "mine"]);
  });

  test("refuses to start when the function file is missing and there is no starter", async () => {
    const { files } = setup();

    await expect(files.init()).rejects.toThrow(/does not exist/);
  });
});

describe("write", () => {
  test("writes code that formats differently and leaves the file alone when it formats the same", async () => {
    const { files, file } = setup({ existingCode: "const a = 1;" });
    await files.init();

    await files.write({ code: "const   a =\n 1;" });
    const afterLayoutChange = fs.readFileSync(file, "utf8");
    await files.write({ code: "const a = 2;" });

    expect([afterLayoutChange, fs.readFileSync(file, "utf8")]).toEqual([
      "const a = 1;",
      "const a = 2;",
    ]);
  });

  test("writes code that cannot be formatted", async () => {
    const { files, file } = setup({ existingCode: "const a = 1;" });
    await files.init();

    await files.write({ code: "broken(" });

    expect(fs.readFileSync(file, "utf8")).toBe("broken(");
  });

  test("keeps the argument as typed and hands the run plain JSON", async () => {
    const { files, argFile, runArgFile } = setup({ starter: "x" });
    await files.init();

    await files.write({ arg: "{a: 1, // one\n b: 'two'}" });

    expect([fs.readFileSync(argFile, "utf8"), fs.readFileSync(runArgFile, "utf8")]).toEqual([
      "{a: 1, // one\n b: 'two'}",
      '{"a":1,"b":"two"}',
    ]);
  });

  test("does not rewrite the run's argument when the new text reads the same", async () => {
    const { files, argFile, runArgFile } = setup({ starter: "x" });
    await files.init();
    await files.write({ arg: "{a: 1}" });
    fs.writeFileSync(runArgFile, "sentinel");

    await files.write({ arg: '{"a": 1, /* same */}' });

    expect([fs.readFileSync(argFile, "utf8"), fs.readFileSync(runArgFile, "utf8")]).toEqual([
      '{"a": 1, /* same */}',
      "sentinel",
    ]);
  });

  test("writes {} for an empty argument", async () => {
    const { files, runArgFile } = setup({ starter: "x" });
    await files.init();
    await files.write({ arg: "{a: 1}" });

    await files.write({ arg: "" });

    expect(fs.readFileSync(runArgFile, "utf8")).toBe("{}");
  });

  test("rejects an argument that does not parse and touches nothing", async () => {
    const { files, argFile, runArgFile } = setup({ starter: "x" });
    await files.init();
    await files.write({ arg: "{a: 1}" });

    const result = await files.write({ arg: "{oops" });

    expect([
      result.argError === undefined,
      fs.readFileSync(argFile, "utf8"),
      fs.readFileSync(runArgFile, "utf8"),
    ]).toEqual([false, "{a: 1}", '{"a":1}']);
  });
});

describe("write announcements", () => {
  test("tells the other pages what a page wrote, with the origin that sent it", async () => {
    const { files, changes } = setup({ existingCode: "const a = 1;" });
    await files.init();

    await files.write({ code: "const a = 2;", arg: "{a: 1}", origin: "page-1" });

    expect(changes).toEqual([
      { code: "const a = 2;", origin: "page-1" },
      { arg: "{a: 1}", origin: "page-1" },
    ]);
  });

  test("announces nothing for text that formats the same as what is there", async () => {
    const { files, changes } = setup({ existingCode: "const a = 1;" });
    await files.init();

    await files.write({ code: "const   a =\n 1;", origin: "page-1" });

    expect(changes).toEqual([]);
  });
});

describe("refresh", () => {
  test("announces a change made to the function file from outside", async () => {
    const { files, file, changes } = setup({ starter: "x" });
    await files.init();

    fs.writeFileSync(file, "edited by someone else");
    await files.refresh();

    expect([changes, files.read().code]).toEqual([
      [{ code: "edited by someone else" }],
      "edited by someone else",
    ]);
  });

  test("sees a file that is replaced by renaming another over it", async () => {
    const { files, file, changes } = setup({ starter: "x" });
    await files.init();

    fs.writeFileSync(`${file}.tmp`, "saved atomically");
    fs.renameSync(`${file}.tmp`, file);
    await files.refresh();

    expect(changes).toEqual([{ code: "saved atomically" }]);
  });

  test("does not announce a page's own write a second time when it looks for changes", async () => {
    const { files, changes } = setup({ starter: "x" });
    await files.init();

    await files.write({ code: "typed in the page", arg: "{a: 1}" });
    changes.length = 0;
    await files.refresh();

    expect(changes).toEqual([]);
  });

  test("announces an argument changed from outside and hands the run plain JSON", async () => {
    const { files, argFile, runArgFile, changes } = setup({ starter: "x" });
    await files.init();

    fs.writeFileSync(argFile, "{b: 2,}");
    await files.refresh();

    expect([changes, fs.readFileSync(runArgFile, "utf8")]).toEqual([
      [{ arg: "{b: 2,}" }],
      '{"b":2}',
    ]);
  });

  test("keeps the run's last valid argument when the argument is edited into invalid text, and says so", async () => {
    const { files, argFile, runArgFile } = setup({ starter: "x" });
    await files.init();
    fs.writeFileSync(argFile, "{b: 2}");
    await files.refresh();

    fs.writeFileSync(argFile, "{b: ");
    await files.refresh();
    const whileInvalid = [
      fs.readFileSync(runArgFile, "utf8"),
      files.status().argError === undefined,
    ];
    fs.writeFileSync(argFile, "{b: 3}");
    await files.refresh();

    expect([whileInvalid, files.status().argError]).toEqual([['{"b":2}', false], undefined]);
  });

  test("does not announce a change when nothing changed", async () => {
    const { files, changes } = setup({ starter: "x" });
    await files.init();

    await files.refresh();

    expect(changes).toEqual([]);
  });
});

describe("status", () => {
  test("moves changedAt forward when the function or the argument changes", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      const { files, file } = setup({ starter: "x" });
      await files.init();
      const first = files.status().changedAt;

      vi.setSystemTime(2000);
      fs.writeFileSync(file, "changed");
      await files.refresh();

      expect([first, files.status().changedAt]).toEqual([1000, 2000]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe.skipIf(process.getuid?.() === 0)("a file that cannot be read", () => {
  test("is not replaced by the starter when the function file is unreadable", async () => {
    const { files, file } = setup({ starter: "export default 1;\n", existingCode: "mine();\n" });
    fs.chmodSync(file, 0o000);

    await expect(files.init()).rejects.toMatchObject({ code: "EACCES" });

    fs.chmodSync(file, 0o644);
    expect(fs.readFileSync(file, "utf8")).toBe("mine();\n");
  });

  test("is not replaced by the starter argument when the argument file is unreadable", async () => {
    const { files, argFile } = setup({ starter: "x", starterArg: "{}\n" });
    await files.init();
    fs.writeFileSync(argFile, "{keep: 1}\n");
    const again = setup({ starter: "x", starterArg: "{}\n" });
    fs.chmodSync(again.argFile, 0o000);

    await expect(again.files.init()).rejects.toMatchObject({ code: "EACCES" });

    fs.chmodSync(again.argFile, 0o644);
    expect(fs.readFileSync(again.argFile, "utf8")).toBe("{keep: 1}\n");
  });

  test("is retried by the next refresh when the run argument could not be written the first time", async () => {
    const { files, argFile, runArgFile, changes } = setup({ starter: "x", starterArg: "{}\n" });
    await files.init();
    fs.writeFileSync(argFile, "{a: 2}\n");
    fs.chmodSync(path.dirname(runArgFile), 0o555);

    await expect(files.refresh()).rejects.toMatchObject({ code: "EACCES" });
    fs.chmodSync(path.dirname(runArgFile), 0o755);
    await files.refresh();

    expect(JSON.parse(fs.readFileSync(runArgFile, "utf8"))).toEqual({ a: 2 });
    expect(changes).toContainEqual({ arg: "{a: 2}\n" });
  });

  test("is retried by the next refresh when the page's argument could not be copied for the run", async () => {
    const { files, argFile, runArgFile, changes } = setup({ starter: "x", starterArg: "{}\n" });
    await files.init();
    fs.chmodSync(path.dirname(runArgFile), 0o555);

    await expect(files.write({ arg: "{a: 3}\n", origin: "page" })).rejects.toMatchObject({
      code: "EACCES",
    });
    fs.chmodSync(path.dirname(runArgFile), 0o755);
    await files.refresh();

    expect(fs.readFileSync(argFile, "utf8")).toBe("{a: 3}\n");
    expect(JSON.parse(fs.readFileSync(runArgFile, "utf8"))).toEqual({ a: 3 });
    expect(changes.at(-1)).toEqual({ arg: "{a: 3}\n" });
  });

  test("is reported by the polling, which keeps going and picks up the next edit", async () => {
    const errors: unknown[] = [];
    const { files, file, changes } = setup({
      starter: "export default 1;\n",
      pollMs: 20,
      onError: (error) => errors.push(error),
    });
    await files.init();
    files.start();

    fs.chmodSync(file, 0o000);
    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    fs.chmodSync(file, 0o644);
    fs.writeFileSync(file, "export default 2;\n");
    await vi.waitFor(() => expect(changes).toContainEqual({ code: "export default 2;\n" }));
    files.close();

    expect(errors[0]).toMatchObject({ code: "EACCES" });
  });
});
