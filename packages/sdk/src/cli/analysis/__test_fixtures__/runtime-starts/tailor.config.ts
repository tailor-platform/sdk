// eslint-disable-next-line no-restricted-imports -- test fixture runs as standalone config, needs node:path
import * as path from "node:path";
import * as url from "node:url";
import { defineConfig } from "@tailor-platform/sdk";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

export default defineConfig({
  id: "44444444-4444-4444-8444-444444444444",
  name: "runtime-starts",
  resolver: {
    api: { files: [path.join(__dirname, "resolvers/*.ts")], defaultPermission: "allowAnonymous" },
  },
  workflow: {
    files: [path.join(__dirname, "workflows/*.ts")],
  },
});
