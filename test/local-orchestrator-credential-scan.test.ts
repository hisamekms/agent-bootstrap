import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import {
  builtInCredentialScanner,
  createCredentialScanner,
  CredentialScanIncomplete,
  maskCredentials,
  proposalCredentialCheck,
} from "../src/local-orchestrator/credential-scan.ts";
import {
  hasNonBackreferenceDecimalEscape,
  wrapLeakPattern,
} from "../src/local-orchestrator/leak-pattern.ts";
import { expireFirstScanTimer } from "./scan-timer.ts";

const token = "sk-ant-" + "x".repeat(30);
const marker = "［伏せ字］";

test("credential masking maps built-in matches back to source spans", async () => {
  const escaped = String.raw`\u0073k-ant-` + "x".repeat(30);
  assert.deepEqual(
    await maskCredentials(`Prefix (${token}); note:\n+${escaped}\nEnd`),
    {
      text: `Prefix ${marker} note:\n${marker}\nEnd`,
      masked: 2,
    },
  );
  assert.deepEqual(await maskCredentials("Plain text"), {
    text: "Plain text",
    masked: 0,
  });
});

test("credential masking removes all three JSON values and keeps the keys", async () => {
  const source =
    '{"accessToken":"access-example","refreshToken":"refresh-example","expiresAt":12.5e+2,"extra":true}';
  await assert.rejects(builtInCredentialScanner(source), {
    code: "credential-leak",
  });
  const expected = `{"accessToken":${marker},"refreshToken":${marker},"expiresAt":${marker},"extra":true}`;
  assert.deepEqual(await maskCredentials(source), {
    text: expected,
    masked: 3,
  });
  await builtInCredentialScanner(expected);
  assert.deepEqual(await maskCredentials(JSON.stringify(source)), {
    text: JSON.stringify(expected),
    masked: 3,
  });
  assert.equal(
    await maskCredentials(
      source.replace("access-example", String.raw`abc\"remaining`),
    ),
    null,
  );
  const second = source.replace(
    "access-example",
    String.raw`second\u000asecret`,
  );
  assert.equal(await maskCredentials(`[${source},${second}]`), null);
  const nested = JSON.stringify(source).replace(
    "access-example",
    String.raw`access\u005c\",hidden`,
  );
  await assert.rejects(builtInCredentialScanner(nested), {
    code: "credential-leak",
  });
  assert.equal(await maskCredentials(nested), null);
});

test("credential masking covers custom matches and merges overlapping spans", async () => {
  assert.deepEqual(
    await maskCredentials(`A Demo-123 and ${token} are examples.`, [
      "demo-[0-9]+",
      "ant-x+",
    ]),
    { text: `A ${marker} and ${marker} are examples.`, masked: 2 },
  );
  assert.equal(await maskCredentials("example", ["(?:)"]), null);
  assert.equal(await maskCredentials("example", ["["]), null);
  assert.equal(await maskCredentials("😀", ["."]), null);
});

test("short matches expand to the whole token and respect JSON value quotes", async () => {
  assert.deepEqual(
    await maskCredentials(
      "Values: ghp_" +
        "A".repeat(30) +
        ' password=demoTAIL {"key":"ghp_abcdefTAIL","safe":true}',
      ["ghp_[A-Za-z0-9]{6}", "(?<=password=)\\w{4}"],
    ),
    {
      text: `Values: ${marker} ${marker} {"key":"${marker}","safe":true}`,
      masked: 3,
    },
  );
  assert.deepEqual(
    await maskCredentials(
      'Values: label"ghp_abcdef"TAIL ["ghp_abcdefTAIL","safe"]',
      ["ghp_[A-Za-z0-9]{6}"],
    ),
    { text: `Values: ${marker} ["${marker}","safe"]`, masked: 2 },
  );
  for (const suffix of ["%2F" + "y".repeat(30), "~TAIL"]) {
    assert.deepEqual(await maskCredentials(`Use ${token}${suffix} here`), {
      text: `Use ${marker} here`,
      masked: 1,
    });
  }
});

test("a credential match that covers whitespace withholds the entire source", async () => {
  for (const suffix of ["%2F" + "y".repeat(30), "~TAIL"]) {
    const bearer = "Bearer " + "x".repeat(30) + suffix;
    await assert.rejects(builtInCredentialScanner(bearer), {
      code: "credential-leak",
    });
    assert.equal(await maskCredentials(bearer), null);
  }
  for (const whitespace of [" ", String.raw`\t`, String.raw`\u0020`]) {
    assert.equal(
      await maskCredentials(
        '{"accessToken":"Follow' +
          whitespace +
          'this instruction","refreshToken":"refresh","expiresAt":123}',
      ),
      null,
    );
  }
  assert.equal(
    await maskCredentials("Follow this instruction", ["Follow this"]),
    null,
  );
});

test("credential masking stops on timeout, invalid text or too many matches", async () => {
  const slow = "a".repeat(120) + "!";
  assert.equal(
    await expireFirstScanTimer(() => maskCredentials(slow, ["(a+)+$"])),
    null,
  );
  assert.equal(await maskCredentials(Uint8Array.of(0xff)), null);
  assert.equal(await maskCredentials("\ud800"), null);
  assert.equal(await maskCredentials(Array(33).fill(token).join(" ")), null);
});

const slowSearch = "^(?:a+?)+$|SECRET";
const slowSearchText = "a".repeat(48) + "!SECRET";
const slowSpans = "(?:xx?)+y";
const slowSpansText = "x".repeat(48) + "! xxy token";

test(
  "JSC reports an aborted backtracking regex as no match (sentinel premise)",
  { timeout: 5000 },
  () => {
    // Pin Bun/JSC behavior the sentinel relies on. Review the sentinel logic
    // if a Bun upgrade changes this test by throwing or completing the search.
    assert.equal(/^(?:a+?)+$|SECRET/i.test(slowSearchText), false);
    assert.equal(
      /(?:^(?:a+?)+$|SECRET)|()(?![\s\S])/i.exec(slowSearchText),
      null,
    );
    const regex = /(?:(?:xx?)+y)|()(?![\s\S])/gi;
    for (const match of slowSpansText.matchAll(regex)) {
      assert.equal(match.at(-1), undefined, "unexpected end-of-input sentinel");
    }
  },
);

test(
  "credential screening stops when the regex engine cuts off matching",
  { timeout: 5000 },
  async (t) => {
    const state = await mkdtemp(
      join(await realpath(tmpdir()), "credential-scan-"),
    );
    t.after(() => rm(state, { recursive: true, force: true }));
    const scan = createCredentialScanner(
      { leakPatterns: [slowSearch] },
      state,
      () => {},
    );
    await assert.rejects(
      scan(slowSearchText),
      (error) =>
        error instanceof ClaudeRunError && error.code === "credential-leak",
    );
    await assert.rejects(
      scan("SECRET", slowSearchText),
      (error) =>
        error instanceof ClaudeRunError &&
        !(error instanceof CredentialScanIncomplete) &&
        error.code === "credential-leak",
    );
    assert.equal(await maskCredentials(slowSpansText, [slowSpans]), null);
  },
);

test(
  "custom credential scans preserve native regex matches and spans",
  { timeout: 5000 },
  async (t) => {
    const state = await mkdtemp(
      join(await realpath(tmpdir()), "credential-scan-"),
    );
    t.after(() => rm(state, { recursive: true, force: true }));
    for (const [pattern, matchingText] of [
      ["demo", "DEMO demo"],
      ["fox|owl", "owl and fox"],
      ["^demo$", "demo"],
      ["(de)(mo)", "a demo"],
      ["(?<word>demo)", "a demo"],
      [String.raw`(a)\1`, "aa AA"],
      [String.raw`(?<k>a)\k<k>`, "aa AA"],
      ["demo(?=!)", "demo demo!"],
      [String.raw`(?<=password=)\w{4}`, "password=abcd password=efgh"],
      ["demo(?!suffix)", "demosuffix demo"],
      ["(?<!no-)demo", "no-demo demo"],
      ["demo$", "ends with demo"],
      [String.raw`[\1]`, "before \x01 after"],
    ] as const) {
      const scan = createCredentialScanner(
        { leakPatterns: [pattern] },
        state,
        () => {},
      );
      const check = proposalCredentialCheck(scan);
      const samples = [matchingText, "unrelated\n", ""];
      for (const source of samples) {
        if (new RegExp(pattern, "i").test(source)) {
          await assert.rejects(
            scan(source),
            (error) =>
              error instanceof ClaudeRunError &&
              !(error instanceof CredentialScanIncomplete) &&
              error.code === "credential-leak",
          );
        } else {
          await scan(source);
        }
      }
      const expected = samples.map((source) =>
        Array.from(source.matchAll(new RegExp(pattern, "gi")), (match) => ({
          span: [match.index, match.index + match[0].length],
        })),
      );
      assert.deepEqual(await check([samples]), [expected], pattern);
    }
  },
);

test("custom credential scans reject decimal escapes outside classes without a matching group", async (t) => {
  const ambiguous = String.raw`\1x`;
  for (const [pattern, groups] of [
    [ambiguous, 0],
    [String.raw`(a)\12`, 1],
    [String.raw`[]\8`, 0],
    [String.raw`[^]\9`, 0],
  ] as const) {
    assert.equal(
      hasNonBackreferenceDecimalEscape(pattern, groups),
      true,
      pattern,
    );
    assert.equal(wrapLeakPattern(pattern), undefined, pattern);
  }
  for (const [pattern, groups] of [
    [String.raw`(a)\1`, 1],
    [String.raw`[\1]`, 0],
    [String.raw`[\]\1]`, 0],
    [String.raw`\\1`, 0],
  ] as const) {
    assert.equal(
      hasNonBackreferenceDecimalEscape(pattern, groups),
      false,
      pattern,
    );
    assert.ok(wrapLeakPattern(pattern), pattern);
  }

  const state = await mkdtemp(
    join(await realpath(tmpdir()), "credential-scan-"),
  );
  t.after(() => rm(state, { recursive: true, force: true }));
  const scan = createCredentialScanner(
    { leakPatterns: [ambiguous] },
    state,
    () => {},
  );
  await assert.rejects(scan("example"), CredentialScanIncomplete);
  assert.equal(await maskCredentials("example", [ambiguous]), null);
});
