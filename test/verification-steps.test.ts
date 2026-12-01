import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseConfig } from "../src/config/layers.ts";
import { IntegrationJournal } from "../src/integration-journal.ts";
import { VERIFICATION_MATCHED_PATH_BYTES } from "../src/local-orchestrator/model.ts";
import {
  configuredVerification,
  parseVerificationConfig,
} from "../src/local-orchestrator/verification.ts";
import {
  selectVerificationSteps,
  verificationStepCommand,
  verificationStepResults,
  type VerificationChanges,
  type VerificationStep,
} from "../src/local-orchestrator/verification-steps.ts";
import { VERIFICATION_TAIL_PATH } from "../src/sandbox-runtime.ts";
import {
  parseVerificationStepVerdict,
  shellQuote,
  verificationStepCount,
  verificationStepsVersion,
} from "../src/verification-output.ts";

const core = { name: "verify", argv: ["true"] };
const model = { name: "model", argv: ["true"], triggers: ["MODEL/CAFÉ/"] };
const config = { profile: "base", steps: [core, model] } as const;
const response = (...lines: string[]) =>
  Buffer.from([verificationStepsVersion, ...lines, ""].join("\n"));

test("verification steps require a bounded, unique suite and private triggers", () => {
  assert.deepEqual(parseVerificationConfig(config), config);
  assert.deepEqual(
    parseConfig({ version: 1, verification: config }, "local").verification,
    config,
  );
  for (const layer of ["user", "approved"] as const) {
    const rootSuite = { ...config, user: "root" };
    const rootSuiteError = /Only one step is allowed with user: "root"/;
    assert.throws(() => parseVerificationConfig(rootSuite), {
      hint: rootSuiteError,
    });
    assert.throws(
      () => parseConfig({ version: 1, verification: rootSuite }, "local"),
      rootSuiteError,
    );
    assert.deepEqual(
      parseVerificationConfig({ ...rootSuite, steps: [core] }).steps,
      [core],
    );
    assert.throws(
      () => parseConfig({ version: 1, verification: config }, layer),
      /Allowed only in private local.json/,
    );
    assert.deepEqual(
      parseConfig(
        { version: 1, verification: { profile: "base", steps: [core] } },
        layer,
      ).verification,
      { profile: "base", steps: [core] },
    );
  }
  assert.throws(
    () =>
      parseConfig(
        {
          version: 1,
          verification: {
            ...config,
            steps: [core, { ...model, triggers: [] }],
          },
        },
        "local",
      ),
    /verification\.steps\[1\]\.triggers/,
  );
  for (const verification of [
    { profile: "base" },
    { ...config, argv: ["true"] },
    ...[
      [],
      [model],
      [core, core],
      [core, { ...core, name: "Verify" }],
      [{ argv: ["true"] }],
      [{ ...core, argv: [""] }],
      [{ ...core, timeoutMs: 0 }],
      [{ ...core, timeoutMs: 3_600_001 }],
      [core, { ...model, triggers: [] }],
      [core, { ...model, triggers: ["../model/"] }],
      [core, { ...model, triggers: Array(65).fill("model/") }],
      Array.from({ length: 17 }, (_, index) => ({
        ...core,
        name: `step${index}`,
      })),
    ].map((steps) => ({ ...config, steps })),
  ])
    assert.throws(
      () => parseVerificationConfig(verification),
      JSON.stringify(verification),
    );
  assert.equal(
    parseVerificationConfig({
      ...config,
      steps: Array.from({ length: 16 }, (_, index) => ({
        ...core,
        name: `step${index}`,
      })),
    }).steps?.length,
    16,
  );
});

function change(
  path: string,
  oldMode = "100644",
  newMode = "100644",
): VerificationChanges[number] {
  return { path, oldMode, newMode, target: null };
}

test("host selection uses folded directory paths, the shared baseline and diff fallback", () => {
  const choose = (...changes: VerificationChanges) =>
    selectVerificationSteps(config.steps, changes).steps[1];
  assert.partialDeepStrictEqual(choose(change("model/cafe\u0301/model.qnt")), {
    status: "ran",
    reason: "matched",
    matchedPaths: ["model/cafe\u0301/model.qnt"],
  });
  assert.partialDeepStrictEqual(
    choose(change("model/cafe\u0301-other/model.qnt")),
    {
      status: "skipped",
      reason: "no-trigger",
      matchedPaths: [],
    },
  );
  for (const changed of [
    change("other/BUN.LOCK"),
    change("nested/package.json"),
    change("other/.config/mise/config.toml"),
    change("other/script", "100644", "100755"),
    change("some/link", "000000", "120000"),
  ])
    assert.partialDeepStrictEqual(choose(changed), {
      status: "ran",
      matchedPaths: [changed.path],
    });
  assert.deepEqual(
    selectVerificationSteps(config.steps, undefined).steps.map(
      ({ reason }) => reason,
    ),
    ["always", "diff-unavailable"],
  );
});

test("the verification step verdict requires a complete passing run or a failure prefix", () => {
  const selection = selectVerificationSteps(
    [...config.steps, { ...core, name: "last" }],
    [],
  );
  assert.deepEqual(
    verificationStepResults(
      selection,
      response("0:0:10:e", "1:0:0:e"),
    ).steps.map(({ status }) => status),
    ["passed", "skipped", "passed"],
  );
  assert.partialDeepStrictEqual(
    verificationStepResults(selection, response("0:137:50:t")),
    {
      review: "concern",
      failedStep: "verify",
      steps: [
        { status: "timed-out" },
        { status: "skipped" },
        { status: "not-run" },
      ],
    },
  );
  assert.partialDeepStrictEqual(
    verificationStepResults(selection, response("0:137:50:e")),
    {
      review: "revise",
      failedStep: "verify",
      steps: [
        { status: "failed", exitCode: 137 },
        { status: "skipped" },
        { status: "not-run" },
      ],
    },
  );
  for (const malformed of [
    response(),
    response("0:0:50:e"),
    response("0:1:50:e", "1:0:0:e"),
    response("0:0:0:e", "2:0:0:e"),
    response("0:0:0:e", "1:0:0:e", "2:0:0:e"),
    response("0:0:0:t", "1:0:0:e"),
    response("0:256:0:e"),
    response("0:1:3600001:e"),
    response("0:1:0:e\r"),
    response("00:1:0:e"),
    Buffer.from('{"review":"pass"}'),
    Buffer.alloc(4097),
  ]) {
    const result = verificationStepResults(selection, malformed);
    assert.equal(result.review, "concern");
    assert.deepEqual(
      result.steps.map(({ status }) => status),
      ["not-run", "skipped", "not-run"],
    );
  }
});

test("legacy configured verification retains its wrapper and stable identity", () => {
  for (const user of [undefined, "root" as const]) {
    const label = user ? "verify-root" : "verify";
    const argv = ["bun", "test", ""];
    const verification = configuredVerification({
      profile: "base",
      argv,
      timeoutMs: 5000,
      ...(user && { user }),
    });
    assert.deepEqual(verification.identityArgv, [
      "/bin/sh",
      "-c",
      `
# Verification redirects stdin and closes inherited descriptors 3–63.
if ( "$@" ) >/dev/null 2>&1; then
  printf '%s\\n' '{"review":"pass"}'
else
  printf '%s\\n' '{"review":"revise","tests":{"passed":0,"failed":1,"failures":["Verification command exited unsuccessfully"]}}'
fi
`,
      label,
      ...argv,
    ]);
    const [bin, flag, wrapper, ...args] = verification.command.argv;
    assert.deepEqual([bin, flag, ...args], ["/bin/sh", "-c", label, ...argv]);
    assert.equal(verification.command.timeoutMs, 5000);
    assert.equal(verificationStepCount(verification.command.argv), 0);
    assert.equal(
      createHash("sha256").update(wrapper!).digest("hex"),
      user
        ? "f35d9ba595e297905ce14b0f3ca63445b4fb165b0332fe8ca21154bd5e9df205"
        : "0b2ae8728dc580f3cad336d105dde81bc07bda84ef017a9cda202dfe4f606b07",
    );
  }
});

test("the step verification identity covers every declaration field", () => {
  const identity = (step: VerificationStep) =>
    configuredVerification({ ...config, steps: [core, step] }).identityArgv;
  assert.notDeepEqual(
    identity(model),
    configuredVerification({
      profile: "base",
      argv: ["true"],
    }).identityArgv,
  );
  for (const changed of [
    { ...model, name: "another" },
    { ...model, argv: ["true", "argument"] },
    { ...model, triggers: ["other/"] },
    { ...model, timeoutMs: 1000 },
  ])
    assert.notDeepEqual(identity(model), identity(changed));
});

function runSteps(
  steps: readonly VerificationStep[],
  timeoutMs: number,
  user?: "root",
  integerTimeout = false,
  verifierSurvives = false,
) {
  using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "lo-steps-"));
  const review = join(temp.path, "review");
  const output = join(temp.path, "output");
  const tail = join(output, "tail");
  const descriptor = join(output, "descriptor");
  mkdirSync(review);
  mkdirSync(output);
  const plan = configuredVerification({
    profile: "base",
    steps,
    timeoutMs,
    ...(user && { user }),
  });
  const selection = selectVerificationSteps(steps, []);
  const { command, files } = verificationStepCommand(
    plan.command,
    steps,
    selection,
  );
  for (const file of files) writeFileSync(join(review, file.path), file.bytes);
  assert.equal(verificationStepCount(command.argv), files.length);
  let script = command.argv[2]!.replace(
    VERIFICATION_TAIL_PATH,
    shellQuote(tail),
  ).replace("/review/", review + "/");
  if (process.platform === "darwin") {
    // Exercise the Linux wrapper's timers and process groups with local equivalents.
    script = script
      .replace(
        /clock_ms\(\) \{[\s\S]+?\n\}/,
        `clock_ms() {
      /usr/bin/perl -MTime::HiRes=clock_gettime,CLOCK_MONOTONIC -e 'printf "%d\\n", clock_gettime(CLOCK_MONOTONIC)*1000'
    }`,
      )
      .replaceAll(
        "setsid ",
        `/usr/bin/perl -MPOSIX=setsid -e 'setsid() >= 0 or die $!; exec @ARGV or die $!' -- `,
      );
  }
  if (integerTimeout) {
    script = script.replace(
      "if [ -x /bin/busybox ]; then\n    timeout_seconds=",
      "if true; then\n    timeout_seconds=",
    );
    assert.match(script, /if true; then\n    timeout_seconds=/);
  }
  if (!user) {
    // Substitute the account switch on the host fixture. The guest pins UID/GID 1000.
    script = script
      .replace(
        "if [ -x /usr/bin/setpriv ] && [ ! -x /bin/busybox ]; then",
        "if false; then",
      )
      .replace("exec su -s /bin/sh -c ", "/bin/sh -c ")
      .replace("' -- verify verification-suite", "' verification-suite");
  }
  if (!user) {
    // A synthetic /proc fixture keeps the host's processes outside the test.
    const proc = join(temp.path, "proc");
    mkdirSync(proc);
    script = script.replaceAll("/proc/", proc + "/");
    if (verifierSurvives) {
      const pid = join(proc, "2147483647");
      mkdirSync(pid);
      writeFileSync(
        join(pid, "status"),
        "State: D (disk sleep)\nUid: 1000 1000 1000 1000\n",
      );
    }
    if (process.platform !== "darwin") {
      script = script.replaceAll(proc + "/self/fd/3", "/proc/self/fd/3");
      script = script.replaceAll(proc + "/uptime", "/proc/uptime");
    }
  }
  const result = spawnSync(
    "/bin/bash",
    [
      "-c",
      `exec 3>${shellQuote(descriptor)}\n` + script,
      ...command.argv.slice(3),
    ],
    {
      cwd: temp.path,
      input: "unexpected stdin\n",
      timeout: 6000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr.toString());
  assert.equal(result.stderr.toString(), "");
  assert.equal(readFileSync(descriptor).length, 0);
  return {
    verdict: parseVerificationStepVerdict(result.stdout, files.length),
    tail:
      result.stdout.toString().trim() === verificationStepsVersion
        ? undefined
        : readFileSync(tail, "utf8"),
  };
}

test("verification steps share the workspace and preserve literal argv", () => {
  const literal = "' `$(false) \" \\ \n literal\n\n";
  const { verdict, tail } = runSteps(
    [
      {
        name: "setup",
        argv: [
          "/bin/sh",
          "-c",
          'test "$#" = 2 && test -z "$2" && printf \'%s\' "$1" > shared; echo earlier',
          "setup",
          literal,
          "",
        ],
      },
      {
        name: "skip",
        argv: ["/bin/sh", "-c", "exit 55"],
        triggers: ["unmatched/"],
      },
      {
        name: "fail",
        argv: [
          "/bin/bash",
          "-c",
          'if read -r line || (printf forged >&3) 2>/dev/null; then exit 9; fi; cat shared; printf "\nError: failing step\n"; exit 7',
        ],
      },
      { name: "later", argv: ["/bin/sh", "-c", "echo later"] },
    ],
    6000,
  );
  assert.deepEqual(
    verdict?.map(({ exitCode, timedOut }) => [exitCode, timedOut]),
    [
      [0, false],
      [7, false],
    ],
  );
  assert.ok(tail?.includes(literal));
  assert.match(tail!, /Error: failing step/);
  assert.doesNotMatch(tail!, /earlier|later|forged/);
});

test("a missing status marker or a candidate exit 137 still produces a failure row and tail", () => {
  for (const [script, expected] of [
    ["echo hi; trap 'kill 0' EXIT; exit 3", 143],
    ["echo hi; exit 137", 137],
    ["echo hi; kill -KILL 0", 137],
  ] as const) {
    const { verdict, tail } = runSteps(
      [{ name: "fail", argv: ["/bin/bash", "-c", script] }],
      6000,
      "root",
    );
    assert.deepEqual(
      verdict?.map(({ exitCode, timedOut }) => [exitCode, timedOut]),
      [[expected, false]],
    );
    assert.match(tail!, /hi/);
    assert.doesNotMatch(tail!, /Terminated|Killed|suite_status/);
  }
});

test("a surviving verifier suppresses the step row", () => {
  const { verdict, tail } = runSteps(
    [core, { name: "later", argv: ["false"] }],
    6000,
    undefined,
    false,
    true,
  );
  assert.equal(verdict, undefined);
  assert.equal(tail, undefined);
});

test("verification steps enforce their own timeout and the remaining suite budget", () => {
  for (const [timeoutMs, integerTimeout] of [
    [100, false],
    [undefined, false],
    [100, true],
  ] as const) {
    const result = runSteps(
      [
        { name: "setup", argv: ["/bin/sh", "-c", "sleep 0.1"] },
        {
          name: "timeout",
          argv: ["/bin/sh", "-c", "echo timeout output; sleep 3"],
          ...(timeoutMs && { timeoutMs }),
        },
      ],
      700,
      undefined,
      integerTimeout,
    );
    if (timeoutMs) assert.ok(result.verdict![1]!.durationMs < 900);
    assert.deepEqual(
      result.verdict?.map(({ exitCode, timedOut }) => [exitCode, timedOut]),
      [
        [0, false],
        [137, true],
      ],
    );
    assert.match(result.tail!, /timeout output/);
    assert.doesNotMatch(result.tail!, /Killed|suite_status/);
  }
});

test("verification journals validate step results and fit the largest suite", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "lo-step-journal-"),
  );
  const journal = new IntegrationJournal(
    temp.path,
    "20a66d84-a1de-4b19-8da3-eff0a8720bf1",
  );
  const declarations = Array.from({ length: 16 }, (_, index) => ({
    name: `step-${String(index).padStart(2, "0")}-` + "a".repeat(56),
    argv: ["true"],
    ...(index && { triggers: ["docs/"] }),
  }));
  const longPath = "docs/" + "a".repeat(124) + "/" + "b".repeat(123);
  const selection = selectVerificationSteps(declarations, [
    change(longPath),
    ...Array.from({ length: 9999 }, (_, index) => change(`docs/z${index}`)),
  ]);
  assert.equal(
    Buffer.byteLength(JSON.stringify(longPath)) + 1,
    VERIFICATION_MATCHED_PATH_BYTES,
  );
  assert.deepEqual(selection.steps[1]?.matchedPaths, [longPath]);
  assert.equal(selection.steps[15]?.matchedPathsOmitted, 10_000);
  const results = verificationStepResults(
    selection,
    response(
      ...declarations.map((_, index) =>
        index === 15 ? `${index}:137:3600000:t` : `${index}:0:3600000:e`,
      ),
    ),
  );
  const event = {
    kind: "verification.finished" as const,
    run: journal.id,
    digest: "a".repeat(64),
    ...results,
    failure: "timed-out" as const,
    tailDigest: "b".repeat(64),
    notes: "c".repeat(64),
  };
  assert.equal(results.review, "concern");
  const { failure: _failure, ...withoutFailure } = event;
  await assert.rejects(
    journal.append(0, { ...withoutFailure, review: "revise" }),
    /Invalid integration event/,
  );
  await assert.rejects(
    journal.append(0, { ...event, failedStep: "wrong" }),
    /Invalid integration event/,
  );
  await assert.rejects(
    journal.append(0, { ...event, review: "pass" }),
    /Invalid integration event/,
  );
  await journal.append(0, event);
  assert.partialDeepStrictEqual((await journal.read()).at(-1), event);
  // A host timeout adds the failure and the longest cleanup sandbox id.
  const timedOut = {
    kind: "verification.finished" as const,
    run: journal.id,
    digest: "a".repeat(64),
    ...verificationStepResults(
      selection,
      Buffer.from(
        [
          verificationStepsVersion,
          ...declarations
            .slice(0, 15)
            .map((_, index) => `${index}:0:3600000:e`),
          "15:1",
        ].join("\n"),
      ),
      true,
    ),
    failure: "timed-out" as const,
    cleanupFailedSandboxId: "s".repeat(128),
    tailDigest: "b".repeat(64),
    notes: "c".repeat(64),
  };
  assert.equal(timedOut.failedStep, declarations[15]!.name);
  // Keep margin below the 4096-byte journal record limit.
  assert.ok(Buffer.byteLength(JSON.stringify(timedOut)) < 4096 - 128);
  await journal.append(1, timedOut);
  assert.partialDeepStrictEqual((await journal.read()).at(-1), timedOut);
});
