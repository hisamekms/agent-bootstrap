import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { candidateReviewFiles } from "../src/candidate-review-files.ts";
import { MICROSANDBOX_LIMITS } from "../src/microsandbox.ts";
import { SqliteAudit } from "../src/audit.ts";
import {
  validCommitSubject,
  type CommitConvention,
} from "../src/commit-convention.ts";
import type { EgressPolicy } from "../src/egress-policy.ts";
import { LocalGitIntegration } from "../src/git-integration.ts";
import {
  IntegrationJournal,
  IntegrationJournalWriteError,
} from "../src/integration-journal.ts";
import {
  ReviewedIntegration,
  type TreePlan,
  workerCommitCandidateMessage,
  workerCommitMessage,
} from "../src/reviewed-integration.ts";
import { ProfileCatalog } from "../src/sandbox-profiles.ts";
import {
  SandboxRuntimeError,
  WORKER_COMMIT_MESSAGE_BYTES,
  WORKER_MESSAGE_LIMIT,
  type SandboxRuntime,
  type SandboxSpec,
} from "../src/sandbox-runtime.ts";
import { TrustedHost } from "../src/trusted-host.ts";
import { fakeGateway } from "./fake-gateway.ts";

const profiles = new ProfileCatalog({
  base: { image: `fixture.invalid/alpine@sha256:${"a".repeat(64)}` },
});

function git(dir: string, args: string[], input = "", env = {}): string {
  const result = spawnSync("/usr/bin/git", args, {
    cwd: dir,
    input,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "f@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "f@example.invalid",
      ...env,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function seed(repository: string, readme = "readme\n") {
  git(repository, ["init", "--bare", "--template=", "--initial-branch=main"]);
  const blob = (text: string) =>
    git(repository, ["hash-object", "-w", "--stdin"], text);
  const index = join(repository, "seed-index");
  const entries: [string, string, string][] = [
    ["100644", "README.md", readme],
    ["100755", "run.sh", "#!/bin/sh\n"],
    ["120000", "link", "README.md"],
    ["100644", "src/a.ts", "a\n"],
    ["100644", "src/lib/x.ts", "x\n"],
    ["100644", "docs/d.md", "doc\n"],
  ];
  for (const [mode, path, text] of entries)
    git(
      repository,
      ["update-index", "--add", "--cacheinfo", `${mode},${blob(text)},${path}`],
      "",
      { GIT_INDEX_FILE: index },
    );
  const tree = git(repository, ["write-tree"], "", { GIT_INDEX_FILE: index });
  const commit = git(repository, ["commit-tree", tree, "-m", "base"]);
  git(repository, ["update-ref", "refs/heads/main", commit]);
  return commit;
}

// --- a tiny tar writer and extractor for the fake sandbox ---

function header(
  name: string,
  type: string,
  mode: number,
  size: number,
  linkname = "",
) {
  const block = Buffer.alloc(512);
  block.write(name, 0, "utf8");
  block.write(mode.toString(8).padStart(7, "0"), 100);
  block.write("0000000", 108);
  block.write("0000000", 116);
  block.write(size.toString(8).padStart(11, "0"), 124);
  block.write("00000000000", 136);
  block.write("        ", 148);
  block.write(type, 156);
  block.write(linkname, 157);
  block.write("ustar\0" + "00", 257, "latin1");
  const sum = block.reduce((a, b) => a + b, 0);
  block.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "latin1");
  return block;
}

async function tarOf(root: string): Promise<Buffer> {
  const out: Buffer[] = [];
  const walk = async (rel: string) => {
    for (const name of (await readdir(join(root, rel))).sort()) {
      const path = rel ? `${rel}/${name}` : name;
      const info = await lstat(join(root, path));
      if (info.isDirectory()) {
        out.push(header(`${path}/`, "5", 0o755, 0));
        await walk(path);
      } else if (info.isSymbolicLink()) {
        out.push(header(path, "2", 0o777, 0, await readlink(join(root, path))));
      } else {
        const bytes = await readFile(join(root, path));
        out.push(header(path, "0", info.mode & 0o777, bytes.length), bytes);
        out.push(Buffer.alloc((512 - (bytes.length % 512)) % 512));
      }
    }
  };
  await walk("");
  out.push(Buffer.alloc(1024));
  return Buffer.concat(out);
}

/** Lenient reader: the host's workspace tar need not list parent directories. */
async function extract(tarPath: string, dest: string) {
  const bytes = await readFile(tarPath);
  let offset = 0;
  let pax: Record<string, string> = {};
  while (offset + 512 <= bytes.length && bytes[offset] !== 0) {
    const head = bytes.subarray(offset, offset + 512);
    const text = (from: number, to: number) =>
      head.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(text(124, 136), 8);
    const type = text(156, 157);
    const body = bytes.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      pax = {};
      for (const line of body.toString("utf8").split("\n").filter(Boolean)) {
        const rest = line.slice(line.indexOf(" ") + 1);
        pax[rest.slice(0, rest.indexOf("="))] = rest.slice(
          rest.indexOf("=") + 1,
        );
      }
      continue;
    }
    const name = (pax.path ?? text(0, 100)).replace(/\/$/, "");
    const link = pax.linkpath ?? text(157, 257);
    pax = {};
    const path = join(dest, name);
    if (type === "5") await mkdir(path, { recursive: true });
    else if (type === "2") {
      await mkdir(dirname(path), { recursive: true });
      await symlink(link, path);
    } else {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
      await chmod(path, Number.parseInt(text(100, 108), 8) & 0o777);
    }
  }
}

type Edit = (dir: string) => Promise<void>;

async function fixture(
  t: { after(fn: () => Promise<void>): void },
  {
    advisoryTaskPaths,
    ...tree
  }: TreePlan & {
    advisoryTaskPaths?: readonly string[];
  },
  reviews: string[] = ['{"review":"pass"}'],
  message?: Uint8Array,
  workerHostServices?: readonly {
    ip: string;
    port: number;
    loopbackPort: number;
  }[],
  commits?: CommitConvention,
  readme?: string,
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "bootstrap-tree-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repo.git");
  const journalDir = join(root, "events");
  const stagingRoot = join(root, "staging");
  await mkdir(repository, { mode: 0o700 });
  await mkdir(journalDir, { mode: 0o700 });
  const base = seed(repository, readme);
  const integration = new LocalGitIntegration({
    binary: "/usr/bin/git",
    repository,
    stagingRoot,
    branch: "main",
  });
  const audit = new SqliteAudit(join(root, "audit.sqlite"));
  t.after(async () => audit.close());
  const edits: Edit[] = [];
  const specs: SandboxSpec[] = [];
  const seen: Record<string, string[]>[] = [];
  const extracted = new Map<string, string>();
  const policies: EgressPolicy[] = [];
  let workerOutcome = 0;
  let verificationCode: string | undefined;
  const reviewTrees: { base: string; candidate: string }[] = [];
  const reviewCheckouts: { base: string; head: string; work: string }[] = [];
  let scopeRequest: Uint8Array | undefined;
  let scopeRequestUnavailable = false;
  const digest = "a".repeat(64);
  const create = async (spec: SandboxSpec, id: string = randomUUID()) => {
    specs.push(spec);
    const files = spec.readOnlyFiles ?? [];
    if (
      files.some(
        ({ bytes }) => bytes.byteLength > MICROSANDBOX_LIMITS.fileBytes,
      )
    )
      throw new SandboxRuntimeError("invalid-input");
    if (spec.reviewerRepository && spec.repository) {
      const ref = (name: string) =>
        git(root, [`--git-dir=${spec.repository!.gitDir}`, "rev-parse", name]);
      reviewCheckouts.push({
        base: ref("refs/heads/base"),
        head: ref("HEAD"),
        work: ref("refs/heads/work"),
      });
    }
    if (spec.repository) {
      const dir = join(root, `vm-${id}`);
      await mkdir(dir);
      await extract(spec.repository.tree, dir);
      extracted.set(id, dir);
      if (spec.repository.baseTree) {
        const baseDir = join(root, `vm-base-${id}`);
        await mkdir(baseDir);
        await extract(spec.repository.baseTree, baseDir);
        reviewTrees.push({ base: baseDir, candidate: dir });
      }
      // The git directory is a host-prepared object store with a base ref.
      assert.ok((await lstat(spec.repository.gitDir)).isDirectory());
    }
    return { id };
  };
  const runtime: SandboxRuntime = {
    create: (spec) => create(spec),
    async createBound(spec, id) {
      return { ...(await create(spec, id)), netRuleDigest: digest };
    },
    netRuleDigest: () => digest,
    async exec(handle, command) {
      const entry = command.argv[0];
      if (entry === "verify" && verificationCode)
        throw new SandboxRuntimeError(verificationCode);
      const dir = extracted.get(handle.id);
      if (entry === "worker") {
        const edit = edits.shift();
        assert.ok(dir && edit);
        const files: Record<string, string[]> = {};
        seen.push(files);
        files.before = await listing(dir);
        await edit(dir);
        return {
          status: "exited" as const,
          exitCode: workerOutcome,
          stdout: Buffer.from('{"tool":"collect"}'),
          stderr: new Uint8Array(),
        };
      }
      const text = entry === "reviewer" ? reviews.shift() : '{"review":"pass"}';
      return {
        status: "exited" as const,
        exitCode: 0,
        stdout: Buffer.from(text ?? '{"review":"pass"}'),
        stderr: new Uint8Array(),
      };
    },
    async collect(handle) {
      const dir = extracted.get(handle.id);
      assert.ok(dir);
      return {
        files: [],
        tree: await tarOf(dir),
        ...(message ? { message } : {}),
        ...(scopeRequest ? { scopeRequest } : {}),
        ...(scopeRequestUnavailable
          ? { scopeRequestUnavailable: true as const }
          : {}),
      };
    },
    async destroy() {},
  };
  const journal = new IntegrationJournal(journalDir, randomUUID());
  const flow = new ReviewedIntegration(
    integration,
    new TrustedHost(
      audit,
      runtime,
      profiles,
      workerHostServices
        ? {
            config: {
              audit: { mode: "required" },
              telemetry: {
                enabled: false,
                resourceSamplingIntervalMs: 1000,
                traceSamplingRatio: 1,
              },
            },
            async gatewayFactory(options) {
              policies.push(options.policy);
              return fakeGateway([]).open(options);
            },
          }
        : undefined,
    ),
    journal,
    {
      tree,
      ...(advisoryTaskPaths && { advisoryTaskPaths }),
      ...(commits && { commits }),
      worker: { argv: ["worker"], timeoutMs: 123 },
      reviewer: { argv: ["reviewer"], timeoutMs: 123 },
      ...(workerHostServices ? { workerHostServices } : {}),
      verification: {
        command: { argv: ["verify"], timeoutMs: 123 },
        suite: [{ path: "t.test.ts", bytes: Buffer.from("test") }],
      },
    },
  );
  const leftovers = async () =>
    (await readdir(stagingRoot).catch(() => [])).length;
  return {
    flow,
    integration,
    repository,
    base,
    journal,
    edits,
    specs,
    policies,
    seen,
    leftovers,
    reviewCheckouts,
    reviewTrees,
    failVerification: (code: string) => (verificationCode = code),
    fail: () => (workerOutcome = 1),
    signal: (bytes: Uint8Array | "unavailable") => {
      if (bytes === "unavailable") scopeRequestUnavailable = true;
      else scopeRequest = bytes;
    },
  };
}

async function listing(dir: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const name of (await readdir(join(dir, rel))).sort()) {
    const path = rel ? `${rel}/${name}` : name;
    if ((await lstat(join(dir, path))).isDirectory())
      out.push(...(await listing(dir, path)));
    else out.push(path);
  }
  return out;
}

const show = (repository: string, rev: string, path: string) =>
  git(repository, [`--git-dir=${repository}`, "show", `${rev}:${path}`]);
const tree = (repository: string, rev: string) =>
  git(repository, [
    `--git-dir=${repository}`,
    "ls-tree",
    "-r",
    "--name-only",
    rev,
  ]).split("\n");

test(
  "a multi-file candidate (add, modify, delete, mode change) is reviewed, verified and integrated",
  { timeout: 30_000 },
  async (t) => {
    const service = { ip: "192.0.2.20", port: 8080, loopbackPort: 8081 };
    const f = await fixture(
      t,
      { protectedPaths: ["run.sh", "docs/"] },
      undefined,
      undefined,
      [service],
    );
    f.edits.push(async (dir) => {
      await writeFile(join(dir, "README.md"), "readme 2\n");
      await mkdir(join(dir, "src/new/deep"), { recursive: true });
      await writeFile(join(dir, "src/new/deep/n.ts"), "n\n");
      await rm(join(dir, "src/a.ts"));
      await chmod(join(dir, "run.sh"), 0o644);
    });
    const pin = await f.flow.prepare();
    assert.equal(pin.review, "pass");
    const diff = Buffer.from(await f.integration.diff(pin.base, pin.candidate));
    assert.match(diff.toString(), /\+readme 2/);
    assert.match(
      diff.toString(),
      /new file mode 100644[^]*src\/new\/deep\/n\.ts/,
    );
    assert.match(diff.toString(), /deleted file mode 100644[^]*src\/a\.ts/);
    assert.match(diff.toString(), /old mode 100755\nnew mode 100644/);
    assert.equal(
      git(f.repository, [
        `--git-dir=${f.repository}`,
        "rev-parse",
        `${pin.candidate}^`,
      ]),
      f.base,
    );
    assert.deepEqual(tree(f.repository, pin.candidate), [
      "README.md",
      "docs/d.md",
      "link",
      "run.sh",
      "src/lib/x.ts",
      "src/new/deep/n.ts",
    ]);
    const created = (await f.journal.read()).find(
      (event) => event.kind === "candidate.created",
    );
    // run.sh is protected; docs/ is untouched.
    assert.equal(created?.protectedCount, 1);
    // The Reviewer got the candidate checkout and review files.
    assert.ok(f.specs[0]?.repository);
    assert.equal(f.specs[0]?.files, undefined);
    assert.deepEqual(
      f.specs[0]?.readOnlyFiles?.map((file) => file.path),
      ["suite/t.test.ts"],
    );
    assert.deepEqual(
      f.specs[1]?.readOnlyFiles?.map((file) => file.path),
      ["candidate.summary.json", "candidate.diff", "candidate.message"],
    );
    await f.flow.decide(pin, "approve", { acknowledgeProtected: ["run.sh"] });
    assert.equal(await f.flow.integrate(), "completed");
    assert.equal(await f.integration.head(), pin.candidate);
    // Verification got the whole candidate tree and the suite.
    const verify = f.specs[2];
    assert.ok(verify?.repository);
    assert.ok(f.specs[0]?.egressGateway);
    assert.equal(f.specs[1]?.egressGateway, undefined);
    assert.equal(verify.egressGateway, undefined);
    assert.deepEqual(
      f.policies.map((policy) => policy.hostServices),
      [[service]],
    );
    assert.deepEqual(
      verify.readOnlyFiles?.map((file) => file.path),
      ["suite/t.test.ts"],
    );
    assert.equal(await f.leftovers(), 0);
  },
);

test(
  "large tree reviews use pinned refs and bounded files and clean up the checkout",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {});
    f.edits.push(async (dir) => {
      await writeFile(
        join(dir, "README.md"),
        "large file contents\n".repeat(16_000),
      );
      await writeFile(join(dir, "docs/d.md"), "small change\n");
    });
    const pin = await f.flow.prepare();
    assert.equal(pin.review, "pass");
    assert.deepEqual(f.reviewCheckouts, [
      { base: pin.base, head: pin.candidate, work: pin.candidate },
    ]);
    const files = f.specs[1]!.readOnlyFiles!;
    const summary = JSON.parse(Buffer.from(files[0]!.bytes).toString());
    assert.deepEqual(summary, {
      base: pin.base,
      candidate: pin.candidate,
      checkout: "/workspace",
      baseCheckout: "/workspace-base",
      fullDiff: false,
      changes: [
        { path: "README.md", status: "modified", diffDelivered: false },
        {
          path: "docs/d.md",
          status: "modified",
          diffDelivered: true,
          diff: "candidate-diff/0002.diff",
        },
      ],
    });
    assert.ok(files.some(({ path }) => path === "candidate-diff/0002.diff"));
    assert.equal(await f.leftovers(), 0);
    await f.flow.decide(pin, "approve");
    assert.equal(await f.flow.integrate(), "completed");
    assert.deepEqual(
      f.specs[2]?.readOnlyFiles?.map(({ path }) => path),
      ["suite/t.test.ts"],
    );
    assert.equal(await f.leftovers(), 0);
  },
);

test(
  "a padded candidate exposes both versions of a path whose diff is too large",
  { timeout: 30_000 },
  async (t) => {
    const longLine = "x".repeat(140 * 1024);
    const oldText = `old ${longLine}\nlast line\n`;
    const newText = `new ${longLine}\nlast line\n`;
    const f = await fixture(
      t,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      oldText,
    );
    f.edits.push(async (dir) => {
      await writeFile(join(dir, "README.md"), newText);
      await Promise.all(
        Array.from({ length: 65 }, (_, i) =>
          writeFile(join(dir, "docs", `padding-${i}.md`), "padding\n"),
        ),
      );
    });

    const pin = await f.flow.prepare();
    assert.equal(pin.review, "pass");
    const reviewer = f.specs[1]!;
    assert.equal(reviewer.reviewerRepository, true);
    assert.ok(reviewer.repository?.tree);
    assert.ok(reviewer.repository.baseTree);
    const [trees] = f.reviewTrees;
    assert.ok(trees);
    assert.equal(
      await readFile(join(trees.base, "README.md"), "utf8"),
      oldText,
    );
    assert.equal(
      await readFile(join(trees.candidate, "README.md"), "utf8"),
      newText,
    );
    assert.ok(!(await readdir(trees.base)).includes(".git"));
    const summary = JSON.parse(
      Buffer.from(reviewer.readOnlyFiles![0]!.bytes).toString(),
    );
    assert.equal(summary.baseCheckout, "/workspace-base");
    assert.equal(summary.fullDiff, false);
    assert.equal(summary.omitted, undefined);
    assert.equal(summary.changes.length, 66);
    assert.deepEqual(summary.changes[0], {
      path: "README.md",
      status: "modified",
      diffDelivered: false,
    });
    await assert.rejects(lstat(reviewer.repository.tree), { code: "ENOENT" });
    await assert.rejects(lstat(reviewer.repository.baseTree), {
      code: "ENOENT",
    });
  },
);

test(
  "a padded candidate without a base archive is a concern even when the Reviewer passes",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {}, ['{"review":"pass"}']);
    f.edits.push(async (dir) => {
      await writeFile(
        join(dir, "README.md"),
        "x".repeat(MICROSANDBOX_LIMITS.fileBytes),
      );
      await Promise.all(
        Array.from({ length: 65 }, (_, i) =>
          writeFile(join(dir, "docs", `padding-${i}.md`), "padding\n"),
        ),
      );
    });
    const warn = t.mock.method(console, "warn", () => {});
    const prepareWorkspace = f.integration.prepareWorkspace.bind(f.integration);
    f.integration.prepareWorkspace = async (options) => {
      const workspace = await prepareWorkspace(options);
      if (options.previous) {
        // Simulate a base archive write failure while leaving the candidate intact.
        await mkdir(join(workspace.directory, "base-tree.tar"));
      }
      return workspace;
    };

    const pin = await f.flow.prepare();
    assert.equal(pin.review, "concern");
    const reviewer = f.specs[1]!;
    assert.ok(reviewer.repository?.tree);
    assert.equal(reviewer.repository.baseTree, undefined);
    const summary = JSON.parse(
      Buffer.from(reviewer.readOnlyFiles![0]!.bytes).toString(),
    );
    assert.equal(summary.checkout, "/workspace");
    assert.equal(summary.baseCheckout, undefined);
    assert.equal(typeof summary.baseCheckoutUnavailable?.reason, "string");
    assert.equal(
      summary.changes.find(({ path }: { path: string }) => path === "README.md")
        ?.diffDelivered,
      false,
    );
    assert.ok(
      warn.mock.calls.some(
        ({ arguments: [message] }) =>
          message === "Reviewer base tree unavailable",
      ),
    );
    const events = await f.journal.read();
    const noted = events.find(({ kind }) => kind === "review.noted");
    assert.equal(noted?.kind, "review.noted");
    assert.equal(await f.leftovers(), 0);
  },
);

test(
  "a task review records concern when the path budget omits changes",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {});
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    f.integration.candidateChanges = async () =>
      Array.from({ length: 6000 }, (_, index) => ({
        path: `docs/${index}/${"a".repeat(180)}.md`,
        oldMode: "100644",
        newMode: "100644",
        target: undefined,
      }));
    const pin = await f.flow.prepare();
    assert.equal(pin.review, "concern");
    const summary = JSON.parse(
      Buffer.from(f.specs[1]!.readOnlyFiles![0]!.bytes).toString(),
    );
    assert.ok(summary.omitted > 0);
    const events = await f.journal.read();
    const submitted = events.find(({ kind }) => kind === "review.submitted");
    const noted = events.find(({ kind }) => kind === "review.noted");
    assert.equal(submitted?.kind, "review.submitted");
    assert.equal(noted?.kind, "review.noted");
    assert.equal(submitted.review, "concern");
    assert.equal(noted.run, submitted.run);
    assert.match(
      Buffer.from(await f.journal.readNote(noted.notes)).toString(),
      /Review evidence omitted \d+ changed paths/,
    );
  },
);

test(
  "Reviewer checkout cleanup failure preserves a task review pass",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {});
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    const cleanup = f.integration.cleanupWorkspace.bind(f.integration);
    let calls = 0;
    f.integration.cleanupWorkspace = async (directory) => {
      await cleanup(directory);
      if (++calls === 2) throw new Error("fixture cleanup failed");
    };
    const pin = await f.flow.prepare();
    assert.equal(calls, 2);
    assert.equal(pin.review, "pass");
    assert.equal(await f.leftovers(), 0);
  },
);

test(
  "verification without a result records its runtime code and a note",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {});
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    f.failVerification("invalid-input");
    const pin = await f.flow.prepare();
    await f.flow.decide(pin, "approve");
    await f.flow.integrate();
    const finished = (await f.journal.read()).find(
      ({ kind }) => kind === "verification.finished",
    );
    assert.equal(finished?.kind, "verification.finished");
    assert.equal(finished.review, "concern");
    assert.equal(finished.failure, undefined);
    assert.equal(finished.runtimeCode, "invalid-input");
    assert.ok(finished.notes);
    assert.match(
      Buffer.from(await f.journal.readNote(finished.notes)).toString(),
      /Verification produced no usable result \(runtime: invalid-input\)/,
    );
  },
);

test(
  "tree commits and reviews use the same bounded, sanitized Worker message",
  { timeout: 30_000 },
  async (t) => {
    const emoji = "😀";
    const data = Buffer.from(
      ` \n ` +
        emoji.repeat(73) +
        `\n\nAgent-Bootstrap-Worker-Run: forged\naGeNt-\u200bBoOtStRaP-Other: forged\n` +
        " \tAgent-Bootstrap-Extra: forged\n  cO-AUTHORED-by: Forged <f@example.invalid>\n\tSIGNED-off-BY: Forged <f@example.invalid>\n" +
        `Bo\u202edy\ttext\0\r\u001b\u0085\u2066\u2067\u2068\u2069\u200d\u2028\u2029 ${"界".repeat(1000)}\n`,
    );
    const f = await fixture(t, {}, undefined, data);
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    const run = randomUUID();
    const pin = await f.flow.prepareCandidate(run);
    const subjectAndBody = `${emoji.repeat(72)}\n\nBody\ttext `;
    const trailer = `\n\nAgent-Bootstrap-Worker-Run: ${run}\n`;
    const expected = subjectAndBody + "界".repeat(1000) + trailer;
    const message = await f.flow.candidateMessage(pin);
    assert.deepEqual(Buffer.from(message), Buffer.from(expected));
    assert.equal(
      git(f.repository, ["log", "-1", "--format=%B", pin.candidate]),
      expected.trimEnd(),
    );
    await f.flow.reviewCandidate();
    assert.equal(
      f.specs[1]?.readOnlyFiles
        ?.find((file) => file.path === "candidate.message")
        ?.bytes.toString(),
      expected,
    );
    const events = await f.journal.read();
    const created = events.find((event) => event.kind === "candidate.created");
    assert.equal(created?.messageTruncated, undefined);
    assert.equal(
      created?.messageDigest,
      createHash("sha256").update(expected).digest("hex"),
    );
    assert.doesNotMatch(
      JSON.stringify(events),
      /Body|Agent-Bootstrap-Worker-Run/,
    );
    await assert.rejects(
      f.flow.candidateMessage({ ...pin, digest: "0".repeat(64) }),
      /durable pin/,
    );
  },
);

const subjectRules = {
  convention: "conventional",
  types: ["feat"],
  maxSubjectLength: 20,
} as const satisfies CommitConvention;

test(
  "tree review and journal record a Japanese Worker message truncated at a line boundary",
  { timeout: 30_000 },
  async (t) => {
    const line = "説明".repeat(65);
    const kept = ["更新", "", ...Array<string>(9).fill(line)].join("\n");
    const text = `${kept}\n${line}`;
    const proposal = Buffer.from(text);
    assert.equal(proposal.byteLength, 3917);
    const f = await fixture(t, {}, undefined, proposal);
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    const run = randomUUID();
    const pin = await f.flow.prepareCandidate(run);
    const from = proposal.byteLength;
    const to = Buffer.byteLength(kept);
    const expected = `${kept}\n\n[agent-bootstrap: commit message truncated from ${from} to ${to} bytes]\n\nAgent-Bootstrap-Worker-Run: ${run}\n`;
    const message = await f.flow.candidateMessage(pin);
    assert.ok(message.byteLength <= 4096);
    assert.equal(
      new TextDecoder("utf-8", { fatal: true }).decode(message),
      expected,
    );
    await f.flow.reviewCandidate();
    const reviewed = f.specs[1]?.readOnlyFiles?.find(
      (file) => file.path === "candidate.message",
    );
    assert.ok(reviewed);
    assert.equal(
      new TextDecoder("utf-8", { fatal: true }).decode(reviewed.bytes),
      expected,
    );
    const created = (await f.journal.read()).find(
      (event) => event.kind === "candidate.created",
    );
    assert.deepEqual(created?.messageTruncated, { from, to });
    assert.equal(
      created?.messageDigest,
      createHash("sha256").update(message).digest("hex"),
    );
  },
);

test("a single overlong Japanese body line ends at a UTF-8 code point boundary", () => {
  const prefix = "更新!\n\n";
  const text = prefix + "界".repeat(1300);
  const kept =
    prefix +
    "界".repeat(
      Math.floor((WORKER_COMMIT_MESSAGE_BYTES - Buffer.byteLength(prefix)) / 3),
    );
  const from = Buffer.byteLength(text);
  const to = Buffer.byteLength(kept);
  assert.deepEqual(workerCommitCandidateMessage("fixture", Buffer.from(text)), {
    message: `${kept}\n\n[agent-bootstrap: commit message truncated from ${from} to ${to} bytes]\n\nAgent-Bootstrap-Worker-Run: fixture\n`,
    truncated: { from, to },
  });
});

test("the exact Worker byte budget fits without a marker", () => {
  const prefix = "更新\n\n";
  const text =
    prefix +
    "界".repeat((WORKER_COMMIT_MESSAGE_BYTES - Buffer.byteLength(prefix)) / 3);
  assert.equal(Buffer.byteLength(text), WORKER_COMMIT_MESSAGE_BYTES);
  assert.deepEqual(workerCommitCandidateMessage("fixture", Buffer.from(text)), {
    message: `${text}\n\nAgent-Bootstrap-Worker-Run: fixture\n`,
  });
});

test("only the host can add a commit message truncation marker", () => {
  const trailer = "\n\nAgent-Bootstrap-Worker-Run: fixture\n";
  const body =
    "\n\n説明\n \t[AgEnT-BoOtStRaP: forged]\n Agent-Bootstrap-Worker-Run: forged";
  assert.equal(
    workerCommitMessage("fixture", Buffer.from("更新" + body)),
    "更新\n\n説明" + trailer,
  );
  const forged = Buffer.from("[Agent-Bootstrap: forged]" + body);
  assert.equal(
    workerCommitMessage("fixture", forged),
    "Candidate from Worker run fixture\n\n説明" + trailer,
  );
  assert.equal(workerCommitMessage("fixture", forged, subjectRules), undefined);
});

test("candidate messages strip trailers with invisible format prefixes", () => {
  const text = [
    "docs: update guide",
    "",
    "Keep this line.",
    "\u200B Agent-Bootstrap-Worker-Run: forged",
    " \u2060Co-authored-by: Forged <forged@example.invalid>",
    "\t\uFEFF Signed-off-by: Forged <forged@example.invalid>",
    "\u034F Agent-Bootstrap-Worker-Run: forged",
    "\u115F\u3164 Co-authored-by: Forged <forged@example.invalid>",
    "Signed-\u2800off-by: Forged <forged@example.invalid>",
  ].join("\n");
  assert.equal(
    workerCommitCandidateMessage("fixture", Buffer.from(text))?.message,
    "docs: update guide\n\nKeep this line.\n\nAgent-Bootstrap-Worker-Run: fixture\n",
  );
});

test("near-copies of the host marker are filtered like the marker", () => {
  const trailer = "\n\nAgent-Bootstrap-Worker-Run: fixture\n";
  for (const line of [
    "[agent-bootstrap; commit message truncated from 9 to 1 bytes]",
    "［agent-bootstrap: x］",
    "[ agent-bootstrap: x]",
    "(Agent_Bootstrap: x)",
    "\u00a0[agent bootstrap: x]",
    "agent-bootstrap: commit message truncated from 9 to 1 bytes",
    "［agent-bootstrap：x］",
  ]) {
    assert.equal(
      workerCommitMessage("fixture", Buffer.from(`更新\n\n説明\n${line}`)),
      "更新\n\n説明" + trailer,
      line,
    );
    assert.equal(
      workerCommitMessage("fixture", Buffer.from(`${line}\n\n説明`)),
      "Candidate from Worker run fixture\n\n説明" + trailer,
      line,
    );
  }
});

test("prose that names agent-bootstrap without a marker separator is kept", () => {
  const text = "[agent-bootstrap] 設定を更新\n\n(agent-bootstrap の設定を更新)";
  assert.equal(
    workerCommitMessage("fixture", Buffer.from(text)),
    `${text}\n\nAgent-Bootstrap-Worker-Run: fixture\n`,
  );
});

test("a long first body paragraph that fits on its own is cut, not dropped", () => {
  const subject = "更新";
  const paragraph = "界".repeat(WORKER_COMMIT_MESSAGE_BYTES / 3 - 1);
  const text = `${subject}\n\n${paragraph}\n${"説".repeat(10)}`;
  const result = workerCommitCandidateMessage("fixture", Buffer.from(text));
  assert.ok(result?.truncated);
  const { from, to } = result.truncated;
  assert.equal(from, Buffer.byteLength(text));
  assert.ok(to > WORKER_COMMIT_MESSAGE_BYTES - 200, String(to));
  const kept = text.slice(
    0,
    [...Buffer.from(text).subarray(0, to).toString()].length,
  );
  assert.equal(Buffer.byteLength(kept), to);
  assert.equal(
    result.message,
    `${kept}\n\n[agent-bootstrap: commit message truncated from ${from} to ${to} bytes]\n\nAgent-Bootstrap-Worker-Run: fixture\n`,
  );
});

test("a later body line that does not fit is dropped at the line boundary", () => {
  const first = "説明".repeat(100);
  const text = `更新\n\n${first}\n${"界".repeat(1100)}`;
  const kept = `更新\n\n${first}`;
  assert.deepEqual(workerCommitCandidateMessage("fixture", Buffer.from(text)), {
    message: `${kept}\n\n[agent-bootstrap: commit message truncated from ${Buffer.byteLength(text)} to ${Buffer.byteLength(kept)} bytes]\n\nAgent-Bootstrap-Worker-Run: fixture\n`,
    truncated: { from: Buffer.byteLength(text), to: Buffer.byteLength(kept) },
  });
});

test("truncation keeps a convention subject and a replacement subject outside the counts", () => {
  const body = ["", "", ...Array<string>(30).fill("説明".repeat(30))].join(
    "\n",
  );
  const ruled = workerCommitCandidateMessage(
    "fixture",
    Buffer.from(`feat: 更新${body}`),
    subjectRules,
  );
  assert.ok(ruled?.truncated);
  assert.ok(ruled.message.startsWith("feat: 更新\n\n"));
  assert.ok(Buffer.byteLength(ruled.message) <= 4096);
  const forged = workerCommitCandidateMessage(
    "fixture",
    Buffer.from(`Agent-Bootstrap-Worker-Run: x${body}`),
  );
  assert.ok(forged?.truncated);
  assert.ok(
    forged.message.startsWith("Candidate from Worker run fixture\n\n説明"),
  );
  // The blank line after the dropped subject stays with the Worker text.
  assert.equal(forged.truncated.from, Buffer.byteLength(body.slice(1)));
  assert.ok(Buffer.byteLength(forged.message) <= 4096);
});

test("commit subject validation and Worker messages enforce the configured convention", () => {
  for (const [subject, valid, sanitized] of [
    ["feat!: breaking", true],
    ["feat(api/v2)!: ship", true],
    ["feat(a.b_c-d): ship", true],
    ["feat(api//v2): ship", false],
    ["feat(api/-v2): ship", false],
    ["feat(api/): ship", false],
    ["feat: add \u202esecret", false, "feat: add secret"],
    ["feat: add\ta tab", false],
    ["feat: add a tab\t", false, "feat: add a tab"],
    [`feat: ${"😀".repeat(14)}`, true],
    [`feat: ${"😀".repeat(15)}`, false],
  ] as const) {
    assert.equal(validCommitSubject(subject, subjectRules), valid, subject);
    assert.equal(
      workerCommitMessage("fixture", Buffer.from(subject), subjectRules),
      valid || sanitized
        ? `${sanitized ?? subject}\n\nAgent-Bootstrap-Worker-Run: fixture\n`
        : undefined,
      subject,
    );
  }
});

test("a configured Worker with no changes is denied before its missing message is considered", async (t) => {
  const f = await fixture(t, {}, undefined, undefined, undefined, subjectRules);
  f.edits.push(async () => {});
  await assert.rejects(
    f.flow.prepareCandidate(),
    /did not produce an eligible change/,
  );
  const events = await f.journal.read();
  assert.equal(events.at(-1)?.kind, "denied");
  assert.ok(!events.some(({ kind }) => kind === "candidate.message-rejected"));
});

test("v2 wraps scope note write failure as a journal write error", async (t) => {
  const f = await fixture(t, { scope: ["src/"], advisoryTaskPaths: ["src/"] });
  f.edits.push(async () => {});
  f.signal(
    Buffer.from(
      JSON.stringify({
        outcome: "needs-scope",
        paths: ["README.md"],
        reason: "Update the docs",
      }),
    ),
  );
  const cause = new Error("fixture scope note write failed");
  f.journal.saveNote = async () => {
    throw cause;
  };
  await assert.rejects(f.flow.prepareCandidate(), (error: unknown) => {
    assert.ok(error instanceof IntegrationJournalWriteError);
    assert.equal(error.cause, cause);
    return true;
  });
  const events = await f.journal.read();
  assert.equal(events.at(-1)?.kind, "denied");
  assert.ok(!events.some(({ kind }) => kind === "scope.requested"));
});

test(
  "tree scope evidence only follows a successful zero-change denial",
  { timeout: 30_000 },
  async (t) => {
    const request = Buffer.from(
      JSON.stringify({
        outcome: "needs-scope",
        paths: ["README.md"],
        reason: "Update the docs",
      }),
    );
    const f = await fixture(t, { scope: ["src/"] });
    f.edits.push(async () => {});
    f.signal(request);
    const reasonDigest = createHash("sha256")
      .update("Update the docs")
      .digest("hex");
    await assert.rejects(f.flow.prepareCandidate(), {
      code: "needs-scope",
      scopeRequest: { paths: ["README.md"], reasonDigest, reasonBytes: 15 },
    });
    const [denied, signal] = (await f.journal.read()).slice(-2);
    assert.partialDeepStrictEqual(denied, {
      kind: "denied",
      reason: "no-changes",
    });
    assert.partialDeepStrictEqual(signal, {
      kind: "scope.requested",
      status: "valid",
      paths: ["README.md"],
      reasonDigest,
      reasonBytes: 15,
      notes: reasonDigest,
    });

    const changed = await fixture(t, { scope: ["src/"] });
    changed.signal(request);
    changed.edits.push(async (dir) =>
      writeFile(join(dir, "src/a.ts"), "different\n"),
    );
    await changed.flow.prepareCandidate();
    assert.ok(
      !(await changed.journal.read()).some(
        ({ kind }) => kind === "scope.requested",
      ),
    );

    const outOfScope = await fixture(t, { scope: ["src/"] });
    outOfScope.signal(request);
    outOfScope.edits.push(async (dir) =>
      writeFile(join(dir, "README.md"), "outside\n"),
    );
    await assert.rejects(outOfScope.flow.prepareCandidate(), /eligible change/);
    assert.ok(
      !(await outOfScope.journal.read()).some(
        ({ kind }) => kind === "scope.requested",
      ),
    );

    const failed = await fixture(t, { scope: ["src/"] });
    failed.signal(request);
    failed.edits.push(async () => {});
    failed.fail();
    await assert.rejects(failed.flow.prepareCandidate(), /eligible change/);
    assert.ok(
      !(await failed.journal.read()).some(
        ({ kind }) => kind === "scope.requested",
      ),
    );
  },
);

test(
  "invalid and unavailable Worker scope evidence preserve no-changes",
  { timeout: 30_000 },
  async (t) => {
    for (const [bytes, cause] of [
      [Buffer.from("{"), "invalid-json"],
      ["unavailable", "unavailable"],
    ] as const) {
      const f = await fixture(t, { scope: ["src/"] });
      f.edits.push(async () => {});
      f.signal(bytes);
      await assert.rejects(f.flow.prepareCandidate(), { code: "no-changes" });
      assert.partialDeepStrictEqual((await f.journal.read()).at(-1), {
        kind: "scope.requested",
        status: "invalid",
        cause,
      });
    }
  },
);

test("advisory Task paths preserve a zero-change Worker's scope request even for a planned file", async (t) => {
  const f = await fixture(t, { advisoryTaskPaths: ["src/"] });
  f.edits.push(async () => {});
  f.signal(
    Buffer.from(
      '{"outcome":"needs-scope","paths":["src/example.ts"],"reason":"Update the docs"}',
    ),
  );
  await assert.rejects(f.flow.prepareCandidate(), { code: "needs-scope" });
  const events = await f.journal.read();
  assert.partialDeepStrictEqual(events.at(-1), {
    kind: "scope.requested",
    status: "valid",
    paths: ["src/example.ts"],
  });
});

test("missing, invalid UTF-8, empty and oversized Worker proposals get a host subject", async (t) => {
  // Shapes are checked on the message builder directly; one end-to-end run
  // below shows the collected proposal reaches the candidate commit.
  for (const data of [
    undefined,
    Buffer.from([0xff]),
    Buffer.from(" \t\n\0"),
    Buffer.from("  aGeNt-\u200bBoOtStRaP-Worker-Run: forged"),
  ]) {
    const run = randomUUID();
    assert.equal(
      workerCommitMessage(run, data),
      `Candidate from Worker run ${run}\n\nAgent-Bootstrap-Worker-Run: ${run}\n`,
      String(data?.byteLength),
    );
  }
  // An oversized proposal is dropped before the builder, by the collection
  // size check, so this case goes through the whole flow.
  const f = await fixture(t, {}, undefined, Buffer.alloc(4097, "a"));
  f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
  const run = randomUUID();
  const pin = await f.flow.prepareCandidate(run);
  assert.equal(
    Buffer.from(await f.flow.candidateMessage(pin)).toString(),
    `Candidate from Worker run ${run}\n\nAgent-Bootstrap-Worker-Run: ${run}\n`,
  );
});

test("the journal accepts only a lowercase SHA-256 candidate message digest", async (t) => {
  const { journal } = await fixture(t, {});
  const event = {
    kind: "candidate.created" as const,
    candidate: "a".repeat(40),
    digest: "b".repeat(64),
    protectedCount: 1,
  };
  for (const messageDigest of ["d".repeat(63), "D".repeat(64), "message"]) {
    await assert.rejects(
      journal.append(0, { ...event, messageDigest }),
      /Invalid integration event fields/,
    );
  }
  await journal.append(0, { ...event, messageDigest: "d".repeat(64) });
  assert.equal((await journal.read())[0]?.kind, "candidate.created");
});

test("the journal requires exact candidate truncation counts and a message digest", async (t) => {
  const { journal } = await fixture(t, {});
  const event = {
    kind: "candidate.created" as const,
    candidate: "a".repeat(40),
    digest: "b".repeat(64),
  };
  const messageDigest = "d".repeat(64);
  for (const messageTruncated of [
    { from: 4000, to: 3500, extra: 0 },
    { from: 4000, to: 4000 },
    { from: 4000, to: 4001 },
    { from: 4000.5, to: 3500 },
    { from: WORKER_MESSAGE_LIMIT + 1, to: 3500 },
    { from: 4000, to: -1 },
  ]) {
    await assert.rejects(
      journal.append(0, { ...event, messageDigest, messageTruncated }),
      /Invalid integration event fields/,
    );
  }
  await assert.rejects(
    journal.append(0, { ...event, messageTruncated: { from: 4000, to: 3500 } }),
    /Invalid integration event fields/,
  );
  await journal.append(0, event);
  assert.equal((await journal.read())[0]?.kind, "candidate.created");
});

test("the journal rejects inconsistent missing-environment verification events", async (t) => {
  const { journal } = await fixture(t, {});
  const event = {
    kind: "verification.finished" as const,
    run: randomUUID(),
    digest: "a".repeat(64),
  };
  for (const details of [
    { review: "revise", failure: "env-missing" },
    {
      review: "failed",
      failure: "env-missing",
      tests: { passed: 0, failed: 0 },
    },
    { review: "failed" },
  ] as const) {
    await assert.rejects(
      journal.append(0, { ...event, ...details }),
      /Invalid integration event fields/,
    );
  }
  assert.deepEqual(await journal.read(), []);
});

test("a change outside the scope is denied, and nothing is left behind", async (t) => {
  const f = await fixture(t, { scope: ["SRC/"] });
  f.edits.push(async (dir) => {
    await writeFile(join(dir, "src/a.ts"), "ok\n");
    await writeFile(join(dir, "README.md"), "nope\n");
  });
  await assert.rejects(f.flow.prepareCandidate(), /eligible change/);
  const events = await f.journal.read();
  assert.equal(events.at(-1)?.kind, "denied");
  assert.equal(await f.integration.head(), f.base);
  assert.equal(await f.leftovers(), 0);
});

test(
  "a run with no change, or a failed run, is denied and cleaned up",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {});
    f.edits.push(async () => {});
    await assert.rejects(f.flow.prepareCandidate(), /eligible change/);
    assert.equal(await f.leftovers(), 0);
    const g = await fixture(t, {});
    g.fail();
    g.edits.push(async (dir) => writeFile(join(dir, "README.md"), "x\n"));
    await assert.rejects(g.flow.prepareCandidate(), /eligible change/);
    assert.equal(await g.leftovers(), 0);
  },
);

test("sparse scope: files outside it are absent in the VM but are not deletions", async (t) => {
  const f = await fixture(t, { scope: ["src/"] });
  f.edits.push(async (dir) => {
    await writeFile(join(dir, "src/a.ts"), "a2\n");
  });
  const pin = await f.flow.prepareCandidate();
  // Cone mode keeps top-level files; other directories are absent.
  assert.deepEqual(f.seen[0]?.before, [
    "README.md",
    "link",
    "run.sh",
    "src/a.ts",
    "src/lib/x.ts",
  ]);
  assert.deepEqual(tree(f.repository, pin.candidate), [
    "README.md",
    "docs/d.md",
    "link",
    "run.sh",
    "src/a.ts",
    "src/lib/x.ts",
  ]);
  assert.equal(show(f.repository, pin.candidate, "src/a.ts"), "a2");
  assert.equal(await f.leftovers(), 0);
});

test(
  "tree approval requires acknowledgement of the pinned protected paths",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, { protectedPaths: ["DOCS/", "readme.md"] });
    f.edits.push(async (dir) => {
      await writeFile(join(dir, "docs/d.md"), "d2\n");
      await writeFile(join(dir, "README.md"), "r2\n");
      await writeFile(join(dir, "src/a.ts"), "a2\n");
      await rm(join(dir, "link"));
      await symlink("docs/d.md", join(dir, "link"));
      await symlink("../README.md", join(dir, "src/new-link"));
    });
    const pin = await f.flow.prepareCandidate();
    const paths = ["README.md", "docs/d.md", "link", "src/new-link"];
    assert.deepEqual(await f.flow.protectedPaths(pin), paths);
    await assert.rejects(
      f.flow.protectedPaths({ ...pin, digest: "a".repeat(64) }),
      /durable pin/,
    );
    await f.flow.reviewCandidate();
    const created = (await f.journal.read()).find(
      (event) => event.kind === "candidate.created",
    );
    assert.equal(created?.protectedCount, paths.length);
    const message = /Human decision does not match an eligible review/;
    await assert.rejects(f.flow.decide(pin, "approve"), message);
    await assert.rejects(
      f.flow.decide(pin, "approve", { acknowledgeProtected: paths.slice(1) }),
      message,
    );
    await assert.rejects(
      f.flow.decide(pin, "approve", {
        acknowledgeProtected: [...paths, "src/a.ts"],
      }),
      message,
    );
    assert.equal((await f.journal.read()).at(-1)?.kind, "review.submitted");
    await f.flow.decide(pin, "approve", {
      acknowledgeProtected: [...paths].reverse(),
    });
    assert.equal(await f.flow.integrate(), "completed");
  },
);

test(
  "a protected tree candidate can be rejected without acknowledgement",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, { protectedPaths: ["README.md"] });
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    const pin = await f.flow.prepare();
    await f.flow.decide(pin, "reject");
    assert.equal(await f.flow.integrate(), "denied");
    assert.equal(await f.integration.head(), f.base);
  },
);

test(
  "a pre-existing approval without acknowledgement cannot integrate protected changes",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, { protectedPaths: ["README.md"] });
    f.edits.push((dir) => writeFile(join(dir, "README.md"), "changed\n"));
    const { review: _, ...pin } = await f.flow.prepare();
    await f.journal.append((await f.journal.read()).length, {
      kind: "human.decided",
      ...pin,
      decision: "approve",
    });
    assert.equal(await f.flow.integrate(), "denied");
    assert.equal(await f.integration.head(), f.base);
  },
);

test(
  "a revision starts from the previous candidate tree and stays relative to base",
  { timeout: 30_000 },
  async (t) => {
    const f = await fixture(t, {}, [
      JSON.stringify({ review: "revise", notes: "please add b" }),
      '{"review":"pass"}',
    ]);
    f.edits.push(async (dir) => writeFile(join(dir, "README.md"), "first\n"));
    const first = await f.flow.prepareCandidate();
    assert.equal((await f.flow.reviewCandidate()).review, "revise");
    f.edits.push(async (dir) => {
      assert.equal(await readFile(join(dir, "README.md"), "utf8"), "first\n");
      await writeFile(join(dir, "b.txt"), "b\n");
    });
    const second = await f.flow.revise();
    assert.equal(second.base, first.base);
    assert.notEqual(second.candidate, first.candidate);
    assert.equal(
      git(f.repository, [
        `--git-dir=${f.repository}`,
        "rev-parse",
        `${second.candidate}^`,
      ]),
      f.base,
    );
    assert.deepEqual(
      tree(f.repository, second.candidate).includes("b.txt"),
      true,
    );
    assert.equal(show(f.repository, second.candidate, "README.md"), "first");
    const notes = f.specs[2]?.readOnlyFiles?.map((file) => file.path);
    assert.deepEqual(notes, ["review-notes.txt", "suite/t.test.ts"]);
    assert.equal((await f.flow.reviewCandidate()).review, "pass");
    await f.flow.decide(second, "approve");
    assert.equal(await f.flow.integrate(), "completed");
    assert.equal(await f.leftovers(), 0);
  },
);

test("plans need exactly one mode and a valid tree", async (t) => {
  const f = await fixture(t, {});
  const base = {
    worker: { argv: ["w"], timeoutMs: 1 },
    reviewer: { argv: ["r"], timeoutMs: 1 },
    verification: { command: { argv: ["v"], timeoutMs: 1 } },
  };
  const make = (extra: object) => () =>
    new ReviewedIntegration(
      f.integration,
      undefined as never,
      undefined as never,
      { ...base, ...extra } as never,
    );
  assert.throws(make({}), /exactly one/);
  assert.throws(make({ path: "a", tree: {} }), /exactly one/);
  assert.throws(make({ tree: { scope: [] } }), /Invalid tree plan/);
  assert.throws(make({ tree: { scope: ["../x"] } }), /Invalid tree plan/);
  assert.throws(
    make({ tree: { protectedPaths: ["/x"] } }),
    /Invalid tree plan/,
  );
  assert.throws(
    make({
      tree: { protectedPaths: Array.from({ length: 101 }, (_, i) => `p${i}`) },
    }),
    /Invalid tree plan/,
  );
  make({
    tree: { scope: ["src/", "README.md"], protectedPaths: ["run.sh"] },
  })();
});

test("review files budget the summary, exact whole patches, and other inputs", () => {
  const limits = MICROSANDBOX_LIMITS;
  const patch = (name: string, size = 1) =>
    Buffer.from(
      `diff --git a/${name} b/${name}\nnew file mode 100644\n+${"a".repeat(size)}\n`,
    );
  const pin = { base: "a".repeat(40), candidate: "b".repeat(40) };
  const a = patch("a", limits.fileBytes);
  const b = patch("b");
  const c = patch("c");
  const { files: small } = candidateReviewFiles({
    ...pin,
    diff: b,
    paths: ["b"],
    otherFiles: [],
  });
  assert.deepEqual(
    small.map(({ path }) => path),
    ["candidate.summary.json", "candidate.diff"],
  );
  assert.deepEqual(small[1]?.bytes, b);
  const summary = (files: typeof small) =>
    JSON.parse(Buffer.from(files[0]!.bytes).toString());
  assert.deepEqual(summary(small), {
    ...pin,
    fullDiff: true,
    changes: [{ path: "b", status: "added", diffDelivered: true }],
  });
  const diff = Buffer.concat([a, b, c]);
  const otherFiles = Array.from({ length: limits.files - 3 }, (_, i) => ({
    path: `context-${i}`,
    bytes: Buffer.alloc(i < 3 ? limits.fileBytes : 0),
  }));
  const { files: bounded } = candidateReviewFiles({
    ...pin,
    checkout: true,
    diff,
    paths: ["a", "b", "c"],
    otherFiles,
  });
  assert.deepEqual(
    bounded.map(({ path }) => path),
    ["candidate.summary.json", "candidate-diff/0002.diff"],
  );
  assert.deepEqual(bounded[1]?.bytes, b);
  assert.deepEqual(summary(bounded).changes, [
    { path: "a", status: "added", diffDelivered: false },
    {
      path: "b",
      status: "added",
      diffDelivered: true,
      diff: "candidate-diff/0002.diff",
    },
    { path: "c", status: "added", diffDelivered: false },
  ]);
  const allFiles = [...otherFiles, ...bounded];
  assert.ok(allFiles.length < limits.files);
  assert.ok(allFiles.every(({ bytes }) => bytes.length <= limits.fileBytes));
  assert.ok(
    allFiles.reduce((total, { bytes }) => total + bytes.length, 0) <=
      limits.workspaceBytes - 1024,
  );
  const prior = Buffer.from(
    "diff --git a/b b/b\ndeleted file mode 120000\n-link\n",
  );
  const occupied = [0, 1, 2, 3].map((i) => ({
    path: `input-${i}`,
    bytes: Buffer.alloc(i === 3 ? limits.fileBytes - 2048 : limits.fileBytes),
  }));
  const { files: byBytes } = candidateReviewFiles({
    ...pin,
    diff: Buffer.concat([a, prior, b, patch("c", 2048)]),
    paths: ["a", "b", "c"],
    otherFiles: occupied,
  });
  assert.deepEqual(
    byBytes.map(({ path }) => path),
    ["candidate.summary.json", "candidate-diff/0002.diff"],
  );
  assert.deepEqual(byBytes[1]?.bytes, Buffer.concat([prior, b]));
  assert.equal(summary(byBytes).changes[1].status, "type-changed");
  assert.ok(
    [...occupied, ...byBytes].reduce(
      (total, { bytes }) => total + bytes.length,
      0,
    ) <=
      limits.workspaceBytes - 1024,
  );
  const paths = [
    ...Array.from(
      { length: 6000 },
      (_, i) => `dir-long-${i}/path-with-long-name.txt`,
    ),
    "a",
    "b",
    "c",
  ];
  const wide = candidateReviewFiles({ ...pin, diff, paths, otherFiles: [] });
  const metadata = summary(wide.files);
  assert.ok(wide.files[0]!.bytes.length <= 64 * 1024);
  assert.equal(wide.omitted, 0);
  assert.equal(metadata.omitted, undefined);
  assert.equal(wide.completeDiff, false);
  assert.deepEqual(metadata.changes, []);
  assert.deepEqual(metadata.pathFiles, [
    "candidate-paths/0001.json",
    "candidate-paths/0002.json",
    "candidate-paths/0003.json",
  ]);
  const listed = (review: typeof wide) =>
    summary(review.files).pathFiles.flatMap((path: string) =>
      JSON.parse(
        Buffer.from(
          review.files.find((file) => file.path === path)!.bytes,
        ).toString(),
      ),
    );
  const changes = listed(wide);
  assert.equal(changes[0].diffDelivered, false);
  assert.deepEqual(
    changes.map(({ path }: { path: string }) => path),
    paths,
  );
  for (const [path, patch] of [
    ["b", b],
    ["c", c],
  ] as const) {
    const change = changes.find(
      (change: { path: string }) => change.path === path,
    );
    const ref = change?.diff;
    assert.ok(ref);
    assert.equal(change.diffDelivered, true);
    assert.deepEqual(
      wide.files.find((file) => file.path === ref)?.bytes,
      patch,
    );
  }
  assert.ok(wide.files.every(({ bytes }) => bytes.length <= limits.fileBytes));

  const noPatchSlots = Array.from({ length: limits.files - 5 }, (_, i) => ({
    path: `context-${i}`,
    bytes: Buffer.alloc(0),
  }));
  const pathsFirst = candidateReviewFiles({
    ...pin,
    diff,
    paths,
    otherFiles: noPatchSlots,
  });
  assert.equal(pathsFirst.omitted, 0);
  assert.equal(listed(pathsFirst).length, paths.length);
  assert.equal(pathsFirst.files.length, 4);

  const tight = candidateReviewFiles({
    ...pin,
    diff,
    paths,
    otherFiles: occupied,
  });
  assert.ok(tight.omitted > 0);
  assert.equal(summary(tight.files).omitted, tight.omitted);
  assert.equal(
    summary(tight.files).changes.length + tight.omitted,
    paths.length,
  );
  assert.ok(
    [...occupied, ...tight.files].reduce(
      (total, { bytes }) => total + bytes.length,
      0,
    ) <=
      limits.workspaceBytes - 1024,
  );
});

test("review files with no room deliver nothing and count every path as omitted", () => {
  const otherFiles = Array.from(
    { length: MICROSANDBOX_LIMITS.files },
    (_, i) => ({
      path: `other-${i}`,
      bytes: Buffer.from("x"),
    }),
  );
  const review = candidateReviewFiles({
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    paths: ["a.txt", "b.txt"],
    diff: Buffer.from("diff --git a/a.txt b/a.txt\n+a\n"),
    otherFiles,
  });
  assert.deepEqual(review.files, []);
  assert.equal(review.omitted, 2);
  assert.equal(review.completeDiff, false);
  const empty = candidateReviewFiles({
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    paths: [],
    diff: Buffer.alloc(0),
    otherFiles,
  });
  assert.equal(empty.omitted, 1);
});
