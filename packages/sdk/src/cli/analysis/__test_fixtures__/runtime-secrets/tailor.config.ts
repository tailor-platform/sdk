import * as url from "node:url";
import { defineConfig } from "@tailor-platform/sdk";
import * as path from "pathe";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

export default defineConfig({
  id: "55555555-5555-4555-8555-555555555555",
  name: "runtime-secrets",
  resolver: {
    api: { files: [path.join(__dirname, "resolvers/*.ts")], defaultPermission: "allowAnonymous" },
  },
});
