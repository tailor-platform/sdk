import { runGraph, INPUT_KEY, type Graph } from "../src/graph-model";
import { formatDuration, timelineRows } from "../src/timeline-model";
import type { RunJob, RunRecord } from "../src/run-model";

const NODE_WIDTH = 160;
const NODE_HEIGHT = 48;
const COLUMN = 192;
const ROW = 64;
const PAD = 16;

function statusClass(status: string): string {
  if (status === "SUCCESS" || status === "success") return "ok";
  if (status === "FAILED" || status === "failed" || status === "error") return "error";
  if (status === "WAITING" || status === "waiting") return "warn";
  return "muted";
}

export function Status({ status }: { status: string }) {
  return (
    <span className={`studio-pill status ${statusClass(status)}`}>{status.toLowerCase()}</span>
  );
}

interface SelectionProps {
  selected: string | undefined;
  onSelect: (key: string) => void;
}

export function Timeline({
  run,
  now,
  selected,
  onSelect,
}: SelectionProps & { run: RunRecord; now: string }) {
  const rows = timelineRows(run.jobs, now);
  if (rows.length === 0) return <p className="empty">No job has been seen yet.</p>;
  return (
    <ul className="timeline">
      {rows.map((row) => (
        <li key={row.job.id}>
          <button
            type="button"
            className={row.job.id === selected ? "row selected" : "row"}
            aria-pressed={row.job.id === selected}
            onClick={() => onSelect(row.job.id)}
          >
            <span className="name" style={{ paddingLeft: row.depth * 16 }}>
              {row.wait ? "wait: " : ""}
              {row.label}
            </span>
            <span className="track">
              <span
                className={`bar ${statusClass(row.job.status)}`}
                style={{ left: `${row.offset * 100}%`, width: `${row.width * 100}%` }}
              />
            </span>
            <span className="duration">
              {row.durationMs === undefined ? "" : formatDuration(row.durationMs)}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function GraphView({
  graph,
  jobs,
  selected,
  onSelect,
}: SelectionProps & { graph: Graph; jobs: RunJob[] }) {
  const at = new Map(
    graph.nodes.map((node) => [
      node.key,
      { x: PAD + node.column * COLUMN, y: PAD + node.row * ROW },
    ]),
  );
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const width = PAD * 2 + Math.max(...graph.nodes.map((node) => node.column)) * COLUMN + NODE_WIDTH;
  const height = PAD * 2 + Math.max(...graph.nodes.map((node) => node.row)) * ROW + NODE_HEIGHT;
  return (
    <div className="graph" style={{ width, height }}>
      <svg width={width} height={height} aria-hidden="true">
        {graph.edges.map(({ from, to }) => {
          const a = at.get(from);
          const b = at.get(to);
          if (!a || !b) return null;
          const x1 = a.x + NODE_WIDTH;
          const y1 = a.y + NODE_HEIGHT / 2;
          const y2 = b.y + NODE_HEIGHT / 2;
          const middle = (x1 + b.x) / 2;
          return (
            <path
              key={`${from}>${to}`}
              d={`M${x1},${y1} C${middle},${y1} ${middle},${y2} ${b.x},${y2}`}
            />
          );
        })}
      </svg>
      {graph.nodes.map((node) => {
        const job = byId.get(node.key);
        const position = at.get(node.key);
        return (
          <button
            type="button"
            key={node.key}
            className={`node ${node.kind} ${job ? statusClass(job.status) : ""} ${node.key === selected ? "selected" : ""}`}
            style={{ left: position?.x, top: position?.y, width: NODE_WIDTH, height: NODE_HEIGHT }}
            aria-pressed={node.key === selected}
            onClick={() => onSelect(node.key)}
          >
            <span className="name">
              {node.kind === "wait" ? "wait: " : ""}
              {node.label}
            </span>
            <span className="meta">
              {job ? job.status.toLowerCase() : node.key === INPUT_KEY ? "value" : "job"}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function graphOfRun(run: RunRecord): Graph {
  return runGraph(run.jobs);
}
