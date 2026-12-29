import { parentPort } from "node:worker_threads";
import { analyzeApplication } from "@tailor-platform/sdk/cli";
import { buildCatalog } from "./catalog-model";
import type { CatalogWorkerMessage } from "./protocol";

if (parentPort === null) throw new Error("This module runs as a worker thread.");

let message: CatalogWorkerMessage;
try {
  message = { type: "catalog", workflows: buildCatalog(await analyzeApplication()) };
} catch (error) {
  message = { type: "error", message: error instanceof Error ? error.message : String(error) };
}
parentPort.postMessage(message);
process.exit(0);
