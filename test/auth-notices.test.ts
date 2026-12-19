import assert from "node:assert/strict";
import { test } from "node:test";
import {
  configRoot,
  parseConfig,
  mergeConfig,
  projectConfigDirectory,
  writePrivateConfig,
  type Config,
} from "../src/config/layers.ts";
import { join } from "node:path";
import {
  authNoticeStatus,
  authRenewalNotices,
  watchAuthRenewalNotices,
} from "../src/local-orchestrator/auth-notices.ts";
import { projectOperatorInbox } from "../src/local-orchestrator/operator-read.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";
import { configEnv } from "./config-fixture.ts";

const date = (day: number) => new Date(2026, 11, day).getTime();
const dayMs = 86_400_000;
const settings = {
  codexAfterDays: 5,
  secretEnv: { FIXTURE_API_KEY: "2026-12-20" },
};
const config: Config = {
  version: 1,
  authNotices: settings,
  secretEnv: { FIXTURE_API_KEY: { secret: "fixture", actors: ["Executor"] } },
};

test("a running Workplace observes private expiry edits and ignores malformed dates", () => {
  using fixture = orchestratorFixture("auth-notice-settings-");
  const env = configEnv(fixture.root);
  const directory = projectConfigDirectory("fixture", env);
  const watch = watchAuthRenewalNotices("fixture", directory, env);
  const now = date(6);
  assert.deepEqual(watch(now), []);
  const local = join(directory, "local.json");
  writePrivateConfig(local, configRoot(env), config);
  assert.match(watch(now + 5_000)[0]?.title ?? "", /14 日/);
  for (const [i, expiry] of [
    "2027-12-20",
    "2026-02-29",
    "2026-12-20",
  ].entries()) {
    writePrivateConfig(local, configRoot(env), {
      ...config,
      authNotices: { secretEnv: { FIXTURE_API_KEY: expiry } },
    });
    assert.equal(watch(now + (i + 2) * 5_000).length, i === 2 ? 1 : 0);
  }
});

test("the documented API key can notify and an ungranted name cannot", () => {
  const user = parseConfig(
    {
      version: 1,
      claude: { auth: "external" },
      secrets: { service: { keychainService: "fixture-service" } },
      secretEnv: {
        SERVICE_API_KEY: { secret: "service", actors: ["Executor"] },
      },
    },
    "user",
  );
  const local = parseConfig(
    {
      version: 1,
      authNotices: {
        codexAfterDays: 30,
        secretEnv: {
          SERVICE_API_KEY: "2027-12-19",
          UNGRANTED_API_KEY: "2027-12-19",
        },
      },
    },
    "local",
  );
  const { config } = mergeConfig(user, undefined, local);
  const now = new Date(2027, 11, 5).getTime();
  assert.deepEqual(
    authNoticeStatus(config, undefined, now).ungrantedVariables,
    ["UNGRANTED_API_KEY"],
  );
  assert.deepEqual(
    authRenewalNotices(config, "fixture", undefined, now).map(
      ({ title }) => title,
    ),
    ["SERVICE_API_KEY の有効期限 2027-12-19（あと 14 日）"],
  );
});

test("only local settings can configure notices and dates must exist on the calendar", () => {
  const raw = { version: 1 as const, authNotices: settings };
  assert.deepEqual(
    mergeConfig({ version: 1 }, undefined, parseConfig(raw, "local")).config
      .authNotices,
    settings,
  );
  for (const layer of ["user", "approved"] as const)
    assert.throws(() => parseConfig(raw, layer), /private local\.json/);
  assert.throws(
    () => mergeConfig({ version: 1 }, raw, { version: 1 }),
    /private local\.json/,
  );
  for (const invalid of [
    "2026-2-01",
    "2026-02-29",
    "2026-04-31",
    "2026-13-01",
    "2026-01-01T00:00:00Z",
  ]) {
    assert.throws(
      () =>
        parseConfig(
          {
            version: 1,
            authNotices: { secretEnv: { FIXTURE_API_KEY: invalid } },
          },
          "local",
        ),
      /YYYY-MM-DD/,
    );
  }
  assert.doesNotThrow(() =>
    parseConfig(
      {
        version: 1,
        authNotices: { secretEnv: { FIXTURE_API_KEY: "2028-02-29" } },
      },
      "local",
    ),
  );
});

test("local calendar notices advance through three stages and clear for a later expiry", () => {
  const at = (day: number) =>
    authRenewalNotices(config, "fixture", undefined, date(day));
  assert.deepEqual(at(5), []);
  const [early] = at(6);
  const [urgent] = at(17);
  const [due] = at(20);
  assert.ok(early && urgent && due);
  assert.match(early.title, /FIXTURE_API_KEY.*2026-12-20.*14 日/);
  assert.match(urgent.title, /3 日/);
  assert.match(due.title, /期限当日/);
  assert.equal(new Set([early.id, urgent.id, due.id]).size, 3);
  assert.equal(at(16)[0]?.id, early.id);
  assert.equal(at(19)[0]?.id, urgent.id);
  assert.equal(at(21)[0]?.id, due.id);
  assert.match(at(21)[0]?.title ?? "", /期限切れ/);
  assert.equal(due.next, "agent-bootstrap config edit --project fixture");
  const updated = {
    ...config,
    authNotices: { secretEnv: { FIXTURE_API_KEY: "2027-12-20" } },
  };
  assert.deepEqual(
    authRenewalNotices(updated, "fixture", undefined, date(21)),
    [],
  );
  assert.deepEqual(authNoticeStatus(config, undefined, date(20)), {
    elapsedDays: undefined,
    ungrantedVariables: [],
    expiries: [
      { variable: "FIXTURE_API_KEY", date: "2026-12-20", daysLeft: 0 },
    ],
  });
});

test("Codex notices are advisory and require a saved time and an explicit threshold", () => {
  const now = date(5);
  const savedAt = now - 5 * dayMs;
  const notices = (saved: number | undefined, time = now) =>
    authRenewalNotices(config, "fixture", saved, time);
  assert.deepEqual(authRenewalNotices({}, "fixture", savedAt, now), []);
  assert.deepEqual(notices(undefined), []);
  assert.deepEqual(notices(now + 1), []);
  assert.deepEqual(notices(savedAt, now - 1), []);
  assert.deepEqual(notices(now), []);
  const [due] = notices(savedAt);
  assert.ok(due);
  assert.match(due.title, /Codex.*5 日/);
  assert.match(
    due.workplaceNext ?? "",
    /目安.*正確な期限は分かりません.*agent-bootstrap codex forget/,
  );
  assert.equal(due.next, "agent-bootstrap codex authorize");
  assert.equal(notices(savedAt, now + dayMs)[0]?.id, due.id);
  using fixture = orchestratorFixture("auth-notices-");
  const source = {
    store: fixture.store,
    target: "fixture",
    authNotices: (at: number) => notices(savedAt, at),
  };
  assert.deepEqual(projectOperatorInbox(source, { now }), [due]);
  assert.deepEqual(projectOperatorInbox(source, { now: now - 1 }), []);
});
