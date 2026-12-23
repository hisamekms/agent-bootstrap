import { readFileSync } from "node:fs";
import { exposeRecoveryHoldMethods } from "./conductor-hold-process.ts";
import { preloadStoreHoldSource as preloadSource } from "./v2-store-hold-process.ts";

preloadSource(
  "conductor-hold-rejection",
  /\/src\/local-orchestrator\/conductor-runtime\.ts$/,
  (path) => exposeRecoveryHoldMethods(readFileSync(path, "utf8")),
);
