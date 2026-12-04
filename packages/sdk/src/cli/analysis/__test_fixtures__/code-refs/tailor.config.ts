// eslint-disable-next-line no-restricted-imports -- test fixture runs as standalone config, needs node:path
import * as path from "node:path";
import * as url from "node:url";
import { defineConfig } from "@tailor-platform/sdk";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

export default defineConfig({
  id: "33333333-3333-4333-8333-333333333333",
  name: "code-refs",
  db: {
    main: { files: [path.join(__dirname, "tailordb/*.ts")] },
  },
  resolver: {
    api: { files: [path.join(__dirname, "resolvers/*.ts")], defaultPermission: "allowAnonymous" },
  },
});
