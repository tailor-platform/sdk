import { defineWorkspace } from "@tailor-platform/sdk";

export default defineWorkspace({
  db: { main: { files: [] } },
  apps: { shop: { db: ["main"] } },
});
