import { createServer } from "node:http";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  Agent,
  AgentEvent,
  SessionStore,
  TaskGraphSnapshot,
  TaskLiveActivity,
} from "@axiom/harness";
import { replyRootIdentity } from "@axiom/harness";
import { BridgeServer } from "../../src/server.ts";
import { BridgeHost } from "../../../tui/src/app/bridge_host.ts";

function makeFakeSession(
  id: string,
  title: string,
  workspace: string,
): SessionStore {
  return {
    header: {
      id,
      connectedDirs: [workspace],
      tempDir: workspace,
      permission: "read-write",
    },
    connectedDirs: [workspace],
    title,
    getConversationHistory: () => [],
    getReplyWorkspace: () => ({
      version: 1,
      kind: "workspace",
      roots: [{ path: workspace, identity: replyRootIdentity(workspace) }],
    }),
    retainOnClose: () => {},
  } as unknown as SessionStore;
}

async function main(): Promise<void> {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "axiom-pw-e2e-")));
  const workspace = path.join(root, "workspace");
  const bridgeDir = path.join(root, "bridge");
  mkdirSync(workspace, { recursive: true });
  writeFileSync(
    path.join(workspace, "interactive.html"),
    `<!doctype html><meta charset="utf-8"><button id="run-preview">Run</button>
      <output id="preview-result">not run</output>
      <output id="network-result">pending</output>
      <output id="storage-result">pending</output>
      <script>
        document.getElementById("run-preview").addEventListener("click", () => {
          document.getElementById("preview-result").textContent = "inline script ran";
        });
        fetch("/api/status")
          .then(() => { document.getElementById("network-result").textContent = "allowed"; })
          .catch(() => { document.getElementById("network-result").textContent = "blocked"; });
        try {
          localStorage.setItem("preview", "no");
          document.getElementById("storage-result").textContent = "allowed";
        } catch {
          document.getElementById("storage-result").textContent = "blocked";
        }
      </script>`,
  );

  const server = new BridgeServer({
    bind: "127.0.0.1",
    port: 0,
    bridgeDir,
    allowedDirs: [workspace],
  });

  let publishAlpha: ((ev: AgentEvent) => void) | null = null;
  let turnSeq = 1;
  let lastApprovalResult: boolean | null = null;

  const alphaAgent: Agent = {
    subscribe(listener: (ev: AgentEvent) => void) {
      publishAlpha = listener;
      return () => {
        if (publishAlpha === listener) publishAlpha = null;
      };
    },
  } as unknown as Agent;

  const betaAgent: Agent = {
    subscribe: () => () => {},
  } as unknown as Agent;

  const worktreeFiles = [
    {
      path: "src/app/index.ts",
      kind: "modified" as const,
      added: 1,
      removed: 1,
    },
    {
      path: "src/core/engine.rs",
      kind: "created" as const,
      added: 3,
      removed: 0,
    },
  ];
  const worktreePatches = [
    "diff --git a/src/app/index.ts b/src/app/index.ts\n" +
      "--- a/src/app/index.ts\n" +
      "+++ b/src/app/index.ts\n" +
      "@@ -1,2 +1,2 @@\n" +
      "-const oldRate = 1;\n" +
      "+const newRate = 2;\n" +
      " export default newRate;\n",
    "diff --git a/src/core/engine.rs b/src/core/engine.rs\n" +
      "--- /dev/null\n" +
      "+++ b/src/core/engine.rs\n" +
      "@@ -0,0 +1,3 @@\n" +
      "+pub fn compute(x: i32) -> i32 {\n" +
      "+    x * 2\n" +
      "+}\n",
  ];

  const emitReply = (text: string) => {
    if (!publishAlpha) return;
    const turn = turnSeq++;
    alphaHost.setRunning(true);
    publishAlpha({ type: "turn_start", turn } as AgentEvent);
    const mid = Math.max(1, Math.floor(text.length / 2));
    publishAlpha({
      type: "text_delta",
      turn,
      delta: text.slice(0, mid),
    } as AgentEvent);
    publishAlpha({
      type: "text_delta",
      turn,
      delta: text.slice(mid),
    } as AgentEvent);
    const requestId = `e2e_request_${turn}`;
    const response = { text, toolCalls: [], finishReason: "stop" };
    publishAlpha({
      type: "model_response",
      turn,
      requestId,
      response,
    } as unknown as AgentEvent);
    publishAlpha({
      type: "turn_end",
      turn,
      requestId,
      response,
      summary: { usage: { completionTokens: 24, latencyMs: 100 } },
    } as unknown as AgentEvent);
    publishAlpha({
      type: "run_end",
      summary: {
        turns: 1,
        stopReason: "completed",
        toolCalls: 0,
        inputTokens: 12,
        outputTokens: 24,
      },
    } as unknown as AgentEvent);
    alphaHost.setRunning(false);
  };

  const alphaHost = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession("sess_alpha", "Alpha Engineering", workspace),
    agent: alphaAgent,
    modelId: "claude-opus-4-6",
    tuiAttached: true,
    headless: false,
    callbacks: {
      onRemotePrompt: (content) => {
        const promptText =
          typeof content === "string" ? content : JSON.stringify(content);
        setTimeout(() => {
          emitReply(
            `Reply for **${promptText}** with formula $E = mc^2$.\n\n\`\`\`ts\nexport const answer = 42;\n\`\`\``,
          );
        }, 40);
      },
      onStopRun: () => {
        alphaHost.setRunning(false);
        return true;
      },
      getDocket: () => ({
        title: "Worktree Flow",
        stage: "Work",
        status: "Active",
        detail: "refs/heads/feat/react-ui",
      }),
      getWorktreeChanges: async () => ({
        id: "abc123",
        files: worktreeFiles,
        patch: async (index: number) => ({
          patch: worktreePatches[index] ?? "",
          truncated: false,
        }),
      }),
    },
  });

  const betaHost = await BridgeHost.open({
    bridgeDir,
    session: makeFakeSession("sess_beta", "Beta Ops", workspace),
    agent: betaAgent,
    modelId: "gpt-5.4",
    tuiAttached: false,
    headless: false,
    callbacks: {
      onRemotePrompt() {},
      onStopRun: () => true,
    },
  });

  const submitted = Date.now() - 180_000;
  const taskDefaults = {
    inputs: [],
    deliverable: "",
    acceptance: [],
    verification: [],
    writeScope: [],
  };
  const graph: TaskGraphSnapshot = {
    id: "graph_e2e_1",
    callId: "call_graph_e2e_1",
    definitionRevision: 1,
    promptNumber: 1,
    status: "running",
    createdAt: new Date(submitted).toISOString(),
    revision: 1,
    tasks: [
      {
        ...taskDefaults,
        id: "n1",
        goal: "Design schema",
        dependsOn: [],
        status: "completed",
        startedAt: new Date(submitted).toISOString(),
        finishedAt: new Date(submitted + 125_000).toISOString(),
        result: "Schema finalized",
      },
      {
        ...taskDefaults,
        id: "n2",
        goal: "Implement worker",
        dependsOn: ["n1"],
        status: "running",
        startedAt: new Date(submitted + 125_000).toISOString(),
        writeScope: ["src/worker.ts"],
      },
      {
        ...taskDefaults,
        id: "n3",
        goal: "Deploy release",
        dependsOn: ["n2"],
        status: "blocked",
      },
      {
        ...taskDefaults,
        id: "n4",
        goal: "Audit metrics",
        dependsOn: [],
        status: "failed",
        error: "Threshold exceeded",
      },
    ],
  };
  const activity: TaskLiveActivity[] = [
    { at: Date.now(), kind: "read", text: "Read worker.ts" },
  ];
  const publishTasks = () =>
    alphaHost.setGraphs([graph], {
      slots: 2,
      task: (_, id) =>
        id === "n2"
          ? {
              activity,
              toolCalls: activity.length,
              model: "worker-model",
              turns: 2,
              outputTokens: 750,
            }
          : undefined,
    });
  publishTasks();

  const { url: bridgeUrl } = await server.start();
  server.hub.scanSessions();

  const control = createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    if (req.method === "POST" && reqUrl === "/emit-task-activity") {
      activity.push({
        at: Date.now(),
        kind: "exec",
        text: "Check worker formatting",
      });
      publishTasks();
      res.writeHead(204).end();
      return;
    }
    if (req.method === "POST" && reqUrl === "/emit-approval") {
      lastApprovalResult = null;
      void alphaHost
        .arbitrateApproval(
          {
            kind: "host_command",
            callId: "call_e2e_approval",
            command: "python3 -c 'import sys;x=1+2;print(x)'",
            cwd: workspace,
            justification: "Verify live approval and WASM formatter",
            timeoutMs: 30_000,
          },
          undefined,
        )
        .then((approved) => {
          lastApprovalResult = approved;
        });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "GET" && reqUrl === "/approval-status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ approved: lastApprovalResult }));
      return;
    }

    // Stands in for a plain-HTTP service on the LAN; previews must not reach it.
    if (req.method === "GET" && reqUrl === "/lan.js") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" });
      res.end(
        `document.getElementById("lan-result").textContent = "lan script ran";`,
      );
      return;
    }

    if (req.method === "POST" && reqUrl === "/emit-html-link") {
      emitReply("[Open interactive preview](interactive.html)");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && reqUrl === "/emit-external-html-link") {
      emitReply("[Open external script preview](external.html)");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (req.method === "POST" && reqUrl === "/emit-live-messages") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = body
          ? (JSON.parse(body) as { count?: number; start?: number })
          : {};
        const count = parsed.count ?? 6;
        const start = parsed.start ?? 1;
        for (let i = start; i < start + count; i++) {
          emitReply(
            `Live streamed paragraph #${i}: ${"Long transcript body for scroll verification. ".repeat(6)}`,
          );
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, count, start }));
      });
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    control.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = control.address();
  const controlPort = typeof addr === "object" && addr ? addr.port : 0;
  const controlUrl = `http://127.0.0.1:${controlPort}`;
  writeFileSync(
    path.join(workspace, "external.js"),
    `document.getElementById("local-script-result").textContent = "local external script ran";`,
  );
  mkdirSync(path.join(workspace, "lib"), { recursive: true });
  writeFileSync(
    path.join(workspace, "module.js"),
    `import { mark } from "./lib/dep.js";\nmark();\n`,
  );
  writeFileSync(
    path.join(workspace, "lib", "dep.js"),
    `export function mark() {\n  document.getElementById("module-result").textContent = "module graph ran";\n}\n`,
  );
  writeFileSync(
    path.join(workspace, "external.html"),
    `<!doctype html><meta charset="utf-8">
      <output id="local-script-result">not run</output>
      <output id="module-result">not run</output>
      <output id="cdn-result">not run</output>
      <output id="lan-result">not run</output>
      <output id="network-result">pending</output>
      <output id="storage-result">pending</output>
      <script src="./external.js"></script>
      <script type="module" src="./module.js"></script>
      <script src="https://cdn.axiom.test/cdn.js"></script>
      <script src="${controlUrl}/lan.js"></script>
      <script>
        fetch("/api/status")
          .then(() => { document.getElementById("network-result").textContent = "allowed"; })
          .catch(() => { document.getElementById("network-result").textContent = "blocked"; });
        try {
          localStorage.setItem("preview", "no");
          document.getElementById("storage-result").textContent = "allowed";
        } catch {
          document.getElementById("storage-result").textContent = "blocked";
        }
      </script>`,
  );

  const shutdown = async () => {
    control.close();
    alphaHost.close();
    betaHost.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  process.stdout.write(
    `${JSON.stringify({ bridgeUrl, controlUrl, pairingCode: "123456" })}\n`,
  );
}

void main();
