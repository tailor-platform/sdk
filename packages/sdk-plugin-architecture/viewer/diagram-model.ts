import { eventsOf, mainJobOf, tableKey } from "./flow-model";
import { count, edgesOut, indexGraph, KIND_LABELS, push, type GraphIndex } from "./graph";
import { RECORD_EVENTS } from "./model";
import type { AppGraph, GraphEdge, GraphNode, NodeKind } from "@tailor-platform/sdk/cli";

/** A place in the diagram's grid. */
interface Slot {
  column: number;
  row: number;
}

export interface DiagramCard extends Slot {
  /** Unique in the diagram; a function drawn on both sides of the table has two cards. */
  id: string;
  node: string;
  kind: NodeKind;
  name: string;
  /** Kind of the node, with what runs it when nothing in the diagram does. */
  meta: string;
  notes: string[];
  /** The notes again, saying how many of what each names, for where the names do not fit. */
  briefs: string[];
  /** What its definition says it is for. */
  description?: string;
  selected: boolean;
  /** Steps before the card that can be drawn or hidden again. */
  before?: Toggle;
  /** Steps after the card that can be drawn or hidden again. */
  after?: Toggle;
}

interface Toggle {
  /** What the card goes by in `expanded`. */
  key: string;
  /** Next steps that are not drawn. */
  hidden: number;
  /** Times more next steps were asked for, which removing the key from `expanded` takes back. */
  opened: number;
}

/** How far from the table the diagram draws. */
export interface DiagramLimit {
  /** Steps drawn on each side of the table. */
  steps: number;
  /** Next steps drawn from one card. */
  fan: number;
  /** Next steps added to a card each time it is opened. */
  page: number;
  /** Times each card was opened, by `Toggle.key`. */
  expanded: ReadonlyMap<string, number>;
}

interface DiagramLine {
  from: string;
  to: string;
  label: string;
  /** The step may not happen: only some writes run it, or the analysis cannot tell which code does. */
  maybe: boolean;
  /** The card it leaves, an empty slot in each column it passes, and the card it reaches. */
  slots: Slot[];
}

export interface Diagram {
  cards: DiagramCard[];
  lines: DiagramLine[];
  /** Tables that can be left out of the flow, or brought back into it. */
  tables: { key: string; name: string; included: boolean }[];
  columns: number;
  rows: number;
  /** The selection does not run code the analysis reads, so no line says nothing of what it does. */
  unread?: boolean;
}

/** Pixel size of a card and of the gaps between cards. */
export interface DiagramSize {
  width: number;
  height: number;
  gapX: number;
  gapY: number;
}

interface Step {
  from: string;
  to: string;
  verb: "read" | "writes" | "starts" | "on change" | "after" | "runs" | "user profile";
  /** The file whose code reads, writes or starts. */
  file?: string;
  /** The analysis cannot tell whether a run takes this step. */
  maybe?: boolean;
}

const FUNCTION_KINDS = new Set<NodeKind>(["resolver", "executor", "workflowJob", "authHook"]);
const CHANGE_EVENTS = ["created", "updated", "deleted"];
/** Odd, so the last sweep places each column by what leads into it. */
const SWEEPS = 5;
/** Marks the card after the table of a function that reads and writes it. */
const AFTER = "\tafter";
/** Marks the card before a function of a table it reads and writes. */
const BEFORE = "\tbefore";
/** Marks the card before the table of a node that a click also drew after it. */
const AGAIN = "\tagain";
const WORKFLOW_EVENT_NAMES: Record<string, string> = {
  started: "start",
  completed: "completion",
  retried: "retry",
  resumed: "resume",
  wait_started: "wait start",
  wait_resolved: "wait resolved",
};
/** What starts an executor where no line says so. */
const TRIGGER_NAMES: Record<string, string> = {
  schedule: "schedule",
  incomingWebhook: "webhook",
  idp: "IdP user event",
  auth: "access token event",
  // Said when what it runs on is outside the application, and so not in the graph.
  record: "table change",
  resolver: "resolver run",
};

/** The function a start or trigger reaches: a workflow stands for the job it starts with. */
function runnerOf(g: GraphIndex, id: string): string | undefined {
  const node = g.nodes.get(id);
  return node?.kind === "workflow" ? mainJobOf(g, node)?.id : node?.id;
}

/**
 * The workflows that executors watch as a whole. Each is drawn as a box of its own before the job
 * it starts with, as their events are not those of any one job.
 */
function watchedWorkflows(g: GraphIndex): Set<string> {
  const watched = g.edges.filter((edge) => {
    const detail = g.nodes.get(edge.from)?.attrs?.triggerDetail;
    return (
      edge.relation === "trigger" &&
      g.nodes.get(edge.to)?.kind === "workflow" &&
      typeof detail === "string" &&
      !detail.includes(".job_execution.")
    );
  });
  return new Set(watched.map((edge) => edge.to));
}

function stepOf(g: GraphIndex, edge: GraphEdge, watched: Set<string>): Step | undefined {
  const endOf = (id: string) => (watched.has(id) ? id : runnerOf(g, id));
  const from = endOf(edge.from);
  const to = endOf(edge.to);
  if (from === undefined || to === undefined) return undefined;
  const file = edge.source?.file;
  if (edge.relation === "read" || edge.relation === "readSecret") {
    return { from: to, to: from, verb: "read", file };
  }
  if (edge.relation === "userProfile") return { from: to, to: from, verb: "user profile" };
  if (edge.relation === "write") return { from, to, verb: "writes", file };
  if (edge.relation === "start" || edge.relation === "invoke") {
    return { from, to, verb: "starts", file };
  }
  if (edge.relation !== "trigger") return undefined;
  const source = g.nodes.get(to);
  if (source?.kind === "tailordbType") return { from: to, to: from, verb: "on change" };
  if (source && (FUNCTION_KINDS.has(source.kind) || source.kind === "workflow")) {
    return { from: to, to: from, verb: "after" };
  }
  return undefined;
}

/** The jobs of a workflow: the one it starts with and those reached from it by starting others. */
function jobsOf(g: GraphIndex, workflow: GraphNode): string[] {
  const main = mainJobOf(g, workflow);
  const jobs = new Set(main ? [main.id] : []);
  for (const job of jobs) {
    for (const edge of edgesOut(g, job, "start")) {
      if (g.nodes.get(edge.to)?.kind === "workflowJob") jobs.add(edge.to);
    }
  }
  return [...jobs];
}

/**
 * The steps an edge stands for. An executor on the job events of a workflow runs after any of its
 * jobs, not only after the one the workflow starts with.
 */
function stepsFrom(
  g: GraphIndex,
  edge: GraphEdge,
  shared: Set<string>,
  watched: Set<string>,
): Step[] {
  const executor = g.nodes.get(edge.from);
  const workflow = g.nodes.get(edge.to);
  const detail = executor?.attrs?.triggerDetail;
  const onWorkflow = edge.relation === "trigger" && workflow?.kind === "workflow";
  const onJobs = onWorkflow && typeof detail === "string" && detail.includes(".job_execution.");
  const steps: Step[] = onJobs
    ? jobsOf(g, workflow).map((job) => ({ from: job, to: edge.from, verb: "after" }))
    : [stepOf(g, edge, watched) ?? []].flat();
  // A job another workflow runs too does not set the executor off when that one runs it.
  return onWorkflow
    ? steps.map((step) => (shared.has(step.from) ? { ...step, maybe: true } : step))
    : steps;
}

/** The jobs that more than one workflow runs. */
function sharedJobs(g: GraphIndex): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const node of g.nodes.values()) {
    if (node.kind !== "workflow") continue;
    for (const job of jobsOf(g, node)) (seen.has(job) ? shared : seen).add(job);
  }
  return shared;
}

/**
 * Functions that run the code of two or more other files that define functions, such as one that
 * picks one of several jobs by an argument, with what they run. The analysis cannot tell which one
 * a call runs, so what such code does is drawn as a maybe.
 */
function dispatchersOf(g: GraphIndex, steps: Step[]) {
  const definedIn = new Map<string, string[]>();
  for (const node of g.nodes.values()) {
    if (FUNCTION_KINDS.has(node.kind) && node.source) push(definedIn, node.source.file, node.id);
  }
  const dispatchers = new Map<string, Set<string>>();
  for (const node of g.nodes.values()) {
    if (!FUNCTION_KINDS.has(node.kind)) continue;
    const leadingTo = (id: string) =>
      steps.filter((s) => s.to === id && s.verb !== "read" && s.verb !== "on change");
    const starters = new Set(
      leadingTo(node.id)
        // What starts a workflow starts its main job through the workflow's own box.
        .flatMap((step) =>
          g.nodes.get(step.from)?.kind === "workflow" ? leadingTo(step.from) : [step],
        )
        .map((step) => g.nodes.get(step.from)?.source?.file),
    );
    const files = new Set(
      (g.outgoing.get(node.id) ?? []).flatMap((edge) => {
        const file = edge.source?.file;
        const borrowed =
          (edge.relation === "read" || edge.relation === "write") &&
          file !== undefined &&
          file !== node.source?.file &&
          !starters.has(file) &&
          definedIn.has(file);
        return borrowed ? [file] : [];
      }),
    );
    if (files.size < 2) continue;
    const runs = new Set([...files].flatMap((file) => definedIn.get(file) ?? []));
    for (const step of steps) {
      const elsewhere = step.file !== undefined && step.file !== node.source?.file;
      if (step.from === node.id && step.verb === "starts" && elsewhere) runs.add(step.to);
    }
    runs.delete(node.id);
    dispatchers.set(node.id, runs);
  }
  return dispatchers;
}

/** What to count nodes of these kinds as. */
function nounOf(kinds: NodeKind[]): string {
  if (kinds.every((kind) => kind === "tailordbType")) return "table";
  return kinds.every((kind) => kind === "executor") ? "executor" : "function";
}

function nodeIdOf(key: string): string {
  return key.split(/[\t\n]/)[0]!;
}

/**
 * Put a function that reads and writes the table before it, where what starts it and what it takes
 * in show. One with other results is drawn a second time after the table, leading to those.
 */
function splitReadWriters(steps: Step[], table: string) {
  const writers = new Set(steps.flatMap((s) => (s.to === table ? [s.from] : [])));
  const both = new Set(
    steps.flatMap((s) =>
      s.from === table && s.verb === "read" && writers.has(s.to) ? [s.to] : [],
    ),
  );
  const twice = new Set(steps.flatMap((s) => (both.has(s.from) && s.to !== table ? [s.from] : [])));
  const split = steps.flatMap((step): Step[] => {
    if (step.from === table && step.verb === "read" && both.has(step.to)) {
      return twice.has(step.to) ? [{ ...step, to: step.to + AFTER }] : [];
    }
    if (!twice.has(step.from)) return [step];
    const later = { ...step, from: step.from + AFTER };
    return step.to === table ? [step, later] : [later];
  });
  return { split, both, twice };
}

/**
 * The steps with each function split in two made one again, for what is before the table: only the
 * half that reads it belongs after it, and that half may be folded away.
 */
function joinedHalves(steps: Step[], table: string): Step[] {
  const whole = (id: string) => (id.endsWith(AFTER) ? id.slice(0, -AFTER.length) : id);
  const joined = new Map<string, Step>();
  for (const step of steps) {
    if (step.from === table && step.to.endsWith(AFTER)) continue;
    const one = { ...step, from: whole(step.from), to: whole(step.to) };
    joined.set(`${one.from}\n${one.to}\n${one.verb}`, one);
  }
  return [...joined.values()];
}

/**
 * The part of the flow on one side of the table that is drawn: the nodes within a few steps, the
 * steps among them, and for each node what can be opened or closed.
 */
function within(
  root: string,
  side: "to" | "from",
  next: Map<string, Step[]>,
  skip: (id: string) => boolean,
  limit: DiagramLimit,
  nameOf: (id: string) => string,
  always: (id: string) => boolean,
) {
  const neighbors = (id: string) =>
    [...new Set((next.get(id) ?? []).map((step) => step[side]))]
      .filter((to) => !skip(to))
      .toSorted((a, b) => nameOf(a).localeCompare(nameOf(b)));
  const distance = new Map([[root, 0]]);
  const queue = [root];
  const byDefault = (id: string) => (distance.get(id)! < limit.steps ? limit.fan : 0);
  for (const id of queue) {
    const all = neighbors(id);
    const kept = all.filter(always);
    const added = (limit.expanded.get(`${side}:${id}`) ?? 0) * limit.page;
    const others = all.filter((to) => !always(to)).slice(0, byDefault(id) + added);
    for (const to of [...kept, ...others]) {
      if (distance.has(to)) continue;
      distance.set(to, distance.get(id)! + 1);
      queue.push(to);
    }
  }
  const included = new Set(queue);
  const among = queue.flatMap((id) =>
    (next.get(id) ?? []).filter((step) => included.has(step[side])),
  );
  const { drawn, noted } = fit(side, among, distance);
  const steps = new Map<string, Step[]>();
  for (const step of drawn) push(steps, side === "to" ? step.from : step.to, step);
  const toggles = new Map<string, Toggle>();
  for (const id of queue) {
    const key = `${side}:${id}`;
    const all = neighbors(id);
    const hidden = all.filter((to) => !included.has(to)).length;
    const opened = limit.expanded.get(key) ?? 0;
    if (hidden > 0 || (opened > 0 && all.length > byDefault(id))) {
      toggles.set(id, { key, hidden, opened });
    }
  }
  return { included, steps, noted, toggles };
}

/**
 * Cards a few steps away may still be joined by long chains among themselves, which would stretch
 * the diagram far past those steps. Besides the shortest way to each card, draw a step only when it
 * leaves the cards where they are, or is a start that moves one at most one column past the
 * farthest, and note the others on the card they leave.
 */
function fit(side: "to" | "from", steps: Step[], distance: Map<string, number>) {
  const near = side === "to" ? "from" : "to";
  const depth = new Map(distance);
  const last = Math.max(...distance.values()) + 1;
  const onward = new Map<string, string[]>();
  const drawn: Step[] = [];
  const noted: { step: Step; loop: boolean }[] = [];
  const shortestFirst = steps.toSorted(
    (a, b) =>
      Number(distance.get(a[side])! <= distance.get(a[near])!) -
        Number(distance.get(b[side])! <= distance.get(b[near])!) ||
      distance.get(a[near])! - distance.get(b[near])!,
  );
  for (const step of shortestFirst) {
    const from = step[near];
    const to = step[side];
    const moved = new Map([[to, Math.max(depth.get(to)!, depth.get(from)! + 1)]]);
    let loop = from === to;
    // Only a start orders two functions; other steps must not push a card away from the table.
    const pushes =
      step.verb !== "starts" && step.verb !== "after" && moved.get(to)! > depth.get(to)!;
    let long = false;
    const pending = [to];
    while (!loop && pending.length > 0) {
      const id = pending.pop()!;
      const at = moved.get(id)!;
      long ||= at > last;
      for (const child of onward.get(id) ?? []) {
        if (child === from) loop = true;
        else if ((moved.get(child) ?? depth.get(child)!) <= at) {
          moved.set(child, at + 1);
          pending.push(child);
        }
      }
    }
    if (loop || long || pushes) {
      noted.push({ step, loop });
      continue;
    }
    for (const [id, at] of moved) depth.set(id, at);
    push(onward, from, to);
    drawn.push(step);
  }
  return { drawn, noted };
}

/**
 * Walk the steps away from `root`, and give each node reached the length of its longest path.
 * A step back onto the path being walked is a loop, and is set aside.
 */
function walk(root: string, next: (id: string) => [id: string, step: Step][]) {
  const state = new Map<string, "walking" | "done">();
  const order: string[] = [];
  const kept: Step[] = [];
  const loops: Step[] = [];
  const onward = new Map<string, string[]>();
  const visit = (id: string) => {
    state.set(id, "walking");
    for (const [to, step] of next(id)) {
      if (state.get(to) === "walking") loops.push(step);
      else {
        kept.push(step);
        push(onward, id, to);
        if (!state.has(to)) visit(to);
      }
    }
    state.set(id, "done");
    order.push(id);
  };
  visit(root);
  const depth = new Map([[root, 0]]);
  for (const id of order.toReversed()) {
    for (const to of onward.get(id) ?? []) {
      depth.set(to, Math.max(depth.get(to) ?? 0, (depth.get(id) ?? 0) + 1));
    }
  }
  return { depth, kept, loops };
}

/** What sets an executor off, in words. */
function triggerOf(g: GraphIndex, executor: GraphNode): string | undefined {
  const trigger = executor.attrs?.trigger;
  if (typeof trigger !== "string") return undefined;
  const detail = executor.attrs?.triggerDetail;
  // The times of a schedule say more than the word does.
  if (trigger === "schedule" && typeof detail === "string") return detail;
  const id = g.outgoing.get(executor.id)?.find((edge) => edge.relation === "trigger")?.to;
  const source = id === undefined ? undefined : g.nodes.get(id);
  if (!source) return TRIGGER_NAMES[trigger];
  if (trigger === "record") return `${changeLabel(executor)} of ${source.name}`;
  if (trigger === "resolver") return `after ${source.name}`;
  if (trigger === "workflow") {
    const events = workflowEventLabel(executor);
    return events ? `${events} of ${source.name}` : `after a job of ${source.name}`;
  }
  return TRIGGER_NAMES[trigger];
}

function metaOf(g: GraphIndex, node: GraphNode, started: boolean): string {
  const kind = KIND_LABELS[node.kind];
  if (started) return kind;
  if (node.kind === "executor") {
    const trigger = triggerOf(g, node);
    return trigger === undefined ? kind : `${kind} · ${trigger}`;
  }
  const operation = node.attrs?.operation;
  return node.kind === "resolver" && typeof operation === "string"
    ? `${kind} · ${operation}`
    : kind;
}

/** Which events of a workflow or its jobs an executor runs on, when it runs on those only. */
function workflowEventLabel(executor: GraphNode | undefined): string | undefined {
  const detail = executor?.attrs?.triggerDetail;
  if (typeof detail !== "string") return undefined;
  const events = detail.split(",");
  if (!events.every((event) => event.includes(".workflow_execution."))) return undefined;
  const names = events.map((event) => {
    const name = event.slice(event.lastIndexOf(".") + 1);
    const job = event.includes(".job_execution.") ? "job " : "";
    return `${job}${WORKFLOW_EVENT_NAMES[name] ?? name}`;
  });
  return `on ${names.join(", ")}`;
}

function labelOf(g: GraphIndex, step: Step): string {
  if (step.verb === "read") return "read by";
  if (step.verb === "runs") return "runs one of";
  const executor = g.nodes.get(nodeIdOf(step.to));
  if (step.verb === "after") return workflowEventLabel(executor) ?? step.verb;
  if (step.verb !== "on change") return step.verb;
  return changeLabel(executor);
}

/** Which changes of a table an executor runs on. */
function changeLabel(executor: GraphNode | undefined): string {
  const events = executor ? eventsOf(executor) : [];
  const names = events.map((event) => RECORD_EVENTS[event] ?? event);
  return names.length === 0 || names.length === CHANGE_EVENTS.length
    ? "on change"
    : `on ${names.join(", ")}`;
}

function runsOnEveryChange(g: GraphIndex, executor: string): boolean {
  const node = g.nodes.get(nodeIdOf(executor));
  const events = node ? eventsOf(node) : [];
  return events.length === 0 || CHANGE_EVENTS.every((event) => events.includes(event));
}

/**
 * Draw a table that the selected function reads and writes on both sides of it, with what else
 * writes the table before the one it reads.
 */
function splitOwnTables(steps: Step[], fn: string) {
  const written = new Set(
    steps.flatMap((s) => (s.from === fn && s.verb === "writes" ? [s.to] : [])),
  );
  const both = new Set(
    steps.flatMap((s) => (s.to === fn && s.verb === "read" && written.has(s.from) ? [s.from] : [])),
  );
  return steps.flatMap((step): Step[] => {
    if (step.to === fn && both.has(step.from)) {
      const input = { ...step, from: step.from + BEFORE };
      // The write on the other side still leads back here, so that side keeps the trigger.
      return step.verb === "read" ? [input] : [input, step];
    }
    if (step.from !== fn && both.has(step.to)) return [step, { ...step, to: step.to + BEFORE }];
    return [step];
  });
}

/**
 * Order the slots of each column by where the slots they join sit, sweeping right and left in
 * turn, so lines cross less and run close to the cards they join.
 */
function rowsOf(
  columns: string[][],
  left: Map<string, string[]>,
  right: Map<string, string[]>,
  nameOf: (key: string) => string,
): Map<string, number> {
  const rows = new Map<string, number>();
  const place = (keys: string[]) => {
    for (const [row, key] of keys.entries()) rows.set(key, row);
  };
  for (const keys of columns) place(keys.toSorted((a, b) => nameOf(a).localeCompare(nameOf(b))));
  for (let sweep = 0; sweep < SWEEPS; sweep++) {
    const forward = sweep % 2 === 0;
    const side = forward ? left : right;
    for (const keys of forward ? columns : columns.toReversed()) {
      const mean = (key: string) => {
        const joined = side.get(key);
        if (!joined) return rows.get(key)!;
        return joined.reduce((sum, other) => sum + rows.get(other)!, 0) / joined.length;
      };
      place(keys.toSorted((a, b) => mean(a) - mean(b) || rows.get(a)! - rows.get(b)!));
    }
  }
  return rows;
}

/** One side of the flow with the cards of these nodes told apart from their cards on the other. */
function renamed(side: ReturnType<typeof within>, nodes: Set<string>): ReturnType<typeof within> {
  const as = (id: string) => (nodes.has(id) ? id + AGAIN : id);
  const step = (one: Step) => ({ ...one, from: as(one.from), to: as(one.to) });
  return {
    included: new Set([...side.included].map(as)),
    steps: new Map([...side.steps].map(([id, steps]) => [as(id), steps.map(step)])),
    noted: side.noted.map((one) => ({ ...one, step: step(one.step) })),
    toggles: new Map([...side.toggles].map(([id, toggle]) => [as(id), toggle])),
  };
}

/** The nodes that steps lead to from `root`, or lead from to it. */
function reached(root: string, steps: Step[], near: "from" | "to"): Set<string> {
  const far = near === "from" ? "to" : "from";
  const next = new Map<string, string[]>();
  for (const step of steps) push(next, step[near], step[far]);
  const seen = new Set([root]);
  for (const id of seen) for (const to of next.get(id) ?? []) seen.add(to);
  return seen;
}

/**
 * Lay out what leads into a table or function and what follows from it, as far as the limit says.
 * @param graph - Application graph
 * @param selected - Key of the selected table, as `tableKey` returns it, or id of a function
 * @param leftOut - Keys of the tables the flow does not pass through
 * @param limit - How far from the table it draws
 * @returns Cards and lines on a grid: inputs to the left of the selection, what follows to the right
 */
export function buildDiagram(
  graph: AppGraph,
  selected: string,
  leftOut: Set<string>,
  limit: DiagramLimit,
): Diagram {
  const g = indexGraph(graph);
  const root = g.nodes.has(selected)
    ? runnerOf(g, selected)
    : [...g.nodes.values()].find(
        (node) => node.kind === "tailordbType" && tableKey(node.id) === selected,
      )?.id;
  if (root === undefined) return { cards: [], lines: [], tables: [], columns: 0, rows: 0 };

  const shared = sharedJobs(g);
  const watched = watchedWorkflows(g);
  const all = g.edges.flatMap((edge) => stepsFrom(g, edge, shared, watched));
  for (const id of watched) {
    const main = mainJobOf(g, g.nodes.get(id)!);
    if (main) all.push({ from: id, to: main.id, verb: "starts" });
  }
  const dispatchers = dispatchersOf(g, all);
  const isLeftOut = (id: string) =>
    id !== root && g.nodes.get(id)?.kind === "tailordbType" && leftOut.has(tableKey(id));
  // What a dispatcher does outside its own file may come from any of the code it picks between.
  const elsewhere = (id: string, step: Step) =>
    dispatchers.has(id) && step.file !== undefined && step.file !== g.nodes.get(id)!.source?.file;
  const borrowed = (step: Step) =>
    step.verb === "read"
      ? elsewhere(step.to, step)
      : step.verb === "writes" && elsewhere(step.from, step);
  // Around anything but the selection these would crowd the flow.
  const aside = (step: Step) =>
    (step.verb === "user profile" && step.from !== root) ||
    (g.nodes.get(step.from)?.kind === "secret" && step.to !== root);
  const picks = (step: Step) =>
    borrowed(step) || (step.verb === "starts" && elsewhere(step.from, step));
  // Selected itself, a dispatcher shows what it picks between in place of what that code does.
  const ofRoot = (step: Step) => (step.verb === "read" ? step.to : step.from) === root;
  // No card it picks between would carry a secret, so the dispatcher keeps it.
  const handedOn = (step: Step) =>
    picks(step) &&
    ofRoot(step) &&
    g.nodes.get(step.from)?.kind !== "secret" &&
    (step.verb === "starts" || [...(dispatchers.get(root) ?? [])].some((fn) => takes(fn, step)));
  const takes = (fn: string, step: Step) =>
    all.some(
      (other) =>
        other.verb === step.verb &&
        (step.verb === "read"
          ? other.to === fn && other.from === step.from
          : other.from === fn && other.to === step.to),
    );
  const seen = new Set<string>();
  const usable = all
    .filter((step) => !aside(step) && !handedOn(step))
    .map((step): Step => ({ ...step, maybe: step.maybe === true || picks(step) }))
    // A step also taken for certain is drawn as that.
    .toSorted((a, b) => Number(a.maybe) - Number(b.maybe))
    .filter((step) => {
      const key = `${step.from}\n${step.to}\n${step.verb}`;
      const drawn = !seen.has(key) && !isLeftOut(step.from) && !isLeftOut(step.to);
      seen.add(key);
      return drawn;
    });
  for (const to of dispatchers.get(root) ?? []) usable.push({ from: root, to, verb: "runs" });
  const { split, both, twice } = splitReadWriters(usable, root);
  const steps = g.nodes.get(root)!.kind === "tailordbType" ? split : splitOwnTables(split, root);
  const out = new Map<string, Step[]>();
  const into = new Map<string, Step[]>();
  for (const step of steps) {
    // What writes a table the function reads is drawn before it; after it, the table covers it.
    if (step.to.endsWith(BEFORE)) continue;
    // Whatever starts a split function after the table starts the half that is there.
    push(out, step.from, twice.has(step.to) ? { ...step, to: step.to + AFTER } : step);
  }
  for (const step of joinedHalves(steps, root)) push(into, step.to, step);

  // Drawn whatever the box shows of its next steps, as nothing else says it has them.
  const isAside = (id: string) => ["auth", "secret"].includes(g.nodes.get(id)?.kind ?? "");
  const nameOf = (key: string) => g.nodes.get(nodeIdOf(key))?.name ?? key;
  const near = (
    side: "to" | "from",
    next: Map<string, Step[]>,
    skip: (id: string) => boolean,
    expanded: DiagramLimit["expanded"],
  ) => within(root, side, next, skip, { ...limit, expanded }, nameOf, isAside);
  // A node drawn before anything is opened keeps its side. One that a click reaches from both
  // ends of a loop is drawn at each, so that opening one end does not take it from the other.
  const downstream = near("to", out, () => false, new Map()).included;
  const beside = near("from", into, (id) => downstream.has(id), new Map()).included;
  const upstream = near("from", into, (id) => downstream.has(id), limit.expanded);
  const downstreamShown = near("to", out, (id) => id !== root && beside.has(id), limit.expanded);
  const onUpstreamOnly = (id: string) =>
    id !== root && upstream.included.has(id) && !downstreamShown.included.has(id);
  const twiceDrawn = new Set(
    [...upstream.included].filter((id) => id !== root && downstreamShown.included.has(id)),
  );
  const upstreamShown = renamed(upstream, twiceDrawn);

  const after = walk(root, (id) =>
    (downstreamShown.steps.get(id) ?? []).map((step) => [step.to, step]),
  );
  const before = walk(root, (id) =>
    (upstreamShown.steps.get(id) ?? []).map((step) => [step.from, step]),
  );
  const back = [...after.depth.keys()].flatMap((id) =>
    (out.get(id) ?? []).filter((step) => onUpstreamOnly(step.to)),
  );
  const onDownstreamOnly = (id: string) =>
    id !== root && downstreamShown.included.has(id) && !upstream.included.has(id);
  // No side walks from a box before the table to one after it, so neither would mention the step.
  const across = [...before.depth.keys()].filter(onUpstreamOnly).flatMap((id) => {
    // While the half of a split function after the table is folded, this card speaks for it.
    const folded = downstreamShown.included.has(id + AFTER) ? [] : (out.get(id + AFTER) ?? []);
    return [...(out.get(id) ?? []), ...folded.map((step) => ({ ...step, from: id }))].filter(
      (step) => onDownstreamOnly(step.to),
    );
  });
  const layer = new Map(after.depth);
  for (const [id, depth] of before.depth) if (id !== root) layer.set(id, -depth);
  const drawn = [...new Set([...after.kept, ...before.kept])];
  const loops = new Set([...after.loops, ...before.loops, ...back]);
  const noted = new Map([...loops].map((step) => [step, "↺"]));
  for (const step of across) noted.set(step, "→");
  // A watcher is beside the main job, not before or after it, so no walk from the job reaches it.
  for (const id of before.depth.keys()) {
    if (!watched.has(id) || !onUpstreamOnly(id)) continue;
    for (const step of out.get(id) ?? []) {
      if (step.verb === "after" && !layer.has(step.to)) noted.set(step, "→");
    }
  }
  for (const { step, loop } of [...downstreamShown.noted, ...upstreamShown.noted]) {
    noted.set(step, loop ? "↺" : "→");
  }

  const first = Math.min(...layer.values());
  const items = new Map<number, string[]>();
  for (const [id, at] of layer) push(items, at - first, id);
  const leftOf = new Map<string, string[]>();
  const rightOf = new Map<string, string[]>();
  const passes = drawn.map((step) => {
    const from = layer.get(step.from)! - first;
    const to = layer.get(step.to)! - first;
    const keys = [step.from];
    for (let column = from + 1; column < to; column++) {
      const key = `${step.from}\n${step.to}\n${step.verb}\n${column}`;
      push(items, column, key);
      keys.push(key);
    }
    keys.push(step.to);
    for (let i = 1; i < keys.length; i++) {
      push(leftOf, keys[i]!, keys[i - 1]!);
      push(rightOf, keys[i - 1]!, keys[i]!);
    }
    return { step, from, keys };
  });

  const columns = Math.max(...items.keys()) + 1;
  const rows = rowsOf(
    Array.from({ length: columns }, (_, column) => items.get(column) ?? []),
    leftOf,
    rightOf,
    nameOf,
  );

  // From every write, not only the drawn ones, so that opening a box leaves its lines as they were.
  const written = new Set(usable.flatMap((s) => (s.verb === "writes" ? [s.to] : [])));
  const lines = passes.map(({ step, from, keys }) => ({
    from: step.from,
    to: step.to,
    label: labelOf(g, step),
    maybe:
      step.maybe === true ||
      step.verb === "runs" ||
      (step.verb === "on change" &&
        written.has(nodeIdOf(step.from)) &&
        !runsOnEveryChange(g, step.to)),
    slots: keys.map((key, i) => ({ column: from + i, row: rows.get(key)! })),
  }));

  const cards = [...layer].map(([id, at]): DiagramCard => {
    const node = g.nodes.get(nodeIdOf(id))!;
    const targets = new Map<string, Map<string, NodeKind>>();
    for (const [step, mark] of noted) {
      if (step.from !== id) continue;
      const label = labelOf(g, step);
      const words = label === "after" ? "followed by" : saysWhen(label) ? `${label}:` : label;
      const key = `${mark} ${words}`;
      const names = targets.get(key) ?? new Map<string, NodeKind>();
      const to = g.nodes.get(nodeIdOf(step.to))!;
      targets.set(key, names.set(to.name, to.kind));
    }
    const notes: string[] = [];
    const briefs: string[] = [];
    const note = (words: string, names: string[], noun: string) => {
      notes.push(`${words} ${names.join(", ")}`);
      briefs.push(`${words} ${count(names.length, noun)}`);
    };
    for (const [key, to] of targets) note(key, [...to.keys()], nounOf([...to.values()]));
    const mayOnly = (reading: Step[]) => reading.every((step) => step.maybe);
    if (both.has(id)) {
      const reading = usable.filter(
        (s) => s.from === root && s.to === node.id && s.verb === "read",
      );
      note(mayOnly(reading) ? "may also read" : "also reads", [g.nodes.get(root)!.name], "table");
    }
    const runBy = [...dispatchers].filter(([by, runs]) => by !== root && runs.has(node.id));
    if (runBy.length > 0) {
      const by = runBy.map(([id]) => g.nodes.get(id)!);
      note(
        "also run by",
        by.map((n) => n.name),
        nounOf(by.map((n) => n.kind)),
      );
    }
    if (at > 0 && node.kind !== "tailordbType") {
      const reading = usable.filter(
        (s) => s.to === node.id && s.verb === "read" && !layer.has(s.from),
      );
      const others = new Set(reading.map((step) => step.from)).size;
      if (others > 0) {
        notes.push(
          `${mayOnly(reading) ? "may also read" : "also reads"} ${count(others, "table")}`,
        );
        briefs.push(notes.at(-1)!);
      }
    }
    const unknown = (node.unresolved ?? []).map(
      (source) => `${source.file.slice(source.file.lastIndexOf("/") + 1)}:${source.line}`,
    );
    if (unknown.length > 0) note("target unknown at", unknown, "line");
    if (node.attrs?.analyzed === false) {
      notes.push("not analyzed");
      briefs.push("not analyzed");
    }
    return {
      id,
      node: node.id,
      kind: node.kind,
      name: node.name,
      meta: metaOf(
        g,
        node,
        drawn.some((s) => s.to === id && s.verb !== "read"),
      ),
      notes,
      briefs,
      description: node.description,
      selected: id === root,
      before: at <= 0 ? upstreamShown.toggles.get(id) : undefined,
      after: at >= 0 ? downstreamShown.toggles.get(id) : undefined,
      column: at - first,
      row: rows.get(id)!,
    };
  });

  const offered = new Map<string, boolean>();
  for (const card of cards) {
    if (card.kind === "tailordbType" && card.node !== root) offered.set(card.node, true);
  }
  // Only those a flow through the selection passes, however far, as the rest change nothing here.
  const flow = all.filter((step) => !aside(step) && !handedOn(step));
  const joined = new Set([...reached(root, flow, "from"), ...reached(root, flow, "to")]);
  for (const id of joined) {
    if (isLeftOut(id)) offered.set(id, false);
  }
  const tables = [...offered]
    .map(([id, included]) => ({ key: tableKey(id), name: g.nodes.get(id)!.name, included }))
    .toSorted((a, b) => a.name.localeCompare(b.name));

  return {
    cards: cards.toSorted((a, b) => a.column - b.column || a.row - b.row),
    lines,
    tables,
    columns,
    rows: Math.max(...rows.values()) + 1,
    unread: g.nodes.get(root)!.attrs?.runsCode === false,
  };
}

/**
 * The notes of a box as the lines it has room for, so that no note makes the boxes taller. A note
 * too wide for its line counts what it names, and notes too wide together are only counted.
 * @param notes - Everything noted on the box, in full and briefly
 * @param room - Lines left under its name
 * @param fits - Whether a text fits on one line
 */
export function noteLines(
  notes: { full: string; brief: string }[],
  room: 1 | 2,
  fits: (line: string) => boolean,
): string[] {
  const one = ({ full, brief }: (typeof notes)[number]) => (fits(full) ? full : brief);
  if (notes.length <= room) return notes.map(one);
  const rest = notes.slice(room - 1);
  const joined = [rest.map(({ full }) => full), rest.map(({ brief }) => brief)]
    .map((parts) => parts.join(" · "))
    .find(fits);
  const marks = ["↺", "→"].filter((mark) => rest.some(({ full }) => full.startsWith(mark)));
  const counted = [...marks, `${rest.length}`, room > 1 ? "more notes" : "notes"].join(" ");
  return [...notes.slice(0, room - 1).map(one), joined ?? counted];
}

/** The words of a table or function name, where a long one may go on to the next line. */
export function wordsOf(name: string): string[] {
  return name.split(/(?<=[-_])|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
}

/**
 * The lines a name takes when it goes on to the next one between words.
 * @param words - Words of the name, as `wordsOf` splits it
 * @param fits - Whether a text fits on one line
 */
export function linesOf(words: string[], fits: (line: string) => boolean): number {
  let lines = 0;
  let line = "";
  for (const word of words) {
    if (line !== "" && fits(line + word)) {
      line += word;
      continue;
    }
    lines += 1;
    line = word;
    // A word too wide by itself is broken wherever it reaches the end of a line.
    while (!fits(line)) {
      let end = line.length - 1;
      while (end > 1 && !fits(line.slice(0, end))) end -= 1;
      lines += 1;
      line = line.slice(end);
    }
  }
  return lines;
}

/** Where the first lane of a gap is, and how far apart lanes are. */
const LANE_START = 12;
const LANE_STEP = 6;
/** The least room in a gap after its lanes, where the label before a card goes. */
const LABEL_ROOM = 64;
/** Where in a gap a label starts when the lanes leave that much. */
export const LABEL_START = 40;
/** A generous width for a character of a label, which is measured here without a page. */
const LABEL_CHARACTER = 6.5;

/**
 * What each line says: lines from one box to another are drawn as one, so they are named together.
 */
export function waysOf(lines: Diagram["lines"]): string[] {
  const pairs = new Map<string, Map<string, boolean>>();
  const pair = (line: Diagram["lines"][number]) => `${line.from}\n${line.to}`;
  for (const line of lines) {
    const labels = pairs.get(pair(line)) ?? new Map<string, boolean>();
    pairs.set(pair(line), labels.set(line.label, line.maybe && (labels.get(line.label) ?? true)));
  }
  return lines.map((line) => {
    const labels = [...pairs.get(pair(line))!].toSorted(([a], [b]) => a.localeCompare(b));
    // Drawn over a solid line, a dashed one does not show, so the words have to say it.
    const mixed = labels.some(([, maybe]) => !maybe);
    return labels.map(([label, maybe]) => (mixed && maybe ? `${label} (maybe)` : label)).join(", ");
  });
}

/** Whether it can be said that nothing is joined to the selection. */
export function standsAlone(diagram: Diagram): boolean {
  return (
    !diagram.unread &&
    diagram.cards.length < 2 &&
    diagram.tables.length === 0 &&
    diagram.cards.every((card) => card.notes.length === 0 && !card.before && !card.after)
  );
}

/**
 * How many lines of notes a closed box has room for under its kind and name, which stay where they
 * are when it opens.
 * @param card - The box
 * @param nameLines - Lines its name takes
 * @returns Lines left for notes
 */
export function closedRoom(
  card: Pick<DiagramCard, "before" | "after">,
  nameLines: number,
): 0 | 1 | 2 {
  // Buttons on both sides take a line of their own.
  const between = card.before !== undefined && card.after !== undefined;
  if (between && nameLines > 1) return 0;
  return between || nameLines > 1 ? 1 : 2;
}

/** Whether a diagram is one box with nothing to say about it, or nothing at all. */
export function isBare(diagram: Diagram): boolean {
  return (
    standsAlone(diagram) &&
    diagram.cards.every(
      (card) =>
        card.description === undefined &&
        // A box for an executor is the only place that says what starts it.
        !(card.kind === "executor" && card.meta !== KIND_LABELS.executor),
    )
  );
}

/** Whether a label says when the card a line reaches runs, rather than what the first one does. */
function saysWhen(label: string): boolean {
  return label.startsWith("on ");
}

/** A step in words, naming what comes first before what comes of it. */
function sentence(from: string, label: string, to: string): string {
  if (label === "after") return `${from} followed by ${to}`;
  return saysWhen(label) ? `${from}, ${label}: ${to}` : `${from} ${label} ${to}`;
}

/** What each line joins, in words, for those who cannot see the lines. */
export function connections(diagram: Diagram): string[] {
  const names = new Map(diagram.cards.map((card) => [card.id, card.name]));
  return diagram.lines.map(
    (line) =>
      `${sentence(names.get(line.from)!, line.label, names.get(line.to)!)}${line.maybe ? " (maybe)" : ""}`,
  );
}

/** Height of a line of label text. */
const LABEL_HEIGHT = 16;

/**
 * The labels before the cards that lines reach: one for each way they get there, at the height
 * those lines arrive. A second one goes below its lines, clear of the first above them.
 * @param lines - Lines of a diagram
 * @param ends - Height each of them arrives at, in the same order
 */
export function arrivals(lines: Diagram["lines"], ends: number[]) {
  const into = new Map<string, Map<string, number[]>>();
  const said = waysOf(lines);
  for (const [index, line] of lines.entries()) {
    const ways = into.get(line.to) ?? new Map<string, number[]>();
    into.set(line.to, ways);
    push(ways, said[index]!, ends[index]!);
  }
  return [...into].flatMap(([to, ways]) => {
    let under = -Infinity;
    return [...ways]
      .map(([label, heights]) => ({
        label,
        top: Math.min(...heights),
        bottom: Math.max(...heights),
      }))
      .toSorted((a, b) => a.top - b.top)
      .map(({ label, top, bottom }, i) => {
        if (i === 0) return { to, label, y: top, below: false };
        under = Math.max(bottom, under + LABEL_HEIGHT);
        return { to, label, y: under, below: true };
      });
  });
}
/**
 * How far apart lines enter a card, from its middle down since its label sits above, unless there
 * are so many that they have to be closer to fit.
 */
const ENTRY_STEP = 8;

/** The parts in one gap of the lines that leave the same slot. */
interface Bus {
  row: number;
  /** What its line to each target says, so that different reasons are not drawn as one line. */
  ways: Map<number, string>;
  /** Where the lines leave the slot. */
  out: number;
}

/**
 * Buses going to the same slots, drawn as one: whichever way the eye follows them, it arrives at a
 * slot that each of them has a line to.
 */
interface Trunk {
  buses: Bus[];
  /** Height the lines enter each target slot at. */
  entries: Map<number, number>;
  /** Heights the trunk spans: where it leaves and where it arrives. */
  from: number;
  to: number;
  lane: number;
}

/**
 * Hand the entry heights of one slot round, so that no label has the lines of another between its
 * own: those of the reason of the level line, whose height is given, go nearest to it, and the
 * others by reason.
 */
function shareOut(
  trunks: Trunk[],
  target: number,
  level: Trunk | undefined,
  reasonOf: (trunk: Trunk) => string,
): void {
  const heights = trunks.map((trunk) => trunk.entries.get(target)!).toSorted((a, b) => a - b);
  const beside = level ? trunks.filter((trunk) => reasonOf(trunk) === reasonOf(level)) : [];
  const at = level?.entries.get(target) ?? 0;
  const nearest = heights
    .toSorted((a, b) => Math.abs(a - at) - Math.abs(b - at))
    .slice(0, beside.length);
  for (const [i, trunk] of beside.entries()) trunk.entries.set(target, nearest[i]!);
  const others = trunks
    .filter((trunk) => !beside.includes(trunk))
    .toSorted((a, b) => reasonOf(a).localeCompare(reasonOf(b)));
  const left = heights.filter((height) => !nearest.includes(height));
  for (const [i, trunk] of others.entries()) trunk.entries.set(target, left[i]!);
}

/** Give each trunk that turns a lane, sharing one only with trunks it does not run beside. */
function assignLanes(trunks: Trunk[]): void {
  const placed: Trunk[] = [];
  for (const trunk of trunks.filter((o) => o.from !== o.to)) {
    const taken = (at: number) =>
      placed.some((o) => o.lane === at && o.from <= trunk.to && trunk.from <= o.to);
    while (taken(trunk.lane)) trunk.lane++;
    placed.push(trunk);
  }
}

/**
 * The SVG paths of the lines. A line runs level across the slots it passes and turns only in the
 * gap between columns, so it never crosses a card. Lines run over each other only where each of
 * their slots has a line to each of their targets.
 * @param diagram - Lines on a grid
 * @param size - Pixel size of the grid, with the narrowest gap between columns
 * @returns Path data in the order of the lines, where each column starts, with gaps wide enough for
 * their lanes, how far into each gap the lanes reach, and the paths with the selected box lower
 */
export function route(diagram: Diagram, size: DiagramSize) {
  const middle = (row: number) => row * (size.height + size.gapY) + size.height / 2;
  const gaps = Math.max(0, diagram.columns - 1);
  /** Height of a line at each slot it goes through. */
  const heights = diagram.lines.map((line) => line.slots.map((slot) => middle(slot.row)));
  const lanes = diagram.lines.map((line) => line.slots.map(() => 0));
  const said = waysOf(diagram.lines);
  const reaches: number[] = [];
  const lefts = [0];
  for (let column = 0; column < gaps; column++) {
    let count = 0;
    const hops = diagram.lines.flatMap((line, index) => {
      const at = line.slots.findIndex((slot) => slot.column === column);
      return at < 0 || at + 1 >= line.slots.length ? [] : [{ index, at, line }];
    });
    const buses = new Map<string, Bus>();
    const busOf = ({ index, at, line }: (typeof hops)[number]) =>
      `${line.slots[at]!.row}:${heights[index]![at]}`;
    for (const hop of hops) {
      const { index, at, line } = hop;
      const bus = buses.get(busOf(hop)) ?? {
        ways: new Map<number, string>(),
        row: line.slots[at]!.row,
        out: heights[index]![at]!,
      };
      bus.ways.set(line.slots[at + 1]!.row, said[index]!);
      buses.set(busOf(hop), bus);
    }
    const trunks = new Map<string, Trunk>();
    const trunkOf = (bus: Bus) => JSON.stringify([...bus.ways].toSorted(([a], [b]) => a - b));
    const used = new Set<number>();
    for (const bus of buses.values()) {
      const trunk = trunks.get(trunkOf(bus)) ?? {
        buses: [],
        entries: new Map<number, number>(),
        from: bus.out,
        to: bus.out,
        lane: 0,
      };
      trunk.buses.push(bus);
      trunks.set(trunkOf(bus), trunk);
      used.add(bus.out);
    }
    for (const target of new Set([...buses.values()].flatMap((bus) => [...bus.ways.keys()]))) {
      const into = [...trunks.values()].filter((o) => o.buses[0]!.ways.has(target));
      const level = into.find((trunk) => trunk.buses.some((bus) => bus.row === target));
      const room = size.height / 2 - 4;
      // Never nothing, or looking for a free height would not end.
      const step = Math.min(ENTRY_STEP, Math.floor(room / into.length) || room / into.length);
      const free = into.filter((trunk) => trunk !== level);
      for (const trunk of into) {
        // Entering at a height another trunk runs at would draw the two as one line.
        let height = trunk.buses.find((bus) => bus.row === target)?.out;
        if (height === undefined) {
          height = middle(target);
          while (used.has(height)) height += step;
        }
        trunk.entries.set(target, height);
        used.add(height);
      }
      shareOut(free, target, level, (trunk) => trunk.buses[0]!.ways.get(target)!);
    }
    for (const trunk of trunks.values()) {
      const spanned = [...trunk.buses.map((bus) => bus.out), ...trunk.entries.values()];
      trunk.from = Math.min(...spanned);
      trunk.to = Math.max(...spanned);
    }
    assignLanes([...trunks.values()]);
    for (const hop of hops) {
      const { index, at, line } = hop;
      const trunk = trunks.get(trunkOf(buses.get(busOf(hop))!))!;
      // A line passing a slot goes straight on, so it keeps the height it came in at.
      heights[index]![at + 1] = trunk.entries.get(line.slots[at + 1]!.row)!;
      lanes[index]![at] = trunk.lane;
      count = Math.max(count, trunk.lane + 1);
    }
    const reach = LANE_START + count * LANE_STEP;
    reaches.push(reach);
    const labelled = said.filter(
      (_, index) => diagram.lines[index]!.slots.at(-1)?.column === column + 1,
    );
    const longest = Math.max(0, ...labelled.map((way) => way.length));
    const label = Math.max(LABEL_START, reach + 4) + Math.ceil(longest * LABEL_CHARACTER) + 4;
    lefts.push(lefts[column]! + size.width + Math.max(size.gapX, reach + LABEL_ROOM, label));
  }
  const selected = diagram.cards.find((card) => card.selected)?.id;
  /** The paths, with the selected box, alone in its column, lower than laid out by `drop`. */
  const dropped = (drop: number) =>
    diagram.lines.map((line, index) => {
      const [start, ...rest] = line.slots;
      if (!start) return "";
      const height = (i: number) =>
        heights[index]![i]! +
        ((i === 0 && line.from === selected) || (i === rest.length && line.to === selected)
          ? drop
          : 0);
      let y = height(0);
      let d = `M${lefts[start.column]! + size.width} ${y}`;
      for (const [i, slot] of rest.entries()) {
        const next = height(i + 1);
        if (next !== y) {
          const gap = lefts[slot.column - 1]! + size.width;
          d += `H${gap + LANE_START + lanes[index]![i]! * LANE_STEP}V${next}`;
          y = next;
        }
        d += `H${lefts[slot.column]!}`;
        if (i < rest.length - 1) d += `H${lefts[slot.column]! + size.width}`;
      }
      return d;
    });
  const ends = heights.map((line) => line.at(-1)!);
  return { paths: dropped(0), lefts, reaches, ends, dropped };
}
