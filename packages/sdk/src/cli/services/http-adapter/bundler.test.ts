import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { errorToJson } from "#/cli/errors/error-json";
import { collectWarnings } from "#/cli/errors/warnings";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { bundleHttpAdapters } from "./bundler";

const nodeRequire = createRequire(import.meta.url);
const graphqlWebModule = nodeRequire.resolve("@0no-co/graphql.web");

describe("bundleHttpAdapters", () => {
  function writeAdapterFiles(files: Record<string, string>): string {
    const tmpDir = tempDirForTest("http-adapter-bundle-");
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmpDir, name), content);
    }
    return path.join(tmpDir, "adapter.ts");
  }

  test("returns empty result when no adapters are provided", async () => {
    const result = await bundleHttpAdapters([], process.cwd());
    expect(result.bundledInputs.size).toBe(0);
    expect(result.bundledOutputs.size).toBe(0);
  });

  test("bundles input with a method dispatcher and output that assigns globalThis.transform", async () => {
    const sourceFile = writeAdapterFiles({
      "adapter.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";
import { parse } from ${JSON.stringify(graphqlWebModule)};

const getUserDocument = parse("query U($id: ID!) { user(id: $id) { id name } }");

export default createHttpAdapter({
  name: "get-user",
  pathPattern: "/users/*",
  input: {
    get: (req) => ({
      query: getUserDocument,
      variables: { id: req.path.split("/")[2] },
    }),
  },
  output: (resp) => ({
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(resp.data),
  }),
});
`,
    });

    const result = await bundleHttpAdapters(
      [{ name: "get-user", sourceFile, methods: ["get"], hasOutput: true }],
      process.cwd(),
    );

    const inputCode = result.bundledInputs.get("get-user");
    const outputCode = result.bundledOutputs.get("get-user");
    expect(inputCode).toBeDefined();
    expect(outputCode).toBeDefined();
    expect(inputCode).toContain("globalThis.transform");
    expect(outputCode).toContain("globalThis.transform");

    const runtime: {
      transform?: (req: { method: string; path: string }) => {
        query: string;
        variables: { id: string | undefined };
      };
    } = {};
    new Function("globalThis", inputCode!).call(runtime, runtime);
    const request = runtime.transform!({ method: "GET", path: "/users/user-1" });
    expect(request.query).toContain("query U");
    expect(request.query).toContain("user(id: $id)");
    expect(request.variables.id).toBe("user-1");

    const outputRuntime: {
      transform?: (resp: { data: unknown }) => unknown;
    } = {};
    new Function("globalThis", outputCode!).call(outputRuntime, outputRuntime);
    expect(outputRuntime.transform!({ data: { user: { id: "user-1" } } })).toEqual({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: '{"user":{"id":"user-1"}}',
    });
  });

  test("dispatches to the matching method handler at runtime", async () => {
    const sourceFile = writeAdapterFiles({
      "adapter.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";

export default createHttpAdapter({
  name: "multi",
  pathPattern: "/x",
  input: {
    get:    () => ({ query: "GET" }),
    post:   () => ({ query: "POST" }),
    delete: () => ({ query: "DELETE" }),
  },
});
`,
    });

    const result = await bundleHttpAdapters(
      [{ name: "multi", sourceFile, methods: ["get", "post", "delete"], hasOutput: false }],
      process.cwd(),
    );

    const inputCode = result.bundledInputs.get("multi");
    expect(inputCode).toBeDefined();

    // Execute the bundled IIFE in a tiny sandbox to verify dispatch.
    const runtime: { transform?: (req: { method: string }) => { query: string } } = {};
    new Function("globalThis", inputCode!).call(runtime, runtime);
    expect(runtime.transform).toBeDefined();
    expect(runtime.transform!({ method: "GET" }).query).toBe("GET");
    expect(runtime.transform!({ method: "POST" }).query).toBe("POST");
    expect(runtime.transform!({ method: "DELETE" }).query).toBe("DELETE");
    expect(() => runtime.transform!({ method: "PUT" })).toThrow(
      /unsupported method: PUT.*GET, POST, DELETE/,
    );
  });

  test("passes through nullish input handler results", async () => {
    using tmp = tempDir("http-adapter-bundle-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "adapter.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createHttpAdapter } from "@tailor-platform/sdk";

export default createHttpAdapter({
  name: "nullish",
  pathPattern: "/x",
  input: {
    get: () => null,
    post: () => undefined,
  },
});
`,
    );

    const result = await bundleHttpAdapters(
      [{ name: "nullish", sourceFile, methods: ["get", "post"], hasOutput: false }],
      process.cwd(),
    );

    const inputCode = result.bundledInputs.get("nullish");
    expect(inputCode).toBeDefined();

    const runtime: { transform?: (req: { method: string }) => unknown } = {};
    new Function("globalThis", inputCode!).call(runtime, runtime);
    expect(runtime.transform!({ method: "GET" })).toBeNull();
    expect(runtime.transform!({ method: "POST" })).toBeUndefined();
  });

  test("drops console calls below the configured log level", async () => {
    const sourceFile = writeAdapterFiles({
      "adapter.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";

export default createHttpAdapter({
  name: "logs",
  pathPattern: "/logs",
  input: {
    get: () => {
      console.debug("input debug");
      console.log("input log");
      console.info("input info");
      console.warn("input warn");
      console.error("input error");
      return { query: "{}" };
    },
  },
  output: () => {
    console.debug("output debug");
    console.log("output log");
    console.info("output info");
    console.warn("output warn");
    console.error("output error");
    return { statusCode: 200 };
  },
});
`,
    });

    const result = await bundleHttpAdapters(
      [{ name: "logs", sourceFile, methods: ["get"], hasOutput: true }],
      process.cwd(),
      undefined,
      "WARN",
    );

    const inputCode = result.bundledInputs.get("logs");
    const outputCode = result.bundledOutputs.get("logs");
    expect(inputCode).toBeDefined();
    expect(outputCode).toBeDefined();
    for (const code of [inputCode, outputCode]) {
      expect(code).not.toContain("console.debug");
      expect(code).not.toContain("console.log");
      expect(code).not.toContain("console.info");
      expect(code).toContain("console.warn");
      expect(code).toContain("console.error");
    }
  });

  test("strips annotation comments but keeps legal comments", async () => {
    const sourceFile = writeAdapterFiles({
      "adapter.ts": `
/*! LEGAL_MARKER */
import { createHttpAdapter } from "@tailor-platform/sdk";

/* @__NO_SIDE_EFFECTS__ */
const makeBox = (value: unknown) => ({ value });

export default createHttpAdapter({
  name: "comments",
  pathPattern: "/comments",
  input: {
    get: (req) => ({ query: "{}", variables: { a: makeBox(req.path), b: makeBox(req.path) } }),
  },
});
`,
    });

    const result = await bundleHttpAdapters(
      [{ name: "comments", sourceFile, methods: ["get"], hasOutput: false }],
      process.cwd(),
    );

    const inputCode = result.bundledInputs.get("comments");
    expect(inputCode).toContain("LEGAL_MARKER");
    expect(inputCode).not.toContain("@__PURE__");
    expect(inputCode).not.toContain("@__NO_SIDE_EFFECTS__");
  });

  test("rejects bundles that import Node built-in modules", async () => {
    const sourceFile = writeAdapterFiles({
      "adapter.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";
import * as fs from "node:fs";

export default createHttpAdapter({
  name: "bad",
  pathPattern: "/bad",
  input: {
    get: () => {
      fs.readFileSync("/etc/passwd");
      return { query: "{}" };
    },
  },
});
`,
    });

    const rejection = await bundleHttpAdapters(
      [{ name: "bad", sourceFile, methods: ["get"], hasOutput: false }],
      process.cwd(),
    ).catch((error: unknown) => error);

    expect(errorToJson(rejection)).toMatchObject({
      error: {
        code: "HTTP_ADAPTER_NODE_IMPORT_UNSUPPORTED",
        message: expect.stringMatching(
          /^HTTP adapter "bad": "node:fs" is not available in the Tailor Platform runtime/,
        ),
        context: { name: "bad", specifier: "node:fs" },
      },
    });
  });

  test("rejects a bundle over the size limit", async () => {
    const sourceFile = writeAdapterFiles({
      "adapter.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";

const filler = ${JSON.stringify("x".repeat(300 * 1024))};

export default createHttpAdapter({
  name: "large",
  pathPattern: "/large",
  input: { get: () => ({ query: filler }) },
});
`,
    });

    await expect(
      bundleHttpAdapters(
        [{ name: "large", sourceFile, methods: ["get"], hasOutput: false }],
        process.cwd(),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_ADAPTER_BUNDLE_TOO_LARGE",
      message: expect.stringMatching(
        /^HTTP adapter "large" input script is \d+ bytes, exceeding the 262144 byte limit$/,
      ),
      context: { name: "large", kind: "input", byteLength: expect.any(Number), limitBytes: 262144 },
    });
  });

  test("warns once about each script larger than recommended but not about a smaller one", async () => {
    const bigAdapter = `
import { createHttpAdapter } from "@tailor-platform/sdk";

const filler = ${JSON.stringify("x".repeat(100 * 1024))};

export default createHttpAdapter({
  name: "big",
  pathPattern: "/big",
  input: { get: () => ({ query: filler }) },
  output: () => ({ statusCode: 200, body: filler }),
});
`;
    const sourceFile = writeAdapterFiles({
      "adapter.ts": bigAdapter,
      "other-app.ts": bigAdapter,
      "small.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";

export default createHttpAdapter({
  name: "small",
  pathPattern: "/small",
  input: { get: () => ({ query: "{ ping }" }) },
});
`,
    });
    const smallSourceFile = path.join(path.dirname(sourceFile), "small.ts");
    const otherAppSourceFile = path.join(path.dirname(sourceFile), "other-app.ts");

    using _logger = silenceLogger("warn");
    const bundle = () =>
      bundleHttpAdapters(
        [
          { name: "big", sourceFile, methods: ["get"], hasOutput: true },
          { name: "big-copy", sourceFile, methods: ["get"], hasOutput: false },
          { name: "small", sourceFile: smallSourceFile, methods: ["get"], hasOutput: false },
        ],
        process.cwd(),
      );
    const { value, warnings } = await collectWarnings(async () => {
      await bundle();
      const result = await bundle();
      const otherApp = await bundleHttpAdapters(
        [{ name: "big", sourceFile: otherAppSourceFile, methods: ["get"], hasOutput: false }],
        process.cwd(),
      );
      return { result, otherApp };
    });

    const largeScript = (
      result: Awaited<ReturnType<typeof bundleHttpAdapters>>,
      name: string,
      kind: "input" | "output",
      file: string,
    ) => {
      const scripts = kind === "input" ? result.bundledInputs : result.bundledOutputs;
      const byteLength = Buffer.byteLength(scripts.get(name) ?? "", "utf8");
      return {
        type: "httpAdapterBundleLarge",
        message: `HTTP adapter "${name}" ${kind} script is ${byteLength} bytes, larger than the recommended 65536 byte limit`,
        context: { name, kind, file, byteLength, recommendedBytes: 65536 },
      };
    };
    expect(warnings).toHaveLength(4);
    expect(warnings).toEqual(
      expect.arrayContaining([
        largeScript(value.result, "big", "input", sourceFile),
        largeScript(value.result, "big", "output", sourceFile),
        largeScript(value.result, "big-copy", "input", sourceFile),
        largeScript(value.otherApp, "big", "input", otherAppSourceFile),
      ]),
    );
  });

  test("rejects bundles where an imported helper introduces async/await", async () => {
    // The handler itself is synchronous, but it calls a helper from a sibling
    // module which is async. Detector-side checks only see the top-level
    // handler — without the post-bundle scan, this would slip through.
    const sourceFile = writeAdapterFiles({
      "helper.ts": `export async function buildQuery() { return "{ me { id } }"; }\n`,
      "adapter.ts": `
import { createHttpAdapter } from "@tailor-platform/sdk";
import { buildQuery } from "./helper";

export default createHttpAdapter({
  name: "async-helper",
  pathPattern: "/x",
  input: {
    get: (req) => ({ query: buildQuery(), variables: { req } }),
  },
});
`,
    });

    await expect(
      bundleHttpAdapters(
        [{ name: "async-helper", sourceFile, methods: ["get"], hasOutput: false }],
        process.cwd(),
      ),
    ).rejects.toMatchObject({
      code: "HTTP_ADAPTER_ASYNC_UNSUPPORTED",
      message:
        'HTTP adapter "async-helper" input bundle contains async/await, which is unavailable in the gateway runtime.',
      suggestion: expect.stringContaining("Check imported helper modules"),
      context: { name: "async-helper", kind: "input" },
    });
  });
});
