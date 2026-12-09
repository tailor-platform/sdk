import * as url from "node:url";
import { defineConfig } from "@tailor-platform/sdk";
import * as path from "pathe";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

export default defineConfig({
  id: "66666666-6666-4666-8666-666666666666",
  name: "external-services",
  db: {
    "shared-db": { external: true },
  },
  resolver: {
    api: { files: [path.join(__dirname, "resolvers/*.ts")], defaultPermission: "allowAnonymous" },
    "shared-api": { external: true },
  },
  auth: { name: "corp-auth", external: true },
  idp: { name: "corp-idp", external: true },
});
