import { describe, expect, test } from "vitest";
import {
  arrivals,
  buildDiagram,
  noteLines,
  closedRoom,
  wordsOf,
  linesOf,
  waysOf,
  route,
  isBare,
  standsAlone,
  connections,
  type Diagram,
  type DiagramCard,
  type DiagramSize,
} from "./diagram-model";
import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

const table = (name: string): GraphNode => ({
  id: `tailordbType:main/${name}`,
  kind: "tailordbType",
  name,
  parent: "tailordb:main",
});
const fn = (kind: NodeKind, name: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id: `${kind}:${name}`,
  kind,
  name,
  source: { file: `${kind}s/${name}.ts` },
  ...extra,
});
const id = (name: string) => `tailordbType:main/${name}`;
const edge = (
  from: string,
  to: string,
  relation: GraphEdge["relation"],
  file?: string,
): GraphEdge => ({
  from,
  to,
  relation,
  origin: "code",
  ...(file !== undefined && { source: { file, line: 1 } }),
});
const reads = (by: string, name: string, file?: string) => edge(by, id(name), "read", file);
const writes = (by: string, name: string, file?: string) => edge(by, id(name), "write", file);
const onChange = (executor: string, name: string) => edge(executor, id(name), "trigger");
const recordExecutor = (name: string, ...events: string[]) =>
  fn("executor", name, {
    attrs: {
      trigger: "record",
      triggerDetail: events.map((e) => `tailordb.type_record.${e}`).join(","),
    },
  });

const graph = (nodes: GraphNode[], edges: GraphEdge[]): AppGraph => ({
  version: 1,
  app: { name: "shop" },
  nodes: [{ id: "tailordb:main", kind: "tailordb", name: "main" }, ...nodes],
  edges,
});

const UNLIMITED = { steps: 1000, fan: Infinity, page: 20, expanded: new Map<string, number>() };
const draw = (g: AppGraph, root: string, leftOut: string[] = []) =>
  buildDiagram(g, `main/${root}`, new Set(leftOut.map((name) => `main/${name}`)), UNLIMITED);
const drawShort = (g: AppGraph, root: string, expanded: string[] = [], fan = 6) =>
  buildDiagram(g, `main/${root}`, new Set(), {
    steps: 2,
    fan,
    page: 20,
    expanded: new Map(expanded.map((key) => [key, 1])),
  });

const columnsOf = (diagram: Diagram) =>
  Object.fromEntries(diagram.cards.map((card) => [card.name, card.column]));
const card = (diagram: Diagram, name: string) => diagram.cards.find((c) => c.name === name);
const lines = (diagram: Diagram) => {
  const names = new Map(diagram.cards.map((c) => [c.id, c.name]));
  return diagram.lines.map((line) => `${names.get(line.from)} > ${names.get(line.to)}`).toSorted();
};
const maybes = (diagram: Diagram) => {
  const names = new Map(diagram.cards.map((c) => [c.id, c.name]));
  return diagram.lines
    .filter((l) => l.maybe)
    .map((l) => `${names.get(l.from)} > ${names.get(l.to)}`);
};

describe("buildDiagram downstream", () => {
  test("follows a read to the function and on to the table it writes", () => {
    const diagram = draw(
      graph(
        [table("Order"), table("Invoice"), fn("resolver", "billOrder")],
        [reads("resolver:billOrder", "Order"), writes("resolver:billOrder", "Invoice")],
      ),
      "Order",
    );
    expect(columnsOf(diagram)).toEqual({ Order: 0, billOrder: 1, Invoice: 2 });
    expect(lines(diagram)).toEqual(["Order > billOrder", "billOrder > Invoice"]);
  });

  test("follows a table change through a workflow's main job to what it writes", () => {
    const diagram = draw(
      graph(
        [
          table("Order"),
          table("Shipment"),
          recordExecutor("order-created", "created"),
          fn("workflow", "ship", { attrs: { mainJob: "workflowJob:ship-order" } }),
          fn("workflowJob", "ship-order", { parent: "workflow:ship" }),
        ],
        [
          onChange("executor:order-created", "Order"),
          edge("executor:order-created", "workflow:ship", "start"),
          writes("workflowJob:ship-order", "Shipment"),
        ],
      ),
      "Order",
    );
    expect(columnsOf(diagram)).toEqual({
      Order: 0,
      "order-created": 1,
      "ship-order": 2,
      Shipment: 3,
    });
  });

  test("runs an executor after the resolver that triggers it", () => {
    const diagram = draw(
      graph(
        [table("Order"), fn("resolver", "placeOrder"), fn("executor", "notify")],
        [
          reads("resolver:placeOrder", "Order"),
          edge("executor:notify", "resolver:placeOrder", "trigger"),
        ],
      ),
      "Order",
    );
    expect(columnsOf(diagram)).toEqual({ Order: 0, placeOrder: 1, notify: 2 });
  });

  test("draws a node reached two ways once, after its longest path", () => {
    const diagram = draw(
      graph(
        [table("Order"), fn("executor", "export"), fn("workflowJob", "chunk")],
        [
          reads("executor:export", "Order"),
          reads("workflowJob:chunk", "Order"),
          edge("executor:export", "workflowJob:chunk", "start"),
        ],
      ),
      "Order",
    );
    expect(columnsOf(diagram)).toEqual({ Order: 0, export: 1, chunk: 2 });
    expect(lines(diagram)).toEqual(["Order > chunk", "Order > export", "export > chunk"]);
  });

  test("marks a step back into the flow on the card instead of drawing a line", () => {
    const diagram = draw(
      graph(
        [table("Order"), recordExecutor("mark-paid", "updated")],
        [onChange("executor:mark-paid", "Order"), writes("executor:mark-paid", "Order")],
      ),
      "Order",
    );
    expect(lines(diagram)).toEqual(["Order > mark-paid"]);
    expect(card(diagram, "mark-paid")?.notes).toEqual(["↺ writes Order"]);
  });

  test("notes the other tables a reader takes in", () => {
    const diagram = draw(
      graph(
        [table("Order"), table("Customer"), table("Product"), fn("resolver", "quote")],
        [
          reads("resolver:quote", "Order"),
          reads("resolver:quote", "Customer"),
          reads("resolver:quote", "Product"),
        ],
      ),
      "Order",
    );
    expect(card(diagram, "quote")?.notes).toEqual(["also reads 2 tables"]);
  });
});

describe("buildDiagram code it could not analyze", () => {
  test("says on the box where the tables it uses are unknown", () => {
    const diagram = draw(
      graph(
        [
          table("Order"),
          fn("resolver", "billOrder", {
            unresolved: [
              { file: "src/billing/bill-order.ts", line: 12 },
              { file: "src/shared/query.ts", line: 30 },
            ],
          }),
        ],
        [reads("resolver:billOrder", "Order")],
      ),
      "Order",
    );
    expect(card(diagram, "billOrder")!.notes).toEqual([
      "target unknown at bill-order.ts:12, query.ts:30",
    ]);
  });
});

describe("buildDiagram brief notes", () => {
  test("says how many of what a note names", () => {
    const diagram = draw(
      graph(
        [table("Order"), fn("resolver", "billOrder")],
        [reads("resolver:billOrder", "Order"), writes("resolver:billOrder", "Order")],
      ),
      "Order",
    );
    const cards = diagram.cards.filter((c) => c.name === "billOrder");

    expect(cards.flatMap((c) => c.briefs)).toEqual(
      cards.flatMap((c) => c.notes).map(() => "also reads 1 table"),
    );
  });
});

describe("buildDiagram descriptions", () => {
  test("gives a box the description of what it draws", () => {
    const diagram = draw(
      graph(
        [table("Order"), fn("resolver", "billOrder", { description: "Bill an order" })],
        [reads("resolver:billOrder", "Order")],
      ),
      "Order",
    );
    expect(card(diagram, "billOrder")!.description).toBe("Bill an order");
    expect(card(diagram, "Order")!.description).toBeUndefined();
  });
});

describe("buildDiagram rows", () => {
  test("keeps a line that skips a column next to the cards it joins", () => {
    const diagram = draw(
      graph(
        [
          ...["Order", "Journal", "Payable", "Receivable"].map(table),
          fn("executor", "bill-journal"),
          fn("executor", "bill-payable"),
          fn("executor", "bill-receivable"),
          fn("workflowJob", "a-chunk"),
        ],
        [
          reads("executor:bill-journal", "Order"),
          reads("executor:bill-payable", "Order"),
          reads("executor:bill-receivable", "Order"),
          edge("executor:bill-journal", "workflowJob:a-chunk", "start"),
          reads("workflowJob:a-chunk", "Order"),
          writes("workflowJob:a-chunk", "Journal"),
          writes("executor:bill-payable", "Payable"),
          writes("executor:bill-receivable", "Receivable"),
        ],
      ),
      "Order",
    );
    const skipping = diagram.lines.find(
      (l) => l.from === id("Order") && l.to === "workflowJob:a-chunk",
    )!;
    const [start, passed, end] = skipping.slots;
    expect(passed!.row).toBeLessThanOrEqual(Math.max(start!.row, end!.row) + 1);
  });
});

describe("buildDiagram upstream", () => {
  test("shows what writes the table, what starts it and the tables it takes in", () => {
    const diagram = draw(
      graph(
        [
          table("Order"),
          table("Cart"),
          fn("executor", "nightly", { attrs: { trigger: "schedule" } }),
          fn("workflowJob", "import"),
        ],
        [
          edge("executor:nightly", "workflowJob:import", "start"),
          reads("workflowJob:import", "Cart"),
          writes("workflowJob:import", "Order"),
        ],
      ),
      "Order",
    );
    expect(columnsOf(diagram)).toEqual({ Cart: 0, nightly: 0, import: 1, Order: 2 });
    expect(card(diagram, "nightly")?.meta).toBe("Executor · schedule");
  });

  test.each([
    [{ trigger: "schedule", triggerDetail: "0 12 * * * UTC" }, "Executor · 0 12 * * * UTC"],
    [{ trigger: "idp" }, "Executor · IdP user event"],
    [{ trigger: "auth" }, "Executor · access token event"],
  ])("says what starts an executor that no line leads to: %o", (attrs, meta) => {
    const diagram = draw(
      graph(
        [table("Order"), fn("executor", "nightly", { attrs })],
        [writes("executor:nightly", "Order")],
      ),
      "Order",
    );

    expect(card(diagram, "nightly")?.meta).toBe(meta);
  });

  test("gives each of many inputs its own row", () => {
    const names = Array.from({ length: 13 }, (_, i) => `Input${i}`);
    const diagram = draw(
      graph(
        [table("Order"), ...names.map(table), fn("executor", "merge")],
        [...names.map((name) => reads("executor:merge", name)), writes("executor:merge", "Order")],
      ),
      "Order",
    );
    const inputs = diagram.cards.filter((c) => c.name.startsWith("Input"));
    expect(new Set(inputs.map((c) => `${c.column}:${c.row}`)).size).toBe(13);
    expect(diagram.rows).toBe(13);
  });
});

describe("buildDiagram functions that read and write the selected table", () => {
  const reserve = [
    table("Order"),
    table("Stock"),
    table("Reservation"),
    recordExecutor("reserve", "created"),
  ];
  const edges = [
    onChange("executor:reserve", "Order"),
    reads("executor:reserve", "Stock"),
    writes("executor:reserve", "Stock"),
  ];
  const cardsNamed = (diagram: Diagram, name: string) =>
    diagram.cards.filter((c) => c.name === name);

  test("puts one before the table, with what starts it", () => {
    const diagram = draw(graph(reserve, edges), "Stock");
    expect(columnsOf(diagram)).toEqual({ Order: 0, reserve: 1, Stock: 2 });
    expect(card(diagram, "reserve")?.notes).toEqual(["also reads Stock"]);
    expect(lines(diagram)).toEqual(["Order > reserve", "reserve > Stock"]);
  });

  test("shows one with other results on both sides of the table", () => {
    const diagram = draw(
      graph(reserve, [...edges, writes("executor:reserve", "Reservation")]),
      "Stock",
    );
    const [before, after] = cardsNamed(diagram, "reserve");
    expect([before?.column, after?.column]).toEqual([1, 3]);
    expect(after?.notes).toEqual(["↺ writes Stock"]);
    expect(card(diagram, "Reservation")?.column).toBe(4);
    expect(new Set(diagram.cards.map((c) => c.id)).size).toBe(diagram.cards.length);
  });
});

describe("buildDiagram a read-writer beyond the readers drawn at first", () => {
  const g = graph(
    [
      table("Stock"),
      table("Log"),
      fn("resolver", "audit"),
      fn("resolver", "bill"),
      fn("resolver", "reserve"),
    ],
    [
      reads("resolver:audit", "Stock"),
      reads("resolver:bill", "Stock"),
      reads("resolver:reserve", "Stock"),
      writes("resolver:reserve", "Stock"),
      writes("resolver:reserve", "Log"),
    ],
  );
  const columnsNamed = (diagram: Diagram, name: string) =>
    diagram.cards
      .filter((c) => c.name === name)
      .map((c) => c.column - card(diagram, "Stock")!.column);

  test("draws it once, before the table", () => {
    const diagram = drawShort(g, "Stock", [], 2);
    expect(columnsNamed(diagram, "reserve")).toEqual([-1]);
    expect(card(diagram, "reserve")?.notes).toEqual(["also reads Stock"]);
  });

  test("draws what it does after reading once the readers are opened", () => {
    const key = card(drawShort(g, "Stock", [], 2), "Stock")!.after!.key;
    const diagram = drawShort(g, "Stock", [key], 2);
    expect(columnsNamed(diagram, "reserve")).toEqual([-1, 1]);
    expect(columnsNamed(diagram, "Log")).toEqual([2]);
  });
});

describe("buildDiagram a read-writer that starts itself again", () => {
  const g = graph(
    [
      table("Stock"),
      table("Queue"),
      fn("resolver", "audit"),
      fn("resolver", "bill"),
      fn("resolver", "reserve"),
      recordExecutor("requeue", "created"),
    ],
    [
      reads("resolver:audit", "Stock"),
      reads("resolver:bill", "Stock"),
      reads("resolver:reserve", "Stock"),
      writes("resolver:reserve", "Stock"),
      writes("resolver:reserve", "Queue"),
      onChange("executor:requeue", "Queue"),
      edge("executor:requeue", "resolver:reserve", "invoke"),
    ],
  );

  test("keeps what starts it while its second half is folded", () => {
    const diagram = drawShort(g, "Stock", [], 2);
    expect(lines(diagram)).toContain("requeue > reserve");
    expect(diagram.cards.filter((c) => c.name === "reserve")).toHaveLength(1);
  });
});

describe("buildDiagram a read-writer that the flow after the table also starts", () => {
  const sync = [
    reads("executor:sync", "Stock"),
    writes("executor:sync", "Stock"),
    writes("executor:sync", "Log"),
    reads("executor:sync", "Master"),
  ];
  const nodes = [
    table("Stock"),
    table("Log"),
    table("Master"),
    fn("resolver", "refresh"),
    recordExecutor("sync", "updated"),
  ];
  const starts = {
    "the table changes": [onChange("executor:sync", "Stock")],
    "a reader invokes it": [
      reads("resolver:refresh", "Stock"),
      edge("resolver:refresh", "executor:sync", "invoke"),
    ],
    "it runs after a reader": [
      reads("resolver:refresh", "Stock"),
      edge("executor:sync", "resolver:refresh", "trigger"),
    ],
  };

  test.each(Object.entries(starts))(
    "draws it once on each side of the table when %s",
    (_, start) => {
      const diagram = draw(graph(nodes, [...sync, ...start]), "Stock");
      const at = card(diagram, "Stock")!.column;
      const sides = diagram.cards
        .filter((c) => c.name === "sync")
        .map((c) => Math.sign(c.column - at));
      expect(sides).toEqual([-1, 1]);
      expect(lines(diagram)).toContain("Master > sync");
    },
  );
});

describe("buildDiagram of an executor that writes the table it runs on", () => {
  test.each<boolean>([false, true])(
    "says its write leads back to it, also when it reads the table: %s",
    (alsoReads) => {
      const g = graph(
        [table("Order"), recordExecutor("tally", "updated")],
        [
          onChange("executor:tally", "Order"),
          writes("executor:tally", "Order"),
          ...(alsoReads ? [reads("executor:tally", "Order")] : []),
        ],
      );
      const diagram = buildDiagram(g, "executor:tally", new Set(), UNLIMITED);

      expect(diagram.cards.flatMap((c) => c.notes)).toEqual(["↺ on update: tally (maybe)"]);
      expect(diagram.cards.filter((c) => c.name === "Order")).toHaveLength(alsoReads ? 2 : 1);
    },
  );
});

describe("buildDiagram of a function, a table it reads and writes and others write", () => {
  test("draws the table once on each side", () => {
    const g = graph(
      [table("Order"), table("Log"), fn("resolver", "close"), fn("resolver", "reopen")],
      [
        reads("resolver:close", "Order"),
        writes("resolver:close", "Order"),
        writes("resolver:close", "Log"),
        reads("resolver:reopen", "Log"),
        writes("resolver:reopen", "Order"),
      ],
    );
    const diagram = buildDiagram(g, "resolver:close", new Set(), UNLIMITED);
    const at = card(diagram, "close")!.column;
    const sides = diagram.cards
      .filter((c) => c.name === "Order")
      .map((c) => Math.sign(c.column - at));
    expect(sides).toEqual([-1, 1]);
  });
});

describe("buildDiagram read-writers that also feed themselves", () => {
  test("stay before the table when they read back what they write", () => {
    const diagram = draw(
      graph(
        [table("Stock"), table("Queue"), fn("executor", "exporter")],
        [
          reads("executor:exporter", "Stock"),
          writes("executor:exporter", "Stock"),
          writes("executor:exporter", "Queue"),
          reads("executor:exporter", "Queue"),
        ],
      ),
      "Stock",
    );
    const cards = diagram.cards.filter((c) => c.name === "exporter");
    expect(cards.map((c) => c.column)).toEqual([0, 2]);
    expect(card(diagram, "Queue")?.notes).toEqual(["↺ read by exporter"]);
  });
});

describe("buildDiagram executors on job events", () => {
  const watched = graph(
    [
      {
        id: "workflow:fulfil",
        kind: "workflow",
        name: "fulfil",
        attrs: { mainJob: "workflowJob:main" },
      },
      fn("workflowJob", "main"),
      fn("workflowJob", "child"),
      {
        ...fn("executor", "watch"),
        attrs: { triggerDetail: "workflow.workflow_execution.job_execution.completed" },
      },
    ],
    [
      edge("workflowJob:main", "workflowJob:child", "start"),
      edge("executor:watch", "workflow:fulfil", "trigger"),
    ],
  );

  test("run after every job of the workflow, not only the one it starts with", () => {
    const diagram = buildDiagram(watched, "workflowJob:child", new Set(), UNLIMITED);

    expect(card(diagram, "watch")).toBeDefined();
  });
});

describe("buildDiagram how far it draws", () => {
  const chain = graph(
    [
      table("Order"),
      table("Invoice"),
      table("Payment"),
      fn("resolver", "billOrder"),
      fn("resolver", "payInvoice"),
      fn("resolver", "importOrder"),
    ],
    [
      reads("resolver:billOrder", "Order"),
      writes("resolver:billOrder", "Invoice"),
      reads("resolver:payInvoice", "Invoice"),
      writes("resolver:payInvoice", "Payment"),
      writes("resolver:importOrder", "Order"),
    ],
  );

  test("stops two steps from the table and counts what follows", () => {
    const diagram = drawShort(chain, "Order");
    expect(columnsOf(diagram)).toEqual({ importOrder: 0, Order: 1, billOrder: 2, Invoice: 3 });
    expect(card(diagram, "Invoice")?.after).toEqual({
      key: `to:${id("Invoice")}`,
      hidden: 1,
      opened: 0,
    });
  });

  test("draws one step further from a card that was opened", () => {
    const diagram = drawShort(chain, "Order", [`to:${id("Invoice")}`]);
    expect(card(diagram, "payInvoice")).toBeDefined();
    expect(card(diagram, "Payment")).toBeUndefined();
    expect(card(diagram, "Invoice")?.after).toEqual({
      key: `to:${id("Invoice")}`,
      hidden: 0,
      opened: 1,
    });
    expect(card(diagram, "payInvoice")?.after?.hidden).toBe(1);
  });

  const busy = graph(
    [table("Order"), ...["a", "b", "c", "d"].map((n) => fn("resolver", n))],
    ["a", "b", "c", "d"].map((n) => reads(`resolver:${n}`, "Order")),
  );

  test("draws only so many next steps of one card", () => {
    const diagram = drawShort(busy, "Order", [], 2);
    expect(diagram.cards.map((c) => c.name).toSorted()).toEqual(["Order", "a", "b"]);
    expect(card(diagram, "Order")?.after).toEqual({
      key: `to:${id("Order")}`,
      hidden: 2,
      opened: 0,
    });
  });

  test("notes a step that would stretch the diagram past the steps it draws", () => {
    const names = ["a", "b", "c"];
    const diagram = drawShort(
      graph(
        [table("Order"), ...names.map((n) => fn("resolver", n))],
        [
          ...names.map((n) => reads(`resolver:${n}`, "Order")),
          edge("resolver:a", "resolver:b", "start"),
          edge("resolver:b", "resolver:c", "start"),
        ],
      ),
      "Order",
    );
    expect(diagram.columns).toBe(3);
    expect(card(diagram, "b")?.notes).toEqual(["→ starts c"]);
  });

  test("keeps a reader next to the table when a longer way also reaches it", () => {
    const diagram = drawShort(
      graph(
        [table("Order"), table("Invoice"), fn("resolver", "bill"), fn("resolver", "report")],
        [
          reads("resolver:bill", "Order"),
          writes("resolver:bill", "Invoice"),
          reads("resolver:report", "Order"),
          reads("resolver:report", "Invoice"),
        ],
      ),
      "Order",
    );
    expect(columnsOf(diagram)).toEqual({ Order: 0, bill: 1, report: 1, Invoice: 2 });
    expect(card(diagram, "Invoice")?.notes).toEqual(["→ read by report"]);
  });

  test("still marks a step back to the table as one", () => {
    const fed = drawShort(
      graph(
        [table("Order"), fn("resolver", "bill"), fn("resolver", "close")],
        [
          reads("resolver:bill", "Order"),
          edge("resolver:bill", "resolver:close", "start"),
          writes("resolver:close", "Order"),
        ],
      ),
      "Order",
    );
    expect(fed.cards.flatMap((c) => c.notes).filter((n) => !n.startsWith("also"))).toEqual([
      expect.stringMatching(/^↺ /),
    ]);
  });

  test.each([
    { times: 1, drawn: ["a", "b", "c", "d", "e"], hidden: 1 },
    { times: 2, drawn: ["a", "b", "c", "d", "e", "f"], hidden: 0 },
  ])("draws another page of next steps each time a card is opened: $times", (expected) => {
    const names = ["a", "b", "c", "d", "e", "f"];
    const many = graph(
      [table("Order"), ...names.map((n) => fn("resolver", n))],
      names.map((n) => reads(`resolver:${n}`, "Order")),
    );
    const key = `to:${id("Order")}`;
    const diagram = buildDiagram(many, "main/Order", new Set(), {
      steps: 2,
      fan: 2,
      page: 3,
      expanded: new Map([[key, expected.times]]),
    });

    expect(diagram.cards.map((c) => c.name).toSorted()).toEqual(["Order", ...expected.drawn]);
    expect(card(diagram, "Order")?.after).toEqual({
      key,
      hidden: expected.hidden,
      opened: expected.times,
    });
  });
});

describe("buildDiagram trigger lines", () => {
  const writtenAndWatched = (...events: string[]) =>
    draw(
      graph(
        [table("Order"), fn("resolver", "place"), recordExecutor("watch", ...events)],
        [writes("resolver:place", "Order"), onChange("executor:watch", "Order")],
      ),
      "Order",
    );
  const trigger = (diagram: Diagram) => diagram.lines.find((l) => l.from === id("Order"));

  test("is a maybe when code writes the table and the executor runs on some changes only", () => {
    expect(trigger(writtenAndWatched("created"))).toMatchObject({
      maybe: true,
      label: "on create",
    });
  });

  test("is certain when the executor runs on every kind of change", () => {
    expect(trigger(writtenAndWatched("created", "updated", "deleted"))?.maybe).toBe(false);
  });

  test("is certain when no code writes the table", () => {
    const diagram = draw(
      graph(
        [table("Order"), recordExecutor("watch", "created")],
        [onChange("executor:watch", "Order")],
      ),
      "Order",
    );
    expect(trigger(diagram)?.maybe).toBe(false);
  });
});

describe("buildDiagram functions that call others' code", () => {
  const nodes = [
    table("Order"),
    table("Invoice"),
    table("Payment"),
    fn("executor", "bill"),
    fn("executor", "pay"),
    fn("executor", "from-screen"),
    fn("resolver", "request"),
  ];
  const own = [
    reads("executor:bill", "Order", "executors/bill.ts"),
    writes("executor:bill", "Invoice", "executors/bill.ts"),
    reads("executor:pay", "Order", "executors/pay.ts"),
    writes("executor:pay", "Payment", "executors/pay.ts"),
  ];
  const borrowed = [
    reads("executor:from-screen", "Order", "executors/bill.ts"),
    writes("executor:from-screen", "Invoice", "executors/bill.ts"),
    writes("executor:from-screen", "Payment", "executors/pay.ts"),
    edge("executor:from-screen", "resolver:request", "trigger"),
  ];

  test("draws what one that runs the code of two other files does there as a maybe", () => {
    const diagram = draw(graph(nodes, [...own, ...borrowed]), "Order");

    expect(maybes(diagram)).toEqual(
      expect.arrayContaining(["Order > from-screen", "from-screen > Invoice"]),
    );
    expect(maybes(diagram)).not.toContain("Order > bill");
    expect(card(diagram, "bill")?.notes).toContain("also run by from-screen");
  });

  test("says so on what such a function starts", () => {
    const diagram = draw(
      graph(
        [...nodes, fn("workflowJob", "ledger")],
        [
          ...own,
          ...borrowed,
          reads("workflowJob:ledger", "Order"),
          edge("executor:from-screen", "workflowJob:ledger", "start", "executors/pay.ts"),
        ],
      ),
      "Order",
    );
    expect(card(diagram, "ledger")?.notes).toEqual(["also run by from-screen"]);
  });

  test("keeps one that shares the code of a single other file, however many functions it defines", () => {
    const shared = { source: { file: "executors/bill.ts" } };
    const diagram = draw(
      graph(
        [...nodes, fn("workflowJob", "bill-chunk", shared)],
        [...own, reads("executor:from-screen", "Order", "executors/bill.ts")],
      ),
      "Order",
    );
    expect(maybes(diagram)).not.toContain("Order > from-screen");
  });

  test("still draws what such a function writes in its own file", () => {
    const diagram = draw(
      graph(
        [...nodes, table("RunLog")],
        [...own, ...borrowed, writes("executor:from-screen", "RunLog", "executors/from-screen.ts")],
      ),
      "RunLog",
    );
    expect(lines(diagram)).toEqual(
      expect.arrayContaining(["from-screen > RunLog", "request > from-screen"]),
    );
    expect(maybes(diagram)).not.toContain("from-screen > RunLog");
  });

  test("draws a step it also takes in its own file as certain", () => {
    const diagram = draw(
      graph(nodes, [
        ...own,
        ...borrowed,
        reads("executor:from-screen", "Order", "executors/from-screen.ts"),
      ]),
      "Order",
    );

    expect(maybes(diagram)).not.toContain("Order > from-screen");
    expect(maybes(diagram)).toContain("from-screen > Invoice");
  });

  test("draws a secret it reads outside its own file as a maybe", () => {
    const secret = { id: "secret:payments/api-key", kind: "secret", name: "api-key" } as GraphNode;
    const joined = graph(
      [...nodes, secret],
      [...own, ...borrowed, edge("executor:from-screen", secret.id, "readSecret", "lib/http.ts")],
    );

    const diagram = buildDiagram(joined, "executor:from-screen", new Set(), UNLIMITED);

    expect(maybes(diagram)).toContain("api-key > from-screen");
  });

  test("says may where a box only notes a read that is not certain", () => {
    const diagram = draw(
      graph(nodes, [
        ...own,
        ...borrowed,
        writes("executor:from-screen", "Order", "executors/from-screen.ts"),
      ]),
      "Order",
    );

    expect(card(diagram, "from-screen")?.notes).toContain("may also read Order");
  });

  test("does not count the file of the function that starts it", () => {
    const diagram = draw(
      graph(nodes, [
        ...own,
        reads("executor:from-screen", "Order", "executors/bill.ts"),
        reads("executor:from-screen", "Order", "resolvers/request.ts"),
        edge("executor:from-screen", "resolver:request", "trigger"),
      ]),
      "Order",
    );
    expect(maybes(diagram)).not.toContain("Order > from-screen");
  });
});

describe("buildDiagram what only the selection is joined to", () => {
  const nodes = [
    table("User"),
    { id: "auth:main-auth", kind: "auth", name: "main-auth" } as GraphNode,
    { id: "secret:payments/api-key", kind: "secret", name: "api-key" } as GraphNode,
    fn("resolver", "charge"),
  ];
  const joined = graph(nodes, [
    edge("auth:main-auth", id("User"), "userProfile"),
    reads("resolver:charge", "User"),
    edge("resolver:charge", "secret:payments/api-key", "readSecret"),
  ]);

  test("draws the Auth that keeps its user profiles in the selected table", () => {
    const diagram = draw(joined, "User");

    expect(lines(diagram)).toContain("User > main-auth");
    expect(diagram.lines.map((l) => l.label)).toContain("user profile");
  });

  test("draws the Auth even where there are more next steps than one box shows", () => {
    const diagram = drawShort(joined, "User", [], 0);

    expect(lines(diagram)).toEqual(["User > main-auth"]);
  });

  test("draws the secrets the selected function reads before it", () => {
    const diagram = buildDiagram(joined, "resolver:charge", new Set(), UNLIMITED);

    expect(lines(diagram)).toContain("api-key > charge");
  });

  test("leaves out the secrets of the functions around a table", () => {
    expect(card(draw(joined, "User"), "api-key")).toBeUndefined();
  });
});

describe("buildDiagram executors on workflow events", () => {
  const on = (events: string) =>
    graph(
      [
        {
          id: "workflow:ship",
          kind: "workflow",
          name: "ship",
          attrs: { mainJob: "workflowJob:main" },
        },
        fn("workflowJob", "main"),
        fn("executor", "watch", { attrs: { triggerDetail: events } }),
      ],
      [edge("executor:watch", "workflow:ship", "trigger")],
    );

  test.each([
    { events: "workflow.workflow_execution.started", label: "on start" },
    { events: "workflow.workflow_execution.completed", label: "on completion" },
    { events: "workflow.workflow_execution.job_execution.started", label: "on job start" },
    {
      events: "workflow.workflow_execution.started,workflow.workflow_execution.completed",
      label: "on start, completion",
    },
  ])("says $label for $events", ({ events, label }) => {
    const diagram = buildDiagram(on(events), "executor:watch", new Set(), UNLIMITED);

    expect(diagram.lines.map((l) => l.label)).toContain(label);
  });
});

describe("buildDiagram of a workflow that executors watch", () => {
  const watched = (events: string) =>
    graph(
      [
        table("Order"),
        table("Shipment"),
        table("Notice"),
        fn("resolver", "placeOrder"),
        {
          id: "workflow:ship",
          kind: "workflow",
          name: "ship",
          attrs: { mainJob: "workflowJob:pack" },
        },
        fn("workflowJob", "pack"),
        fn("executor", "watch", { attrs: { triggerDetail: events } }),
      ],
      [
        reads("resolver:placeOrder", "Order"),
        edge("resolver:placeOrder", "workflow:ship", "start"),
        writes("workflowJob:pack", "Shipment"),
        edge("executor:watch", "workflow:ship", "trigger"),
        writes("executor:watch", "Notice"),
      ],
    );
  const completed = watched("workflow.workflow_execution.completed");

  test("draws the workflow between what starts it and both its main job and its watcher", () => {
    const diagram = draw(completed, "Order");

    expect(lines(diagram)).toEqual(
      [
        "Order > placeOrder",
        "placeOrder > ship",
        "ship > pack",
        "ship > watch",
        "pack > Shipment",
        "watch > Notice",
      ].toSorted(),
    );
    expect(card(diagram, "ship")?.meta).toBe("Workflow");
  });

  test("draws no workflow box when the watcher runs on job events only", () => {
    const diagram = draw(watched("workflow.workflow_execution.job_execution.completed"), "Order");

    expect(card(diagram, "ship")).toBeUndefined();
  });

  test("notes the watcher on the workflow box before the main job, where no line reaches it", () => {
    const diagram = buildDiagram(completed, "workflowJob:pack", new Set(), UNLIMITED);

    expect(card(diagram, "watch")).toBeUndefined();
    expect(card(diagram, "ship")?.notes).toEqual(["→ on completion: watch"]);
  });

  test("counts the file of what starts the workflow as a starter of its main job", () => {
    const shared = (file: string) => ({ source: { file, line: 1 } });
    const g = graph(
      [
        table("Order"),
        fn("resolver", "kick", shared("kick.ts")),
        fn("resolver", "other", shared("other.ts")),
        {
          id: "workflow:ship",
          kind: "workflow",
          name: "ship",
          attrs: { mainJob: "workflowJob:pack" },
        },
        fn("workflowJob", "pack", shared("pack.ts")),
        fn("executor", "watch", {
          attrs: { triggerDetail: "workflow.workflow_execution.completed" },
        }),
      ],
      [
        edge("resolver:kick", "workflow:ship", "start", "kick.ts"),
        reads("workflowJob:pack", "Order", "kick.ts"),
        reads("workflowJob:pack", "Order", "other.ts"),
        edge("executor:watch", "workflow:ship", "trigger"),
      ],
    );

    const diagram = buildDiagram(g, "workflowJob:pack", new Set(), UNLIMITED);

    expect(diagram.lines.filter((l) => l.label === "read by").map((l) => l.maybe)).toEqual([false]);
  });
});

describe("buildDiagram executors on a workflow that shares a job", () => {
  const workflow = (name: string) => ({
    id: `workflow:${name}`,
    kind: "workflow" as const,
    name,
    attrs: { mainJob: "workflowJob:main" },
  });

  test.each(["workflow.workflow_execution.job_execution.completed"])(
    "dashes %s, as the job also runs in another workflow",
    (events) => {
      const shared = graph(
        [
          workflow("ship"),
          workflow("restock"),
          fn("workflowJob", "main"),
          fn("executor", "watch", { attrs: { triggerDetail: events } }),
        ],
        [edge("executor:watch", "workflow:ship", "trigger")],
      );

      const diagram = buildDiagram(shared, "workflowJob:main", new Set(), UNLIMITED);

      expect(diagram.lines.map((line) => line.maybe)).toEqual([true]);
    },
  );
});

describe("buildDiagram a loop opened from both ends", () => {
  const loop = graph(
    [
      table("Cart"),
      table("Order"),
      table("Shipment"),
      fn("executor", "createOrder"),
      fn("executor", "shipOrder"),
      fn("executor", "reorder"),
    ],
    [
      reads("executor:createOrder", "Cart"),
      writes("executor:createOrder", "Order"),
      reads("executor:shipOrder", "Order"),
      writes("executor:shipOrder", "Shipment"),
      reads("executor:reorder", "Shipment"),
      writes("executor:reorder", "Cart"),
    ],
  );
  const after = "to:tailordbType:main/Shipment";
  const before = "from:tailordbType:main/Cart";
  const columnsOf = (opened: string[]) => {
    const diagram = buildDiagram(loop, "main/Order", new Set(), {
      steps: 2,
      fan: 6,
      page: 20,
      expanded: new Map(opened.map((key) => [key, 1])),
    });
    return diagram.cards.filter((c) => c.name === "reorder").map((c) => c.column);
  };

  test.each([
    { opened: [after], columns: [5] },
    { opened: [before], columns: [0] },
    { opened: [after, before], columns: [0, 6] },
    { opened: [before, after], columns: [0, 6] },
  ])("draws the box that closes the loop at each end opened: $opened", ({ opened, columns }) => {
    expect(columnsOf(opened).toSorted((a, b) => a - b)).toEqual(columns);
  });

  test("keeps the line into the box that was there before the other end was opened", () => {
    const diagram = buildDiagram(loop, "main/Order", new Set(), {
      steps: 2,
      fan: 6,
      page: 20,
      expanded: new Map([
        [after, 1],
        [before, 1],
      ]),
    });
    const names = new Map(diagram.cards.map((c) => [c.id, c.name]));
    const joined = diagram.lines.map((l) => `${names.get(l.from)} > ${names.get(l.to)}`);

    expect(joined).toContain("Shipment > reorder");
    expect(joined).toContain("reorder > Cart");
    expect(card(diagram, "Shipment")?.notes).toEqual([]);
  });
});

describe("words for a step that runs something afterwards", () => {
  const job = (detail: string) =>
    graph(
      [
        {
          id: "workflow:ship",
          kind: "workflow",
          name: "ship",
          attrs: { mainJob: "workflowJob:main" },
        },
        fn("workflowJob", "main"),
        fn("executor", "notify", { attrs: { triggerDetail: detail } }),
      ],
      [edge("executor:notify", "workflow:ship", "trigger")],
    );

  test.each([
    {
      detail: "workflow.workflow_execution.job_execution.completed",
      said: "main, on job completion: notify",
    },
    { detail: "workflow.workflow_execution.completed", said: "ship, on completion: notify" },
  ])("names what comes first before what runs for $detail", ({ detail, said }) => {
    const diagram = buildDiagram(job(detail), "executor:notify", new Set(), UNLIMITED);

    expect(connections(diagram)).toEqual([said]);
  });

  test("says a resolver is followed by the executor that runs after it", () => {
    const after = graph(
      [fn("resolver", "placeOrder"), fn("executor", "notify")],
      [edge("executor:notify", "resolver:placeOrder", "trigger")],
    );

    const diagram = buildDiagram(after, "resolver:placeOrder", new Set(), UNLIMITED);

    expect(connections(diagram)).toEqual(["placeOrder followed by notify"]);
  });
});

describe("buildDiagram a function whose code was not analyzed", () => {
  const unknown = graph([fn("workflowJob", "cleanup", { attrs: { analyzed: false } })], []);
  const diagram = buildDiagram(unknown, "workflowJob:cleanup", new Set(), UNLIMITED);

  test("says so on its box, rather than that it uses no table", () => {
    expect(card(diagram, "cleanup")?.notes).toEqual(["not analyzed"]);
    expect(isBare(diagram)).toBe(false);
  });
});

describe("buildDiagram left-out tables", () => {
  const g = graph(
    [table("Order"), table("RunLog"), table("Invoice"), fn("executor", "a"), fn("executor", "b")],
    [
      reads("executor:a", "Order"),
      writes("executor:a", "RunLog"),
      reads("executor:b", "RunLog"),
      writes("executor:b", "Invoice"),
    ],
  );

  test("cuts the flow at a left-out table and still offers it to bring back", () => {
    const diagram = draw(g, "Order", ["RunLog"]);
    expect(diagram.cards.map((c) => c.name)).toEqual(["Order", "a"]);
    expect(diagram.tables).toEqual([{ key: "main/RunLog", name: "RunLog", included: false }]);
  });

  test("offers the tables in the flow to be left out", () => {
    expect(draw(g, "Order").tables.map((t) => t.name)).toEqual(["Invoice", "RunLog"]);
  });

  test("never leaves out the selected table", () => {
    expect(card(draw(g, "Order", ["Order"]), "Order")).toBeDefined();
  });

  test("offers a left-out table further along the flow than the one that cuts it off", () => {
    expect(draw(g, "Order", ["RunLog", "Invoice"]).tables).toEqual([
      { key: "main/Invoice", name: "Invoice", included: false },
      { key: "main/RunLog", name: "RunLog", included: false },
    ]);
  });

  test("offers a left-out table that only what the selection picks between writes", () => {
    const names = ["bill", "pay", "any"].map((name) => fn("executor", name));
    const picker = graph(
      [table("Invoice"), table("Payment"), ...names],
      [
        writes("executor:bill", "Invoice", "executors/bill.ts"),
        writes("executor:pay", "Payment", "executors/pay.ts"),
        writes("executor:any", "Invoice", "executors/bill.ts"),
        writes("executor:any", "Payment", "executors/pay.ts"),
      ],
    );
    const diagram = buildDiagram(picker, "executor:any", new Set(["main/Invoice"]), UNLIMITED);

    expect(diagram.tables.filter((t) => !t.included).map((t) => t.name)).toEqual(["Invoice"]);
  });

  test("does not count a left-out table that no flow joins to the selection", () => {
    const unused = graph([table("Audit"), table("RunLog")], []);
    const diagram = draw(unused, "Audit", ["RunLog"]);

    expect(diagram.tables).toEqual([]);
    expect(isBare(diagram)).toBe(true);
  });
});

describe("noteLines", () => {
  const fits = (line: string) => line.length <= 24;
  const note = (full: string, brief = full) => ({ full, brief });

  test.each([
    { notes: [], room: 2 as const, lines: [] },
    { notes: [note("also reads Order")], room: 2 as const, lines: ["also reads Order"] },
    {
      notes: [note("→ read by a"), note("→ starts b"), note("also run by c")],
      room: 2 as const,
      lines: ["→ read by a", "→ 2 more notes"],
    },
    {
      notes: [note("→ read by a"), note("→ starts b")],
      room: 1 as const,
      lines: ["→ read by a · → starts b"],
    },
  ])("fits $notes.length notes in $room lines", ({ notes, room, lines }) => {
    expect(noteLines(notes, room, fits)).toEqual(lines);
  });

  test("counts instead of naming where the names do not fit", () => {
    const long = note("↺ read by approveOrder, shipOrder", "↺ read by 2 functions");

    expect(noteLines([long], 2, fits)).toEqual(["↺ read by 2 functions"]);
  });

  test("keeps the marks of the notes it only counts", () => {
    const notes = [
      note("↺ read by approveOrder", "↺ read by 1 function"),
      note("→ starts shipOrder", "→ starts 1 function"),
    ];

    expect(noteLines(notes, 1, fits)).toEqual(["↺ → 2 notes"]);
  });
});

describe("wordsOf", () => {
  test.each([
    { name: "CustomerOrderHistory", words: ["Customer", "Order", "History"] },
    { name: "order-audit-job", words: ["order-", "audit-", "job"] },
    { name: "syncERPOrder", words: ["sync", "ERP", "Order"] },
    { name: "order_line_v2", words: ["order_", "line_", "v2"] },
  ])("breaks $name only between words", ({ name, words }) => {
    expect(wordsOf(name)).toEqual(words);
  });
});

describe("linesOf", () => {
  const fits = (line: string) => line.length <= 10;

  test.each([
    { words: ["Order"], lines: 1 },
    { words: ["Order", "Line"], lines: 1 },
    { words: ["Customer", "Order"], lines: 2 },
    { words: ["Customer", "Order", "History"], lines: 3 },
  ])("fills each line with whole words: $words", ({ words, lines }) => {
    expect(linesOf(words, fits)).toBe(lines);
  });

  test("counts a word wider than a line as the lines it is broken into", () => {
    expect(linesOf(["Administratively"], fits)).toBe(2);
  });
});

describe("route", () => {
  const size: DiagramSize = { width: 200, height: 70, gapX: 100, gapY: 10 };

  test.each([
    { labels: ["writes"], gap: 100 },
    { labels: ["read by, on delete"], gap: 40 + 100 + 4 },
  ])("leaves room before a card for $labels on one line", ({ labels, gap }) => {
    const { lefts } = route(
      {
        cards: [],
        tables: [],
        columns: 2,
        rows: labels.length,
        lines: labels.map((label, row) => ({
          from: `from${row}`,
          to: "into",
          label,
          maybe: false,
          slots: [
            { column: 0, row },
            { column: 1, row: 0 },
          ],
        })),
      },
      size,
    );
    const room = lefts[1]! - size.width;
    expect(room).toBeGreaterThanOrEqual(gap);
    expect(room).toBeLessThan(gap + 20);
  });

  test("brings lines that arrive for different reasons in apart, each with its own label", () => {
    const line = (from: string, label: string, row: number) => ({
      from,
      to: "job",
      label,
      maybe: false,
      slots: [
        { column: 0, row },
        { column: 1, row: 0 },
      ],
    });
    const diagram = {
      cards: [],
      tables: [],
      columns: 2,
      rows: 3,
      lines: [
        line("Holiday", "read by", 0),
        line("Rate", "read by", 1),
        line("trigger", "starts", 2),
      ],
    };

    expect(arrivals(diagram.lines, route(diagram, size).ends)).toEqual([
      { to: "job", label: "read by", y: 35, below: false },
      { to: "job", label: "starts", y: 43, below: true },
    ]);
  });

  test("keeps the lines of one reason together around the line that comes in level", () => {
    const line = (from: string, to: string, label: string, row: number) => ({
      from,
      to,
      label,
      maybe: false,
      slots: [
        { column: 0, row },
        { column: 1, row: to === "job" ? 0 : 1 },
      ],
    });
    const lines = [
      line("trigger", "job", "starts", 0),
      line("Holiday", "job", "read by", 1),
      line("cron", "job", "starts", 2),
      line("cron", "other", "starts", 2),
    ];
    const { ends } = route({ cards: [], tables: [], columns: 2, rows: 3, lines }, size);

    const byHeight = [0, 1, 2].toSorted((a, b) => ends[a]! - ends[b]!);
    expect(byHeight.map((i) => lines[i]!.label)).toEqual(["starts", "starts", "read by"]);
  });

  test("gives every line its own way into a box that more lines reach than it has pixels for", () => {
    const rows = Array.from({ length: 40 }, (_, row) => row);
    const lines = rows.map((row) => ({
      from: `writer${row}`,
      to: "Stock",
      label: `writes ${row}`,
      maybe: false,
      slots: [
        { column: 0, row },
        { column: 1, row: 0 },
      ],
    }));

    const { ends } = route(
      { cards: [], tables: [], columns: 2, rows: rows.length, lines },
      { ...size, height: 80 },
    );

    expect(new Set(ends).size).toBe(rows.length);
  });

  test("marks which of the steps named together is not certain", () => {
    const line = (label: string, maybe: boolean) => ({
      from: "Stock",
      to: "sync",
      label,
      maybe,
      slots: [
        { column: 0, row: 0 },
        { column: 1, row: 0 },
      ],
    });

    expect(waysOf([line("read by", false), line("on create", true)])[0]).toBe(
      "on create (maybe), read by",
    );
    expect(waysOf([line("on create", true)])).toEqual(["on create"]);
  });

  test("names lines drawn as one, from one box to another, in one label", () => {
    const line = (label: string) => ({
      from: "Stock",
      to: "sync",
      label,
      maybe: false,
      slots: [
        { column: 0, row: 0 },
        { column: 1, row: 0 },
      ],
    });
    const lines = [line("read by"), line("on create")];

    expect(waysOf(lines)).toEqual(["on create, read by", "on create, read by"]);
    expect(arrivals(lines, [35, 35])).toEqual([
      { to: "sync", label: "on create, read by", y: 35, below: false },
    ]);
  });

  test("stacks the labels under a box clear of each other when its lines arrive close", () => {
    const line = (label: string) => ({
      from: label,
      to: "sync",
      label,
      maybe: false,
      slots: [
        { column: 0, row: 0 },
        { column: 1, row: 0 },
      ],
    });

    const said = arrivals([line("writes"), line("read by"), line("starts")], [40, 48, 56]);

    expect(said.map((label) => label.y)).toEqual([40, 48, 64]);
  });

  test("moves only the ends at the selected box when it is dropped", () => {
    const line = (from: string, to: string, ...slots: [number, number][]) => ({
      from,
      to,
      label: "writes",
      maybe: false,
      slots: slots.map(([column, row]) => ({ column, row })),
    });
    const diagram = {
      cards: [{ id: "root", selected: true } as DiagramCard],
      tables: [],
      columns: 3,
      rows: 2,
      lines: [
        line("writer", "root", [0, 0], [1, 0]),
        line("root", "near", [1, 0], [2, 0]),
        line("root", "far", [1, 0], [2, 1]),
      ],
    };
    const routed = route(diagram, size);

    expect(routed.dropped(0)).toEqual(routed.paths);
    expect(routed.dropped(50)).toEqual([
      "M200 35H212V85H300",
      "M500 85H512V35H600",
      "M500 85H512V115H600",
    ]);
  });

  test("keeps a line that skips a column out of every card", () => {
    const diagram = draw(
      graph(
        [table("Order"), fn("executor", "export"), fn("workflowJob", "chunk")],
        [
          reads("executor:export", "Order"),
          reads("workflowJob:chunk", "Order"),
          edge("executor:export", "workflowJob:chunk", "start"),
        ],
      ),
      "Order",
    );
    const skipping = diagram.lines.find(
      (l) => l.from === id("Order") && l.to === "workflowJob:chunk",
    )!;
    const passed = skipping.slots[1]!;
    expect(diagram.cards.some((c) => c.column === passed.column && c.row === passed.row)).toBe(
      false,
    );
  });

  const slot = (column: number, row: number) => ({ column, row });
  const routed = (lines: [from: string, to: string, ...slots: [number, number][]][]) =>
    route(
      {
        cards: [],
        tables: [],
        columns: 3,
        rows: 6,
        lines: lines.map(([from, to, ...slots]) => ({
          from,
          to,
          label: "writes",
          maybe: false,
          slots: slots.map(([column, row]) => slot(column, row)),
        })),
      },
      size,
    );
  /** The straight pieces of a path, as the axis, where it is on the other one, and its ends. */
  const pieces = (path: string) => {
    let [x, y] = [0, 0];
    const found: [axis: "H" | "V", at: number, start: number, end: number][] = [];
    for (const [, command, a, b] of path.matchAll(/([MHV])([\d.]+)(?: ([\d.]+))?/g)) {
      const [fromX, fromY] = [x, y];
      if (command === "M") [x, y] = [Number(a), Number(b)];
      else if (command === "H") x = Number(a);
      else y = Number(a);
      if (command === "H") found.push(["H", y, Math.min(x, fromX), Math.max(x, fromX)]);
      if (command === "V") found.push(["V", x, Math.min(y, fromY), Math.max(y, fromY)]);
    }
    return found;
  };
  const share = (a: string, b: string) =>
    pieces(a).some(([axis, at, start, end]) =>
      pieces(b).some(
        (o) => o[0] === axis && o[1] === at && Math.min(end, o[3]) - Math.max(start, o[2]) > 0,
      ),
    );

  test("turns in the gap between columns", () => {
    expect(routed([["a", "b", [0, 0], [1, 1]]]).paths).toEqual(["M200 35H212V115H300"]);
  });

  test("runs straight across the slot it passes through", () => {
    expect(routed([["a", "b", [0, 0], [1, 1], [2, 1]]]).paths).toEqual([
      "M200 35H212V115H300H500H600",
    ]);
  });

  test("keeps lines of rows far apart in lanes of their own", () => {
    const { paths } = routed([
      ["a", "x", [0, 0], [1, 5]],
      ["b", "y", [0, 4], [1, 1]],
    ]);
    expect(share(paths[0]!, paths[1]!)).toBe(false);
  });

  test("does not run a line into a card over the start of another line", () => {
    const { paths } = routed([
      ["a", "x", [0, 0], [1, 3]],
      ["b", "y", [0, 1], [1, 0]],
    ]);
    expect(share(paths[0]!, paths[1]!)).toBe(false);
  });

  test("keeps two lines that swap rows apart", () => {
    const { paths } = routed([
      ["a", "x", [0, 0], [1, 1]],
      ["b", "y", [0, 1], [1, 0]],
    ]);
    expect(share(paths[0]!, paths[1]!)).toBe(false);
  });

  test("enters a card below the line its label sits on", () => {
    const into = Array.from({ length: 7 }, (_, i) => [`from${i}`, `other${i}`] as const);
    const { paths } = routed(
      into.flatMap(([from, other], i): Parameters<typeof routed>[0] => [
        [from, "x", [0, i], [1, 0]],
        [from, other, [0, i], [1, i + 1]],
      ]),
    );
    const entries = paths
      .filter((_, i) => i % 2 === 0)
      .map(
        (path) =>
          pieces(path)
            .filter(([axis]) => axis === "H")
            .at(-1)![1],
      );
    expect(new Set(entries).size).toBe(7);
    expect(Math.min(...entries)).toBe(35);
    expect(Math.max(...entries)).toBeLessThan(70);
  });

  test("does not level a line into a card with a line that leaves beside it", () => {
    const { paths } = routed([
      ["a", "x", [0, 0], [1, 1]],
      ["b", "y", [0, 1], [1, 2]],
    ]);
    const [into, out] = paths.map((path) => pieces(path).filter(([axis]) => axis === "H"));
    expect(into!.at(-1)![1]).not.toBe(out![0]![1]);
  });

  test("draws the lines from several boxes to the same box as one", () => {
    const { paths } = routed([
      ["a", "x", [0, 1], [1, 0]],
      ["b", "x", [0, 2], [1, 0]],
    ]);
    const turns = paths.map((path) => pieces(path).find(([axis]) => axis === "V")![1]);
    expect(turns[0]).toBe(turns[1]);
  });

  test("runs lines over each other only when their boxes lead to the same boxes", () => {
    const rows: Record<string, number> = { a: 0, b: 1, c: 2, d: 3, w: 0, x: 1, y: 2, z: 3 };
    const links = ["ax", "ay", "bx", "cy", "cz", "dz", "dw", "bz"];
    const { paths } = routed(
      links.map(([from, to]) => [from!, to!, [0, rows[from!]!], [1, rows[to!]!]]),
    );
    const leadsTo = (from: string) =>
      links
        .filter((link) => link.startsWith(from))
        .map((link) => link[1])
        .toSorted()
        .join();
    const mixed = links.flatMap((link, i) =>
      links.flatMap((other, j) =>
        i < j &&
        link[0] !== other[0] &&
        leadsTo(link[0]!) !== leadsTo(other[0]!) &&
        share(paths[i]!, paths[j]!)
          ? [`${link} over ${other}`]
          : [],
      ),
    );
    expect(mixed).toEqual([]);
  });

  test("widens only the gap that holds many lanes", () => {
    const many = Array.from(
      { length: 12 },
      (_, i): [string, string, [number, number], [number, number]] => [
        `from${i}`,
        `to${i}`,
        [1, i],
        [2, (i + 6) % 12],
      ],
    );
    const { lefts } = routed([["a", "b", [0, 0], [1, 0]], ...many]);
    expect(lefts[1]! - lefts[0]!).toBe(size.width + size.gapX);
    expect(lefts[2]! - lefts[1]!).toBeGreaterThan(size.width + size.gapX);
  });
});

describe("buildDiagram of a function", () => {
  const nodes = [
    table("Order"),
    table("Stock"),
    fn("resolver", "request"),
    fn("executor", "reserve"),
    fn("executor", "notify"),
  ];
  const edges = [
    edge("executor:reserve", "resolver:request", "trigger"),
    reads("executor:reserve", "Order"),
    reads("executor:reserve", "Stock"),
    writes("executor:reserve", "Stock"),
    edge("executor:reserve", "executor:notify", "start"),
  ];
  const of = (g: AppGraph, node: string) => buildDiagram(g, node, new Set(), UNLIMITED);

  test("puts what starts it and what it takes in before it, and its results after", () => {
    const diagram = of(graph(nodes, edges), "executor:reserve");
    expect(card(diagram, "reserve")?.selected).toBe(true);
    const at = card(diagram, "reserve")!.column;
    expect(card(diagram, "request")!.column).toBe(at - 1);
    expect(card(diagram, "Order")!.column).toBe(at - 1);
    expect(card(diagram, "notify")!.column).toBe(at + 1);
  });

  test("shows a table it reads and writes on both sides", () => {
    const diagram = of(graph(nodes, edges), "executor:reserve");
    const at = card(diagram, "reserve")!.column;
    expect(diagram.cards.filter((c) => c.name === "Stock").map((c) => c.column)).toEqual([
      at - 1,
      at + 1,
    ]);
  });

  test("shows what a function that picks one of several runs", () => {
    const diagram = of(
      graph(
        [table("Invoice"), fn("executor", "bill"), fn("executor", "pay"), fn("executor", "any")],
        [
          writes("executor:bill", "Invoice", "executors/bill.ts"),
          writes("executor:any", "Invoice", "executors/bill.ts"),
          reads("executor:any", "Invoice", "executors/pay.ts"),
        ],
      ),
      "executor:any",
    );
    expect(lines(diagram)).toEqual(["any > bill", "any > pay", "bill > Invoice"]);
    expect(card(diagram, "bill")?.notes).toEqual([]);
    expect(diagram.lines.filter((l) => l.label === "runs one of").map((l) => l.maybe)).toEqual([
      true,
      true,
    ]);
  });
});

const asShown = (g: AppGraph, root: string, steps = 2) =>
  buildDiagram(g, root, new Set(), { steps, fan: 6, page: 20, expanded: new Map() });

describe("buildDiagram steps from before the table to after it", () => {
  test("notes a start of a function that reads the table by one that writes it", () => {
    const g = graph(
      [table("Order"), fn("resolver", "create"), fn("workflowJob", "ship")],
      [
        writes("resolver:create", "Order"),
        edge("resolver:create", "workflowJob:ship", "start"),
        reads("workflowJob:ship", "Order"),
      ],
    );

    expect(card(asShown(g, "main/Order"), "create")?.notes).toContain("→ starts ship");
  });

  test("notes what a folded read-writer writes on the card before the table", () => {
    const readers = ["a", "b", "c", "d", "e", "f"].map((name) => fn("executor", name));
    const g = graph(
      [table("Order"), table("AuditLog"), fn("resolver", "update"), ...readers],
      [
        ...readers.map((reader) => reads(reader.id, "Order")),
        writes("executor:a", "AuditLog"),
        reads("resolver:update", "Order"),
        writes("resolver:update", "Order"),
        writes("resolver:update", "AuditLog"),
      ],
    );

    expect(card(asShown(g, "main/Order"), "update")?.notes).toContain("→ writes AuditLog");
  });

  test("notes that a table drawn before is read by a function after", () => {
    const g = graph(
      [table("Order"), table("Cart"), fn("resolver", "create"), fn("resolver", "ship")],
      [
        reads("resolver:create", "Cart"),
        writes("resolver:create", "Order"),
        reads("resolver:ship", "Order"),
        reads("resolver:ship", "Cart"),
      ],
    );

    expect(card(asShown(g, "main/Order"), "Cart")?.notes).toContain("→ read by ship");
  });
});

describe("buildDiagram of a function that picks between others", () => {
  const nodes = [
    table("Order"),
    table("Invoice"),
    table("Audit"),
    fn("executor", "bill"),
    fn("executor", "pay"),
    fn("executor", "from-screen"),
    fn("workflowJob", "ledger"),
  ];
  const picking = [
    reads("executor:bill", "Order", "executors/bill.ts"),
    reads("executor:pay", "Order", "executors/pay.ts"),
    reads("executor:from-screen", "Order", "executors/bill.ts"),
    reads("executor:from-screen", "Order", "executors/pay.ts"),
  ];

  test("keeps what it writes through a file that none of those it picks from has", () => {
    const g = graph(nodes, [...picking, writes("executor:from-screen", "Audit", "lib/audit.ts")]);
    const diagram = asShown(g, "executor:from-screen");

    expect(maybes(diagram)).toContain("from-screen > Audit");
  });

  test("keeps what it reads through a file that none of those it picks from has", () => {
    const g = graph(nodes, [...picking, reads("executor:from-screen", "Invoice", "lib/audit.ts")]);
    const diagram = asShown(g, "executor:from-screen");

    expect(maybes(diagram)).toContain("Invoice > from-screen");
  });

  test("is certain of a start in its own file", () => {
    const g = graph(nodes, [
      ...picking,
      edge("executor:from-screen", "workflowJob:ledger", "start", "executors/from-screen.ts"),
    ]);
    const diagram = asShown(g, "executor:from-screen");

    expect(diagram.lines.find((l) => l.to === "workflowJob:ledger")).toMatchObject({
      label: "starts",
      maybe: false,
    });
  });
});

describe("buildDiagram what starts an executor no line leads to", () => {
  interface Trigger {
    attrs: Record<string, string>;
    to: string;
    meta: string;
  }

  test.each<Trigger>([
    {
      attrs: { trigger: "record", triggerDetail: "tailordb.type_record.created" },
      to: id("Invoice"),
      meta: "Executor · on create of Invoice",
    },
    { attrs: { trigger: "resolver" }, to: "resolver:place", meta: "Executor · after place" },
    {
      attrs: {
        trigger: "workflow",
        triggerDetail: "workflow.workflow_execution.started",
      },
      to: "workflow:billing",
      meta: "Executor · on start of billing",
    },
  ])("says $meta", ({ attrs, to, meta }: Trigger) => {
    const g = graph(
      [
        table("Order"),
        table("Invoice"),
        fn("resolver", "place"),
        { id: "workflow:billing", kind: "workflow", name: "billing" },
        fn("executor", "watch", { attrs }),
      ],
      [reads("executor:watch", "Order"), edge("executor:watch", to, "trigger")],
    );

    expect(card(asShown(g, "main/Order"), "watch")?.meta).toBe(meta);
  });
});

describe("buildDiagram an executor on something outside the application", () => {
  interface Outside {
    attrs: Record<string, string>;
    meta: string;
  }

  test.each<Outside>([
    {
      attrs: { trigger: "record", triggerDetail: "tailordb.type_record.created" },
      meta: "Executor · table change",
    },
    { attrs: { trigger: "resolver" }, meta: "Executor · resolver run" },
    {
      attrs: { trigger: "workflow", triggerDetail: "workflow.workflow_execution.completed" },
      meta: "Executor · workflow run",
    },
  ])("says $meta on its box", ({ attrs, meta }: Outside) => {
    const alone = graph([fn("executor", "watch", { attrs })], []);
    const diagram = buildDiagram(alone, "executor:watch", new Set(), UNLIMITED);

    expect(card(diagram, "watch")?.meta).toBe(meta);
    expect(isBare(diagram)).toBe(false);
  });
});

describe("buildDiagram trigger lines of a table whose writer is folded", () => {
  test("is already a maybe before the writer is drawn", () => {
    const g = graph(
      [table("Order"), fn("resolver", "place"), recordExecutor("watch", "created")],
      [writes("resolver:place", "Order"), onChange("executor:watch", "Order")],
    );
    const diagram = asShown(g, "executor:watch", 1);

    expect(diagram.cards.map((c) => c.name)).not.toContain("place");
    expect(maybes(diagram)).toContain("Order > watch");
  });
});

describe("standsAlone", () => {
  test("is true for a table that no function reads or writes, whatever it is for", () => {
    const described = graph([{ ...table("Order"), description: "Orders placed" }], []);
    const diagram = draw(described, "Order");

    expect(standsAlone(diagram)).toBe(true);
    expect(isBare(diagram)).toBe(false);
  });

  test("is false once a function reads it", () => {
    const read = graph([table("Order"), fn("resolver", "list")], [reads("resolver:list", "Order")]);

    expect(standsAlone(draw(read, "Order"))).toBe(false);
  });
});

describe("buildDiagram a function that does not run code", () => {
  test("a function that does not run code claims nothing it does not do", () => {
    const g = graph(
      [fn("executor", "sync", { attrs: { operation: "graphql", runsCode: false } })],
      [],
    );
    const diagram = buildDiagram(g, "executor:sync", new Set(), UNLIMITED);

    expect(standsAlone(diagram)).toBe(false);
    expect(diagram.cards.map((c) => c.name)).toEqual(["sync"]);
  });
});

describe("isBare", () => {
  const selfStarting = graph(
    [fn("workflowJob", "retry")],
    [edge("workflowJob:retry", "workflowJob:retry", "start")],
  );

  test("is false for one box that says it starts itself", () => {
    expect(isBare(buildDiagram(selfStarting, "workflowJob:retry", new Set(), UNLIMITED))).toBe(
      false,
    );
  });

  interface Alone {
    says: string;
    attrs: Record<string, string>;
    description: string | undefined;
  }

  test.each<Alone>([
    {
      says: "when it runs",
      attrs: { trigger: "schedule", triggerDetail: "0 3 * * * UTC" },
      description: undefined,
    },
    { says: "what it is for", attrs: {}, description: "Sends the nightly report" },
  ])("is false for one box that says $says", ({ attrs, description }: Alone) => {
    const alone = graph([{ ...fn("executor", "report", { attrs }), description }], []);

    expect(isBare(buildDiagram(alone, "executor:report", new Set(), UNLIMITED))).toBe(false);
  });

  test("is true for one box with nothing to say", () => {
    const alone = graph([table("Order")], []);

    expect(isBare(draw(alone, "Order"))).toBe(true);
  });
});

describe("connections", () => {
  test("says in words what each line joins, and which are not certain", () => {
    const watched = graph(
      [table("Order"), recordExecutor("watch", "created"), fn("resolver", "place")],
      [writes("resolver:place", "Order"), onChange("executor:watch", "Order")],
    );

    expect(connections(draw(watched, "Order")).toSorted()).toEqual([
      "Order, on create: watch (maybe)",
      "place writes Order",
    ]);
  });
});

describe("closedRoom", () => {
  const more = { key: "k", hidden: 1, opened: 0 };
  const one = { after: more };
  const both = { before: more, after: more };

  test.each([
    ["a short name and buttons on one side", one, 1, 2],
    ["a long name and buttons on one side", one, 2, 1],
    ["a short name between buttons", both, 1, 1],
    ["a long name between buttons", both, 2, 0],
  ])("leaves lines of notes for %s", (_, card, nameLines, notes) => {
    expect(closedRoom(card, nameLines)).toBe(notes);
  });
});
