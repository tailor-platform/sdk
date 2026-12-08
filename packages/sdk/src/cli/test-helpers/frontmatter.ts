import { parseYAML } from "confbox";

/**
 * Parse the YAML frontmatter of a Markdown document.
 * @param content - Markdown source
 * @returns The frontmatter's fields, or null when the document has none
 */
export function extractFrontmatter(content: string): Record<string, unknown> | null {
  const source = /^---\n([\s\S]+?)\n---/.exec(content)?.[1];
  if (source === undefined) return null;
  const parsed = parseYAML(source);
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
}
