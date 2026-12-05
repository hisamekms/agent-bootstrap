import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  builtInCredentialScanner,
  createCredentialScanner,
} from "../src/local-orchestrator/credential-scan.ts";
import {
  createKnownSecretScreen,
  createOutboundScreen,
  outboundScreenOverlap,
} from "../src/outbound-screen.ts";
import { createSecretScreen } from "../src/secret-file.ts";

test("the Concierge screen decodes uppercase, wrapped, and misaligned hex", async () => {
  const value = Buffer.from("fixture-synthetic-secret-bytes-123456789");
  const raw = createSecretScreen(value);
  try {
    const screen = createKnownSecretScreen(value, raw.matches);
    const outbound = createOutboundScreen({ knownSecrets: [value] });
    const hex = value.toString("hex");
    const wrapped = hex.match(/.{1,60}/g)!.join("\r\n");
    const misalignedWindow = "f" + value.subarray(3, 19).toString("hex") + "f";
    assert.ok(screen(hex.toUpperCase()));
    assert.ok(screen(wrapped));
    assert.ok(screen(misalignedWindow));
    assert.deepEqual(await outbound(wrapped), {
      kind: "secret",
      rule: "known-secret",
    });
    assert.equal(screen(Buffer.alloc(4096, 0)), false);
    assert.equal(
      screen("b" + value.subarray(3, 18).toString("hex") + "0"),
      false,
    );
    const length = 4096;
    assert.ok(
      outboundScreenOverlap([Buffer.alloc(length)]) >=
        2 * length + 2 * Math.ceil((2 * length) / 60),
    );
  } finally {
    raw.close();
  }
});

test("the Concierge screen checks the exact hex of short values", async () => {
  const value = Buffer.from("fixture09");
  const raw = createSecretScreen(value);
  try {
    const encoded = value
      .toString("hex")
      .toUpperCase()
      .replace(/.{6}/g, "$&\n");
    assert.ok(createKnownSecretScreen(value, raw.matches)(encoded));
    assert.deepEqual(
      await createOutboundScreen({
        knownSecrets: [value],
        includeShortSecrets: true,
      })(encoded),
      { kind: "secret", rule: "known-secret" },
    );
  } finally {
    raw.close();
  }
});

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
  ["openai-key", ["sk-" + entropy, "sk-proj-" + "u".repeat(30)]],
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
    ].map((header) => header + "\nMIIEvgIBADANBgkqhkiG9w0BAQE="),
  ],
  ["jwt", ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.QWxhZGRpbjpvcGVu"]],
  ["bearer-token", [`aUtHoRiZaTiOn : bEaReR ${entropy.slice(0, 20)}`]],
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

test("outbound screen matches known whole values and windows and counts skipped short values", async () => {
  const short = Buffer.from("é水鍵");
  const binary = Buffer.from([
    255, 254, 253, 252, 251, 250, 249, 248, 1, 2, 3, 4,
  ]);
  const value = Buffer.from("orchard sparrow paddock compass bramble river");
  const secretScreen = createOutboundScreen({
    knownSecrets: [short, binary, value, new Uint8Array()],
  });
  const fragment = value.subarray(9, 25);
  assert.equal(secretScreen.skippedKnownSecrets, 2);
  for (const sample of [
    value.toString(),
    fragment.toString(),
    binary.toString("base64url"),
    binary.toString("hex").toUpperCase(),
    binary.toString("hex").replace(/../g, "%$&").toUpperCase(),
    fragment.toString("base64url"),
    fragment.toString("hex"),
    Buffer.concat([binary, value]).toString("base64"),
  ]) {
    assert.deepEqual(await secretScreen(`Question (${sample})`), {
      kind: "secret",
      rule: "known-secret",
    });
  }
  for (const sample of [
    short.toString(),
    short.toString("base64"),
    encodeURIComponent(short.toString()),
    "ORCHARD SPARROW PADDOCK COMPASS BRAMBLE RIVER",
    `${fragment.subarray(0, 8)} / ${fragment.subarray(8)}`,
  ]) {
    assert.deepEqual(await secretScreen(sample), { kind: "clean" });
  }
});

const probeSecret = "Zq8vN2xLp4Rt7Wb1Ks9Hd3Fm6Jc0Yg5T";
const probeGithub = "ghp_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY2z4C";
const base64 = (text: string) => Buffer.from(text).toString("base64");
const hex = (text: string) => Buffer.from(text).toString("hex");
const wrap = (text: string, width: number) =>
  text.match(new RegExp(`.{1,${width}}`, "g"))!.join("\n");
const fullwidth = (text: string) =>
  text.replace(/[!-~]/g, (char) =>
    String.fromCharCode(char.charCodeAt(0) + 0xfee0),
  );
const octal = (text: string) =>
  Array.from(text, (char) => "\\" + char.charCodeAt(0).toString(8)).join("");
function mixedEscapes(text: string) {
  return Array.from(text, (char, i) => {
    const code = char.charCodeAt(0);
    const escape = code.toString(16).padStart(2, "0");
    if (i % 3 === 0) return `%${escape}`;
    if (i % 3 === 1) return `&#${code};`;
    return `\\x${escape}`;
  }).join("");
}

test("outbound screen catches reviewer probes for encoded known values", async () => {
  const secretScreen = createOutboundScreen({
    knownSecrets: [Buffer.from(probeSecret)],
  });
  for (const [label, input] of [
    ["raw", `q ${probeSecret}`],
    ["base64 twice", base64(base64(probeSecret))],
    ["base64 three times", base64(base64(base64(probeSecret)))],
    ["base64 wrapping hex", base64(base64(hex(probeSecret)))],
    ["base32", "LJYTQ5SOGJ4EY4BUKJ2DOV3CGFFXGOKIMQZUM3JWJJRTAWLHGVKA"],
    ["wrapped base64", wrap(base64(probeSecret), 20)],
    ["spaced hex bytes", hex(probeSecret).match(/../g)!.join(" ")],
    ["zero width", [...probeSecret].join("\u200b")],
    ["fullwidth", fullwidth(probeSecret)],
    ["15-byte chunks", wrap(probeSecret, 15)],
    ["mixed escapes", mixedEscapes(probeSecret)],
    ["octal", octal(probeSecret)],
    ["decimal bytes", JSON.stringify([...Buffer.from(probeSecret)])],
    ["base64 off by one with leading byte", "Z" + base64("x" + probeSecret)],
    ["base64 aligned with leading byte", base64("x" + probeSecret)],
    ["hex off by one with leading byte", "0" + hex("x" + probeSecret)],
  ] as const) {
    assert.deepEqual(
      await secretScreen(input),
      { kind: "secret", rule: "known-secret" },
      label,
    );
  }

  // Each base64 step must recurse. The final encoded text needs substring
  // matching because its last symbol shares a block with unrelated text.
  const embedded = `*${base64(probeSecret).replace(/=+$/, "")}a*`;
  let nested = embedded;
  for (let i = 0; i < 4; i++) nested = base64("(" + nested + ")");
  assert.deepEqual(await secretScreen(nested), {
    kind: "secret",
    rule: "known-secret",
  });
  for (const residual of [
    [...probeSecret].reverse().join(""),
    probeSecret.replace(/[a-z]/gi, (char) =>
      char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase(),
    ),
  ]) {
    assert.notEqual((await secretScreen(residual)).kind, "secret");
  }
});

test("outbound screen catches reviewer probes for encoded GitHub tokens", async () => {
  for (const [label, input] of [
    ["raw", probeGithub],
    ["base64", base64(probeGithub)],
    ...["Z", "ZY", "ZYX"].map((prefix) => [
      "base64 offset",
      prefix + base64(probeGithub),
    ]),
    ["base64 trailing symbol", base64(probeGithub).replace(/=+$/, "") + "Q"],
    ["hex off by one", "0" + hex(probeGithub)],
    ["zero width", [...probeGithub].join("\u200b")],
    [
      "compacted entity introducing zero width",
      [...probeGithub].join("& #8203;"),
    ],
    ["fullwidth", fullwidth(probeGithub)],
    ["newline split", wrap(probeGithub, 20)],
    ["space after prefix", "ghp_ " + probeGithub.slice(4)],
    ["mixed escapes", mixedEscapes(probeGithub)],
    ["base64 three times", base64(base64(base64(probeGithub)))],
    ["base64 four times", base64(base64(base64(base64(probeGithub))))],
    [
      "base32",
      "M5UHAX3BIIZWIRJVMZDTO2CKHFVUYMLNJYZXAUJVOJJTO5CVHF3FOMLYLEZHUNCD",
    ],
    ["octal", octal(probeGithub)],
    ["HTML hex without semicolons", hex(probeGithub).replace(/../g, "&#x$&")],
    ["braced Unicode", hex(probeGithub).replace(/../g, "\\u{$&}")],
    ["percent-u", hex(probeGithub).replace(/../g, "%u00$&")],
    ["quoted-printable", hex(probeGithub).toUpperCase().replace(/../g, "=$&")],
    ["uppercase", probeGithub.toUpperCase()],
  ]) {
    assert.deepEqual(
      await screen(input!),
      { kind: "secret", rule: "github-token" },
      label,
    );
  }
  assert.notEqual((await screen(probeGithub.replace("h", "һ"))).kind, "secret");
});

test("outbound screen detects distinctive token families after compaction", async () => {
  assert.deepEqual(await screen("Check ASIA AABB CCDD EEFF GGHH please"), {
    kind: "secret",
    rule: "aws-key",
  });
  const body = "MIIEvgIBADANBgkqhkiG9w0BAQE=";
  for (const [rule, token] of [
    ["github-token", "github_pat_" + "a1_".repeat(27)],
    ["anthropic-key", "sk-ant-" + "a".repeat(32)],
    ["slack-token", "xoxp-111222333-444555666-ZYXW9876"],
    ["aws-key", "ASIAA1B2C3D4E5F6G7H8"],
    ["google-key", "AIza" + "Z".repeat(35)],
    [
      "private-key",
      `-----BEGIN RSA PRIVATE KEY-----
${body}`,
    ],
    [
      "private-key",
      `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`,
    ],
  ] as const) {
    assert.deepEqual(
      await screen(`Check: ${wrap(token.replaceAll("\n", ""), 3)} please`),
      {
        kind: "secret",
        rule,
      },
    );
  }
});

test("outbound screen ignores short known values and matches mixed-case hex values", async () => {
  const value = "d912bf2c674a9847f37b18d67af8c8dd33067550";
  const secretScreen = createOutboundScreen({
    knownSecrets: [
      Buffer.from(value),
      Buffer.from("abc"),
      Buffer.from("hunter2pw"),
    ],
  });
  for (const sample of [
    value.toUpperCase(),
    "D912bf2C674a9847",
    base64(value.toUpperCase()),
  ]) {
    assert.deepEqual(await secretScreen(sample), {
      kind: "secret",
      rule: "known-secret",
    });
  }
  assert.equal(secretScreen.skippedKnownSecrets, 2);
  for (const sample of [
    "what is hunter2pw in the meme",
    "what is YWJjZGVm encoding",
    "unicode 616263 code",
    "fabric",
  ]) {
    assert.deepEqual(await secretScreen(sample), { kind: "clean" });
  }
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
    "What does asiainfrastructureinvestmentbank.org say about loans?",
    "Find the AsiaPacificEconomicCooperation 2024 report",
    "What does the ASIA PACIFIC ECONOMICS REPORT cover?",
    "ASIA PACIFIC ECONOMICS",
    "Explain typescript-eslint/no-unnecessary-type-assertion rule",
    "kubernetes-ingress-controller-configuration-examples",
    "How to send Authorization: Bearer accesstoken header in fetch?",
    "Can Authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa be used in an example?",
    "What is the format of a -----BEGIN RSA PRIVATE KEY----- file header?",
    "Decode eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0. example",
    "Which release contains commit 9fceb02d0ae598e95dc970b74767f19372d61af8?",
    "Summarize https://github.com/oven-sh/bun/blob/main/docs/runtime/nodejs-apis.md",
    "How does Bun's test runner handle snapshot files?",
    "Compare record retention in PostgreSQL and SQLite for a local event log.",
    "認証ヘッダーの例を使って、OAuth の更新トークンの仕組みを説明してください。",
    "長崎の路面電車の歴史を調べるには、どの資料が参考になりますか？",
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

test("outbound screen allows ordinary sk- terms and flags weak shapes", async () => {
  for (const input of [
    "Look up sk-learn-compatible-estimator-api docs",
    "Explain sk-learn-compatible-estimator-api-v2",
    "Where is the sk-learn-v2-compatible-estimator-api documentation?",
    "Document sk-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  ]) {
    assert.deepEqual(await screen(input), {
      kind: "suspicious",
      rule: "openai-key",
    });
  }
});

test("outbound screen bounds decoding time on adversarial 64 KiB inputs", async () => {
  const secretScreen = createOutboundScreen({
    knownSecrets: [Buffer.from(probeSecret)],
  });
  const data = Buffer.concat(
    Array.from({ length: 1000 }, (_, i) =>
      createHash("sha256").update(String(i)).digest(),
    ),
  );
  for (const [label, input, budgetExceeded] of [
    [
      "many distinct base64 runs",
      Array.from({ length: 3000 }, (_, i) =>
        data.subarray(i * 10, i * 10 + 12).toString("base64"),
      ).join(" "),
      true,
    ],
    ["long hex run", data.toString("hex"), true],
    ["percent storm", "%2541".repeat(13000), false],
    ["entity storm", "&amp;".repeat(13000), false],
    ["bearer storm", "authorization: bearer ".repeat(2900), false],
    ["long alphanumeric run", "a".repeat(65000), false],
    ["long sk- run", "sk-".repeat(21000), false],
    ["mixed escape storm", "&amp;\\n%41".repeat(6000), true],
  ] as const) {
    const start = performance.now();
    const verdict = await secretScreen(input);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 300, `${label} took ${elapsed.toFixed(1)} ms`);
    if (budgetExceeded)
      assert.deepEqual(
        verdict,
        { kind: "secret", rule: "decode-budget" },
        label,
      );
    else assert.notEqual(verdict.kind, "secret", label);
  }
  const start = performance.now();
  assert.deepEqual(
    await secretScreen("sk-" + "a".repeat(64 * 1024 - 4) + "1"),
    {
      kind: "secret",
      rule: "openai-key",
    },
  );
  assert.ok(performance.now() - start < 300, "long mixed sk- token");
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

for (const mode of ["message", "volume"] as const) {
  test(
    "outbound " +
      mode +
      " screen blocks an interrupted configured credential scan",
    { timeout: 5000 },
    async (t) => {
      const state = await mkdtemp(
        join(await realpath(tmpdir()), "outbound-screen-"),
      );
      t.after(() => rm(state, { recursive: true, force: true }));
      const scanner = createCredentialScanner(
        { leakPatterns: ["^(?:a+?)+$|SECRET"] },
        state,
        () => {},
      );
      const configured = createOutboundScreen({
        knownSecrets: [],
        mode,
        scanner,
      });
      // Lowercase input yields a single scanner source, so one engine cutoff
      // stays under the 400 ms timer and used to be reported clean.
      assert.equal(
        (await configured("a".repeat(48) + "!secret")).kind,
        "secret",
      );
    },
  );
}

test("volume screen checks all alignments for delivered windows in long base64 runs", async () => {
  const secret = Buffer.from(probeSecret);
  const image = Buffer.alloc(4096, 0xfb);
  secret.copy(image, 2049, 0, 16);
  const volumeScreen = createOutboundScreen({
    knownSecrets: [secret],
    mode: "volume",
  });
  for (let offset = 0; offset < 4; offset++) {
    const input = Buffer.concat([
      Buffer.from([0xff, 0x22]),
      Buffer.from("A".repeat(offset) + image.toString("base64")),
    ]);
    assert.deepEqual(await volumeScreen(input), {
      kind: "secret",
      rule: "known-secret",
    });
  }
});

test("volume screen reports an exhausted built-in scanner as incomplete", async () => {
  const volumeScreen = createOutboundScreen({
    knownSecrets: [],
    mode: "volume",
    scanner: () => builtInCredentialScanner(" ".repeat(16 * 1024 ** 2 + 1)),
  });
  assert.deepEqual(await volumeScreen("fixture"), {
    kind: "secret",
    rule: "screen-incomplete",
  });
});

test("volume screen respects the fixed Google key prefix inside base64 text", async () => {
  const volumeScreen = createOutboundScreen({
    knownSecrets: [],
    mode: "volume",
  });
  const run = "+/".repeat(1024);
  const body = "b".repeat(35);
  assert.deepEqual(await volumeScreen(run + "aiza" + body + run), {
    kind: "clean",
  });
  assert.deepEqual(await volumeScreen(run + "AIza" + body + run), {
    kind: "secret",
    rule: "google-key",
  });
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

test("outbound screen gives the configured scanner its own deadline", async () => {
  const delayed = createOutboundScreen({
    knownSecrets: [],
    scanner: async () => {
      await delay(410);
    },
  });
  assert.deepEqual(await delayed("A research question"), { kind: "clean" });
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

test("outbound screen catches AWS keys glued to other characters", async () => {
  const key = "AKIAIOSFODNN7EXAMPLE";
  for (const question of [`key${key}`, `${key}xyz`, `AWS_KEY_${key}`]) {
    assert.deepEqual(await screen(question), {
      kind: "secret",
      rule: "aws-key",
    });
  }
  assert.notEqual(
    (await screen("ASIAPACIFICECONOMICCOOPERATION report")).kind,
    "secret",
  );
});

test("outbound screen catches split Stripe and OpenAI project tokens", async () => {
  const stripe = "sk_live_" + "a1B2c3D4e5F6g7H8i9J0";
  const openai = "sk-proj-" + "Ab12Cd34Ef56Gh78Ij90Kl";
  for (const [token, rule] of [
    [stripe, "stripe-key"],
    [openai, "openai-key"],
  ] as const) {
    const split = `${token.slice(0, 12)}\n${token.slice(12)}`;
    assert.deepEqual(await screen(`see ${split}`), { kind: "secret", rule });
  }
});
