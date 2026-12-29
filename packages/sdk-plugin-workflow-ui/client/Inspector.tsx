import { jobLabel } from "../src/job-tree";
import { Status } from "./views";
import type { RunJob, RunRecord } from "../src/run-model";

function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function Block({ label, value, missing }: { label: string; value?: string; missing: string }) {
  return (
    <section>
      <h3 className="studio-label">{label}</h3>
      {value === undefined || value === "" ? (
        <p className="missing">{missing}</p>
      ) : (
        <pre className="studio-mono">{pretty(value)}</pre>
      )}
    </section>
  );
}

export function RunSummary({ run }: { run: RunRecord }) {
  return (
    <>
      <h2 className="studio-page-title">
        Run <Status status={run.status} />
      </h2>
      {run.executionId ? <p className="ident studio-mono">{run.executionId}</p> : null}
      {run.error ? <Block label="Error" value={run.error} missing="" /> : null}
      {run.suggestion ? <Block label="Suggestion" value={run.suggestion} missing="" /> : null}
      <Block label="Argument" value={run.argText} missing="No argument." />
      <Block label="Result" value={run.result} missing="No result." />
      <Block label="Logs" value={run.logs} missing="No logs." />
    </>
  );
}

export function JobDetail({ job, isStart }: { job: RunJob; isStart: boolean }) {
  const wait = job.kind.type === "wait";
  return (
    <>
      <h2 className="studio-page-title">
        {jobLabel(job)} <Status status={job.status} />
      </h2>
      {isStart ? null : (
        <Block
          label="Argument"
          value={job.arg}
          missing="Not seen. It can only be read while the job that started this one is waiting for it."
        />
      )}
      {wait ? null : (
        <>
          <Block label="Result" value={job.result} missing="No result." />
          <Block label="Logs" value={job.logs} missing="No logs." />
        </>
      )}
    </>
  );
}
