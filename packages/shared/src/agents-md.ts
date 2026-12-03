const START = "<!-- tailor-sdk:start -->";
const END = "<!-- tailor-sdk:end -->";

const BLOCK = `${START}

## Tailor Platform SDK

This project uses \`@tailor-platform/sdk\`, which ships the documentation of the installed version. A parent directory may hold the \`node_modules\` below.

- Read \`node_modules/@tailor-platform/sdk/agent-skills/tailor/SKILL.md\` first. It lists every documentation page and what the page covers.
- Before writing code that uses the SDK, read the pages that match the task in \`node_modules/@tailor-platform/sdk/docs/\`.

${END}`;

interface BlockRange {
  start: number;
  end: number;
}

function findBlock(content: string): BlockRange | "absent" | "malformed" {
  const starts = content.split(START).length - 1;
  const ends = content.split(END).length - 1;
  if (starts === 0 && ends === 0) return "absent";
  const start = content.indexOf(START);
  const end = content.indexOf(END);
  if (starts !== 1 || ends !== 1 || end < start) return "malformed";
  return { start, end: end + END.length };
}

/**
 * Write the block that points agents at the installed SDK's docs.
 * @param content - Content of an AGENTS.md or CLAUDE.md, or an empty string when there is none
 * @returns The content with the current block, or undefined when its markers are malformed
 */
export function upsertAgentsMdBlock(content: string): string | undefined {
  const range = findBlock(content);
  if (range === "malformed") return undefined;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const block = BLOCK.replaceAll("\n", eol);
  if (range !== "absent") {
    return content.slice(0, range.start) + block + content.slice(range.end);
  }
  const text = content.trimEnd();
  return (text === "" ? "" : `${text}${eol}${eol}`) + block + eol;
}

/**
 * Remove the block that upsertAgentsMdBlock writes.
 * @param content - Content of an AGENTS.md or CLAUDE.md
 * @returns The content without the block, or undefined when its markers are malformed
 */
export function removeAgentsMdBlock(content: string): string | undefined {
  const range = findBlock(content);
  if (range === "malformed") return undefined;
  if (range === "absent") return content;
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const before = content.slice(0, range.start).trimEnd();
  const after = content
    .slice(range.end)
    .replace(/^(?:[ \t]*\r?\n)+/, "")
    .trimEnd();
  const text = [before, after].filter(Boolean).join(eol + eol);
  return text === "" ? "" : text + eol;
}
