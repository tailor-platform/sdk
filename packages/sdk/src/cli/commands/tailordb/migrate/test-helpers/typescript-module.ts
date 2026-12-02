import * as fs from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

export async function importTypeScriptFile(filePath: string) {
  const source = stripTypeScriptTypes(await fs.readFile(filePath, "utf8"));
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
