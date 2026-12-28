import assert from "node:assert/strict";
import { runAutomaticResumeTests } from "./automatic-resume-process.ts";

const requires = [
  ["ResumeAutomaticRecovery", "matchingWait"],
  ["ResumeAutomaticRecovery", "waitDue"],
  ["ResumeAutomaticRecovery", "hostAvailable"],
  ["StartHostOutageProbe", "transientWait"],
  ["StartHostOutageProbe", "waitDue"],
  ["StartHostOutageProbe", "probeWindow"],
  ["StartHostOutageProbe", "journalRoom"],
  ["HoldAdvisoryBoundary", "boundaryFinding"],
  ["HoldAdvisoryBoundary", "replaceableHold"],
  ["ResumeWithdrawal", "resumableHold"],
] as const;

const conductor = "test/conductor-runtime.test.ts";
const store = "test/local-orchestrator-v2-store-holds.test.ts";
const wiring = [
  [
    "resume",
    conductor,
    "automatic resume wiring: automatic-recovery audit commits",
  ],
  [
    "probe",
    conductor,
    "automatic resume wiring: host-outage-probe audit commits",
  ],
  ["invalid-wait", conductor, "automatic resume parity: corrupt wait revision"],
  [
    "advisory",
    conductor,
    "automatic resume wiring: advisory (check|human-review) / null",
  ],
  [
    "deferred-withdrawal",
    store,
    "automatic resume parity: deferred withdrawal after automatic-recovery rejection",
  ],
  ["withdraw", store, "automatic resume wiring: goal-discard / null"],
  ["journal", store, "automatic resume wiring: journal-attempt-limit / null"],
  [
    "withdrawal-resume",
    "test/task-resume.test.ts",
    "automatic resume wiring: Check withdrawal with unresolved merge / null",
  ],
] as const;

const guards = [
  [
    "resume-wait-recheck",
    conductor,
    "automatic resume wiring: automatic-recovery rechecks the selected wait",
  ],
  [
    "probe-wait-recheck",
    conductor,
    "automatic resume wiring: host-outage-probe rechecks the selected wait",
  ],
  [
    "wait-start-time",
    "test/automatic-resume-model.test.ts",
    "automatic wait: retry due before the wait started",
  ],
  [
    "host-rejection-per-route",
    store,
    "automatic resume audit: one host rejection per Task revision across routes",
  ],
] as const;

function assertKilled(selection: string, file: string, pattern: string) {
  const baseline = runAutomaticResumeTests(
    "current",
    [file],
    pattern,
    `automatic-resume baseline (${file}; ${pattern})`,
  );
  assert.equal(baseline.status, 0, baseline.output);
  const mutant = runAutomaticResumeTests(
    selection,
    [file],
    pattern,
    `automatic-resume mutation ${selection} (${file}; ${pattern})`,
  );
  assert.equal(mutant.status, 1, selection + "\n" + mutant.output);
  assert.match(
    mutant.output,
    new RegExp("\\(fail\\) " + pattern),
    mutant.output,
  );
  console.log(selection);
}

for (const [command, requirement] of requires)
  assertKilled(
    `requires:${command}:${requirement}`,
    "test/automatic-resume-model.test.ts",
    `requires: ${command} ${requirement}`,
  );
for (const [route, file, pattern] of wiring)
  assertKilled("wiring:" + route, file, pattern);
for (const [guard, file, pattern] of guards)
  assertKilled("guard:" + guard, file, pattern);

console.log(
  `${requires.length} requires, ${wiring.length} wiring and ${guards.length} guard mutations detected`,
);
