import { ConfigError } from "../config/messages.ts";
import { MsbHomeError } from "../config/msb-home.ts";
import { escapedJson } from "../config/projects.ts";
import { ClaudeConfigError } from "../local-orchestrator/claude-config.ts";
import { secretTestNotes } from "../local-orchestrator/concierge-secret-test.ts";
import { escapeTerminalControls } from "../local-orchestrator/display-text.ts";
import {
  PinnedMicrosandboxUnavailableError,
  type runSecretTest,
} from "../local-orchestrator/secret-test.ts";
import { VmJobBusyError } from "../local-orchestrator/vm-job.ts";
import { KeychainReadError } from "../secret-file.ts";

export function secretTestOutput(
  report: Awaited<ReturnType<typeof runSecretTest>>,
) {
  return {
    report: escapedJson(report),
    notes: secretTestNotes(report).map(escapeTerminalControls),
  };
}

export function secretTestFailure(
  error: unknown,
  options?: { showWaitReason?: boolean; doctorCommand?: string },
) {
  const doctorCommand = options?.doctorCommand ?? "agent-bootstrap doctor";
  if (error instanceof VmJobBusyError)
    return {
      vmBusy: true,
      message: options?.showWaitReason
        ? escapeTerminalControls(error.message)
        : "A VM job or host check is blocking the secret self-test.",
      next: error.needsHostCheckClear
        ? "Clear the host check in Workplace, then retry."
        : "Wait for the other VM job to finish, then retry.",
    };
  if (error instanceof PinnedMicrosandboxUnavailableError)
    return {
      message: "Pinned Microsandbox is unavailable.",
      next: `Run ${doctorCommand} to check the pinned VM prerequisites.`,
    };
  if (error instanceof KeychainReadError)
    return {
      message: "The secret could not be read from Keychain.",
      next: "Check the configured Keychain item, then retry.",
    };
  if (error instanceof MsbHomeError)
    return {
      message: "The Microsandbox home is unavailable or invalid.",
      next: `Check MSB_HOME and microsandbox.home with ${doctorCommand}.`,
    };
  if (error instanceof ClaudeConfigError)
    return {
      message: "The Claude authentication configuration is invalid.",
      next: `Review the private Claude config.json and run ${doctorCommand}.`,
    };
  if (error instanceof ConfigError)
    return {
      message: "The secret self-test configuration is invalid.",
      next: `Run ${doctorCommand} and review the target's secret grant and authentication settings.`,
    };
  return {
    message:
      "The secret self-test stopped before a complete report was available.",
    next: "Check the pinned VM prerequisites and the configured Keychain item, then retry.",
  };
}
