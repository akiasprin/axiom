import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, SessionStore } from "@axiom/harness";
import type {
  BridgeIpcMessage,
  SyncEnvelope,
} from "../../bridge/src/protocol.ts";
import { BridgeHost } from "../src/app/bridge_host.ts";
import {
  formatBridgeRunFailure,
  formatBridgeUnexpectedFailure,
  type BridgeExternalTransport,
} from "../src/app/bridge_host_helpers.ts";

test("formatBridgeRunFailure preserves concrete provider error details and sanitizes terminal escapes", () => {
  const failure = formatBridgeRunFailure(
    {
      stopReason: "provider_error",
      error:
        "\x1b[31mHTTP 429 from https://api.openai.com/v1/responses: rate_limit_exceeded (TPM limit reached)\x1b[0m",
    },
    "Empty response.",
  );
  assert.deepEqual(failure, {
    reason: "provider_error",
    message:
      "HTTP 429 from https://api.openai.com/v1/responses: rate_limit_exceeded (TPM limit reached)",
  });
});

test("formatBridgeRunFailure redacts credentials and API keys from failure details", () => {
  const queryKey = ["AIza", "SyExamplePlaceholder1234567890"].join("");
  const bearerToken = ["eyJhbGciOiJIUzI1NiJ9", "payload", "signature"].join(
    ".",
  );
  const apiKey = ["sk", "proj", "exampleplaceholder123456"].join("-");
  const failure = formatBridgeRunFailure(
    {
      stopReason: "provider_error",
      error: `POST https://generativelanguage.googleapis.com/v1beta/models?key=${queryKey} failed: Authorization: Bearer ${bearerToken} (${apiKey})`,
    },
    "Empty response.",
  );
  assert.deepEqual(failure, {
    reason: "provider_error",
    message:
      "POST https://generativelanguage.googleapis.com/v1beta/models?key=[redacted] failed: Authorization: Bearer [redacted] ([redacted])",
  });
});

test("formatBridgeRunFailure falls back to defaults when error text is missing and caps long errors", () => {
  assert.deepEqual(
    formatBridgeRunFailure(
      { stopReason: "provider_error", error: "   " },
      "Empty response.",
    ),
    {
      reason: "provider_error",
      message: "The model provider request failed.",
    },
  );
  assert.deepEqual(
    formatBridgeRunFailure(
      { stopReason: "empty_response" },
      "Model returned an empty response.",
    ),
    {
      reason: "empty_response",
      message: "Model returned an empty response.",
    },
  );
  assert.equal(
    formatBridgeRunFailure({ stopReason: "final_answer" }, "Empty response."),
    undefined,
  );
  assert.equal(
    formatBridgeRunFailure({ stopReason: "cancelled" }, "Empty response."),
    undefined,
  );

  const longFailure = formatBridgeRunFailure(
    { stopReason: "provider_error", error: "E".repeat(1_500) },
    "Empty response.",
  );
  assert.ok(longFailure);
  assert.equal(longFailure.message.length, 1_200);
  assert.ok(longFailure.message.endsWith("…"));
});

test("formatBridgeUnexpectedFailure extracts Error message and falls back when empty", () => {
  assert.deepEqual(
    formatBridgeUnexpectedFailure(new Error("connect ECONNREFUSED 127.0.0.1")),
    {
      reason: "error",
      message: "connect ECONNREFUSED 127.0.0.1",
    },
  );
  assert.deepEqual(formatBridgeUnexpectedFailure(new Error("")), {
    reason: "error",
    message: "The run failed unexpectedly.",
  });
});

test("BridgeHost.setRunning emits ephemeral run failures without persisting notice entries", () => {
  const sent: BridgeIpcMessage[] = [];
  const transport: BridgeExternalTransport = {
    send(msg) {
      sent.push(msg);
    },
    onRequest() {
      return () => {};
    },
    register() {},
  };

  const session = {
    header: {
      id: "20261212-failure-test",
      cwd: "/tmp/axiom-test",
      createdAt: "2026-12-12T00:00:00.000Z",
    },
    title: "Failure test",
    connectedDirs: ["/tmp/axiom-test"],
    entries: [],
    getConversationHistory: () => [],
    getTaskGraphs: () => [],
  } as unknown as SessionStore;

  const agent = {
    subscribe() {
      return () => {};
    },
  } as unknown as Agent;

  const host = BridgeHost.openOverTransport(
    {
      bridgeDir: "/tmp/axiom-test-bridge",
      session,
      agent,
      modelId: "test-model",
      tuiAttached: false,
      headless: true,
      callbacks: {
        onRemotePrompt: () => {},
        onStopRun: () => false,
      },
    },
    transport,
  );

  try {
    host.setRunning(false, {
      reason: "provider_error",
      message: "HTTP 500 Internal Server Error: upstream overloaded",
    });

    const syncEvents = sent
      .filter(
        (m): m is { type: "event"; envelope: SyncEnvelope } =>
          m.type === "event",
      )
      .map((m) => m.envelope);

    assert.equal(
      syncEvents.some((e) => e.type === "entry"),
      false,
      "run failure should not append a persisted transcript entry",
    );

    const runEvent = syncEvents.find((e) => e.type === "run");
    assert.ok(runEvent && runEvent.type === "run");
    assert.equal(runEvent.running, false);
    assert.deepEqual(runEvent.failure, {
      reason: "provider_error",
      message: "HTTP 500 Internal Server Error: upstream overloaded",
    });

    const snapshot = host.getSnapshot();
    assert.deepEqual(snapshot.failure, {
      reason: "provider_error",
      message: "HTTP 500 Internal Server Error: upstream overloaded",
    });
    assert.equal(snapshot.entries.length, 0);

    sent.length = 0;
    host.setRunning(true);
    const nextRun = sent
      .filter(
        (m): m is { type: "event"; envelope: SyncEnvelope } =>
          m.type === "event",
      )
      .map((m) => m.envelope)
      .find((e) => e.type === "run");
    assert.ok(nextRun && nextRun.type === "run");
    assert.equal(nextRun.running, true);
    assert.equal(nextRun.failure, undefined);
    assert.equal(host.getSnapshot().failure, undefined);
  } finally {
    host.close();
  }
});
