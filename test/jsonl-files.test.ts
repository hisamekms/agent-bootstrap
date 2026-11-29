import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as asyncFs from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  JsonlFileError,
  JsonlWriter,
  TelemetryJsonlDirectory,
  type JsonlWriterOptions,
  scan,
} from "../src/jsonl-files.ts";

const day = "2026-11-23";
const now = () => new Date(`${day}T00:00:00Z`);
const first = `${day}-0001.jsonl`;
const second = `${day}-0002.jsonl`;
const partial = `${first}.partial`;
function expectCode(action: () => unknown, code: string): void {
  assert.throws(
    action,
    (error) => error instanceof JsonlFileError && error.code === code,
  );
}

test("rotates at midnight UTC and publishes after fsync", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  let date = new Date("2026-11-23T08:59:59.999+09:00");
  const events: string[] = [];
  const writer = new JsonlWriter(dir, {
    now: () => date,
    fs: {
      ...fs,
      fsyncSync(fd) {
        fs.fsyncSync(fd);
        events.push("fsync");
      },
      renameSync(from, to) {
        fs.renameSync(from, to);
        events.push("rename");
      },
    },
  });
  writer.write({ sequence: 1 });
  assert.deepEqual(scan(dir), {
    partialFiles: ["2026-11-22-0001.jsonl.partial"],
    truncatedFiles: [],
  });
  date = new Date("2026-11-23T09:00:00.000+09:00");
  writer.write({ sequence: 2 });
  assert.equal(
    fs.readFileSync(join(dir, "2026-11-22-0001.jsonl"), "utf8"),
    '{"sequence":1}\n',
  );
  assert.equal(fs.existsSync(join(dir, partial)), true);
  writer.close();
  writer.close();
  assert.deepEqual(events, ["fsync", "rename", "fsync", "rename"]);
  assert.equal(fs.readFileSync(join(dir, first), "utf8"), '{"sequence":2}\n');
  assert.equal(fs.existsSync(join(dir, "writer.lock")), false);
  expectCode(() => writer.write({}), "closed");
});

test("counts UTF-8 bytes and resumes after existing final and partial files", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  const line = '{"text":"é"}\n';
  const writer = new JsonlWriter(dir, {
    now,
    maxBytes: 2 * Buffer.byteLength(line),
  });
  writer.write({ text: "é" });
  writer.write({ text: "é" });
  assert.equal(fs.existsSync(join(dir, first)), false);
  writer.write({ text: "é" });
  assert.equal(fs.readFileSync(join(dir, first), "utf8"), line.repeat(2));
  writer.close();
  assert.equal(fs.readFileSync(join(dir, second), "utf8"), line);

  const leftover = `${day}-0003.jsonl.partial`;
  fs.writeFileSync(join(dir, leftover), '{"interrupted":');
  const next = new JsonlWriter(dir, { now });
  next.write({ resumed: true });
  next.close();
  assert.equal(
    fs.readFileSync(join(dir, `${day}-0004.jsonl`), "utf8"),
    '{"resumed":true}\n',
  );
  assert.equal(fs.readFileSync(join(dir, leftover), "utf8"), '{"interrupted":');
});

test("rejects invalid and oversized records before opening a data file", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  const writer = new JsonlWriter(dir, { now, maxBytes: 32 });
  const cyclic: { self?: object } = {};
  cyclic.self = cyclic;
  for (const record of [
    [],
    new Date(),
    { toJSON: () => null },
    cyclic,
    { text: "first\nsecond" },
    { "first\rsecond": true },
  ]) {
    expectCode(() => writer.write(record), "invalid-record");
  }
  expectCode(() => writer.write({ text: "a".repeat(32) }), "record-too-large");
  assert.deepEqual(scan(dir), { partialFiles: [], truncatedFiles: [] });
  writer.write({ text: String.raw`first\nsecond` });
  writer.close();
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir, first), "utf8")), {
    text: String.raw`first\nsecond`,
  });
});

test("takes an exclusive PID lock and releases it on close", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  const writer = new JsonlWriter(dir, { now });
  const path = join(dir, "writer.lock");
  const lock = fs.readFileSync(path, "utf8");
  assert.ok(lock.endsWith("\n"));
  assert.partialDeepStrictEqual(JSON.parse(lock), {
    format: "agent-bootstrap.jsonl-writer-lock",
    version: 1,
    pid: process.pid,
    host: hostname(),
  });
  expectCode(() => new JsonlWriter(dir, { now }), "writer-locked");
  assert.equal(fs.readFileSync(path, "utf8"), lock);
  writer.close();
  new JsonlWriter(dir, { now }).close();
  assert.deepEqual(fs.readdirSync(dir), []);
});

const testHost = "lock-test-host";
const testPid = process.pid === 12345 ? 12346 : 12345;
const testProbe = {
  hostname: () => testHost,
  pidNamespace: () => undefined,
  processStart: () => "current",
  pidAlive: () => true,
};

function expectReclaim(events: unknown[], lockPath: string, pid: number) {
  assert.equal(events.length, 1);
  const reason = (events[0] as { reason: string }).reason;
  assert.ok(reason === "pid-exited" || reason === "pid-reused");
  assert.deepEqual(events, [{ lockPath, pid, reason }]);
}

function ownerRecord(fields: Record<string, unknown> = {}) {
  return `${JSON.stringify({
    format: "agent-bootstrap.jsonl-writer-lock",
    version: 1,
    pid: testPid,
    host: testHost,
    start: "current",
    ...fields,
  })}\n`;
}

for (const mode of ["sync", "async"] as const) {
  async function open(dir: string, options: Omit<JsonlWriterOptions, "fs">) {
    if (mode === "sync") {
      const writer = new JsonlWriter(dir, { now, ...options });
      return {
        write: (record: object) => writer.write(record),
        close: () => writer.close(),
      };
    }
    const writer = new TelemetryJsonlDirectory(dir, 4096, { now, ...options });
    try {
      await writer.write("logs", {});
    } catch (error) {
      await writer.close("logs");
      throw error;
    }
    return {
      write: (record: object) => writer.write("logs", record),
      close: () => writer.close("logs"),
    };
  }

  test(`${mode} writer reclaims a crashed writer's lock and leaves its partial intact`, async () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const dir = join(temp.path, "exports");
    const dataDir = mode === "sync" ? dir : join(dir, "logs");
    const lockPath = join(dir, "writer.lock");
    const modulePath = fileURLToPath(
      new URL("../src/jsonl-files.ts", import.meta.url),
    );
    const script = `
      import { JsonlWriter, TelemetryJsonlDirectory } from ${JSON.stringify(modulePath)};
      const dir = ${JSON.stringify(dir)};
      const options = { now: () => new Date(${JSON.stringify(now().toISOString())}) };
      ${
        mode === "sync"
          ? "new JsonlWriter(dir, options).write({ kept: true });"
          : 'await new TelemetryJsonlDirectory(dir, 4096, options).write("logs", { kept: true });'
      }
      console.log(process.pid);
    `;
    const pid = Number(
      execFileSync(process.execPath, ["--eval", script], { encoding: "utf8" }),
    );
    assert.equal(JSON.parse(fs.readFileSync(lockPath, "utf8")).pid, pid);
    const interrupted = fs.readFileSync(join(dataDir, partial));
    const events: unknown[] = [];
    const writer = await open(dir, {
      onLockReclaimed: (info) => events.push(info),
    });
    try {
      expectReclaim(events, lockPath, pid);
      assert.equal(
        JSON.parse(fs.readFileSync(lockPath, "utf8")).pid,
        process.pid,
      );
      assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
      await writer.write({ resumed: true });
    } finally {
      await writer.close();
    }
    assert.ok(
      fs
        .readFileSync(join(dataDir, second), "utf8")
        .endsWith('{"resumed":true}\n'),
    );
    assert.deepEqual(fs.readFileSync(join(dataDir, partial)), interrupted);
    assert.deepEqual(scan(dataDir), {
      partialFiles: [partial],
      truncatedFiles: [],
    });
  });

  test(`${mode} writer requires a same-host matching-format identity to reclaim`, async () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const lockPath = join(temp.path, "writer.lock");
    const cases = [
      { value: ownerRecord(), code: "writer-locked", reason: "owner-running" },
      {
        value: ownerRecord({ start: undefined }),
        code: "writer-locked",
        reason: "start-unknown",
      },
      {
        value: ownerRecord(),
        code: "writer-locked",
        reason: "start-unknown",
        probe: { processStart: () => undefined },
      },
      {
        value: ownerRecord(),
        code: "stale-lock",
        reason: "pid-unknown",
        probe: { pidAlive: () => undefined },
      },
      {
        value: ownerRecord({ host: "elsewhere" }),
        code: "stale-lock",
        reason: "other-host",
        probe: { pidAlive: () => false },
      },
      {
        value: ownerRecord({ pidns: "pid:[1]" }),
        code: "stale-lock",
        reason: "other-host",
        probe: { pidNamespace: () => "pid:[2]", pidAlive: () => false },
      },
      {
        value: ownerRecord({ pidns: "pid:[1]" }),
        code: "stale-lock",
        reason: "other-host",
      },
      {
        value: ownerRecord(),
        code: "stale-lock",
        reason: "other-host",
        probe: { pidNamespace: () => "pid:[1]", pidAlive: () => false },
      },
      {
        value: `${testPid}\n`,
        code: "stale-lock",
        reason: "legacy-format",
        probe: { pidAlive: () => false },
      },
      { value: `${testPid}\n`, code: "writer-locked", reason: "owner-running" },
    ];
    for (const { value, code, reason, probe } of cases) {
      fs.writeFileSync(lockPath, value);
      await assert.rejects(
        open(temp.path, { lockProbe: { ...testProbe, ...probe } }),
        {
          code,
          reason,
          lockPath,
          pid: testPid,
        },
      );
      assert.equal(fs.readFileSync(lockPath, "utf8"), value);
      assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
    }

    fs.writeFileSync(lockPath, ownerRecord({ start: "previous" }));
    const events: unknown[] = [];
    const writer = await open(temp.path, {
      lockProbe: testProbe,
      onLockReclaimed(info) {
        events.push(info);
        throw new Error("diagnostic sink failed");
      },
    });
    try {
      assert.deepEqual(events, [
        { lockPath, pid: testPid, reason: "pid-reused" },
      ]);
      assert.equal(
        fs.readFileSync(lockPath, "utf8"),
        ownerRecord({ pid: process.pid }),
      );
    } finally {
      await writer.close();
    }
  });

  test(`${mode} writer leaves a replacement lock in place on close`, async () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const lockPath = join(temp.path, "writer.lock");
    const replacement = join(temp.path, "replacement");
    const writer = await open(temp.path, { lockProbe: testProbe });
    try {
      await writer.write({ finished: true });
      fs.writeFileSync(replacement, ownerRecord());
      fs.renameSync(replacement, lockPath);
    } finally {
      await writer.close();
    }
    assert.equal(fs.readFileSync(lockPath, "utf8"), ownerRecord());
    const dataDir = mode === "sync" ? temp.path : join(temp.path, "logs");
    assert.ok(
      fs
        .readFileSync(join(dataDir, first), "utf8")
        .endsWith('{"finished":true}\n'),
    );
  });

  test(`${mode} writer leaves a replacement inode alone and retries a vanished lock`, async () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const lockPath = join(temp.path, "writer.lock");
    const replacement = ownerRecord({ pid: process.pid });
    const events: unknown[] = [];
    const options = {
      onLockReclaimed: (info: unknown) => events.push(info),
      lockProbe: {
        ...testProbe,
        pidAlive() {
          fs.unlinkSync(lockPath);
          fs.writeFileSync(lockPath, replacement, { flag: "wx" });
          return false;
        },
      },
    };
    fs.writeFileSync(lockPath, ownerRecord());
    await assert.rejects(open(temp.path, options), {
      code: "writer-locked",
      reason: "lock-changed",
      lockPath,
    });
    assert.equal(fs.readFileSync(lockPath, "utf8"), replacement);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);

    const writer = await open(temp.path, {
      ...options,
      lockProbe: {
        ...testProbe,
        pidAlive() {
          fs.unlinkSync(lockPath);
          return false;
        },
      },
    });
    try {
      assert.equal(
        JSON.parse(fs.readFileSync(lockPath, "utf8")).pid,
        process.pid,
      );
      assert.deepEqual(events, []);
      assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
    } finally {
      await writer.close();
    }
  });

  test(`${mode} writer preserves malformed locks and abandoned reclaim guards`, async () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const lockPath = join(temp.path, "writer.lock");
    const guardPath = `${lockPath}.reclaim`;
    const lockProbe = { ...testProbe, pidAlive: () => false };
    const invalid = { code: "invalid-lock", reason: "malformed", lockPath };
    for (const value of [
      "garbage\n",
      ownerRecord({ format: "different" }),
      ownerRecord({ version: 2 }),
      ownerRecord({ pid: 0 }),
      ownerRecord({ pid: 0x8000_0000 }),
      ownerRecord({ start: null }),
      ownerRecord({ pidns: 1 }),
      ownerRecord({ start: "x".repeat(1024) }),
    ]) {
      fs.writeFileSync(lockPath, value);
      await assert.rejects(open(temp.path, { lockProbe }), invalid);
      assert.equal(fs.readFileSync(lockPath, "utf8"), value);
      assert.equal(fs.existsSync(guardPath), false);
    }
    for (const value of ["", ownerRecord().trimEnd()]) {
      fs.writeFileSync(lockPath, value);
      await assert.rejects(open(temp.path, { lockProbe }), {
        code: "writer-locked",
        reason: "incomplete",
        lockPath,
      });
      assert.equal(fs.readFileSync(lockPath, "utf8"), value);
      assert.equal(fs.existsSync(guardPath), false);
    }
    fs.unlinkSync(lockPath);
    fs.mkdirSync(lockPath);
    await assert.rejects(open(temp.path, { lockProbe }), invalid);
    assert.ok(fs.lstatSync(lockPath).isDirectory());
    fs.rmdirSync(lockPath);
    fs.symlinkSync(guardPath, lockPath);
    await assert.rejects(open(temp.path, { lockProbe }), invalid);
    assert.equal(fs.readlinkSync(lockPath), guardPath);
    fs.unlinkSync(lockPath);

    const record = ownerRecord();
    fs.writeFileSync(lockPath, record);
    fs.writeFileSync(guardPath, record);
    await assert.rejects(open(temp.path, { lockProbe }), {
      code: "writer-locked",
      reason: "reclaim-in-progress",
      lockPath,
      guardPath,
    });
    assert.equal(fs.readFileSync(lockPath, "utf8"), record);
    assert.equal(fs.readFileSync(guardPath, "utf8"), record);
  });
}

test(
  "real lock probes agree across process timezones",
  {
    skip: !["darwin", "linux"].includes(process.platform),
  },
  () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const lockPath = join(temp.path, "writer.lock");
    const writer = new JsonlWriter(temp.path);
    try {
      const lock = fs.readFileSync(lockPath);
      const start = JSON.parse(lock.toString()).start;
      assert.match(
        start,
        process.platform === "darwin" ? /^ps:.+/u : /^linux:\d+$/u,
      );
      if (process.platform === "darwin") {
        // The token must not depend on the host time zone.
        const lstart = (TZ: string) =>
          execFileSync(
            "/usr/bin/env",
            [
              "-i",
              `TZ=${TZ}`,
              "LC_ALL=C",
              "/bin/ps",
              "-o",
              "lstart=",
              "-p",
              String(process.pid),
            ],
            { encoding: "utf8" },
          ).trim();
        assert.equal(start, `ps:${lstart("UTC0")}`);
        assert.notEqual(start, `ps:${lstart("Asia/Kolkata")}`);
      }
      const modulePath = fileURLToPath(
        new URL("../src/jsonl-files.ts", import.meta.url),
      );
      const script = `
      import assert from "node:assert/strict";
      import { JsonlWriter } from ${JSON.stringify(modulePath)};
      assert.throws(() => new JsonlWriter(${JSON.stringify(temp.path)}), {
        code: "writer-locked",
        reason: "owner-running",
      });
    `;
      for (const TZ of ["Asia/Kolkata", "UTC"]) {
        execFileSync(process.execPath, ["--eval", script], {
          env: { ...process.env, TZ },
        });
        assert.deepEqual(fs.readFileSync(lockPath), lock);
      }
    } finally {
      writer.close();
    }
  },
);

test("telemetry caches only unchanged live lock failures until the monotonic retry deadline", async () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const lockPath = join(temp.path, "writer.lock");
  const guardPath = `${lockPath}.reclaim`;
  const replacement = join(temp.path, "replacement");
  fs.writeFileSync(lockPath, ownerRecord());
  let nowMs = 0;
  let probes = 0;
  let lockOpens = 0;
  let start: string | undefined = "current";
  const writer = new TelemetryJsonlDirectory(temp.path, 4096, {
    now,
    monotonicNow: () => nowMs,
    lockProbe: {
      ...testProbe,
      processStart: () => start,
      pidAlive() {
        probes++;
        return true;
      },
    },
    fs: {
      ...asyncFs,
      async open(path, flags, mode) {
        assert.notEqual(path, guardPath);
        if (path === lockPath) lockOpens++;
        return asyncFs.open(path, flags, mode);
      },
    },
  });
  const write = () => writer.write("logs", {});
  const blocked = (reason: string) =>
    assert.rejects(write(), {
      code: "writer-locked",
      reason,
      lockPath,
    });
  try {
    await blocked("owner-running");
    nowMs = 4999;
    await blocked("owner-running");
    assert.equal(probes, 1);
    assert.equal(lockOpens, 2);
    nowMs = 5000;
    start = undefined;
    await blocked("start-unknown");
    await blocked("start-unknown");
    assert.equal(probes, 2);
    assert.equal(lockOpens, 4);

    const differentMtime = new Date("2026-01-01T00:00:00Z");
    fs.utimesSync(lockPath, differentMtime, differentMtime);
    await blocked("start-unknown");
    assert.equal(probes, 3);

    fs.writeFileSync(replacement, ownerRecord());
    fs.utimesSync(replacement, differentMtime, differentMtime);
    fs.renameSync(replacement, lockPath);
    await blocked("start-unknown");
    assert.equal(probes, 4);

    fs.truncateSync(lockPath, 0);
    fs.utimesSync(lockPath, differentMtime, differentMtime);
    await blocked("incomplete");
    const afterIncomplete = lockOpens;
    await blocked("incomplete");
    assert.equal(lockOpens, afterIncomplete + 2);

    fs.writeFileSync(lockPath, ownerRecord());
    await blocked("start-unknown");
    fs.unlinkSync(lockPath);
    await write();
  } finally {
    await writer.close("logs");
  }
});

test("telemetry can retry releasing its own lock after an unlink failure", async () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const lockPath = join(temp.path, "writer.lock");
  let denyUnlink = true;
  const writer = new TelemetryJsonlDirectory(temp.path, 4096, {
    now,
    fs: {
      ...asyncFs,
      async unlink(path) {
        if (path === lockPath && denyUnlink)
          throw Object.assign(new Error("lock cleanup denied"), {
            code: "EACCES",
          });
        await asyncFs.unlink(path);
      },
    },
  });
  try {
    await writer.write("logs", { finished: true });
    await assert.rejects(writer.close("logs"), { code: "write-failed" });
    assert.ok(fs.existsSync(lockPath));
    assert.equal(
      fs.readFileSync(join(temp.path, "logs", first), "utf8"),
      '{"finished":true}\n',
    );
  } finally {
    denyUnlink = false;
    await writer.close("logs");
  }
  assert.equal(fs.existsSync(lockPath), false);
});

test("only one telemetry writer wins a concurrent reclaim", async () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const lockPath = join(temp.path, "writer.lock");
  fs.writeFileSync(lockPath, ownerRecord());
  const events: unknown[] = [];
  const count = 6;
  const allContending = Promise.withResolvers<void>();
  let pending = count;
  const writers = Array.from({ length: count }, () => {
    let firstLockOpen = true;
    return new TelemetryJsonlDirectory(temp.path, 4096, {
      now,
      lockProbe: { ...testProbe, pidAlive: (pid) => pid !== testPid },
      onLockReclaimed: (info) => events.push(info),
      fs: {
        ...asyncFs,
        async open(path, flags, mode) {
          if (path !== lockPath || !firstLockOpen)
            return asyncFs.open(path, flags, mode);
          firstLockOpen = false;
          try {
            return await asyncFs.open(path, flags, mode);
          } finally {
            // Every contender must see the dead lock before any can reclaim.
            if (--pending === 0) allContending.resolve();
            await allContending.promise;
          }
        },
      },
    });
  });
  try {
    const results = await Promise.allSettled(
      writers.map((writer) => writer.write("logs", {})),
    );
    const winners = results.filter((result) => result.status === "fulfilled");
    assert.equal(winners.length, 1);
    for (const result of results) {
      if (result.status === "rejected")
        assert.equal(result.reason.code, "writer-locked");
    }
    assert.equal(
      JSON.parse(fs.readFileSync(lockPath, "utf8")).pid,
      process.pid,
    );
    assert.deepEqual(events, [
      { lockPath, pid: testPid, reason: "pid-exited" },
    ]);
  } finally {
    await Promise.all(writers.map((writer) => writer.close("logs")));
  }
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
});

for (const cleanup of ["missing", "denied"] as const) {
  test(`telemetry handles a ${cleanup} reclaim guard during cleanup`, async () => {
    using temp = fs.mkdtempDisposableSync(
      join(fs.realpathSync(tmpdir()), "jsonl-files-"),
    );
    const lockPath = join(temp.path, "writer.lock");
    const guardPath = `${lockPath}.reclaim`;
    const original = ownerRecord();
    const modified = ownerRecord({ start: "edited" });
    fs.writeFileSync(lockPath, original);
    const inode = fs.statSync(lockPath, { bigint: true }).ino;
    const writer = new TelemetryJsonlDirectory(temp.path, 4096, {
      now,
      lockProbe: { ...testProbe, pidAlive: () => false },
      fs: {
        ...asyncFs,
        async open(path, flags, mode) {
          const handle = await asyncFs.open(path, flags, mode);
          if (path === guardPath && cleanup === "denied")
            fs.writeFileSync(lockPath, modified);
          return handle;
        },
        async unlink(path) {
          if (path === guardPath) {
            if (cleanup === "denied")
              throw Object.assign(new Error("guard cleanup denied"), {
                code: "EACCES",
              });
            await asyncFs.unlink(path);
          }
          await asyncFs.unlink(path);
        },
      },
    });
    try {
      if (cleanup === "missing") {
        await writer.write("logs", {});
        assert.equal(fs.existsSync(guardPath), false);
        assert.equal(
          JSON.parse(fs.readFileSync(lockPath, "utf8")).pid,
          process.pid,
        );
      } else {
        await assert.rejects(writer.write("logs", {}), {
          code: "writer-locked",
          reason: "lock-changed",
          lockPath,
          guardPath,
        });
        assert.equal(fs.statSync(lockPath, { bigint: true }).ino, inode);
        assert.equal(fs.readFileSync(lockPath, "utf8"), modified);
        assert.ok(fs.existsSync(guardPath));
      }
    } finally {
      await writer.close("logs");
    }
  });
}

test("the reclaim guard blocks a second reclaimer before unlink", async () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const lockPath = join(temp.path, "writer.lock");
  const guardPath = `${lockPath}.reclaim`;
  fs.writeFileSync(lockPath, ownerRecord());
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const options = { now, lockProbe: { ...testProbe, pidAlive: () => false } };
  let hold = true;
  const writer = new TelemetryJsonlDirectory(temp.path, 4096, {
    ...options,
    fs: {
      ...asyncFs,
      async unlink(path) {
        if (path === lockPath && hold) {
          paused.resolve();
          await resume.promise;
        }
        await asyncFs.unlink(path);
      },
    },
  });
  const other = new TelemetryJsonlDirectory(temp.path, 4096, options);
  const writing = writer.write("logs", {});
  try {
    await Promise.race([paused.promise, writing]);
    const guard = fs.readFileSync(guardPath, "utf8");
    await assert.rejects(other.write("logs", {}), {
      code: "writer-locked",
      reason: "reclaim-in-progress",
      lockPath,
      guardPath,
    });
    assert.equal(fs.readFileSync(lockPath, "utf8"), ownerRecord());
    assert.equal(fs.readFileSync(guardPath, "utf8"), guard);
  } finally {
    hold = false;
    resume.resolve();
    await writing;
    try {
      assert.equal(fs.existsSync(guardPath), false);
    } finally {
      await writer.close("logs");
      await other.close("logs");
    }
  }
});

test("a normal writer can win the exclusive create after a dead lock is removed", async () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const lockPath = join(temp.path, "writer.lock");
  const options = {
    now,
    lockProbe: { ...testProbe, pidAlive: (pid: number) => pid !== testPid },
  };
  const winner = new TelemetryJsonlDirectory(temp.path, 4096, options);
  fs.writeFileSync(lockPath, ownerRecord());
  const events: unknown[] = [];
  const reclaimer = new TelemetryJsonlDirectory(temp.path, 4096, {
    ...options,
    onLockReclaimed: (info) => events.push(info),
    fs: {
      ...asyncFs,
      async unlink(path) {
        await asyncFs.unlink(path);
        if (path === lockPath) await winner.write("logs", { won: true });
      },
    },
  });
  try {
    await assert.rejects(reclaimer.write("logs", {}), {
      code: "writer-locked",
      reason: "owner-running",
      lockPath,
    });
    assert.deepEqual(events, []);
    assert.equal(fs.existsSync(`${lockPath}.reclaim`), false);
    assert.equal(
      fs.readFileSync(lockPath, "utf8"),
      ownerRecord({ pid: process.pid }),
    );
  } finally {
    await reclaimer.close("logs");
    await winner.close("logs");
  }
  assert.equal(
    fs.readFileSync(join(temp.path, "logs", first), "utf8"),
    '{"won":true}\n',
  );
});

test("reports ENOSPC and retries in a fresh file", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  let fail = false;
  const writer = new JsonlWriter(dir, {
    now,
    fs: {
      ...fs,
      writeSync(fd, data) {
        if (fail)
          throw Object.assign(new Error("test disk full"), { code: "ENOSPC" });
        return fs.writeSync(fd, data);
      },
    },
  });
  writer.write({ kept: true });
  fail = true;
  expectCode(() => writer.write({ unavailable: true }), "disk-full");
  expectCode(() => new JsonlWriter(dir, { now }), "writer-locked");
  fail = false;
  writer.write({ recovered: true });
  writer.close();
  assert.deepEqual(scan(dir), { partialFiles: [partial], truncatedFiles: [] });
  assert.equal(fs.readFileSync(join(dir, partial), "utf8"), '{"kept":true}\n');
  assert.equal(
    fs.readFileSync(join(dir, second), "utf8"),
    '{"recovered":true}\n',
  );
});

test("reports a short write and detects last lines missing their terminator", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  let short = false;
  const writer = new JsonlWriter(dir, {
    now,
    fs: {
      ...fs,
      writeSync(fd, data) {
        return fs.writeSync(
          fd,
          short ? data.subarray(0, data.length - 1) : data,
        );
      },
    },
  });
  writer.write({ kept: true });
  short = true;
  expectCode(() => writer.write({ interrupted: true }), "write-failed");
  writer.close();
  fs.writeFileSync(join(dir, second), '{"legacy":');
  fs.writeFileSync(join(dir, "unrelated.partial"), "{");
  assert.deepEqual(scan(dir), {
    partialFiles: [partial],
    truncatedFiles: [partial, second],
  });
  assert.equal(
    fs.readFileSync(join(dir, partial), "utf8"),
    '{"kept":true}\n{"interrupted":true}',
  );
});

test("preserves a partial file when finalization fails", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  const writer = new JsonlWriter(dir, {
    now,
    fs: {
      ...fs,
      fsyncSync() {
        throw Object.assign(new Error("test disk full"), { code: "ENOSPC" });
      },
    },
  });
  writer.write({ kept: true });
  expectCode(() => writer.close(), "disk-full");
  assert.deepEqual(scan(dir), { partialFiles: [partial], truncatedFiles: [] });
  assert.equal(fs.existsSync(join(dir, first)), false);
  new JsonlWriter(dir, { now }).close();
});

test("uses private modes for created directories, data files and locks", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const root = temp.path;
  const parent = join(root, "observability");
  const dir = join(parent, "exports");
  const writer = new JsonlWriter(dir, { now });
  writer.write({ sequence: 1 });
  for (const path of [parent, dir])
    assert.equal(fs.statSync(path).mode & 0o777, 0o700);
  for (const name of [partial, "writer.lock"])
    assert.equal(fs.statSync(join(dir, name)).mode & 0o777, 0o600);
  writer.close();
  assert.equal(fs.statSync(join(dir, first)).mode & 0o777, 0o600);
});

test("refuses symlink and group- or world-writable output directories", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const root = temp.path;
  const dir = join(temp.path, "exports");
  const target = join(root, "target");
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, dir);
  expectCode(() => new JsonlWriter(dir + "/", { now }), "unsafe-directory");
  expectCode(() => scan(dir), "unsafe-directory");
  assert.deepEqual(fs.readdirSync(target), []);
  for (const mode of [0o720, 0o702]) {
    fs.chmodSync(target, mode);
    expectCode(() => new JsonlWriter(target, { now }), "unsafe-directory");
    expectCode(() => scan(target), "unsafe-directory");
  }
});

test("refuses unsafe ancestors before creating an output directory", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const root = temp.path;
  const parent = join(root, "parent");
  const link = join(root, "link");
  fs.mkdirSync(parent, { mode: 0o700 });
  fs.symlinkSync(parent, link);
  expectCode(
    () => new JsonlWriter(join(link, "exports"), { now }),
    "unsafe-directory",
  );
  assert.deepEqual(fs.readdirSync(parent), []);

  fs.chmodSync(parent, 0o720);
  expectCode(
    () => new JsonlWriter(join(parent, "exports"), { now }),
    "unsafe-directory",
  );
  assert.deepEqual(fs.readdirSync(parent), []);
});

test("accepts a trusted sticky ancestor and creates a private child", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const root = temp.path;
  const dir = join(temp.path, "exports");
  fs.chmodSync(root, 0o1777);
  const writer = new JsonlWriter(dir, { now });
  writer.write({ sequence: 1 });
  assert.deepEqual(scan(dir), { partialFiles: [partial], truncatedFiles: [] });
  writer.close();
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("leaves an unexpected final destination and the active partial intact", () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  const writer = new JsonlWriter(dir, { now });
  writer.write({ kept: true });
  fs.writeFileSync(join(dir, first), '{"existing":true}\n');
  expectCode(() => writer.close(), "write-failed");
  assert.equal(
    fs.readFileSync(join(dir, first), "utf8"),
    '{"existing":true}\n',
  );
  assert.equal(fs.readFileSync(join(dir, partial), "utf8"), '{"kept":true}\n');
});

test("one telemetry directory lock protects the budget across all signal writers", async () => {
  using temp = fs.mkdtempDisposableSync(
    join(fs.realpathSync(tmpdir()), "jsonl-files-"),
  );
  const dir = join(temp.path, "exports");
  const record = { value: "é" };
  const lineBytes = Buffer.byteLength(`${JSON.stringify(record)}\n`);
  const writer = new TelemetryJsonlDirectory(dir, 2 * lineBytes, { now });
  const other = new TelemetryJsonlDirectory(dir, 2 * lineBytes, { now });
  try {
    await writer.write("traces", record);
    await writer.write("metrics", record);
    await writer.close("traces");
    await assert.rejects(other.write("logs", record), {
      code: "writer-locked",
    });
    await writer.close("metrics");

    await assert.rejects(other.write("logs", record), {
      code: "directory-budget",
    });
    assert.deepEqual(fs.readdirSync(join(dir, "logs")), []);
    assert.equal(fs.statSync(join(dir, "traces", first)).size, lineBytes);
    assert.equal(fs.statSync(join(dir, "metrics", first)).size, lineBytes);
  } finally {
    await writer.close("traces");
    await writer.close("metrics");
    await other.close("logs");
  }
  assert.equal(fs.existsSync(join(dir, "writer.lock")), false);
});
