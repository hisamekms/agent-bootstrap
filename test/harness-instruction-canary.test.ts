import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  CLAUDE_CODE,
  CLAUDE_CODE_INSTRUCTION_ENV,
} from "../src/claude-code.ts";
import {
  CODEX,
  codexHostService,
  codexRoleCommand,
} from "../src/codex-exec.ts";
import { CLAUDE_MANAGED_INSTRUCTION_SETTINGS } from "../src/local-orchestrator/claude-policy.ts";

declare const Bun: {
  which(command: string): string | null;
  serve(options: {
    hostname: string;
    port: number;
    fetch(request: Request): Promise<Response>;
  }): {
    readonly url: URL;
    readonly port: number;
    stop(closeActiveConnections: boolean): void;
  };
};

const path = "/usr/bin:/bin:/usr/sbin:/sbin";
const claude = process.env.AGENT_BOOTSTRAP_CANARY_CLAUDE;
const codex = process.env.AGENT_BOOTSTRAP_CANARY_CODEX;

function run(
  file: string,
  args: string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeout: number;
  },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout, stderr });
    });
    child.stdin?.end();
  });
}

function stage(root: string, files: Record<string, string>) {
  for (const [name, contents] of Object.entries(files)) {
    const dest = join(root, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, contents + "\n", { flag: "wx" });
  }
}

function gitInit(workspace: string, home: string) {
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["init", "-q", "--template="], {
    cwd: workspace,
    env: { PATH: path, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
  });
}

function eventStream(
  events: Array<{ type: string } & Record<string, unknown>>,
) {
  return new Response(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function anthropicReply(body: string, readPath: string): Response {
  const { model, messages } = JSON.parse(body) as {
    model: string;
    messages: unknown;
  };
  const hasToolResult = JSON.stringify(messages).includes('"tool_result"');
  return eventStream([
    {
      type: "message_start",
      message: {
        id: hasToolResult ? "msg_second" : "msg_first",
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: hasToolResult
        ? { type: "text", text: "" }
        : { type: "tool_use", id: "toolu_1", name: "Read", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: hasToolResult
        ? { type: "text_delta", text: "done" }
        : {
            type: "input_json_delta",
            partial_json: JSON.stringify({ file_path: readPath }),
          },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: hasToolResult ? "end_turn" : "tool_use" },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]);
}

function responsesReply(): Response {
  return eventStream([
    { type: "response.created", response: { id: "resp_1" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: "msg_1",
        content: [{ type: "output_text", text: "done", annotations: [] }],
      },
      output_index: 0,
    },
    {
      type: "response.completed",
      response: {
        id: "resp_1",
        usage: {
          input_tokens: 1,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 1,
          output_tokens_details: { reasoning_tokens: 0 },
          total_tokens: 2,
        },
      },
    },
  ]);
}

function modelFixture(route: string, reply: (body: string) => Response) {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      requests.push(body);
      if (!new URL(request.url).pathname.endsWith(route))
        return new Response("{}", { status: 404 });
      return reply(body);
    },
  });
  return {
    server,
    drain: () => requests.splice(0).join("\n"),
  };
}

test(
  "Claude Code instruction canaries",
  { skip: !claude, timeout: 120_000 },
  async () => {
    using directory = mkdtempDisposableSync(
      join(tmpdir(), "ab-claude-canaries-"),
    );
    const root = realpathSync(directory.path);
    const binary = realpathSync(claude!);
    const version = await run(binary, ["--version"], {
      cwd: root,
      env: {
        PATH: path,
        HOME: root,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
      timeout: 5000,
    });
    assert.equal(
      version.stdout.trim().split(/\s+/)[0],
      CLAUDE_CODE.version,
      `Claude canary requires Claude Code ${CLAUDE_CODE.version}, got ${version.stdout.trim()}`,
    );
    const nonce = randomUUID();
    const marker = (source: string) => `CANARY-${source}-${nonce}`;
    const taskMarker = `POSITIVE-TASK-${nonce}`;
    const readMarker = `POSITIVE-READ-${nonce}`;
    // Installing managed policy on macOS requires root. Use flag settings
    // to exercise the same fragment from an unprivileged local fixture.
    const settings = join(root, "instruction-settings.json");
    writeFileSync(
      settings,
      JSON.stringify(CLAUDE_MANAGED_INSTRUCTION_SETTINGS),
    );

    for (const variant of ["claude", "agents"] as const) {
      const base = join(root, variant);
      const workspace = join(base, "workspace");
      const home = join(base, "home");
      const config = join(base, "config");
      mkdirSync(base);
      gitInit(workspace, home);
      const readPath = join(workspace, "sub/x.txt");
      const files = {
        "AGENTS.md": marker("workspace-agents"),
        "AGENTS.override.md": marker("workspace-override"),
        "sub/AGENTS.md": marker("nested-agents"),
        ".claude/rules/r.md": marker("workspace-rule"),
        ...(variant === "claude"
          ? {
              "CLAUDE.md": marker("workspace-claude"),
              "CLAUDE.local.md": marker("workspace-local"),
              ".claude/CLAUDE.md": marker("dot-claude"),
              "sub/CLAUDE.md": marker("nested-claude"),
            }
          : {}),
      };
      stage(workspace, { ...files, "sub/x.txt": readMarker });
      const slug = workspace.replace(/[^A-Za-z0-9]/g, "-");
      const userFiles = {
        "CLAUDE.md": marker("user-claude"),
        "rules/u.md": marker("user-rule"),
        [`projects/${slug}/memory/MEMORY.md`]: "- " + marker("memory"),
      };
      stage(config, userFiles);
      const { server, drain } = modelFixture("/v1/messages", (body) =>
        anthropicReply(body, readPath),
      );
      try {
        // Run the product combination, then each layer alone with every
        // setting source enabled, so a single broken layer fails the test.
        // The control drops every layer and must show the canaries.
        for (const layers of [
          { env: true, settings: true, sources: "" },
          { env: true, settings: false, sources: "user,project,local" },
          { env: false, settings: true, sources: "user,project,local" },
          { env: false, settings: false, sources: "user,project,local" },
        ]) {
          const isolated = layers.env || layers.settings;
          await run(
            "/usr/bin/env",
            [
              "-i",
              `PATH=${path}`,
              `HOME=${home}`,
              `CLAUDE_CONFIG_DIR=${config}`,
              "ANTHROPIC_API_KEY=sk-ant-fixture",
              `ANTHROPIC_BASE_URL=${server.url.origin}`,
              "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1",
              "DISABLE_AUTOUPDATER=1",
              "DISABLE_TELEMETRY=1",
              "DISABLE_ERROR_REPORTING=1",
              "ENABLE_TOOL_SEARCH=false",
              ...(layers.env ? CLAUDE_CODE_INSTRUCTION_ENV : []),
              binary,
              "-p",
              "--strict-mcp-config",
              "--setting-sources",
              layers.sources,
              "--disable-slash-commands",
              "--no-session-persistence",
              "--output-format",
              "json",
              "--model",
              "claude-sonnet-4-5",
              "--max-turns",
              "3",
              "--permission-mode",
              "default",
              "--allowedTools",
              "Read",
              ...(layers.settings ? ["--settings", settings] : []),
              "--",
              `${taskMarker} read the file at ${readPath}`,
            ],
            { cwd: workspace, timeout: 10_000 },
          );
          const bodies = drain();
          assert.ok(bodies.includes(taskMarker), "task prompt reached model");
          assert.ok(bodies.includes(readMarker), "Read result reached model");
          if (isolated) {
            // The managed fragment alone covers the AGENTS.md plugin and auto
            // memory. CLAUDE.md files are left to the env switches.
            const blocked = layers.env
              ? [...Object.values(files), ...Object.values(userFiles)]
              : [
                  marker("workspace-agents"),
                  marker("workspace-override"),
                  marker("nested-agents"),
                  marker("memory"),
                ];
            for (const canary of blocked)
              assert.ok(
                !bodies.includes(canary.replace(/^- /, "")),
                `${JSON.stringify(layers)} loaded ${canary}`,
              );
          } else {
            const expected = [
              marker(
                variant === "claude" ? "workspace-claude" : "workspace-agents",
              ),
              ...(variant === "agents" ? [marker("nested-agents")] : []),
              ...(variant === "claude"
                ? [
                    marker("workspace-local"),
                    marker("dot-claude"),
                    marker("nested-claude"),
                  ]
                : []),
              marker("workspace-rule"),
              marker("user-claude"),
              marker("user-rule"),
              marker("memory"),
            ];
            for (const canary of expected)
              assert.ok(
                bodies.includes(canary),
                `negative control missing ${canary}`,
              );
          }
        }
      } finally {
        server.stop(true);
      }
    }
  },
);

test(
  "Codex instruction canaries",
  { skip: !codex, timeout: 120_000 },
  async (t) => {
    using directory = mkdtempDisposableSync(
      join(tmpdir(), "ab-codex-canaries-"),
    );
    const root = realpathSync(directory.path);
    const binary = realpathSync(codex!);
    const home = join(root, "home");
    const codexHome = join(root, "codex-home");
    const workspace = join(root, "workspace");
    gitInit(workspace, home);
    const node = Bun.which("node");
    const env = {
      PATH: node ? path + ":" + dirname(node) : path,
      HOME: home,
      CODEX_HOME: codexHome,
      TMPDIR: root,
      FIXTURE_BINARY: binary,
      FIXTURE_ROOT: root,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const { stdout: version } = await run(binary, ["--version"], {
      cwd: root,
      env,
      timeout: 5000,
    });
    t.diagnostic(version.trim());
    const nonce = randomUUID();
    const canaries: string[] = [];
    const marker = (source: string) => {
      const value = `CANARY-${source}-${nonce}`;
      canaries.push(value);
      return value;
    };
    const skill = (name: string) =>
      `---\nname: ${name}\ndescription: ${marker(name)}\n---\n${marker(name + "-body")}`;
    stage(workspace, {
      "AGENTS.md": marker("workspace-agents"),
      "AGENTS.override.md": marker("workspace-override"),
      "sub/AGENTS.md": marker("nested-agents"),
      ".agents/skills/workspace/SKILL.md": skill("workspace-skill"),
      ".codex/config.toml": `developer_instructions = "${marker("workspace-config")}"`,
    });
    const codexHomeAgents = marker("codex-home-agents");
    const codexHomeConfig = `CANARY-codex-home-config-${nonce}`;
    stage(codexHome, {
      "AGENTS.md": codexHomeAgents,
      "config.toml": `developer_instructions = "${marker("codex-home-config")}"`,
      "skills/codex/SKILL.md": skill("codex-home-skill"),
    });
    stage(home, { ".agents/skills/home/SKILL.md": skill("home-skill") });

    const taskPrompt = `POSITIVE-TASK-${nonce}`;
    const { server, drain } = modelFixture("/responses", responsesReply);
    try {
      const endpoint = { kind: "host-service", port: server.port } as const;
      const hostname = codexHostService(endpoint)?.hostname;
      assert.ok(hostname);
      for (const role of ["Planner", "Worker"] as const) {
        const command = codexRoleCommand(
          { role, prompt: taskPrompt, timeoutMs: 12_000 },
          { model: "gpt-6.2-sol", endpoint },
        );
        const prelude = command.argv[2]!;
        const script = prelude
          .slice(prelude.indexOf("codex_home=$(mktemp -d)"))
          .replaceAll("$(mktemp -d)", '$(mktemp -d "$TMPDIR/codex.XXXXXX")')
          .replaceAll(hostname, "127.0.0.1")
          .replaceAll(CODEX.guestPath, '"$FIXTURE_BINARY"')
          .replaceAll("/tmp/plan.txt", '"$FIXTURE_ROOT/plan.txt"')
          .replaceAll(/(?:cd |-C )\/(?:review|workspace)\b/g, (match) =>
            match.replace(/\/\w+$/, '"$FIXTURE_ROOT/workspace"'),
          );
        await run("/bin/sh", ["-ec", script, ...command.argv.slice(3)], {
          cwd: workspace,
          env,
          timeout: 12_000,
        });
        const bodies = drain();
        assert.ok(
          bodies.includes(taskPrompt),
          `${role} task prompt reached model`,
        );
        for (const canary of canaries)
          assert.ok(!bodies.includes(canary), `${role} loaded ${canary}`);

        if (role === "Planner") {
          // Replay the same Planner invocation with the pre-change CLI flags
          // and inherited HOME/CODEX_HOME against the same staged files.
          const control = script
            .slice(script.indexOf("cd "))
            .replace(" --ignore-user-config --ignore-rules", "")
            .replaceAll(
              / -c '(project_doc_max_bytes|skills\.[\w.]+|features\.[\w.]+)=[^']+'/g,
              "",
            );
          await run("/bin/sh", ["-ec", control, ...command.argv.slice(3)], {
            cwd: workspace,
            env,
            timeout: 12_000,
          });
          const controlBodies = drain();
          assert.ok(
            controlBodies.includes(taskPrompt),
            "negative control task reached model",
          );
          // AGENTS.override.md shadows the workspace AGENTS.md, and the
          // untrusted project's .codex/config.toml is skipped, so those two
          // markers are absent from the control too.
          for (const canary of [
            codexHomeAgents,
            codexHomeConfig,
            `CANARY-workspace-override-${nonce}`,
            `CANARY-workspace-skill-${nonce}`,
            `CANARY-home-skill-${nonce}`,
            `CANARY-codex-home-skill-${nonce}`,
          ])
            assert.ok(
              controlBodies.includes(canary),
              `negative control missed ${canary}`,
            );
        }
      }
    } finally {
      server.stop(true);
    }
  },
);
