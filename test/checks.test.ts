import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BASE_PROTECTED_PATHS,
  CHECK_DEFINITION_FILE,
  CHECK_WHEN,
  checksContent,
  checksDigest,
  parseChecksConfig,
  requireV2CheckInputs,
  resolveChecks,
} from "../src/local-orchestrator/checks.ts";
import { declarationPath } from "../src/config/project-declaration.ts";
import { VerificationConfigError } from "../src/local-orchestrator/verification.ts";
import { VERIFICATION_STEP_LIMIT } from "../src/local-orchestrator/model.ts";
import { PROFILE_RESOURCE_BOUNDS } from "../src/sandbox-profiles.ts";
import { VERIFICATION_TIMEOUT_LIMIT_MS } from "../src/sandbox-runtime.ts";

const check = {
  name: "unit",
  argv: ["bun", "test"],
  where: "verification-vm",
  when: ["before-ai-review"],
  mode: "gate",
  inputs: ["package.json"],
};
const host = {
  name: "e2e",
  hostCheck: "-e2e",
  where: "host",
  mode: "gate",
  when: ["before-pr"],
};

function invalid(key: string) {
  return (error: unknown) =>
    error instanceof VerificationConfigError &&
    error.key === key &&
    error.hint.length > 0;
}

test("parses Check defaults and the upper bounds for each field", () => {
  const { definitions, protectedPaths } = parseChecksConfig(
    { definitions: [check] },
    "approved",
  );
  assert.deepEqual(protectedPaths, []);
  assert.deepEqual(definitions, [
    { ...check, needs: [], slots: 1, flaky: "none" },
  ]);

  const evaluated = {
    ...check,
    name: "a".repeat(64),
    where: "session-vm",
    mode: "advisory",
    argv: ["bun", ...Array<string>(31).fill("x".repeat(1024))],
    when: [...CHECK_WHEN],
    needs: ["browser", "db", "egress"],
    slots: 8,
    timeoutMs: VERIFICATION_TIMEOUT_LIMIT_MS,
    weight: {
      expectedMs: VERIFICATION_TIMEOUT_LIMIT_MS,
      memoryMiB: PROFILE_RESOURCE_BOUNDS.memoryMiB.max,
      cpus: PROFILE_RESOURCE_BOUNDS.cpus.max,
    },
    flaky: "retry-once",
    inputs: ["scripts/**/run-*", "package.json"],
    triggers: Array.from({ length: 64 }, (_, i) => `src/${i}/`),
  };
  const bounds = parseChecksConfig(
    {
      profile: "bun-glibc",
      protectedPaths: Array.from(
        { length: 64 },
        (_, i) => `${i.toString().padStart(2, "0")}/${"x".repeat(157)}`,
      ),
      definitions: [
        evaluated,
        ...Array.from({ length: VERIFICATION_STEP_LIMIT - 1 }, (_, i) => ({
          ...check,
          name: `unit-${i}`,
        })),
      ],
    },
    "local",
  );
  assert.equal(bounds.profile, "bun-glibc");
  assert.equal(bounds.protectedPaths.length, 64);
  assert.equal(bounds.definitions.length, 16);
  assert.deepEqual(bounds.definitions[0], {
    ...evaluated,
    when: evaluated.when.sort(),
    triggers: evaluated.triggers.sort(),
    inputs: evaluated.inputs.sort(),
  });
});

test("rejects invalid Check keys, list lengths, names and protected patterns", () => {
  const cases: Array<[string, unknown]> = [
    ["checks", null],
    ["checks", { definitions: [check], extra: true }],
    ["checks.definitions", {}],
    ["checks.definitions", { definitions: [] }],
    [
      "checks.definitions",
      { definitions: Array(VERIFICATION_STEP_LIMIT + 1).fill(check) },
    ],
    ["checks.definitions[1].name", { definitions: [check, check] }],
    [
      "checks.definitions[0].inputs",
      { definitions: [{ ...check, inputs: ["a/**.ts"] }] },
    ],
    [
      "checks.definitions[0].inputs",
      { definitions: [{ ...check, inputs: ["A", "a"] }] },
    ],
    [
      "checks.definitions[0].inputs",
      { definitions: [{ ...check, inputs: ["../package.json"] }] },
    ],
    [
      "checks.definitions[0].inputs",
      {
        definitions: [
          {
            ...check,
            inputs: Array.from({ length: 65 }, (_, i) => `input-${i}`),
          },
        ],
      },
    ],
    ["checks.profile", { profile: "concierge", definitions: [check] }],
    ["checks.profile", { profile: null, definitions: [check] }],
    ...[
      ["/absolute"],
      ["a/../b"],
      ["src/**x"],
      ["x".repeat(161)],
      ["A", "a"],
      Array.from({ length: 65 }, (_, i) => `src/${i}`),
    ].map((protectedPaths): [string, unknown] => [
      "checks.protectedPaths",
      { protectedPaths, definitions: [check] },
    ]),
  ];
  for (const [key, config] of cases)
    assert.throws(
      () => parseChecksConfig(config, "local"),
      invalid(key),
      JSON.stringify(config),
    );
  assert.throws(
    () => parseChecksConfig({ definitions: [check] }, "user"),
    invalid("checks"),
  );
});

test("Check fields enforce enum, numeric, argv, and trigger rules", () => {
  const cases: Array<[string, unknown]> = [
    ["", { extra: true }],
    [".name", ""],
    [".name", "Unit"],
    [".name", "-unit"],
    [".name", "a".repeat(65)],
    [".argv", undefined],
    [".argv", []],
    [".argv", ["", "test"]],
    [".argv", ["bun", 1]],
    [".argv", Array(33).fill("bun")],
    [".argv", ["x".repeat(1025)]],
    [".argv", ["bun", "a\0b"]],
    [".when", []],
    [".when", [...CHECK_WHEN, "nightly"]],
    [".when", ["before-pr", "before-pr"]],
    [".when", ["release"]],
    [".when", ["implement"]],
    [".where", "remote"],
    [".needs", ["egress"]],
    [".needs", ["db", "db"]],
    [".needs", ["network"]],
    [".needs", ["db", "browser", "egress", "extra"]],
    [".mode", "blocking"],
    [".slots", 0],
    [".slots", 9],
    [".slots", 1.5],
    [".flaky", "retry"],
    [".timeoutMs", 0],
    [".timeoutMs", VERIFICATION_TIMEOUT_LIMIT_MS + 1],
    [".weight", { unknown: 1 }],
    [".weight", null],
    [".weight.expectedMs", 0],
    [".weight.expectedMs", VERIFICATION_TIMEOUT_LIMIT_MS + 1],
    [".weight.memoryMiB", PROFILE_RESOURCE_BOUNDS.memoryMiB.min - 1],
    [".weight.memoryMiB", PROFILE_RESOURCE_BOUNDS.memoryMiB.max + 1],
    [".weight.cpus", 0],
    [".weight.cpus", PROFILE_RESOURCE_BOUNDS.cpus.max + 1],
    [".triggers", []],
    [".triggers", ["/absolute"]],
    [".triggers", Array(65).fill("src/")],
    [".hostCheck", "e2e"],
  ];
  for (const [field, value] of cases) {
    const [first, nested] = field.slice(1).split(".");
    const definition = first
      ? { ...check, [first]: nested ? { [nested]: value } : value }
      : { ...check, ...(value as object) };
    assert.throws(
      () => parseChecksConfig({ definitions: [definition] }, "local"),
      invalid(`checks.definitions[0]${field}`),
      `${field} ${JSON.stringify(value)}`,
    );
  }
  assert.throws(
    () =>
      parseChecksConfig(
        { definitions: [{ ...check, where: "session-vm" }] },
        "local",
      ),
    invalid("checks.definitions[0].mode"),
  );
  assert.throws(
    () =>
      parseChecksConfig(
        { definitions: [{ ...check, triggers: ["src/"] }] },
        "approved",
      ),
    invalid("checks.definitions[0].triggers"),
  );
});

test("host Checks require a local declaration and disallow argv", () => {
  assert.throws(
    () => parseChecksConfig({ definitions: [host] }, "approved"),
    invalid("checks.definitions[0].where"),
  );
  assert.throws(
    () =>
      parseChecksConfig({ definitions: [{ ...host, argv: ["bun"] }] }, "local"),
    invalid("checks.definitions[0].argv"),
  );
  assert.throws(
    () =>
      parseChecksConfig(
        { definitions: [{ ...host, hostCheck: undefined }] },
        "local",
      ),
    invalid("checks.definitions[0].hostCheck"),
  );
  const local = parseChecksConfig({ definitions: [host] }, "local");
  assert.throws(
    () => resolveChecks(undefined, local, [{ name: "wrong" }]),
    (error: unknown) =>
      error instanceof VerificationConfigError &&
      error.key === "checks.definitions[0].hostCheck" &&
      error.hint.includes("local layer"),
  );
  assert.equal(
    resolveChecks(undefined, local, [{ name: "-e2e" }])?.definitions[0]?.source,
    "local",
  );
});

test("Check layers merge by name, preserve source, and use the effective Verification profile by default", () => {
  assert.equal(resolveChecks(), null);
  assert.deepEqual(BASE_PROTECTED_PATHS, [declarationPath]);
  const approved = parseChecksConfig(
    {
      profile: "db",
      definitions: [check, { ...check, name: "integration" }],
      protectedPaths: ["Test/Acceptance/**"],
    },
    "approved",
  );
  const local = parseChecksConfig(
    {
      profile: "bun",
      definitions: [{ ...check, argv: ["bun", "verify"] }, host],
      protectedPaths: [
        "test/acceptance/**",
        "test/error.ts",
        CHECK_DEFINITION_FILE,
      ],
    },
    "local",
  );
  const merged = resolveChecks(approved, local, [{ name: "-e2e" }], "base")!;
  assert.equal(merged.profile, "bun");
  assert.deepEqual(merged.protectedPaths, [
    CHECK_DEFINITION_FILE,
    "test/acceptance/**",
    "test/error.ts",
  ]);
  assert.deepEqual(
    merged.definitions.map(({ name, source }) => [name, source]),
    [
      ["e2e", "local"],
      ["integration", "approved"],
      ["unit", "local"],
    ],
  );
  assert.deepEqual(
    merged.definitions.find(({ name }) => name === "unit")?.argv,
    ["bun", "verify"],
  );
  assert.equal(
    resolveChecks(approved, undefined, undefined, "base")?.profile,
    "db",
  );
  assert.equal(
    resolveChecks(
      {
        definitions: approved.definitions,
        protectedPaths: approved.protectedPaths,
      },
      undefined,
      undefined,
      "base",
    )?.profile,
    "base",
  );
});

test("triggered VM gates need an unconditional VM gate at every point after merging", () => {
  const triggered = {
    ...check,
    name: "triggered",
    when: ["before-ai-review", "before-pr"],
    triggers: ["src/"],
  };
  const fallback = { ...check, name: "fallback", when: ["before-pr"] };
  const approved = parseChecksConfig(
    { definitions: [check, fallback] },
    "approved",
  );
  const local = (...definitions: object[]) =>
    parseChecksConfig({ definitions: [triggered, ...definitions] }, "local");
  assert.ok(resolveChecks(approved, local()));
  for (const definition of [
    host,
    { ...fallback, mode: "advisory" },
    { ...fallback, triggers: ["other/"] },
  ]) {
    assert.throws(
      () =>
        resolveChecks(approved, local({ ...definition, name: "fallback" }), [
          { name: host.hostCheck },
        ]),
      {
        key: "checks.definitions",
        hint: "At least one verification VM gate at each point must omit triggers.",
      },
    );
  }
  assert.ok(
    resolveChecks(
      undefined,
      parseChecksConfig(
        { definitions: [{ ...triggered, mode: "advisory" }] },
        "local",
      ),
    ),
  );
});

test("the Check digest is independent of set and definition order and covers every field", () => {
  const main = {
    ...check,
    when: ["before-ai-review", "before-pr"],
    needs: ["browser", "db"],
    triggers: ["b/", "a/"],
  };
  const other = { ...check, name: "other", when: main.when };
  function resolve(
    overrides: object = {},
    profile = "bun",
    protectedPaths = ["a/**", "b/**"],
  ) {
    return resolveChecks(
      undefined,
      parseChecksConfig(
        {
          profile,
          protectedPaths,
          definitions: [{ ...main, ...overrides }, other],
        },
        "local",
      ),
    )!;
  }
  const baseline = resolve();
  assert.equal(
    checksDigest({
      ...baseline,
      protectedPaths: [...baseline.protectedPaths].reverse(),
      definitions: [...baseline.definitions].reverse(),
    }),
    baseline.digest,
  );
  assert.equal(
    resolve(
      {
        when: [...main.when].reverse(),
        needs: [...main.needs].reverse(),
        triggers: [...main.triggers].reverse(),
      },
      "bun",
      ["b/**", "a/**"],
    ).digest,
    baseline.digest,
  );
  for (const [field, value] of Object.entries({
    name: "renamed",
    argv: ["test", "bun"],
    when: ["before-pr"],
    needs: ["db"],
    triggers: ["a/"],
    inputs: ["scripts/test.sh"],
    slots: 2,
    flaky: "retry-once",
    mode: "advisory",
    timeoutMs: 1,
    weight: { cpus: 1 },
  }))
    assert.notEqual(resolve({ [field]: value }).digest, baseline.digest, field);
  const advisory = resolve({ mode: "advisory" });
  assert.notEqual(
    resolve({ mode: "advisory", where: "session-vm" }).digest,
    advisory.digest,
  );
  const { definitions } = baseline;
  assert.notEqual(
    checksDigest({
      ...baseline,
      definitions: definitions.map((definition) => ({
        ...definition,
        source: "approved",
      })),
    }),
    baseline.digest,
  );
  assert.notEqual(resolve(undefined, "base").digest, baseline.digest);
  assert.notEqual(resolve(undefined, "bun", ["b/**"]).digest, baseline.digest);
  for (const [field, value] of Object.entries({
    cpus: 3,
    memoryMiB: 3072,
    expectedMs: 1234,
  })) {
    const weight = { cpus: 2, memoryMiB: 2048, expectedMs: 123 };
    assert.notEqual(
      resolve({ weight: { ...weight, [field]: value } }).digest,
      resolve({ weight }).digest,
    );
  }
  const resolveHost = (hostCheck: string) =>
    resolveChecks(
      undefined,
      parseChecksConfig({ definitions: [{ ...host, hostCheck }] }, "local"),
      [{ name: hostCheck }],
    )!;
  assert.notEqual(resolveHost("e2e").digest, resolveHost("other").digest);
});

test("canonical approved Check content has only declared settings", () => {
  const other = { ...check, name: "integration" };
  const approved = parseChecksConfig(
    { definitions: [check, other], protectedPaths: ["z/", "a/"] },
    "approved",
  );
  const canonical = checksContent(approved);
  assert.deepEqual(canonical, {
    v: 1,
    definitions: [...approved.definitions].reverse(),
    protectedPaths: ["a/", "z/"],
  });
  assert.deepEqual(
    checksContent({
      ...approved,
      definitions: [...approved.definitions].reverse(),
      protectedPaths: [...approved.protectedPaths].reverse(),
    }),
    canonical,
  );
});

test("rejects merged Check config that cannot fit the journal's 64 KiB definition field", () => {
  const argv = ["bun", ...Array<string>(31).fill("試".repeat(1024))];
  const local = parseChecksConfig(
    { definitions: [{ ...check, argv }] },
    "local",
  );
  assert.throws(
    () => resolveChecks(undefined, local),
    invalid("checks.definitions"),
  );
});

test("shared Check parsing accepts input-less gates and v2 validation rejects them", () => {
  const { inputs: _, ...withoutInputs } = check;
  for (const layer of ["approved", "local"] as const) {
    for (const definition of [withoutInputs, { ...check, inputs: [] }]) {
      const config = parseChecksConfig({ definitions: [definition] }, layer);
      assert.throws(
        () => requireV2CheckInputs(config),
        invalid("checks.definitions[0].inputs"),
      );
    }
    requireV2CheckInputs(
      parseChecksConfig(
        { definitions: [{ ...withoutInputs, mode: "advisory" }] },
        layer,
      ),
    );
  }
});
