import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeRoleHarness } from "../src/actors.ts";
import { IntegrationJournal } from "../src/integration-journal.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import { createTaskExecutor } from "../src/local-orchestrator/tasks.ts";
import { writeWorkspaceTar } from "../src/oci-image.ts";
import { NOTE_LIMIT_BYTES } from "../src/sandbox-runtime.ts";
import { fixtureGit, initConfigRepo } from "./config-fixture.ts";
import {
  claudeResult,
  orchestratorFixture,
  WaitingConductor,
} from "./local-orchestrator-fixture.ts";

const initialAnswer = JSON.stringify({
  review: "revise",
  notes: "The candidate discards the first record.".padEnd(
    NOTE_LIMIT_BYTES + 1,
    ".",
  ),
});
const correctedAnswer = JSON.stringify({
  review: "pass",
  notes: "The correction mistakenly removed that finding.",
});

for (const scenario of [
  "rejected correction",
  "plain credential",
  "escaped credential",
] as const) {
  test(
    `v2 Reviewer response handles ${scenario}`,
    { timeout: 30_000 },
    async () => {
      using fixture = orchestratorFixture("v2-reviewer-response-");
      const { root, store } = fixture;
      const repoRoot = initConfigRepo(join(root, "checkout"));
      const directory = join(root, "workplace");
      mkdirSync(directory, { mode: 0o700 });
      mkdirSync(join(repoRoot, "docs"));
      writeFileSync(join(repoRoot, "docs/example.md"), "Original example\n");
      fixtureGit(repoRoot, "add", ".");
      fixtureGit(repoRoot, "commit", "-m", "docs: add the fixture example");
      const base = fixtureGit(repoRoot, "rev-parse", "HEAD");
      store.configureWorkflow("v2");
      store.configureNextTaskSource({ next: goalAcceptanceTask });
      const goal = store.proposeGoal(
        {
          title: "Update the example",
          description: "",
          acceptance: ["Explain the input to the example"],
          scope: {
            paths: ["docs/"],
            actors: ["Executor"],
            profiles: ["base"],
            maxTasks: 1,
            budgets: { maxExecutionMs: 1000, maxRetries: 2, maxTokens: 100 },
          },
        },
        { kind: "operator" },
      );
      const { goalId } = store.decide(goal.id, {
        decision: "approve",
        digest: goal.digest,
        answerer: { kind: "human" },
      });
      assert.ok(goalId);
      const taskId = store.listTasks(goalId)[0]!.id;
      const harness = claudeRoleHarness({
        auth: { mode: "external" },
        model: "fixture",
        tools: [],
      });
      const tree = writeWorkspaceTar([
        {
          path: "docs",
          type: "directory",
          mode: 0o755,
          linkname: "",
          data: Buffer.alloc(0),
        },
        {
          path: "docs/example.md",
          type: "file",
          mode: 0o644,
          linkname: "",
          data: Buffer.from("Updated example\n"),
        },
      ]);
      const marker = "Synthetic private reviewer diagnostic";
      const credentialSuffix = `hp_${"fixture123".repeat(4)}`;
      const diagnostic = `{"review":"revise","notes":"${marker}","extra":"${scenario === "escaped credential" ? "\\u0067" : "g"}${credentialSuffix}"}`;
      // Keep the response text as supplied, without the decoded copy a Claude
      // structured_output field would add to the fixture.
      const credentialResponse = Buffer.from(
        JSON.stringify({ result: diagnostic }),
      );
      if (scenario === "escaped credential")
        assert.ok(!credentialResponse.includes(`g${credentialSuffix}`));
      const reviewRuns: string[] = [];
      const executor = createTaskExecutor({
        store,
        repoRoot,
        directory,
        snapshotCommit: base,
        worker: () => harness,
        reviewer: harness,
        verification: { command: { argv: ["verify"], timeoutMs: 1000 } },
        host: {
          async runWorker(_plan, id) {
            return {
              id: id!,
              outcome: "ok",
              artifacts: {
                files: [],
                tree,
                message: Buffer.from("docs: update the example\n"),
              },
            };
          },
          async runVerification(_plan, id) {
            return {
              id: id!,
              outcome: "ok",
              response: Buffer.from('{"review":"pass"}'),
            };
          },
          async runReviewer({ command }, id, context) {
            assert.ok(id);
            reviewRuns.push(id);
            if (scenario !== "rejected correction")
              return { id, outcome: "ok", response: credentialResponse };
            if (context?.retryOfExecutionId) {
              assert.equal(context.retryOfExecutionId, reviewRuns[0]);
              assert.ok(command.workSession?.restore);
              return {
                id,
                outcome: "ok",
                response: Buffer.from(
                  claudeResult({ result: correctedAnswer }),
                ),
              };
            }
            const response = Buffer.from(
              claudeResult({ result: initialAnswer }),
            );
            assert.equal(command.workSession?.captureWhen?.(response), true);
            return {
              id,
              outcome: "ok",
              response,
              workSession: Buffer.from(
                `projects/-review/${command.argv.at(-2)}.jsonl\n{"message":"fixture review transcript"}\n`,
              ),
            };
          },
        },
      });
      const conductor = new WaitingConductor({
        store,
        tasks: executor,
        tryVmJobSlot: () => () => {},
        currentMain: async () => base,
      });
      for (const phase of ["implement", "check", "ai-review"]) {
        await conductor.tick();
        assert.equal(store.v2Task(taskId)?.stage, phase);
        assert.equal(store.v2Task(taskId)?.holdReason, null);
      }
      await conductor.tick();
      const state = store.v2Task(taskId)!;
      const journal = new IntegrationJournal(
        join(directory, "integrations", taskId, `v2-${state.journalAttempt}`),
        taskId,
      );
      const events = await journal.read();
      const execution = store.getExecution(reviewRuns[0]!);
      if (scenario === "rejected correction") {
        assert.equal(reviewRuns.length, 2);
        assert.equal(state.holdReason, "review-concern");
        assert.partialDeepStrictEqual(
          events.findLast(({ kind }) => kind === "review.answer"),
          {
            evidence: {
              attempt: 2,
              result: "rejected",
              reason: "verdict-changed",
              retryRun: reviewRuns[1],
            },
          },
        );
        assert.partialDeepStrictEqual(execution, {
          status: "failed",
          result: { code: "review-concern", rawAnswer: initialAnswer },
        });
      } else {
        assert.equal(reviewRuns.length, 1);
        assert.equal(state.holdReason, "credential-leak");
        assert.ok(!events.some(({ kind }) => kind === "review.submitted"));
        assert.partialDeepStrictEqual(execution, {
          status: "failed",
          result: { code: "credential-leak" },
        });
        assert.ok(!Object.hasOwn(execution!.result as object, "rawAnswer"));
        assert.ok(!Object.hasOwn(execution!.result as object, "notes"));
        const executions = JSON.stringify(store.recentTaskExecutions(taskId));
        assert.ok(
          !executions.includes(marker) &&
            !executions.includes(credentialSuffix),
        );
      }
    },
  );
}
