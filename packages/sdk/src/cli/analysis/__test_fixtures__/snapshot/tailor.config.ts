// eslint-disable-next-line no-restricted-imports -- test fixture runs as standalone config, needs node:path
import * as path from "node:path";
import * as url from "node:url";
import { defineAuth, defineConfig, defineSecretManager } from "@tailor-platform/sdk";

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const auth = defineAuth("main-auth", {
  machineUserAttributes: {},
  machineUsers: {
    worker: { attributes: {} },
  },
});

export default defineConfig({
  id: "77777777-7777-4777-8777-777777777777",
  name: "snapshot",
  db: {
    main: { files: [path.join(__dirname, "tailordb/*.ts")] },
  },
  resolver: {
    api: { files: [path.join(__dirname, "resolvers/*.ts")], defaultPermission: "allowAnonymous" },
  },
  auth,
  secrets: defineSecretManager({
    vault: { "api-key": "fixture-value" },
  }),
  executor: { files: [path.join(__dirname, "executors/*.ts")] },
  workflow: {
    files: [path.join(__dirname, "workflows/*.ts")],
  },
});
