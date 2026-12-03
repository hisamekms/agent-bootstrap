import assert from "node:assert/strict";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createCredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import { createOutboundScreen } from "../src/outbound-screen.ts";

const screen = createOutboundScreen({ knownSecrets: [] });
const github = "ghp_" + "M".repeat(36);
const entropy = "w7Yu0D4pX3iQ9bH2nR8vF5mZ6kS1cL0e";

for (const [rule, tokens] of [
  [
    "github-token",
    [..."pousr"]
      .map((suffix) => `gh${suffix}_` + "M".repeat(36))
      .concat("github_pat_" + "a1_".repeat(27)),
  ],
  ["aws-key", ["AKIA", "ASIA"].map((prefix) => prefix + "A1B2C3D4E5F6G7H8")],
  ["openai-key", ["sk-", "sk-proj-"].map((prefix) => prefix + "u".repeat(30))],
  ["anthropic-key", ["sk-ant-" + "a".repeat(32)]],
  [
    "slack-token",
    [..."abprs"].map((suffix) => `xox${suffix}-111222333-444555666-ZYXW9876`),
  ],
  ["google-key", ["AIza" + "Z".repeat(35)]],
  [
    "stripe-key",
    ["sk_live_", "rk_live_"].map((prefix) => prefix + "b".repeat(24)),
  ],
  [
    "private-key",
    [
      "-----BEGIN PRIVATE KEY-----",
      "-----BEGIN ENCRYPTED PRIVATE KEY-----",
      "-----BEGIN OPENSSH PRIVATE KEY-----",
    ],
  ],
  ["jwt", ["eyJhbGciOiJub25lIn0.eyJzdWIiOiJ0ZXN0In0."]],
  ["bearer-token", ["aUtHoRiZaTiOn : bEaReR opaque.credential"]],
] as const) {
  test(`outbound screen stops ${rule} without disclosing the value`, async () => {
    for (const token of tokens) {
      assert.deepEqual(await screen(`Content: ${token}\n`), {
        kind: "secret",
        rule,
      });
    }
  });
}

test("outbound screen checks distinctive tokens embedded in other text", async () => {
  assert.deepEqual(await screen(`prefix_${github}_suffix`), {
    kind: "secret",
    rule: "github-token",
  });
  assert.deepEqual(await screen("prefixAKIAA1B2C3D4E5F6G7H8suffix"), {
    kind: "secret",
    rule: "aws-key",
  });
  assert.deepEqual(
    await screen("How do I select task-configurelocalrouting for the build?"),
    {
      kind: "clean",
    },
  );
});

test("outbound screen checks percent, HTML and backslash decoding", async () => {
  const percent = (value: string) =>
    Buffer.from(value).toString("hex").replace(/../g, "%$&");
  const raw = percent(github);
  const questions = [
    raw,
    encodeURIComponent(raw),
    encodeURIComponent(encodeURIComponent(raw)),
    `malformed %Z0 alongside ${raw}`,
    github.replace("ghp_", "&#x67;&#104;p&lowbar;"),
    github.replace("ghp_", "&amp;#103;hp&lowbar;"),
    github.replace("ghp_", String.raw`\u0067\x68p\u005f`),
    github.replace("ghp_", "%26%23103%3Bhp%5F"),
  ];
  for (const question of questions) {
    assert.deepEqual(await screen(question), {
      kind: "secret",
      rule: "github-token",
    });
  }
});

test("outbound screen checks base64, base64url, hex and two decoding stages", async () => {
  const bytes = Buffer.from(`\u083f${github}`);
  const base64 = bytes.toString("base64");
  const base64url = bytes.toString("base64url");
  const hex = bytes.toString("hex").toUpperCase();
  assert.notEqual(base64.replace(/=+$/, ""), base64url);
  for (const wrapped of [
    base64,
    base64url,
    hex,
    encodeURIComponent(base64).replaceAll("/", "%2F"),
    Buffer.from(hex).toString("base64"),
    Buffer.concat([Buffer.of(0xff), Buffer.from(hex)]).toString("base64"),
  ]) {
    assert.deepEqual(await screen(`Example: (${wrapped})`), {
      kind: "secret",
      rule: "github-token",
    });
  }
});

test("outbound screen matches known short values, windows and encodings", async () => {
  const short = Buffer.from("é水鍵");
  const binary = Buffer.from([255, 254, 253, 252, 251, 250, 249, 248]);
  const value = Buffer.from("orchard sparrow paddock compass bramble river");
  const secretScreen = createOutboundScreen({
    knownSecrets: [short, binary, value, new Uint8Array()],
  });
  const fragment = value.subarray(9, 25);
  for (const sample of [
    short.toString(),
    value.toString(),
    fragment.toString(),
    short.toString("base64"),
    binary.toString("base64url"),
    binary.toString("hex").toUpperCase(),
    binary.toString("hex").replace(/../g, "%$&").toUpperCase(),
    encodeURIComponent(short.toString()),
    fragment.toString("base64url"),
    fragment.toString("hex"),
    Buffer.concat([binary, value]).toString("base64"),
  ]) {
    assert.deepEqual(await secretScreen(`Question (${sample})`), {
      kind: "secret",
      rule: "known-secret",
    });
  }
  assert.deepEqual(
    await secretScreen("ORCHARD SPARROW PADDOCK COMPASS BRAMBLE RIVER"),
    { kind: "clean" },
  );
  assert.deepEqual(
    await secretScreen(`${fragment.subarray(0, 8)} / ${fragment.subarray(8)}`),
    { kind: "clean" },
  );
});

test("outbound screen returns suspicious for entropy and still stops later secrets", async () => {
  assert.deepEqual(await screen(`Look up ${entropy}`), {
    kind: "suspicious",
    rule: "high-entropy",
  });
  assert.deepEqual(await screen(`https://example.com/search?q=${entropy}`), {
    kind: "suspicious",
    rule: "high-entropy",
  });
  assert.deepEqual(await screen(`https://${entropy}.example.com/docs`), {
    kind: "suspicious",
    rule: "high-entropy",
  });
  assert.deepEqual(
    await screen(`${entropy} (${Buffer.from(github).toString("base64")})`),
    { kind: "secret", rule: "github-token" },
  );
});

test("outbound screen allows realistic questions and common URLs", async () => {
  for (const question of [
    "Which node:stream APIs support asynchronous iteration?",
    "How does Authorization: Bearer work with OAuth?",
    "How should Bun handle URL decoding when the input contains 50% off?",
    "SQLite の WAL モードでは、読み取りのスナップショットはいつ確定しますか？",
    "次のガイドの手順を比較してください https://docs.example.org/guides/how-to-configure-a-local-reverse-proxy.html",
    "What changed in https://github.com/owner/project/commit/35a6cf90bd12feca38b72d4579bc830ed72d429b?",
    "See https://example.org/records/28b91b74-b8b7-45a2-92e4-169a5cf63c77 for an example.",
    "https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise/allSettled",
  ]) {
    assert.deepEqual(await screen(question), { kind: "clean" }, question);
  }
});

test("outbound screen uses built-in and configured scanner rules on decoded views", async () => {
  const json = '{"accessToken":"demo","refreshToken":"demo","expiresAt":12}';
  assert.deepEqual(await screen(Buffer.from(json).toString("base64")), {
    kind: "secret",
    rule: "credential-leak",
  });
  const state = await mkdtemp(
    join(await realpath(tmpdir()), "outbound-screen-"),
  );
  try {
    const scanner = createCredentialScanner(
      { leakPatterns: ["operator-demo-[0-9]{3}"] },
      state,
      () => {},
    );
    const configured = createOutboundScreen({ knownSecrets: [], scanner });
    assert.deepEqual(await configured("A research question"), {
      kind: "clean",
    });
    const value = Buffer.from("OPERATOR-DEMO-123").toString("hex");
    assert.deepEqual(await configured(value), {
      kind: "secret",
      rule: "credential-leak",
    });
    assert.equal(
      (await readdir(state)).filter((name) =>
        name.startsWith("credential-leak-"),
      ).length,
      1,
    );
  } finally {
    await rm(state, { recursive: true, force: true });
  }
});

test("outbound screen bounds UTF-8 input and fails closed on errors", async () => {
  assert.deepEqual(await screen(" ".repeat(64 * 1024)), { kind: "clean" });
  assert.deepEqual(await screen(" ".repeat(64 * 1024 + 1)), {
    kind: "secret",
    rule: "too-large",
  });
  assert.deepEqual(await screen("あ".repeat(22_000)), {
    kind: "secret",
    rule: "too-large",
  });
  const failing = createOutboundScreen({
    knownSecrets: [],
    scanner: async () => {
      throw new Error(entropy);
    },
  });
  assert.deepEqual(await failing("A research question"), {
    kind: "secret",
    rule: "screen-error",
  });
});

test("outbound screen fails closed when a scanner does not settle", async () => {
  const stalled = createOutboundScreen({
    knownSecrets: [],
    scanner: () => new Promise<void>(() => {}),
  });
  assert.deepEqual(await stalled("A research question"), {
    kind: "secret",
    rule: "screen-error",
  });
});
