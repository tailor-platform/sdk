/// <reference types="node" />

import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const USAGE = "usage: node calls.ts <results-dir> [--range <from>-<to>] [--grep <regex>]";
const HEAD = 100;
const TAIL = 100;

export type CallsOptions = {
  results: string;
  range: { from: number; to: number } | undefined;
  grep: RegExp | undefined;
};

export type Call = {
  number: number;
  name: string;
  input: string;
  output: string | undefined;
  error: boolean;
  startedAt: number;
  endedAt: number | undefined;
};

type ContentBlock = {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
  text?: string;
};

type SessionRecord = {
  timestamp?: string;
  message?: { content?: unknown };
};

export function parseCallsArgs(argv: string[]): CallsOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { range: { type: "string" }, grep: { type: "string" } },
  });
  const [results] = positionals;
  if (results === undefined || positionals.length !== 1) throw new Error(USAGE);
  return { results, range: parseRange(values.range), grep: parseGrep(values.grep) };
}

function parseRange(value: string | undefined): CallsOptions["range"] {
  if (value === undefined) return undefined;
  const match = /^([1-9]\d*)-([1-9]\d*)$/.exec(value);
  const from = Number(match?.[1]);
  const to = Number(match?.[2]);
  if (match === null || from > to) {
    throw new Error(`--range must be <from>-<to> with 1 <= from <= to: ${value}`);
  }
  return { from, to };
}

function parseGrep(value: string | undefined): RegExp | undefined {
  if (value === undefined) return undefined;
  try {
    return new RegExp(value);
  } catch (error) {
    throw new Error(`--grep is not a valid regular expression: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

function whenMissing<T>(value: T): (error: NodeJS.ErrnoException) => T {
  return (error) => {
    if (error.code === "ENOENT") return value;
    throw error;
  };
}

async function sessionLog(results: string): Promise<string> {
  const session = path.join(results, "session");
  const projects = await readdir(session, { withFileTypes: true }).catch(whenMissing([]));
  const logs: string[] = [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    for (const entry of await readdir(path.join(session, project.name), { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        logs.push(path.join(session, project.name, entry.name));
      }
    }
  }
  const [log] = logs;
  if (log === undefined || logs.length !== 1) {
    throw new Error(`expected one session log in ${session}/*/*.jsonl, found ${logs.length}`);
  }
  return log;
}

function parseRecords(text: string): SessionRecord[] {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return lines.flatMap((line, index) => {
    try {
      return [JSON.parse(line) as SessionRecord];
    } catch (error) {
      if (index === lines.length - 1) return [];
      throw error;
    }
  });
}

function blocks(record: SessionRecord): ContentBlock[] {
  const content = record.message?.content;
  return Array.isArray(content) ? (content as ContentBlock[]) : [];
}

function collapse(text: string): string {
  return text.replaceAll(/\s+/g, " ").trim();
}

function inputText(input: Record<string, unknown> = {}): string {
  const { command, file_path: file } = input;
  if (typeof command === "string") return command;
  if (typeof file === "string") return file;
  return JSON.stringify(input);
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as ContentBlock[]).map((block) => block.text ?? `[${block.type}]`).join("\n");
}

async function persistedOutput(block: ContentBlock, log: string): Promise<string | undefined> {
  const saved = /Full output saved to: (\S+)/.exec(resultText(block.content))?.[1];
  if (saved === undefined) return undefined;
  const file = path.join(log.slice(0, -".jsonl".length), "tool-results", path.basename(saved));
  return readFile(file, "utf8").catch(whenMissing(undefined));
}

export async function listCalls(results: string): Promise<{ start: number; calls: Call[] }> {
  const log = await sessionLog(results);
  const records = parseRecords(await readFile(log, "utf8"));
  const timestamps = records.flatMap((record) =>
    record.timestamp === undefined ? [] : [Date.parse(record.timestamp)],
  );
  const start = timestamps[0] ?? 0;
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  for (const record of records) {
    const time = record.timestamp === undefined ? undefined : Date.parse(record.timestamp);
    for (const block of blocks(record)) {
      if (block.type === "tool_use") {
        const call: Call = {
          number: calls.length + 1,
          name: block.name ?? "?",
          input: collapse(inputText(block.input)),
          output: undefined,
          error: false,
          startedAt: time ?? start,
          endedAt: undefined,
        };
        calls.push(call);
        if (block.id !== undefined) byId.set(block.id, call);
      } else {
        const call = byId.get(block.tool_use_id ?? "");
        if (call === undefined) continue;
        const saved = await persistedOutput(block, log);
        call.output = collapse(saved ?? resultText(block.content));
        call.error = block.is_error === true;
        call.endedAt = time;
      }
    }
  }
  return { start, calls };
}

function head(text: string): string {
  return text.length > HEAD ? `${text.slice(0, HEAD)}…` : text;
}

function tail(text: string): string {
  return text.length > TAIL ? `…${text.slice(-TAIL)}` : text;
}

function minutes(ms: number): string {
  return `${(ms / 60_000).toFixed(1)}m`;
}

function matches(call: Call, grep: RegExp): boolean {
  return [call.name, call.input, call.output ?? ""].some((text) => grep.test(text));
}

function timeInside(calls: Call[]): number {
  let total = 0;
  let covered = -Infinity;
  for (const { startedAt: from, endedAt } of calls) {
    const to = endedAt ?? from;
    total += Math.max(0, to - Math.max(from, covered));
    covered = Math.max(covered, to);
  }
  return total;
}

export function renderCalls(start: number, calls: Call[], options: CallsOptions): string {
  const { range, grep } = options;
  const selected = calls.filter(
    (call) =>
      (range === undefined || (call.number >= range.from && call.number <= range.to)) &&
      (grep === undefined || matches(call, grep)),
  );
  const lines = selected.map((call) => {
    const number = `#${call.number}`.padEnd(4);
    const elapsed = minutes(call.startedAt - start).padStart(5);
    const error = call.error ? "ERR" : "   ";
    const output = call.output === undefined ? "(no result)" : tail(call.output);
    return `${number} ${elapsed}  ${error} ${call.name}  ${head(call.input)}  →  ${output}`;
  });
  const [first] = selected;
  const last = selected.at(-1);
  if (first === undefined || last === undefined) return [...lines, "0 calls"].join("\n");
  const end = Math.max(...selected.map((call) => call.endedAt ?? call.startedAt));
  const inside = timeInside(selected);
  const count = `${selected.length} call${selected.length === 1 ? "" : "s"}`;
  lines.push(
    `${count}; #${first.number} to #${last.number} span ${minutes(end - first.startedAt)}; the calls themselves take ${minutes(inside)}`,
  );
  return lines.join("\n");
}

async function main() {
  const options = parseCallsArgs(process.argv.slice(2));
  const results = path.resolve(process.env.INIT_CWD ?? process.cwd(), options.results);
  const { start, calls } = await listCalls(results);
  console.log(renderCalls(start, calls, options));
}

if (import.meta.main) {
  await main();
}
