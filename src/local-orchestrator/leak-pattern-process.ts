const CHILD_SOURCE = `
function scan({ text, patterns, spans, maxMasks }) {
  if (!spans) {
    for (const pattern of patterns) {
      const regex = new RegExp(pattern, "i");
      for (const item of text) {
        const match = regex.exec(item);
        if (!match) return null;
        if (match[match.length - 1] === undefined) return true;
      }
    }
    return false;
  }

  const matches = text.map(() => []);
  for (const pattern of patterns) {
    const regex = new RegExp(pattern, "gi");
    for (let i = 0; i < text.length; i++) {
      const spans = matches[i];
      if (!spans) continue;
      let complete = false;
      for (const match of text[i].matchAll(regex)) {
        if (match[match.length - 1] !== undefined) {
          complete = true;
          break;
        }
        if (!match[0].length || spans.length === maxMasks) {
          matches[i] = null;
          break;
        }
        spans.push([match.index, match.index + match[0].length]);
      }
      // JSC can stop iteration silently when its backtracking budget runs out.
      if (!complete && matches[i] !== null) return null;
    }
  }
  return matches;
}

// Refuse to evaluate if the runtime populated any environment variables.
if (Object.keys(process.env).length) process.exit(1);

const decoder = new TextDecoder();
const parts = [];
for await (const bytes of Bun.stdin.stream()) {
  const chunk = decoder.decode(bytes, { stream: true });
  let start = 0;
  for (let end = chunk.indexOf("\\n"); end !== -1; end = chunk.indexOf("\\n", start)) {
    parts.push(chunk.slice(start, end));
    const line = parts.join("");
    parts.length = 0;
    start = end + 1;
    let id = null;
    let result = null;
    try {
      const request = JSON.parse(line);
      id = request.id;
      result = scan(request);
    } catch {}
    const response = JSON.stringify({ id, result }) + "\\n";
    await new Promise((resolve, reject) => {
      process.stdout.write(response, (error) => error ? reject(error) : resolve());
    });
  }
  if (start < chunk.length) parts.push(chunk.slice(start));
}
`;

type Span = [start: number, end: number];
type Result = boolean | (Span[] | null)[] | null;

declare const Bun: {
  spawn(
    argv: string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      stdin: "pipe";
      stdout: "pipe";
      stderr: "ignore";
    },
  ): {
    pid: number;
    stdin: {
      write(data: string): number;
      flush(): number | Promise<number>;
    };
    stdout: ReadableStream<Uint8Array>;
    exited: Promise<number>;
    ref(): void;
    unref(): void;
    kill(signal: "SIGKILL"): void;
  };
};

type Request = {
  id: number;
  text: readonly string[];
  patterns: readonly string[];
  spans: boolean;
  maxMasks: number;
};

type Evaluator = {
  child: ReturnType<typeof Bun.spawn>;
  pending?: { request: Request; finish(result: Result): void };
  idleTimer?: ReturnType<typeof setTimeout>;
};

const scanTimeoutMs = 400;
const idleTimeoutMs = 30_000;
const live = new Set<Evaluator>();
let idle: Evaluator | undefined;
let nextId = 0;

function stop(evaluator: Evaluator) {
  if (!live.delete(evaluator)) return;
  if (idle === evaluator) idle = undefined;
  clearTimeout(evaluator.idleTimer);
  evaluator.child.kill("SIGKILL");
  evaluator.pending?.finish(null);
}

process.on("exit", () => {
  for (const evaluator of live) stop(evaluator);
});

export function leakPatternProcessesForTest(): number[] {
  return [...live].map(({ child }) => child.pid);
}

function park(evaluator: Evaluator) {
  if (idle) {
    stop(evaluator);
    return;
  }
  idle = evaluator;
  // No stdout read is pending while idle: Bun's pipe reads hold the event loop.
  evaluator.child.unref();
  evaluator.idleTimer = setTimeout(
    () => stop(evaluator),
    idleTimeoutMs,
  ).unref();
}

function isResult(result: unknown, request: Request): result is Result {
  if (result === null) return true;
  if (!request.spans) return typeof result === "boolean";
  return (
    Array.isArray(result) &&
    result.length === request.text.length &&
    result.every(
      (spans, index) =>
        spans === null ||
        (Array.isArray(spans) &&
          spans.length <= request.maxMasks &&
          spans.every(
            (span) =>
              Array.isArray(span) &&
              span.length === 2 &&
              Number.isInteger(span[0]) &&
              Number.isInteger(span[1]) &&
              0 <= span[0] &&
              span[0] < span[1] &&
              span[1] <= request.text[index]!.length,
          )),
    )
  );
}

async function readResponse(evaluator: Evaluator, request: Request) {
  const reader = evaluator.child.stdout.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  try {
    while (live.has(evaluator)) {
      const { done, value } = await reader.read();
      const pending = evaluator.pending;
      if (done || !pending) break;
      const chunk = decoder.decode(value, { stream: true });
      const newline = chunk.indexOf("\n");
      if (newline === -1) {
        parts.push(chunk);
        continue;
      }
      // A child can only have one request in flight.
      if (newline !== chunk.length - 1) break;
      parts.push(chunk.slice(0, newline));
      const { id, result } = JSON.parse(parts.join(""));
      if (id !== request.id || !isResult(result, request)) break;
      pending.finish(result);
      return;
    }
  } catch {
    // Stream and protocol failures leave the scan incomplete.
  } finally {
    reader.releaseLock();
    if (evaluator.pending) stop(evaluator);
    else if (live.has(evaluator)) park(evaluator);
  }
}

function acquire(): Evaluator {
  if (idle) {
    const evaluator = idle;
    idle = undefined;
    clearTimeout(evaluator.idleTimer);
    delete evaluator.idleTimer;
    evaluator.child.ref();
    return evaluator;
  }
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "--no-install", "-e", CHILD_SOURCE],
    { cwd: "/", env: {}, stdin: "pipe", stdout: "pipe", stderr: "ignore" },
  );
  const evaluator = { child };
  live.add(evaluator);
  const onExit = () => stop(evaluator);
  void child.exited.then(onExit, onExit);
  return evaluator;
}

export async function evaluateLeakPatterns(
  text: readonly string[],
  patterns: readonly string[],
  spans: boolean,
  maxMasks: number,
  signal?: AbortSignal,
): Promise<Result> {
  if (signal?.aborted) return null;
  let evaluator: Evaluator;
  try {
    evaluator = acquire();
  } catch {
    return null;
  }
  return new Promise((resolve) => {
    const request = { id: ++nextId, text, patterns, spans, maxMasks };
    const abort = () => stop(evaluator);
    const timer = setTimeout(abort, scanTimeoutMs);
    evaluator.pending = {
      request,
      finish(result) {
        delete evaluator.pending;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        resolve(result);
      },
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    try {
      evaluator.child.stdin.write(JSON.stringify(request) + "\n");
      void Promise.resolve(evaluator.child.stdin.flush()).catch(() => {
        if (evaluator.pending?.request === request) abort();
      });
      void readResponse(evaluator, request).catch(abort);
    } catch {
      abort();
    }
  });
}
