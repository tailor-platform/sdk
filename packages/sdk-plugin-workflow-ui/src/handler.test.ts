import { describe, expect, test, vi } from "vitest";
import { createWorkflowHandler } from "./handler";
import type { CatalogWorkflow } from "./catalog-model";
import type { Runs } from "./runs";

const workflows: CatalogWorkflow[] = [
  {
    name: "order",
    mainJob: "main",
    jobs: [{ name: "main", file: "workflows/order.ts", starts: [] }],
  },
];

function setup(loadCatalog = vi.fn(async () => workflows)) {
  const runs: Runs = {
    list: () => [],
    start: vi.fn(() => ({ ok: true as const, id: "1" })),
    stop: vi.fn(),
    subscribe: () => () => {},
    close: async () => {},
  };
  const handler = createWorkflowHandler({
    runs,
    loadCatalog,
    projectDir: "/project",
    loadPage: async () => "<html></html>",
  });
  const post = (path: string, body?: unknown) =>
    handler(
      new Request(`http://localhost${path}`, {
        method: "POST",
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { handler, runs, post, loadCatalog };
}

async function firstFrame(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return new TextDecoder().decode(value);
}

describe("createWorkflowHandler", () => {
  test("serves the page", async () => {
    const { handler } = setup();

    const response = await handler(new Request("http://localhost/"));

    expect(await response.text()).toBe("<html></html>");
  });

  test("sends the workflows and runs to a page that connects", async () => {
    const { handler, post } = setup();
    await post("/refresh");

    const frame = await firstFrame(await handler(new Request("http://localhost/events")));

    expect(frame).toContain("event: state");
    expect(frame).toContain('"status":"ready"');
    expect(frame).toContain('"name":"order"');
  });

  test("runs the job from the file the workflows were read from", async () => {
    const { post, runs } = setup();
    await post("/refresh");

    const response = await post("/run", { workflow: "order", job: "main", arg: "{}" });

    expect(response.status).toBe(200);
    expect(runs.start).toHaveBeenCalledWith({
      workflow: "order",
      job: "main",
      file: "/project/workflows/order.ts",
      argText: "{}",
    });
  });

  test("refuses a job the workflow does not reach", async () => {
    const { post, runs } = setup();
    await post("/refresh");

    const response = await post("/run", { workflow: "order", job: "other", arg: "{}" });

    expect(response.status).toBe(404);
    expect(runs.start).not.toHaveBeenCalled();
  });

  test("passes on why a run cannot be made", async () => {
    const { post, runs } = setup();
    vi.mocked(runs.start).mockReturnValue({ ok: false, message: "Select a profile." });
    await post("/refresh");

    const response = await post("/run", { workflow: "order", job: "main", arg: "{}" });

    expect(response.status).toBe(409);
    expect(await response.text()).toBe("Select a profile.\n");
  });

  test("keeps the last workflows when reading them again fails", async () => {
    const loadCatalog = vi
      .fn<() => Promise<CatalogWorkflow[]>>()
      .mockResolvedValueOnce(workflows)
      .mockRejectedValueOnce(new Error("broken config"));
    const { handler, post } = setup(loadCatalog);
    await post("/refresh");
    await post("/refresh");

    const frame = await firstFrame(await handler(new Request("http://localhost/events")));

    expect(frame).toContain('"error":"broken config"');
    expect(frame).toContain('"name":"order"');
  });

  test("stops the run it is told to", async () => {
    const { post, runs } = setup();

    await post("/stop", { id: "1" });

    expect(runs.stop).toHaveBeenCalledWith("1");
  });

  test("reads the workflows for a page that only reconnects its events", async () => {
    const { handler, loadCatalog } = setup();

    await firstFrame(await handler(new Request("http://localhost/events")));

    expect(loadCatalog).toHaveBeenCalledOnce();
  });

  test("reads again when a reload comes while reading", async () => {
    const releases: (() => void)[] = [];
    const loadCatalog = vi.fn(
      () =>
        new Promise<CatalogWorkflow[]>((resolve) => {
          releases.push(() => resolve(workflows));
        }),
    );
    const { post } = setup(loadCatalog);

    const first = post("/refresh");
    const second = post("/refresh");
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    releases[0]!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!();
    await Promise.all([first, second]);

    expect(loadCatalog).toHaveBeenCalledTimes(2);
  });
});
