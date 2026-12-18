import * as vm from "node:vm";
import { relationKindByType } from "@tailor-platform/sdk/cli";
import { followHostThemeScript } from "@tailor-platform/shared/studio-theme";
import {
  viewerScriptFallback,
  viewerScriptMarker,
  viewerScriptTag,
} from "@tailor-platform/shared/viewer-scripts";
import { describe, expect, test } from "vitest";
import { buildViewerHtml } from "./viewer";
import type { TailorDbErdSchema } from "./types";

function buildSchema(overrides: Partial<TailorDbErdSchema> = {}): TailorDbErdSchema {
  return {
    version: 1,
    namespace: "tailordb",
    generatedAt: "2026-01-01T00:00:00.000Z",
    revision: "test-revision",
    source: "local",
    cleanRoom: { implementation: "tailor", notes: [] },
    tables: [
      {
        name: "User",
        pluralForm: "users",
        columns: [],
        indexes: [],
        forwardRelationships: [],
        backwardRelationships: [],
      },
    ],
    relations: [],
    ...overrides,
  };
}

function jsonBlockText(html: string, id: string): string | undefined {
  return html.match(
    new RegExp(`<script type="application/json" id="${id}">([\\s\\S]*?)</script>`),
  )?.[1];
}

// Extract and parse an embedded JSON block the same way the viewer (and any
// external tooling such as the ERD diff) would.
function extractJsonBlock(html: string, id: string): unknown {
  const text = jsonBlockText(html, id);
  if (text === undefined) throw new Error(`JSON block not found: ${id}`);
  return JSON.parse(text);
}

interface ServedPage {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

function servedPage(html: string, status = 200) {
  const requests: string[] = [];
  return {
    requests,
    fetch: async (url: string): Promise<ServedPage> => {
      requests.push(url);
      return { ok: status < 400, status, text: async () => html };
    },
  };
}

function inStudio(html: string, links: Record<string, string>): string {
  return html.replace(
    "</body>",
    `<script type="application/json" id="erd-studio-links">${JSON.stringify(links)}</script></body>`,
  );
}

function loadViewer(
  html: string,
  fetch: (url: string) => Promise<ServedPage> = () => Promise.reject(new Error("offline")),
): vm.Context {
  const script = html.match(
    /<script type="module" data-tailor-viewer>\n([\s\S]*)\n<\/script>/,
  )?.[1];
  if (script === undefined) throw new Error("viewer module not found");
  const stub: object = new Proxy(function () {}, {
    get: (_target, key) => (key === Symbol.toPrimitive ? () => "" : stub),
    set: () => true,
    apply: () => stub,
    construct: () => stub,
  });
  const document = new Proxy(
    {},
    {
      get: (_target, key) =>
        key === "getElementById"
          ? (id: string) => {
              const textContent = jsonBlockText(html, id);
              return textContent === undefined ? stub : { textContent };
            }
          : stub,
    },
  );
  const context = vm.createContext({
    document,
    window: stub,
    location: stub,
    history: stub,
    navigator: stub,
    fetch,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    URL,
    URLSearchParams,
  });
  vm.runInContext(script, context);
  return context;
}

describe("buildViewerHtml", () => {
  test("inlines CSS/JS and embeds the schema as a parseable data block", () => {
    const html = buildViewerHtml({ schema: buildSchema() });

    expect(html).not.toContain('href="./styles.css"');
    expect(html).not.toContain('src="./app.js"');
    expect(html).toContain("<style>");
    expect(html).toContain(`${viewerScriptTag("module")}\n`);
    expect(html).toContain(`${viewerScriptTag()}${viewerScriptMarker}`);
    const fallbackAt = html.indexOf(viewerScriptFallback);
    expect(fallbackAt).toBeGreaterThan(html.lastIndexOf("</script>"));
    expect(fallbackAt).toBeLessThan(html.indexOf("</body>"));
    expect(html).toContain('<script type="application/json" id="erd-schema">');
    // Embedded as JSON data, not an executable global assignment.
    expect(html).not.toContain("window.__ERD_SCHEMA__");
    expect(extractJsonBlock(html, "erd-schema")).toMatchObject({ namespace: "tailordb" });
    // Only the theme script, the data blocks and the inlined module may close a <script> element;
    // any "</script" leaking from the inlined JS must be escaped.
    expect(html.match(/<\/script>/g)).toHaveLength(4);
  });

  test("embeds the SDK's relation kind of each relation type for the viewer", () => {
    const html = buildViewerHtml({ schema: buildSchema() });

    expect(extractJsonBlock(html, "erd-relation-kinds")).toEqual(relationKindByType);
  });

  test("draws a relation type with the kind the embedded relation kinds give it", () => {
    const html = buildViewerHtml({ schema: buildSchema() }).replace(
      `id="erd-relation-kinds">${JSON.stringify(relationKindByType)}`,
      `id="erd-relation-kinds">${JSON.stringify({ ...relationKindByType, tagList: "keyOnly" })}`,
    );
    const viewer = loadViewer(html);
    viewer.relation = {
      sourceTable: "Post",
      sourceColumns: ["tagIds"],
      targetTable: "Tag",
      targetColumns: ["id"],
      required: false,
      relationType: "tagList",
    };

    const cardinality = vm.runInContext(
      `schema = { tables: [{ name: "Post", columns: [{ name: "tagIds", array: true }] }] };
      JSON.stringify(relationCardinality(relation))`,
      viewer,
    );

    expect(JSON.parse(cardinality)).toEqual({
      source: { min: 0, max: "n" },
      target: { min: 0, max: "n" },
    });
  });

  test("links a table to its data flow when Studio gives the Data flow tab", () => {
    const viewer = loadViewer(
      inStudio(buildViewerHtml({ schema: buildSchema() }), { dataFlow: "/data-flow" }),
    );

    const href = vm.runInContext(
      `schema = { namespace: "main" }; dataFlowHref({ name: "Order" })`,
      viewer,
    );

    expect(href).toBe("/data-flow#table=main%2FOrder");
  });

  test("shows no data flow link outside Studio", () => {
    const viewer = loadViewer(buildViewerHtml({ schema: buildSchema() }));

    expect(
      vm.runInContext(`schema = { namespace: "main" }; dataFlowHref({ name: "Order" })`, viewer),
    ).toBeUndefined();
  });

  test("Reload schema loads the page Studio names and shows its schema", async () => {
    const served = servedPage(buildViewerHtml({ schema: buildSchema({ revision: "next" }) }));
    const viewer = loadViewer(
      inStudio(buildViewerHtml({ schema: buildSchema() }), { reload: "./?fresh=1" }),
      served.fetch,
    );

    await vm.runInContext("reloadSchema()", viewer);

    expect([served.requests, vm.runInContext("schema.revision", viewer)]).toEqual([
      ["./?fresh=1"],
      "next",
    ]);
  });

  test("shows a load error without loading the page again, and Reload schema then shows the schema", async () => {
    const served = servedPage(buildViewerHtml({ schema: buildSchema({ revision: "next" }) }));
    const viewer = loadViewer(
      inStudio(buildViewerHtml({ loadError: "export failed" }), { reload: "./?fresh=1" }),
      served.fetch,
    );
    const requestsOnLoad = served.requests.length;

    await vm.runInContext("reloadSchema()", viewer);

    expect([requestsOnLoad, vm.runInContext("schema.revision", viewer)]).toEqual([0, "next"]);
  });

  test("reports the message of a page that failed to load", async () => {
    const served = servedPage(buildViewerHtml({ loadError: "Fresh ERD export failed: boom" }), 500);
    const viewer = loadViewer(buildViewerHtml({ schema: buildSchema() }), served.fetch);

    const message = await vm.runInContext(
      `fetchServedSchema("./?fresh=1").then(() => "", (error) => error.message)`,
      viewer,
    );

    expect(message).toBe("Fresh ERD export failed: boom");
  });

  test("embeds a load error in place of the schema", () => {
    const html = buildViewerHtml({ loadError: "Export failed: </script>" });

    expect(extractJsonBlock(html, "erd-load-error")).toBe("Export failed: </script>");
    expect(jsonBlockText(html, "erd-schema")).toBeUndefined();
  });

  test("escapes < so embedded schema content cannot break out of the script tag", () => {
    const html = buildViewerHtml({
      schema: buildSchema({ namespace: "</script><img src=x>" }),
    });

    expect(html).not.toContain("</script><img src=x>");
    expect(html).toContain("\\u003c/script>\\u003cimg src=x>");
    // The escaped value round-trips back to the original via JSON.parse.
    expect(extractJsonBlock(html, "erd-schema")).toMatchObject({
      namespace: "</script><img src=x>",
    });
  });

  test("preserves U+2028/U+2029 in embedded values via JSON round-trip", () => {
    const lineSep = String.fromCharCode(0x2028);
    const paraSep = String.fromCharCode(0x2029);
    const description = `line${lineSep}para${paraSep}end`;
    const html = buildViewerHtml({
      schema: buildSchema({
        tables: [
          {
            name: "User",
            pluralForm: "users",
            description,
            columns: [],
            indexes: [],
            forwardRelationships: [],
            backwardRelationships: [],
          },
        ],
      }),
    });

    const parsed = extractJsonBlock(html, "erd-schema") as TailorDbErdSchema;
    expect(parsed.tables[0]?.description).toBe(description);
  });

  test("embeds optional diff data for the viewer", () => {
    const html = buildViewerHtml({
      schema: buildSchema(),
      diff: {
        namespace: "tailordb",
        baseRevision: "base",
        headRevision: "head",
        changed: true,
        summary: { added: 1, changed: 0, removed: 0 },
        changes: [{ action: "added", entity: "table", path: "User", detail: "Table added" }],
      },
    });

    expect(html).toContain('<script type="application/json" id="erd-schema">');
    expect(html).toContain('<script type="application/json" id="erd-diff">');
    expect(html).toContain("function diffWord(");
    expect(html).toContain("studio-state--");
    expect(html.match(/<\/script>/g)).toHaveLength(5);
  });
});

describe("Studio theme", () => {
  test("inlines the Studio theme and the theme-follow script", () => {
    const html = buildViewerHtml({ schema: buildSchema() });
    expect(html).toContain("--studio-sunk");
    expect(html.indexOf("--studio-sunk")).toBeLessThan(html.indexOf(".diagram-toolbar"));
    expect(html).toContain(followHostThemeScript);
    expect(html.indexOf(followHostThemeScript)).toBeLessThan(html.indexOf("<body"));
  });

  test("uses only colors the Studio theme defines", () => {
    const html = buildViewerHtml({ schema: buildSchema() });
    expect(html).not.toMatch(/var\(--(danger|warning|success)\)/);
  });

  test("inspector rows grow with their content", () => {
    const html = buildViewerHtml({ schema: buildSchema() });
    expect(html).toMatch(/\.studio-row \{[^}]*height: auto/);
  });
});
