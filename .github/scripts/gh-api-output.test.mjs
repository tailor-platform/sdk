import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const githubDir = new URL("../", import.meta.url);

const ghApiCalls = (text) =>
  text
    .replace(/\\\n\s*/g, " ")
    .split("\n")
    .filter((line) => !/^\s*(?:-\s+)?(?:name:|#)/.test(line))
    .flatMap((line) => line.split(/\bgh api\b/).slice(1))
    .map((args) => `gh api${args.split(/&&|\|\||;/)[0].trimEnd()}`);

const lacksOutputFilter = (call) => !/\s(?:--silent\b|--jq\b|-q)/.test(call);

test("flags each gh api call that passes neither --silent nor a --jq filter", () => {
  const text = [
    'gh api "repos/o/r/pulls/1"',
    "gh api repos/o/r/issues/1/comments -X POST -f body=hi",
    "gh api repos/o/r/issues -f title=t",
    "gh api --method post repos/o/r/issues/1/comments -F body=@f",
    "gh api --input f repos/o/r/rulesets",
    "gh api graphql -f query='{ viewer { login } }'",
    "gh api --silent --method POST repos/o/r/issues -f title=t",
    "gh api -X PATCH repos/o/r/issues/comments/1 \\",
    "  --silent -F body=@f",
    'ID=$(gh api -X POST repos/o/r/issues -f title=t --jq ".number")',
    "gh api repos/o/r --jq=.id",
    "sha=$(gh api repos/o/r/contents/f -q .sha)",
    "body=$(gh api repos/o/r/pulls/3)",
    'GH_TOKEN="$APP_TOKEN" gh api repos/o/r/issues/1/labels -f labels[]=bug',
    "elif gh api repos/o/r/pulls/1/merge -X PUT; then",
    "{ gh api repos/o/r/issues/2/lock -X PUT; }",
    "gh api repos/o/r/issues/3/lock -X PUT && git push -q",
    "gh api repos/o/r/issues/4/lock -X PUT || grep -q x f",
    "true; gh api repos/o/r/issues/5/lock -X DELETE; grep -q x f",
    "- run: gh api repos/o/r/issues/6 -X PATCH -f state=open",
    "- name: Check gh api output",
    "  # gh api prints the response body",
  ].join("\n");

  assert.deepEqual(ghApiCalls(text).filter(lacksOutputFilter), [
    'gh api "repos/o/r/pulls/1"',
    "gh api repos/o/r/issues/1/comments -X POST -f body=hi",
    "gh api repos/o/r/issues -f title=t",
    "gh api --method post repos/o/r/issues/1/comments -F body=@f",
    "gh api --input f repos/o/r/rulesets",
    "gh api graphql -f query='{ viewer { login } }'",
    "gh api repos/o/r/pulls/3)",
    "gh api repos/o/r/issues/1/labels -f labels[]=bug",
    "gh api repos/o/r/pulls/1/merge -X PUT",
    "gh api repos/o/r/issues/2/lock -X PUT",
    "gh api repos/o/r/issues/3/lock -X PUT",
    "gh api repos/o/r/issues/4/lock -X PUT",
    "gh api repos/o/r/issues/5/lock -X DELETE",
    "gh api repos/o/r/issues/6 -X PATCH -f state=open",
  ]);
});

test("gh api calls in YAML and shell files under .github pass --silent or --jq, since the runner runs ##[command] text quoted in a printed response", () => {
  const calls = readdirSync(githubDir, { recursive: true })
    .filter((file) => /\.(?:ya?ml|sh)$/.test(file))
    .flatMap((file) =>
      ghApiCalls(readFileSync(new URL(file, githubDir), "utf8")).map((call) => `${file}: ${call}`),
    );

  assert.ok(calls.length > 0);
  assert.deepEqual(calls.filter(lacksOutputFilter), []);
});
