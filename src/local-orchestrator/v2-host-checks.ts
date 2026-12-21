import type { LocalGitIntegration } from "../git-integration.ts";
import type { ConductorExecution } from "./conductor-execution.ts";
import type { ProfileName } from "../sandbox-profiles.ts";
import {
  detectCheckApproval,
  pinnedCheckConfiguration,
  type CheckApprovalBinding,
  type CheckConfiguration,
} from "./check-approval.ts";
import { gradingInputChanges, gradingInputDigest } from "./check-inputs.ts";
import { checkApprovalComparison } from "./check-approval-comparison.ts";
import {
  planChecks,
  type CheckRunStart,
  type HostCheckRequest,
} from "./check-runner.ts";
import { CHECK_DEFINITION_FILE, type ResolvedChecks } from "./checks.ts";
import {
  builtInCredentialScanner,
  credentialHoldReason,
  type CredentialScanner,
} from "./credential-scan.ts";
import { escapeTerminalControls } from "./display-text.ts";
import { hostCheckApproval } from "./host-check-carry-over.ts";
import {
  emptyHostCheckOutcome,
  hashHostCheckFile,
  type HostCheckOutcome,
  type HostCheckRunner,
} from "./host-check-run.ts";
import {
  boundedChangedPaths,
  hostCheckDigest,
  hostCheckExposure,
  hostCheckRequirement,
  matchesHostCheckPath,
  readHostCheckPin,
  validateHostCheckHome,
  type HostCheckDeclaration,
} from "./host-checks.ts";
import { contentDigest } from "./model.ts";
import { OrchestratorStoreError, type OrchestratorStore } from "./store.ts";
import type {
  V2HostCheckPin,
  V2HostCheckRequest,
} from "./v2-host-check-store.ts";
import {
  beginCheckRun,
  finishCheckRun,
  type V2Task,
} from "./workflow-store.ts";

export interface V2HostCheckInputs {
  readDeclarations(): readonly HostCheckDeclaration[];
  git: Pick<
    LocalGitIntegration,
    | "candidateChanges"
    | "commitTreeChanges"
    | "commitTreeEntries"
    | "protectedPaths"
  >;
  readProtectedPaths(): readonly string[];
  archiveDigest(commit: string, profile?: ProfileName): Promise<string | null>;
}

export interface V2HostCheckExecution extends V2HostCheckInputs {
  prepareEnvironment?(
    commit: string,
    profile: ProfileName,
    assertCurrent: () => void,
  ): Promise<void>;
  runner?: HostCheckRunner;
  agentHome?: string;
  configFiles?: readonly string[];
  pack(commit: string, path: string): Promise<void>;
  archive(
    commit: string,
    profile?: ProfileName,
  ): ReturnType<Parameters<HostCheckRunner["run"]>[0]["archive"]>;
}

const point = "before-ai-review";

export async function screenHostCheckEvidence(
  scan: CredentialScanner,
  json: string,
) {
  await builtInCredentialScanner(json);
  if (scan !== builtInCredentialScanner) await scan(json);
}

export async function planV2HostChecks(
  store: OrchestratorStore,
  state: V2Task,
  binding: CheckApprovalBinding,
  checks: ResolvedChecks,
  inputs: V2HostCheckInputs | undefined,
  gitDir: string,
) {
  const { base, head } = binding;
  const { hostRequests } = planChecks(checks, point, head);
  const gates = hostRequests.filter(({ mode }) => mode === "gate");
  const advisory = hostRequests.filter(({ mode }) => mode === "advisory");
  if (!gates.length)
    return {
      advisory,
      skipped: [],
      required: [],
      skipsCurrent: () => true,
    } as const;
  if (!inputs) throw new Error("missing-v2-host-check-inputs");
  const declarations = inputs.readDeclarations();
  if (
    gates.some(
      (gate) => !declarations.some(({ name }) => name === gate.hostCheck),
    )
  )
    throw new Error("missing-v2-host-check-declaration");
  const gateDeclarations = declarations.filter(({ name }) =>
    gates.some((gate) => gate.hostCheck === name),
  );
  const changes = await inputs.git
    .candidateChanges(base, head)
    .catch(() => undefined);
  const { required, skipped } =
    changes === undefined
      ? {
          required: gateDeclarations.map((declaration) => ({
            declaration,
            matched: [],
          })),
          skipped: [],
        }
      : hostCheckRequirement(gateDeclarations, changes);
  const ordered = required.flatMap((item) =>
    gates
      .filter((gate) => gate.hostCheck === item.declaration.name)
      .map((gate) => ({ ...item, gate })),
  );
  const skippedDigests = gateDeclarations
    .filter(({ name }) => skipped.includes(name))
    .map((declaration) => ({
      name: declaration.name,
      digest: hostCheckDigest(declaration),
    }));
  const pinInputs = async () => ({
    archive: await inputs.archiveDigest(head, checks.profile),
    protectedPaths: await inputs.git.protectedPaths(base, head, [
      ...checks.protectedPaths,
      ...inputs.readProtectedPaths(),
    ]),
  });
  return {
    advisory,
    skipped: gates.filter((gate) => skipped.includes(gate.hostCheck)),
    changedPaths: changes?.map(({ path }) => path),
    required: ordered,
    pinInputs,
    skipsCurrent() {
      if (!skippedDigests.length) return true;
      const latest = inputs.readDeclarations();
      return skippedDigests.every(({ name, digest }) =>
        latest.some(
          (declaration) =>
            declaration.name === name &&
            hostCheckDigest(declaration) === digest,
        ),
      );
    },
    async pin() {
      const { archive, protectedPaths } = await pinInputs();
      const source = store.v2HostCheckCarryOverSource(state, binding);
      const pin = await hostCheckApproval(
        { base, candidate: head },
        ordered,
        protectedPaths,
        archive,
        changes === undefined
          ? undefined
          : {
              git: inputs.git,
              source: () => source,
              compareAllChecks: true,
            },
      );
      const definitionDigest = checks.digest;
      const subjectChecks = await Promise.all(
        pin.checks.map(async (check, index) => {
          if (!check.carryOver) return;
          const {
            since: _since,
            comparisonOnly: _comparisonOnly,
            ...inputs
          } = check.carryOver;
          const { gate } = ordered[index]!;
          return {
            declarationDigest: check.declarationDigest,
            gradingDigest: await gradingInputDigest(
              gitDir,
              head,
              gate.inputs,
              gate.digest,
            ),
            ...inputs,
          };
        }),
      );
      const subjectDigest = subjectChecks.every((check) => check !== undefined)
        ? contentDigest({ definitionDigest, checks: subjectChecks })
        : undefined;
      const approvedInputs: V2HostCheckPin = {
        ...pin,
        definitionDigest,
        ...(subjectDigest && { subjectDigest }),
        checks: pin.checks.map((check, index) => {
          const { declaration, gate } = ordered[index]!;
          return {
            ...check,
            timeoutMs: declaration.timeoutMs,
            ...(declaration.triggers && { triggers: declaration.triggers }),
            inputs: gate.inputs,
          };
        }),
      };
      const carries = ordered.every(
        ({ declaration }) => declaration.approvalCarryOver,
      );
      const rebaseComparison = await compareRebasedHostApproval(
        gitDir,
        inputs.git,
        head,
        approvedInputs,
        carries,
        source,
      );
      const request: V2HostCheckRequest = {
        type: "host-check",
        binding,
        attempt: state.journalAttempt,
        pin: approvedInputs,
        exposure: hostCheckExposure,
        ...(rebaseComparison && { rebaseComparison }),
        ...(carries && {
          carryOverNotice:
            "This approval may carry over to revisions in this Task attempt or after a clean rebase if the approved inputs are unchanged.",
        }),
      };
      return { request, archive };
    },
  };
}

async function compareRebasedHostApproval(
  gitDir: string,
  git: V2HostCheckInputs["git"],
  head: string,
  current: V2HostCheckPin,
  carries: boolean,
  source: ReturnType<OrchestratorStore["v2HostCheckCarryOverSource"]>,
) {
  const previous = source?.rebase;
  if (!source || !previous) return;
  const previousDigest = previous.subjectDigest ?? null;
  const currentDigest = current.subjectDigest ?? null;
  if (
    carries &&
    !source.lapsed &&
    currentDigest &&
    previousDigest === currentDigest
  )
    return;
  const checks = [...previous.checks, ...current.checks];
  const [declared, triggered] = await Promise.allSettled([
    gradingInputChanges(gitDir, source.candidate, head, [
      ...checks.flatMap(({ inputs }) => inputs ?? []),
      ...(current.definitionDigest !== previous.definitionDigest
        ? [CHECK_DEFINITION_FILE]
        : []),
    ]),
    git
      .commitTreeChanges(source.candidate, head)
      .then((changes) =>
        changes
          .filter(
            ({ path, oldMode, newMode }) =>
              checks.some(({ triggers }) =>
                matchesHostCheckPath(triggers, path),
              ) ||
              [oldMode, newMode].some(
                (mode) => mode !== "000000" && mode !== "100644",
              ),
          )
          .map(({ path }) => path),
      ),
  ]);
  return checkApprovalComparison(
    gitDir,
    head,
    {
      approvalId: source.proposalId,
      previousHead: source.candidate,
      previousDigest,
      currentDigest,
      reason:
        !previousDigest || !currentDigest
          ? "approval-subject-unavailable"
          : previousDigest !== currentDigest
            ? "approval-subject-changed"
            : source.lapsed
              ? "approval-already-lapsed"
              : "approval-carry-over-disabled",
    },
    [
      ...(declared.status === "fulfilled" ? declared.value : []),
      ...(triggered.status === "fulfilled" ? triggered.value : []),
    ],
    declared.status === "rejected" || triggered.status === "rejected",
  );
}

export async function refreshV2HostCheckRequest(
  store: OrchestratorStore,
  taskId: string,
  config: CheckConfiguration,
  inputs: V2HostCheckInputs,
) {
  const state = store.v2Task(taskId);
  if (
    !state ||
    state.stage !== "check" ||
    state.holdReason !== "host-check-required" ||
    !state.baseMainCommit ||
    !state.candidateCommit
  )
    return;
  const { baseMainCommit: base, candidateCommit: head } = state;
  const pinned = pinnedCheckConfiguration(config, base, head);
  const approval = await detectCheckApproval(config.gitDir, base, head, pinned);
  const checks = approval.required ? pinned.candidateChecks : pinned.baseChecks;
  if (!checks) return;
  const binding = {
    base,
    head,
    checkDefinitionVersion: approval.approvalDigest,
    reviewRuleVersion: store.v2ReviewRulesVersion(state.goalId),
  };
  const plan = await planV2HostChecks(
    store,
    state,
    binding,
    checks,
    inputs,
    config.gitDir,
  );
  if (!plan.required.length || !plan.pin) return;
  const { request } = await plan.pin();
  return { ...request, revision: state.revision };
}

function runStart(gate: HostCheckRequest, digest: string): CheckRunStart {
  const { inputs: _, hostCheck: __, ...pin } = gate;
  return { ...pin, digest, rerun: false };
}

export async function recordV2HostSkips(
  store: OrchestratorStore,
  state: V2Task,
  binding: CheckApprovalBinding,
  gitDir: string,
  plan: Awaited<ReturnType<typeof planV2HostChecks>>,
  scan: CredentialScanner,
  current: () => boolean,
  conductorExecution?: ConductorExecution,
) {
  const bindingDigest = contentDigest(binding);
  const skipped = [
    ...plan.advisory.map((gate) => ({
      gate,
      result: { code: "host-check-advisory", bindingDigest },
    })),
    ...plan.skipped.map((gate) => ({
      gate,
      result: {
        code: "no-trigger",
        bindingDigest,
        changedPaths: boundedChangedPaths(plan.changedPaths ?? []),
      },
    })),
  ];
  for (const { gate, result } of skipped) {
    try {
      await screenHostCheckEvidence(scan, JSON.stringify(result));
    } catch (error) {
      return credentialHoldReason(error);
    }
    const digest = await gradingInputDigest(
      gitDir,
      gate.commit,
      gate.inputs,
      gate.digest,
    );
    if (!current()) return;
    store.workflowWrite((db, audit) => {
      if (
        db
          .query(
            `SELECT 1 FROM check_runs WHERE task_id = ? AND check_name = ?
           AND location = 'host' AND status = 'skipped' AND commit_oid = ?
           AND check_digest = ? AND point = ? AND mode = ?
           AND json_extract(result_json, '$.bindingDigest') = ? LIMIT 1`,
          )
          .get(
            state.taskId,
            gate.name,
            gate.commit,
            digest,
            gate.point,
            gate.mode,
            bindingDigest,
          )
      )
        return;
      const id = beginCheckRun(db, audit, {
        ...runStart(gate, digest),
        taskId: state.taskId,
      });
      finishCheckRun(db, audit, { runId: id, status: "skipped", result });
    }, conductorExecution);
  }
}

type Authorization = NonNullable<
  ReturnType<OrchestratorStore["v2HostCheckAuthorization"]>
>;
type GateResult = { name: string; runId: string };
type Failure = {
  name: string;
  location: "host";
  exitCode: number | null;
  tail: string;
};
type BatchResult = { gates: GateResult[] } & (
  | { status: "paused" }
  | { status: "pass" | "stale" | "blocked" }
  | { status: "drift"; archiveChanged?: boolean }
  | { status: "boundary"; reason: string }
  | { status: "fail"; feedback: Failure }
);

function boundedResult<T extends { lastLines: string[] }>(result: T) {
  while (
    Buffer.byteLength(JSON.stringify(result)) > 4096 &&
    result.lastLines.length
  ) {
    if (result.lastLines.length > 1) result.lastLines.shift();
    else {
      const line = result.lastLines[0]!;
      if (!line.length) result.lastLines.pop();
      else result.lastLines[0] = line.slice(Math.ceil(line.length / 2));
    }
  }
  return result;
}

async function readTail(outcome: HostCheckOutcome, scan: CredentialScanner) {
  try {
    await screenHostCheckEvidence(scan, outcome.tail);
    return {
      lastLines: outcome.tail
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-10)
        .map(escapeTerminalControls),
      boundary: undefined,
    };
  } catch (error) {
    return { lastLines: [], boundary: credentialHoldReason(error) };
  }
}

async function hostConfigSnapshot(execution: V2HostCheckExecution) {
  try {
    return JSON.stringify(
      await Promise.all((execution.configFiles ?? []).map(hashHostCheckFile)),
    );
  } catch {
    return null;
  }
}

function hostStateSnapshot(store: OrchestratorStore, taskId: string) {
  try {
    return store.v2HostCheckTamperDigest(taskId);
  } catch {
    return null;
  }
}

export async function runV2HostChecks({
  store,
  state,
  binding,
  gitDir,
  checks,
  plan,
  request,
  archive,
  authorization,
  execution,
  scan,
  current,
  canStart,
  conductorExecution,
}: {
  store: OrchestratorStore;
  state: V2Task;
  binding: CheckApprovalBinding;
  gitDir: string;
  checks: ResolvedChecks;
  canStart?: () => boolean;
  plan: Awaited<ReturnType<typeof planV2HostChecks>>;
  request: V2HostCheckRequest;
  archive: string | null;
  authorization: Authorization;
  execution: V2HostCheckExecution;
  scan: CredentialScanner;
  current: () => boolean;
  conductorExecution?: ConductorExecution;
}): Promise<BatchResult> {
  const gates: GateResult[] = [];
  let batchId: string | undefined;
  const lapse = (status: "stale" | "drift") => {
    if (batchId) store.lapseV2HostChecks(state, batchId, conductorExecution);
    return { status, gates };
  };
  try {
    for (const [index, { declaration, gate }] of plan.required.entries()) {
      if (!current()) return lapse("stale");
      const { base, head: candidate } = binding;
      const digest = await gradingInputDigest(
        gitDir,
        candidate,
        gate.inputs,
        gate.digest,
      );
      const configAtStart = await hostConfigSnapshot(execution);
      const refreshed = await (async () => {
        const latest = await planV2HostChecks(
          store,
          state,
          binding,
          checks,
          execution,
          gitDir,
        );
        if (!latest.required.length || !latest.pinInputs) return null;
        const { archive, protectedPaths } = await latest.pinInputs();
        return readHostCheckPin(
          { base, candidate },
          latest.required.map((item) => item.declaration),
          archive,
          protectedPaths,
        );
      })().catch(() => undefined);
      const configBefore = await hostConfigSnapshot(execution);
      if (!current()) return lapse("stale");
      if (
        !refreshed ||
        refreshed.digest !== request.pin.digest ||
        (configAtStart !== null &&
          configBefore !== null &&
          configAtStart !== configBefore)
      )
        return lapse("drift");
      const msbHome = declaration.env?.MSB_HOME ?? null;
      let fault: HostCheckOutcome["failure"];
      try {
        validateHostCheckHome(
          declaration,
          execution.agentHome,
          "Edit the target's host-check declaration.",
        );
        if (!execution.runner || configBefore === null) fault = "setup";
      } catch {
        fault = "setup";
      }
      if (!batchId && canStart?.() === false)
        return { status: "paused", gates };
      let runId;
      try {
        runId = store.beginV2HostCheck(
          state,
          binding,
          request.pin,
          runStart(gate, digest),
          {
            index,
            msbHome,
            ...(batchId && { batchId }),
            authorization,
            declarationName: declaration.name,
          },
          conductorExecution,
        );
      } catch (error) {
        if (
          error instanceof OrchestratorStoreError &&
          (error.code === "goal-discarding" ||
            error.code === "stale-task-stage" ||
            error.code === "approval-forbidden")
        )
          return lapse("stale");
        throw error;
      }
      batchId ??= runId;
      const before = hostStateSnapshot(store, state.taskId);
      const outcome =
        fault || before === null
          ? emptyHostCheckOutcome(fault ?? "setup")
          : await execution
              .runner!.run({
                check: declaration,
                executable: refreshed.executables[index]!,
                pack: (path) => execution.pack(candidate, path),
                archiveDigest: archive,
                archive: () => execution.archive(candidate, checks.profile),
              })
              .catch(() => emptyHostCheckOutcome("setup"));
      const { lastLines, boundary } = await readTail(outcome, scan);
      const tampered =
        !fault &&
        before !== null &&
        (configBefore !== (await hostConfigSnapshot(execution)) ||
          before !== hostStateSnapshot(store, state.taskId));
      const drift =
        !tampered &&
        !outcome.cleanupFailed &&
        (outcome.failure === "executable-changed" ||
          outcome.failure === "archive-changed");
      const hostFault =
        !drift &&
        (outcome.cleanupFailed ||
          outcome.failure ||
          (outcome.exitStatus === null &&
            !outcome.signal &&
            !outcome.timedOut));
      const { code, status } = tampered
        ? ({ code: "tampered", status: "error" } as const)
        : hostFault
          ? ({ code: "host-fault", status: "error" } as const)
          : boundary
            ? ({ code: boundary, status: "error" } as const)
            : drift
              ? ({ code: "approval-inputs-changed", status: "error" } as const)
              : outcome.timedOut
                ? ({ code: "check-timeout", status: "timed-out" } as const)
                : outcome.signal || outcome.exitStatus !== 0
                  ? ({ code: "check-failed", status: "failed" } as const)
                  : ({ code: "passed", status: "passed" } as const);
      const result = boundedResult({
        code,
        exitCode: outcome.exitStatus,
        ...(outcome.signal && { signal: outcome.signal }),
        timedOut: outcome.timedOut,
        durationMs: outcome.durationMs,
        lastLines,
        stdoutDigest: outcome.stdoutDigest,
        stderrDigest: outcome.stderrDigest,
        gradingInputDigest: digest,
        hostCheckDigest: request.pin.checks[index]!.declarationDigest,
        pinDigest: request.pin.digest,
        ...(code === boundary && { classification: "boundary-violation" }),
      });
      const block = store.finishV2HostCheck(
        state,
        runId,
        outcome,
        tampered,
        {
          status,
          result,
          last: index === plan.required.length - 1,
          ...(drift && { approvalInputsChanged: true }),
        },
        conductorExecution,
      );
      if (block) return { status: "blocked", gates };
      if (boundary) return { status: "boundary", reason: boundary, gates };
      if (drift)
        return {
          status: "drift",
          archiveChanged: outcome.failure === "archive-changed",
          gates,
        };
      if (status !== "passed")
        return {
          status: "fail",
          gates,
          feedback: {
            name: gate.name,
            location: "host",
            exitCode: result.exitCode,
            tail: [
              ...(outcome.signal ? [outcome.signal] : []),
              ...lastLines,
            ].join("\n"),
          },
        };
      gates.push({ name: gate.name, runId });
    }
    return { status: "pass", gates };
  } catch (error) {
    if (batchId) {
      try {
        store.interruptV2HostChecks(state, batchId);
      } catch (interruptError) {
        if (error instanceof Error)
          Reflect.defineProperty(error, "cause", {
            value:
              error.cause === undefined
                ? interruptError
                : new AggregateError([error.cause, interruptError]),
            configurable: true,
            writable: true,
          });
      }
    }
    throw error;
  }
}
