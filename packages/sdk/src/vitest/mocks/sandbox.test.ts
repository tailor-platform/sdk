/**
 * Tests for the in-memory `mockSandbox` (`tailor.sandbox`).
 */
import { aroundEach, describe, expect, test } from "vitest";
import { injectMocks, mockSandbox } from "#/vitest/mock";

const sandboxApi = () => globalThis.tailor.sandbox;

describe("mockSandbox", () => {
  aroundEach(async (runTest) => {
    using _mocks = injectMocks(globalThis);
    await runTest();
  });

  test("restores the previous tailor.sandbox on dispose", () => {
    const before = globalThis.tailor.sandbox;
    {
      using _sb = mockSandbox();
      expect(globalThis.tailor.sandbox).not.toBe(before);
    }
    expect(globalThis.tailor.sandbox).toBe(before);
  });

  describe("lifecycle", () => {
    test("create returns an ephemeral RUNNING sandbox with ISO timestamps", async () => {
      using _sb = mockSandbox();

      const box = await sandboxApi().create({ template: "universal" });

      expect(box).toMatchObject({ template: "universal", status: "RUNNING" });
      expect(box.name).toBe("");
      expect(box.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:]+\.\d{3}Z$/);
    });

    test("create with a name is kept and findable by name and id", async () => {
      using sb = mockSandbox();

      const box = await sandboxApi().create({ template: "universal", name: "dev" });

      expect(box.name).toBe("dev");
      await expect(sandboxApi().getByName("dev")).resolves.toBe(box);
      await expect(sandboxApi().get(box.id)).resolves.toBe(box);
      expect(sb.sandboxes).toEqual([box]);
    });

    test("create raises ALREADY_EXISTS for a live name", async () => {
      using _sb = mockSandbox();
      await sandboxApi().create({ template: "universal", name: "dev" });

      await expect(
        sandboxApi().create({ template: "universal", name: "dev" }),
      ).rejects.toMatchObject({
        name: "SandboxError",
        code: "ALREADY_EXISTS",
      });
    });

    test("create rejects a missing template with INVALID_ARGUMENT", async () => {
      using _sb = mockSandbox();

      await expect(
        sandboxApi().create({} as unknown as { template: string }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    test("get and getByName raise NOT_FOUND for unknown sandboxes", async () => {
      using _sb = mockSandbox();

      await expect(sandboxApi().get("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(sandboxApi().getByName("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    test("getOrCreate creates once and then returns the same sandbox", async () => {
      using _sb = mockSandbox();

      const first = await sandboxApi().getOrCreate({ name: "dev", template: "universal" });
      const second = await sandboxApi().getOrCreate({ name: "dev", template: "universal" });

      expect(second).toBe(first);
    });

    test("getOrCreate without a name raises INVALID_ARGUMENT", async () => {
      using _sb = mockSandbox();

      await expect(
        sandboxApi().getOrCreate({ template: "universal" } as unknown as {
          name: string;
          template: string;
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    test("destroying a destroyed sandbox is a no-op success", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      await box.destroy();

      await expect(box.destroy()).resolves.toBeUndefined();
      expect(box.status).toBe("DESTROYED");
    });

    test("destroy cancels running executions and ignores the handler's later result", async () => {
      using sb = mockSandbox();
      let finish!: () => void;
      sb.onExec(async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        return { stdout: "late" };
      });
      const box = await sandboxApi().create({ template: "universal" });
      const exec = await box.start(["sleep", "60"]);
      const pending = box.exec(["sleep", "60"]);

      await box.destroy();

      expect((await exec.wait()).status).toBe("CANCELED");
      expect((await pending).status).toBe("CANCELED");
      finish();
      await Promise.resolve();
      expect((await exec.refresh()).status).toBe("CANCELED");
    });

    test("destroy marks DESTROYED, frees the name and blocks further commands", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal", name: "dev" });

      await box.destroy();

      expect(box.status).toBe("DESTROYED");
      await expect(sandboxApi().getByName("dev")).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(box.exec(["true"])).rejects.toMatchObject({ code: "FAILED_PRECONDITION" });
      const reused = await sandboxApi().create({ template: "universal", name: "dev" });
      expect(reused.id).not.toBe(box.id);
    });
  });

  describe("exec", () => {
    test("defaults to exit code 0 with empty output", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      const result = await box.exec(["true"]);

      expect(result).toMatchObject({
        status: "SUCCESS",
        exitCode: 0,
        stdout: "",
        stderr: "",
        outputTruncated: false,
        sandboxId: box.id,
      });
    });

    test("runs the onExec handler and maps a non-zero exit to FAILED without throwing", async () => {
      using sb = mockSandbox();
      sb.onExec((argv, opts) => ({
        stdout: `${argv.join(" ")}@${opts?.cwd}`,
        stderr: "oops",
        exitCode: 2,
      }));
      const box = await sandboxApi().create({ template: "universal" });

      const result = await box.exec(["ls", "-l"], { cwd: "/workspace/app" });

      expect(result).toMatchObject({
        status: "FAILED",
        exitCode: 2,
        stdout: "ls -l@/workspace/app",
        stderr: "oops",
      });
      expect(new TextDecoder().decode(result.stdoutBytes)).toBe("ls -l@/workspace/app");
      expect(result.finishedAt).toBeDefined();
    });

    test("supports an async handler and byte output", async () => {
      using sb = mockSandbox();
      sb.onExec(async () => ({ stdout: new Uint8Array([104, 105]) }));
      const box = await sandboxApi().create({ template: "universal" });

      const result = await box.exec(["x"]);

      expect(result.stdout).toBe("hi");
    });

    test("keeps the output of each command when the handler reuses one Buffer", async () => {
      using sb = mockSandbox();
      const shared = Buffer.alloc(1);
      sb.onExec(([text = ""]) => {
        shared.write(text);
        return { stdout: shared, stderr: shared };
      });
      const box = await sandboxApi().create({ template: "universal" });

      const first = await box.exec(["a"]);
      await box.exec(["b"]);

      expect(first.stdoutBytes).toEqual(new TextEncoder().encode("a"));
      expect(first.stderrBytes).toEqual(new TextEncoder().encode("a"));
    });

    test("changing the bytes of a result leaves the output of the execution as it was", async () => {
      using sb = mockSandbox();
      sb.onExec(() => ({ stdout: "out", stderr: "err" }));
      const box = await sandboxApi().create({ template: "universal" });

      const first = await box.exec(["x"], { idempotencyKey: "k" });
      first.stdoutBytes.fill(0);
      first.stderrBytes.fill(0);

      const second = await box.exec(["x"], { idempotencyKey: "k" });
      expect(second).toMatchObject({ stdout: "out", stderr: "err" });
    });

    test("rejects an empty argv with INVALID_ARGUMENT", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      await expect(box.exec([])).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    test("records every run in order", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      await box.exec(["a"]);
      await box.start(["b"], { env: { K: "V" } });

      expect(sb.executions.map((e) => e.argv)).toEqual([["a"], ["b"]]);
      expect(sb.executions[1]).toMatchObject({ sandboxId: box.id, opts: { env: { K: "V" } } });
    });

    test("an idempotencyKey returns the same execution without running again", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      const first = await box.start(["a"], { idempotencyKey: "k" });
      const second = await box.start(["a"], { idempotencyKey: "k" });

      expect(second.id).toBe(first.id);
      expect(sb.executions).toHaveLength(1);
    });

    test("a concurrent exec with the same idempotencyKey waits for the first to finish", async () => {
      using sb = mockSandbox();
      let finish!: () => void;
      sb.onExec(async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        return { stdout: "done", exitCode: 0 };
      });
      const box = await sandboxApi().create({ template: "universal" });

      const first = box.exec(["a"], { idempotencyKey: "k" });
      const second = box.exec(["a"], { idempotencyKey: "k" });
      await Promise.resolve();
      finish();

      const [a, b] = await Promise.all([first, second]);
      expect(b).toMatchObject({ id: a.id, status: "SUCCESS", exitCode: 0, stdout: "done" });
      expect(sb.executions).toHaveLength(1);
    });

    test("a concurrent exec with the same idempotencyKey rejects when the first one does", async () => {
      using sb = mockSandbox();
      sb.onExec(async () => {
        throw new Error("boom");
      });
      const box = await sandboxApi().create({ template: "universal" });

      const first = box.exec(["a"], { idempotencyKey: "k" });
      const second = box.exec(["a"], { idempotencyKey: "k" });

      await expect(first).rejects.toThrow("boom");
      await expect(second).rejects.toThrow("boom");
    });
  });

  describe("executions", () => {
    test("output streams chunks and an exit chunk once the execution finishes", async () => {
      using sb = mockSandbox();
      sb.onExec(() => ({ stdout: "out", stderr: "err", exitCode: 0 }));
      const box = await sandboxApi().create({ template: "universal" });

      const exec = await box.start(["x"]);
      const chunks = [];
      for await (const chunk of exec.output()) chunks.push(chunk);

      expect(chunks.map((c) => c.type)).toEqual(["stdout", "stderr", "exit"]);
      expect(chunks[0]).toMatchObject({ type: "stdout", offset: 0 });
      expect(new TextDecoder().decode((chunks[0] as { data: Uint8Array }).data)).toBe("out");
      expect(chunks[2]).toMatchObject({ type: "exit", execution: { status: "SUCCESS" } });
    });

    test("output resumes from the given offsets", async () => {
      using sb = mockSandbox();
      sb.onExec(() => ({ stdout: "abcdef" }));
      const box = await sandboxApi().create({ template: "universal" });
      const exec = await box.start(["x"]);

      const chunks = [];
      for await (const chunk of exec.output({ stdoutOffset: 4 })) chunks.push(chunk);

      expect(chunks[0]).toMatchObject({ type: "stdout", offset: 4 });
      expect(new TextDecoder().decode((chunks[0] as { data: Uint8Array }).data)).toBe("ef");
    });

    test("execution(id), wait and refresh find the same execution; unknown id is NOT_FOUND", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      const exec = await box.start(["x"]);

      expect((await box.execution(exec.id)).id).toBe(exec.id);
      expect((await exec.wait()).status).toBe("SUCCESS");
      expect((await exec.refresh()).id).toBe(exec.id);
      await expect(box.execution("nope")).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    test("executions filters by status and pages with a token", async () => {
      using sb = mockSandbox();
      sb.onExec((argv) => ({ exitCode: argv[0] === "bad" ? 1 : 0 }));
      const box = await sandboxApi().create({ template: "universal" });
      await box.exec(["ok1"]);
      await box.exec(["bad"]);
      await box.exec(["ok2"]);

      const failed = await box.executions({ status: "FAILED" });
      expect(failed.executions).toHaveLength(1);
      expect(failed.nextPageToken).toBe("");

      const page1 = await box.executions({ pageSize: 2 });
      expect(page1.executions).toHaveLength(2);
      expect(page1.nextPageToken).not.toBe("");
      const page2 = await box.executions({ pageSize: 2, pageToken: page1.nextPageToken });
      expect(page2.executions).toHaveLength(1);
      expect(page2.nextPageToken).toBe("");
    });

    test("cancel on a finished execution leaves its status unchanged", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      const exec = await box.start(["x"]);
      await exec.wait();

      expect((await exec.cancel()).status).toBe("SUCCESS");
    });

    test("start returns while the handler runs; wait resolves once it finishes", async () => {
      using sb = mockSandbox();
      let finish!: () => void;
      sb.onExec(async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        return { stdout: "done" };
      });
      const box = await sandboxApi().create({ template: "universal" });

      const exec = await box.start(["sleep", "60"]);
      expect(exec).toMatchObject({ status: "RUNNING", exitCode: null, finishedAt: null });
      expect((await exec.refresh()).status).toBe("RUNNING");

      finish();
      expect(await exec.wait()).toMatchObject({ status: "SUCCESS", exitCode: 0 });
    });

    test("cancel stops a running execution; the handler's later result is ignored", async () => {
      using sb = mockSandbox();
      let finish!: () => void;
      sb.onExec(async () => {
        await new Promise<void>((resolve) => (finish = resolve));
        return { stdout: "late" };
      });
      const box = await sandboxApi().create({ template: "universal" });
      const exec = await box.start(["sleep", "60"]);

      expect((await exec.cancel()).status).toBe("CANCELED");
      expect((await exec.wait()).status).toBe("CANCELED");
      const chunks = [];
      for await (const chunk of exec.output()) chunks.push(chunk);
      expect(chunks).toEqual([
        { type: "exit", execution: expect.objectContaining({ status: "CANCELED" }) },
      ]);

      finish();
      await Promise.resolve();
      expect((await exec.refresh()).status).toBe("CANCELED");
    });

    test("a handler error rejects wait and output but not start", async () => {
      using sb = mockSandbox();
      sb.onExec(() => {
        throw new Error("boom");
      });
      const box = await sandboxApi().create({ template: "universal" });

      const exec = await box.start(["x"]);

      await expect(exec.wait()).rejects.toThrow("boom");
      await expect(exec.output().getReader().read()).rejects.toThrow("boom");
    });
  });

  describe("files", () => {
    test("writeFile then readFile round-trips bytes and decoded text", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      await expect(box.writeFile("/workspace/a.txt", "héllo")).resolves.toEqual({
        bytesWritten: 6,
      });

      expect(await box.readFile("/workspace/a.txt", { encoding: "utf-8" })).toBe("héllo");
      expect(await box.readFile("/workspace/a.txt")).toEqual(new TextEncoder().encode("héllo"));
      expect([...sb.files(box.id).keys()]).toEqual(["/workspace/a.txt"]);
    });

    test("writeFile accepts Uint8Array, ArrayBuffer and ReadableStream", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2]));
          c.enqueue(new Uint8Array([3]));
          c.close();
        },
      });

      await box.writeFile("/workspace/u8", new Uint8Array([9]));
      await box.writeFile("/workspace/ab", new Uint8Array([7, 8]).buffer);
      const streamed = await box.writeFile("/workspace/s", stream);

      expect(streamed).toEqual({ bytesWritten: 3 });
      expect(await box.readFile("/workspace/u8")).toEqual(new Uint8Array([9]));
      expect(await box.readFile("/workspace/ab")).toEqual(new Uint8Array([7, 8]));
      expect(await box.readFile("/workspace/s")).toEqual(new Uint8Array([1, 2, 3]));
    });

    test.each([
      ["Uint8Array", (chunk: Uint8Array) => chunk],
      ["ArrayBuffer", (chunk: Uint8Array) => chunk.buffer as unknown as Uint8Array],
    ])("writeFile keeps each %s of a stream that reuses its buffer", async (_, toSent) => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      const chunk = new Uint8Array(1);
      let sent = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (sent === 3) return controller.close();
            chunk[0] = ++sent;
            controller.enqueue(toSent(chunk));
          },
        },
        { highWaterMark: 0 },
      );

      await box.writeFile("/workspace/s", stream);

      expect(await box.readFile("/workspace/s")).toEqual(new Uint8Array([1, 2, 3]));
    });

    test("writeFile keeps the bytes of a Buffer that changes afterwards", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      const data = Buffer.from([1, 2, 3]);

      await box.writeFile("/workspace/b", data);
      data.fill(9);

      expect(await box.readFile("/workspace/b")).toEqual(new Uint8Array([1, 2, 3]));
    });

    test("readFile and readFileStream return copies of a Buffer put into files()", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      const data = Buffer.from([1, 2, 3]);
      sb.files(box.id).set("/workspace/b", data);

      const read = await box.readFile("/workspace/b");
      const { value: streamed } = await box.readFileStream("/workspace/b").getReader().read();
      data.fill(9);

      expect(read).toEqual(new Uint8Array([1, 2, 3]));
      expect(streamed).toEqual(new Uint8Array([1, 2, 3]));
    });

    test("readFileStream streams the file bytes", async () => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      await box.writeFile("/workspace/a", "abc");

      const reader = box.readFileStream("/workspace/a").getReader();
      const { value } = await reader.read();

      expect(new TextDecoder().decode(value)).toBe("abc");
    });

    test("listFiles and deleteFile are UNIMPLEMENTED, like the platform, and change nothing", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      await box.writeFile("/workspace/a", "x");

      await expect(box.listFiles("/workspace")).rejects.toMatchObject({ code: "UNIMPLEMENTED" });
      await expect(box.deleteFile("/workspace/a")).rejects.toMatchObject({ code: "UNIMPLEMENTED" });
      expect([...sb.files(box.id).keys()]).toEqual(["/workspace/a"]);
    });

    test.each([
      ["/etc/passwd"],
      ["relative.txt"],
      ["/workspace/../etc/passwd"],
      ["/workspacex/a"],
      ["/"],
    ])("rejects %s with INVALID_ARGUMENT", async (path) => {
      using _sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      await expect(box.writeFile(path, "x")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(box.readFile(path)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(box.listFiles(path)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(box.deleteFile(path)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(() => box.readFileStream(path)).toThrow(
        expect.objectContaining({ code: "INVALID_ARGUMENT" }),
      );
    });

    test("normalizes dot segments that stay inside /workspace", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });

      await box.writeFile("/workspace/a/../b.txt", "x");

      expect([...sb.files(box.id).keys()]).toEqual(["/workspace/b.txt"]);
    });
  });

  describe("reset and clear", () => {
    test("clear drops recordings but keeps sandboxes; reset drops everything", async () => {
      using sb = mockSandbox();
      const box = await sandboxApi().create({ template: "universal" });
      await box.exec(["a"]);

      sb.clear();
      expect(sb.executions).toEqual([]);
      expect(sb.sandboxes).toHaveLength(1);
      expect(sb.create).not.toHaveBeenCalled();

      sb.reset();
      expect(sb.sandboxes).toEqual([]);
    });

    test("reset drops configured implementations and queued responses", async () => {
      using sb = mockSandbox();
      sb.create.mockRejectedValueOnce(new Error("queued"));
      sb.get.mockImplementation(async () => {
        throw new Error("custom");
      });

      sb.reset();

      const box = await sandboxApi().create({ template: "universal" });
      expect(await sandboxApi().get(box.id)).toBe(box);
    });

    test("nested scopes are isolated and the outer scope is restored", async () => {
      using outer = mockSandbox();
      await sandboxApi().create({ template: "universal" });
      {
        using inner = mockSandbox();
        await sandboxApi().create({ template: "universal" });
        expect(inner.sandboxes).toHaveLength(1);
      }
      await sandboxApi().create({ template: "universal" });
      expect(outer.sandboxes).toHaveLength(2);
    });
  });
});
