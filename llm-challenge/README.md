# llm-challenge

Hard problems for coding agents that use `@tailor-platform/sdk`, and a way to run them in a clean container and read what the agent did. Use it to find where the SDK, its docs, or its guides make an agent slow or wrong, and to compare a change against a baseline.

There is no score. A run is judged by `problems/<id>/acceptance.md` and by its session log.

## Setup

1. Start a Docker runtime (Colima: `colima start`).
2. Give the solver a token: run `claude setup-token` in your own terminal and save it to `~/.config/llm-challenge/claude-oauth-token` (mode `0600`), or set `CLAUDE_CODE_OAUTH_TOKEN`.

A run makes real model calls on that account, for up to `--max-seconds`.

## Run

```bash
pnpm -C llm-challenge challenge tool-library
```

Options: `--sdk-ref <ref>` (default `HEAD`; uncommitted changes are not included), `--overlay <dir>` (files laid over the workspace, such as `AGENTS.md` or a guide), `--model` (default `claude-opus-5-5`), `--effort` (default `xhigh`), `--max-seconds` (default `7200`).

The SDK is packed from the ref and cached in `.cache/`. The container gets the workspace, the overlay, and the packed SDK by copy, mounts nothing from the host, and is removed at the end. Only the solver receives the token. Claude Code's version is pinned in `run.ts` on purpose: changing it changes what is measured. The network is open, and web tools are disallowed but a shell command is not stopped from fetching a page.

## Results

`results/<run-id>/`:

- `run.json`: options, SDK commit, exit codes, `timedOut`, turns, usage, cost, and the models that answered (`servedModels` differs from `model` when the API substituted one).
- `session/`: Claude Code's session log, `<project>/<session>.jsonl`, with subagents below `<session>/subagents/`.
- `out/`: `stream.jsonl`, `stderr.log`, and `check.log` from `problems/<id>/check.sh`.
- `workspace/`: the final workspace without `node_modules`. The first Git commit is the untouched workspace.

The token is redacted in text and binary files, except in `.git` objects, which are compressed.

To compare two variants, run each and compare correctness, turns, tokens, and where the log shows friction. A few runs show friction; they do not show a difference in success rate.

## Add a problem

Create `problems/<id>/` with `prompt.md` (what the agent sees), `acceptance.md` (hidden), `check.sh` (hidden, runs in the container, exits non-zero on a failure), and `workspace/` (an app whose `package.json` depends on `file:./tailor-platform-sdk.tgz`).

- Prefer a composite problem close to a real project, but invent the business: this repository is public.
- State outcomes in the prompt, not the steps or the APIs.
- Verify every SDK fact an acceptance item states against the docs or the source.
- Confirm that `check.sh` fails on the untouched workspace and on a wrong answer.
- Do not let dependency updates edit the workspace: it is a baseline. `renovate.json` excludes it.
