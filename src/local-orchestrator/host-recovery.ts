import type { HostRecoveryObservations } from "./conductor-runtime.ts";
import { readHostNetworkRecovery } from "./stall-detection.ts";
import type { OrchestratorStore } from "./store.ts";

export function observeHostRecovery(
  store: OrchestratorStore,
): HostRecoveryObservations {
  return {
    ...store.workflowRead(readHostNetworkRecovery),
    usageLimit(executionId) {
      const reset = store.workflowRead((db) =>
        db
          .query<{ retryAtMs: number }>(
            `SELECT json_extract(result_json, '$.failure.resetAtMs') AS retryAtMs
            FROM executions WHERE id = ? AND status = 'failed'
              AND json_extract(result_json, '$.failure.class') = 'usage-limit'
              AND json_type(result_json, '$.failure.resetAtMs') = 'integer'`,
          )
          .get(executionId),
      );
      if (reset && Number.isSafeInteger(reset.retryAtMs) && reset.retryAtMs > 0)
        return { id: executionId, retryAtMs: reset.retryAtMs };
    },
  };
}
