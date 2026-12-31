import { jobLabel } from "../src/job-tree";
import { missingOutput } from "../src/view-model";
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

function Logs({ value, missing }: { value?: string; missing: string }) {
  return (
    <>
      <Block label="Logs" value={value} missing={missing} />
      {value ? <p className="missing">Log lines carry no time of their own.</p> : null}
    </>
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
      <Block
        label="Result"
        value={run.result}
        missing={missingOutput("Result", { run: run.status })}
      />
      <Logs value={run.logs} missing={missingOutput("Logs", { run: run.status })} />
      {run.profile ? <p className="ident">Run with profile {run.profile}.</p> : null}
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
          missing="Not seen. It is read while the job that started this one waits for it, which a quick job may not allow."
        />
      )}
      {wait ? null : (
        <>
          <Block
            label="Result"
            value={job.result}
            missing={missingOutput("Result", { job: job.status })}
          />
          <Logs value={job.logs} missing={missingOutput("Logs", { job: job.status })} />
        </>
      )}
    </>
  );
}
