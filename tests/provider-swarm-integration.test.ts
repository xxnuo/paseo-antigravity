import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { provider } from "../server/provider.ts";
import { SessionRegistry } from "../server/session-registry.ts";
import { createLocalActivitySettingsStore } from "../server/settings-store.ts";
import type { LocalActivitySettingsHandle, LocalActivitySettingsState } from "../server/settings-store.ts";

function makeTempRoot(prefix: string): string {
  const base = path.resolve(".tmp");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, prefix));
}

function writeJsonl(filePath: string, rows: unknown[]): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}

function createFakeLocalActivityStore(initialEnabled = true) {
  let listener: ((state: LocalActivitySettingsState) => void) | undefined;
  let rev = 1;
  const handle = {
    read: async (): Promise<LocalActivitySettingsState> => ({
      status: "ready",
      revision: `rev-${rev}`,
      values: { enabled: initialEnabled },
    }),
    subscribe: (next: (state: LocalActivitySettingsState) => void) => {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as LocalActivitySettingsHandle;
  const store = createLocalActivitySettingsStore(handle);
  return {
    store,
    setEnabled(enabled: boolean) {
      rev += 1;
      listener?.({ status: "ready", revision: `rev-${rev}`, values: { enabled } });
    },
  };
}

function createFixtureScript(dir: string): string {
  const scriptPath = path.join(dir, "fixture.mjs");
  const logPath = path.join(dir, "wire-log.jsonl");
  writeFileSync(
    scriptPath,
    `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const logPath = ${JSON.stringify(logPath)};
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
const update = (sessionId, value) => send({ method: "session/update", params: { sessionId, update: value } });
const log = (entry) => appendFileSync(logPath, JSON.stringify(entry) + "\\n");

let activePromptId = null;
let mode = null;
let timerHandle = null;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log({ id: m.id, method: m.method, params: m.params });
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") {
    return reply({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
    });
  }
  if (m.method === "session/new") {
    reply({
      sessionId: "native-root",
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/load") {
    reply({
      modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    });
    return update("native-root", { sessionUpdate: "available_commands_update", availableCommands: [] });
  }
  if (m.method === "session/close") {
    if (timerHandle) clearTimeout(timerHandle);
    return reply({});
  }
  if (m.method === "session/cancel") {
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ id, result: { stopReason: "cancelled" } });
    }
    return;
  }
  if (m.method === "session/prompt") {
    const text = m.params.prompt.filter((p) => p.type === "text").map((p) => p.text).join("\\n");
    if (text === "HOLD_OPEN") {
      mode = "hold";
      activePromptId = m.id;
      update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting on workers" } });
      return;
    }
    if (text === "HOLD_OPEN_ERROR") {
      mode = "hold-error";
      activePromptId = m.id;
      update("native-root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Holding" } });
      return;
    }
    if (text === "DEFERRED_SCHEDULE") {
      mode = "deferred";
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "sched-1",
        name: "schedule",
        title: "Schedule",
        kind: "execute",
        rawInput: { DurationSeconds: 1, TimerCondition: "any" },
        status: "in_progress",
      });
      reply({ stopReason: "end_turn" });
      timerHandle = setTimeout(() => {
        update("native-root", {
          sessionUpdate: "tool_call_update",
          toolCallId: "sched-1",
          status: "completed",
          rawOutput: "done",
        });
      }, 250);
      return;
    }
    if (text === "EMIT_DEFINE_SUBAGENT") {
      update("native-root", {
        sessionUpdate: "tool_call",
        toolCallId: "def-1",
        name: "define_subagent",
        title: "define_subagent",
        rawInput: {
          Name: "Helper",
          Description: "Safe helper",
          SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
        },
        status: "completed",
        rawOutput: { content: "TOP_SECRET_SYSTEM_PROMPT" },
      });
      update("native-root", {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Defined" },
      });
      return reply({ stopReason: "end_turn" });
    }
    if (activePromptId !== null && mode === "hold-error") {
      send({ id: m.id, error: { code: -32000, message: "steer denied" } });
      const prev = activePromptId;
      activePromptId = null;
      mode = null;
      return setTimeout(() => send({ id: prev, result: { stopReason: "end_turn" } }), 20);
    }
    if (activePromptId !== null && mode === "hold") {
      // Exact agy acp 1.6.1 wire steer contract: FinishSteer resolves predecessor
      // with end_turn and transfers live stream ownership to the new wire prompt.
      const prev = activePromptId;
      activePromptId = m.id;
      send({ id: prev, result: { stopReason: "end_turn" } });
      setTimeout(() => {
        if (!activePromptId) return;
        update("native-root", {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Steered reply: " + text },
        });
        const owner = activePromptId;
        activePromptId = null;
        mode = null;
        send({ id: owner, result: { stopReason: "end_turn" } });
      }, 30);
      return;
    }
    update("native-root", {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Normal reply: " + text },
    });
    return reply({ stopReason: "end_turn" });
  }
});
`,
  );
  return scriptPath;
}

async function waitFor(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
  from = 0,
  timeoutMs = 5000,
): Promise<ProviderEvent> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = events.slice(from).find(predicate);
    if (found) return found;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for event. Seen: ${JSON.stringify(events.slice(from))}`);
    }
    await sleep(15);
  }
}

function readWireLog(dir: string): Array<{ id?: unknown; method?: string; params?: Record<string, unknown> }> {
  const raw = path.join(dir, "wire-log.jsonl");
  return raw
    ? requireText(raw)
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id?: unknown; method?: string; params?: Record<string, unknown> })
    : [];
}

import { readFileSync } from "node:fs";
const requireText = (filePath: string) => readFileSync(filePath, "utf8");

test("provider intercepts open-prompt steer on the wire without session/cancel and falls back for errors and non-text blocks", async (t) => {
  const root = makeTempRoot("provider-steer-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  mkdirSync(appDataDir, { recursive: true });
  const registry = new SessionRegistry();
  const { store: localActivityStore } = createFakeLocalActivityStore(true);
  t.after(() => localActivityStore.dispose());

  const conn = await provider({
    checkVersion: async () => "1.6.1",
    sessionRegistry: registry,
    localActivityStore,
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.command", "prompt.steer", "prompt.image", "session.persistence", "session.subsession"],
    launch: {
      command: process.execPath,
      args: [script, `--app-data-dir=${appDataDir}`],
      env: { PATH: process.env.PATH ?? "" },
    },
  });
  t.after(() => conn.close());

  assert.equal(conn.capabilities.includes("session.subsession"), true);
  assert.equal(registry.getDefaultAppDataDir("better-paseo-antigravity"), appDataDir);

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  assert.equal(registry.get("s")?.nativeSessionId, "native-root");
  assert.equal(registry.get("s")?.appDataDir, appDataDir);

  // 1) Happy-path wire steer on an open prompt
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const started = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started");
  assert.ok(started.type === "session.turn");

  const steerFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-1",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Redirect now" }] },
    },
  });

  const userMsg = await waitFor(
    events,
    (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId === "steer-1",
    steerFrom,
  );
  const receipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-1",
    steerFrom,
  );
  assert.ok(receipt.type === "session.prompt_result");
  assert.deepEqual(receipt.result, { type: "steer", turnId: started.turnId });
  assert.ok(userMsg.type === "timeline.item" && userMsg.item.type === "user_message");
  assert.equal(userMsg.item.text, "Redirect now");

  const completed = await waitFor(
    events,
    (e) => e.type === "session.turn" && e.state === "completed",
    steerFrom,
  );
  assert.ok(completed.type === "session.turn");
  const wireAfterHappy = readWireLog(root);
  assert.equal(wireAfterHappy.some((entry) => entry.method === "session/cancel"), false);
  assert.equal(
    wireAfterHappy.some((entry) => entry.method === "session/prompt" && entry.id === "agy-steer:1"),
    true,
  );
  assert.ok(
    events
      .slice(steerFrom)
      .some((e) => e.type === "timeline.item" && e.item.type === "assistant_message" && e.item.text.includes("Steered reply: Redirect now")),
  );

  // 2) Wire steer error emits failed prompt_result cleanly
  const errFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m2",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN_ERROR" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", errFrom);
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-err",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Will fail" }] },
    },
  });
  const errReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-err",
    errFrom,
  );
  assert.ok(errReceipt.type === "session.prompt_result" && errReceipt.result.type === "failed");
  assert.match(errReceipt.result.error.message, /code -32000/);
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", errFrom);

  // 3) Image + text steer stays on wire steer with image block intact
  const imgFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m3",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const imgTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", imgFrom);
  assert.ok(imgTurn.type === "session.turn");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-img",
      delivery: "steer",
      input: {
        type: "message",
        content: [
          { type: "text", text: "See image" },
          { type: "image", data: "AA==", mimeType: "image/png" },
        ],
      },
    },
  });
  const imgReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-img",
    imgFrom,
  );
  assert.ok(imgReceipt.type === "session.prompt_result");
  assert.deepEqual(imgReceipt.result, { type: "steer", turnId: imgTurn.turnId });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", imgFrom);
  const wireAfterImg = readWireLog(root);
  const imgWire = wireAfterImg.find(
    (entry) =>
      typeof entry.id === "string" &&
      entry.id.startsWith("agy-steer:") &&
      Array.isArray(entry.params?.prompt) &&
      entry.params.prompt.some((b: Record<string, unknown>) => b.type === "image"),
  );
  assert.ok(imgWire, "expected image block in wire steer session/prompt");
  assert.deepEqual(imgWire.params?.prompt, [
    { type: "text", text: "See image" },
    { type: "image", data: "AA==", mimeType: "image/png" },
  ]);
  assert.equal(wireAfterImg.some((entry) => entry.method === "session/cancel"), false);

  // 4) Slash command steer stays on wire steer
  const cmdFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m4",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const cmdTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", cmdFrom);
  assert.ok(cmdTurn.type === "session.turn");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "steer-cmd",
      delivery: "steer",
      input: { type: "command", name: "status", arguments: "brief" },
    },
  });
  const cmdReceipt = await waitFor(
    events,
    (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-cmd",
    cmdFrom,
  );
  assert.ok(cmdReceipt.type === "session.prompt_result");
  assert.deepEqual(cmdReceipt.result, { type: "steer", turnId: cmdTurn.turnId });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", cmdFrom);
  const wireAfterCmd = readWireLog(root);
  assert.equal(
    wireAfterCmd.some(
      (entry) =>
        typeof entry.id === "string" &&
        entry.id.startsWith("agy-steer:") &&
        JSON.stringify(entry.params?.prompt) === JSON.stringify([{ type: "text", text: "/status brief" }]),
    ),
    true,
  );

  // 5) Back-to-back rapid steers serialize onto wire steer with zero session/cancel
  const rapidFrom = events.length;
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m5",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  const rapidTurn = await waitFor(events, (e) => e.type === "session.turn" && e.state === "started", rapidFrom);
  assert.ok(rapidTurn.type === "session.turn");
  const steersBeforeRapid = readWireLog(root).filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  ).length;
  await Promise.all([
    conn.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "steer-r1",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Rapid 1" }] },
      },
    }),
    conn.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "steer-r2",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "Rapid 2" }] },
      },
    }),
  ]);
  const r1 = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-r1", rapidFrom);
  const r2 = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-r2", rapidFrom);
  assert.ok(r1.type === "session.prompt_result" && r1.result.type === "steer");
  assert.ok(r2.type === "session.prompt_result" && r2.result.type === "steer");
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed", rapidFrom);
  const wireAfterRapid = readWireLog(root);
  const steersAfterRapid = wireAfterRapid.filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  ).length;
  assert.equal(steersAfterRapid, steersBeforeRapid + 2);
  assert.equal(wireAfterRapid.some((entry) => entry.method === "session/cancel"), false);
});

test("image steer falls back to core when prompt.image capability is not negotiated", async (t) => {
  const root = makeTempRoot("provider-steer-no-img-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
    launch: { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
  });
  t.after(() => conn.close());

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-no-img",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "m-no-img",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "HOLD_OPEN" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "started");
  await assert.rejects(
    () =>
      conn.send({
        type: "session.prompt",
        sessionId: "s",
        prompt: {
          clientMessageId: "steer-no-img",
          delivery: "steer",
          input: {
            type: "message",
            content: [
              { type: "text", text: "No img cap" },
              { type: "image", data: "AA==", mimeType: "image/png" },
            ],
          },
        },
      }),
    /prompt\.image/,
  );
  assert.equal(
    readWireLog(root).some((entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:")),
    false,
  );
});

test("deferred steer (openPrompts === 0) bypasses wire steer and passes through to core", async (t) => {
  const root = makeTempRoot("provider-deferred-steer-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const conn = await provider({
    checkVersion: async () => "1.6.1",
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
    launch: { command: process.execPath, args: [script], env: { PATH: process.env.PATH ?? "" } },
  });
  t.after(() => conn.close());

  // session.subsession omitted when host did not request it
  assert.equal(conn.capabilities.includes("session.subsession"), false);

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-d",
    sessionId: "s",
    history: "skip",
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: false },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");

  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "d1",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "DEFERRED_SCHEDULE" }] },
    },
  });
  await waitFor(events, (e) => e.type === "timeline.item" && e.item.type === "tool_call" && e.item.callId === "sched-1");
  await sleep(60); // prompt 1 already responded with end_turn; openPrompts === 0

  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "d-steer",
      delivery: "steer",
      input: { type: "message", content: [{ type: "text", text: "Follow up" }] },
    },
  });
  const receipt = await waitFor(events, (e) => e.type === "session.prompt_result" && e.clientMessageId === "d-steer");
  assert.ok(receipt.type === "session.prompt_result");
  const wireSteerFrames = readWireLog(root).filter(
    (entry) => typeof entry.id === "string" && entry.id.startsWith("agy-steer:"),
  );
  assert.equal(wireSteerFrames.length, 0);
});

test("provider emits subagent and swarm worker subsessions after parent open, redacts define_subagent, and stops on toggle off and close", async (t) => {
  const root = makeTempRoot("provider-subsessions-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const rootBrainDir = path.join(appDataDir, "brain", "native-root", ".system_generated");
  const rootTranscript = path.join(rootBrainDir, "logs", "transcript.jsonl");
  const subagentId = "subagent-11111111-2222-3333-4444-555555555555";
  const subagentTranscript = path.join(appDataDir, "brain", subagentId, ".system_generated", "logs", "transcript.jsonl");
  const workerId = "worker-11111111-2222-3333-4444-555555555555";
  const workerTranscript = path.join(appDataDir, "brain", workerId, ".system_generated", "logs", "transcript.jsonl");
  const worker2Id = "worker-22222222-2222-3333-4444-555555555555";
  const swarmDir = path.join(rootBrainDir, "swarm");

  writeJsonl(rootTranscript, [
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:00Z",
      tool_calls: [
        {
          name: "define_subagent",
          args: {
            Name: "Helper",
            Description: "Safe helper",
            SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
          },
        },
        {
          name: "invoke_subagent",
          args: {
            Role: "Explorer",
            TypeName: "research",
            Prompt: "Inspect repo",
          },
        },
      ],
    },
    {
      step_index: 2,
      source: "TOOL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-21T03:00:01Z",
      content: "Defined helper subagent",
    },
    {
      step_index: 3,
      source: "TOOL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-21T03:00:01Z",
      content: `Created the following subagent:\n${JSON.stringify({ conversationId: subagentId })}`,
    },
  ]);
  writeJsonl(subagentTranscript, [
    {
      step_index: 1,
      source: "USER",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-21T03:00:01Z",
      content: "<USER_REQUEST>\nInspect repo\n</USER_REQUEST>",
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:02Z",
      content: "Explorer report",
      tool_calls: [
        {
          name: "define_subagent",
          args: {
            Name: "Nested",
            Description: "Nested safe",
            SystemPrompt: "TOP_SECRET_SYSTEM_PROMPT",
          },
        },
      ],
    },
  ]);
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "swarm.json"),
    JSON.stringify({ version: 1, swarm_id: "sw-1", backend: "antigravity" }),
  );
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: {
        builder: { conversation_id: workerId, role: "author", phase: "working", killed: false },
      },
    }),
  );
  writeFileSync(
    path.join(swarmDir, "plan.json"),
    JSON.stringify({
      goal: { title: "Ship", line: "Build it" },
      tasks: { builder: "Write code" },
      threads: [],
    }),
  );
  writeJsonl(workerTranscript, [
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:03Z",
      content: "Worker update",
    },
  ]);

  const registry = new SessionRegistry();
  const { store: localActivityStore, setEnabled } = createFakeLocalActivityStore(true);
  t.after(() => localActivityStore.dispose());

  const conn = await provider({
    checkVersion: async () => "1.6.1",
    sessionRegistry: registry,
    localActivityStore,
  }).connect({
    versions: [1],
    capabilities: ["prompt.message", "session.persistence", "session.subsession"],
    launch: {
      command: process.execPath,
      args: [script, `--app-data-dir=${appDataDir}`],
      env: { PATH: process.env.PATH ?? "" },
    },
  });
  t.after(() => conn.close());

  const events: ProviderEvent[] = [];
  conn.onEvent((event) => events.push(event));

  await conn.send({
    type: "session.open",
    requestId: "open-r",
    sessionId: "s",
    history: "replay",
    persistence: { version: 1, data: { sessionId: "native-root" } },
    config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
  });
  await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s");
  await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === subagentId);
  await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === workerId);

  const parentOpenIndex = events.findIndex((e) => e.type === "session.opened" && e.sessionId === "s");
  assert.ok(parentOpenIndex >= 0);
  const parentOpen = events[parentOpenIndex];
  assert.ok(parentOpen?.type === "session.opened");
  assert.ok(
    parentOpen.capabilities.includes("session.subsession"),
    "parent session.opened must advertise session.subsession so Paseo accepts child sessions",
  );
  const childIndices = events
    .map((e, i) => ("sessionId" in e && (e.sessionId === subagentId || e.sessionId === workerId) ? i : -1))
    .filter((i) => i >= 0);
  assert.ok(childIndices.length >= 2);
  for (const idx of childIndices) {
    assert.ok(idx > parentOpenIndex, "child events must only emit after parent session.opened");
  }

  const subOpen = events.find((e) => e.type === "session.opened" && e.sessionId === subagentId);
  assert.ok(subOpen?.type === "session.opened");
  assert.equal(subOpen.parentSessionId, "s");
  assert.equal(subOpen.restoration, "parent");

  const workerOpen = events.find((e) => e.type === "session.opened" && e.sessionId === workerId);
  assert.ok(workerOpen?.type === "session.opened");
  assert.equal(workerOpen.parentSessionId, "s");
  assert.equal(workerOpen.restoration, "parent");

  // ACP define_subagent redaction in parent timeline too
  await conn.send({
    type: "session.prompt",
    sessionId: "s",
    prompt: {
      clientMessageId: "def-msg",
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "EMIT_DEFINE_SUBAGENT" }] },
    },
  });
  await waitFor(events, (e) => e.type === "session.turn" && e.state === "completed");
  assert.equal(JSON.stringify(events).includes("TOP_SECRET_SYSTEM_PROMPT"), false);

  // Toggle local activity off -> new swarm worker added while off is NOT emitted
  setEnabled(false);
  await sleep(60);
  const countBeforeWorker2 = events.length;
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Demo Swarm",
      members: {
        builder: { conversation_id: workerId, role: "author", phase: "working", killed: false },
        qa: { conversation_id: worker2Id, role: "verifier", phase: "working", killed: false },
      },
    }),
  );
  appendFileSync(
    rootTranscript,
    JSON.stringify({
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-21T03:00:05Z",
      content: "After disable",
    }) + "\n",
  );
  await sleep(350);
  assert.equal(
    events.slice(countBeforeWorker2).some((e) => "sessionId" in e && e.sessionId === worker2Id),
    false,
  );

  // Close parent -> unregistered from registry and zero child events after session.closed
  await conn.send({ type: "session.close", requestId: "close-s", sessionId: "s" });
  await waitFor(events, (e) => e.type === "session.closed" && e.sessionId === "s");
  const parentClosedIdx = events.findIndex((e) => e.type === "session.closed" && e.sessionId === "s");
  assert.ok(parentClosedIdx >= 0);
  assert.equal(registry.get("s"), undefined);
  await sleep(100);
  const afterCloseChild = events
    .slice(parentClosedIdx + 1)
    .filter((e) => "sessionId" in e && (e.sessionId === subagentId || e.sessionId === workerId || e.sessionId === worker2Id));
  assert.deepEqual(afterCloseChild, []);
});

test("provider delays initial subagent session.opened past session.ready, cancels on early close, and flushes on first prompt", async (t) => {
  const root = makeTempRoot("provider-subagent-delay-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = createFixtureScript(root);
  const appDataDir = path.join(root, "app-data");
  const rootBrainDir = path.join(appDataDir, "brain", "native-root", ".system_generated");
  const swarmDir = path.join(rootBrainDir, "swarm");
  const workerId = "worker-delay-1111-2222-3333-444444444444";
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Delay Swarm",
      members: {
        builder: { conversation_id: workerId, role: "author", phase: "working", killed: false },
      },
    }),
  );

  // 1) Delayed emission fires after subagentReadyDelayMs, not immediately upon session.ready.
  {
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      subagentReadyDelayMs: 80,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script, `--app-data-dir=${appDataDir}`],
        env: { PATH: process.env.PATH ?? "" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: "open-delay-1",
      sessionId: "s-delay",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s-delay");
    await sleep(25);
    assert.equal(
      events.some((e) => e.type === "session.opened" && e.sessionId === workerId),
      false,
    );
    await waitFor(events, (e) => e.type === "session.opened" && e.sessionId === workerId);
    await conn.close();
  }

  // 2) Early session.close before settle delay cancels the timer so child session.opened never fires.
  {
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      subagentReadyDelayMs: 120,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script, `--app-data-dir=${appDataDir}`],
        env: { PATH: process.env.PATH ?? "" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: "open-delay-2",
      sessionId: "s-cancel",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s-cancel");
    await conn.send({ type: "session.close", requestId: "close-cancel", sessionId: "s-cancel" });
    await waitFor(events, (e) => e.type === "session.closed" && e.sessionId === "s-cancel");
    await sleep(180);
    assert.equal(
      events.some((e) => e.type === "session.opened" && e.sessionId === workerId),
      false,
    );
    await conn.close();
  }

  // 3) Sending session.prompt while readyTimer is pending flushes readiness immediately.
  {
    const conn = await provider({
      checkVersion: async () => "1.6.1",
      subagentReadyDelayMs: 2000,
    }).connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence", "session.subsession"],
      launch: {
        command: process.execPath,
        args: [script, `--app-data-dir=${appDataDir}`],
        env: { PATH: process.env.PATH ?? "" },
      },
    });
    const events: ProviderEvent[] = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: "session.open",
      requestId: "open-delay-3",
      sessionId: "s-flush",
      history: "replay",
      persistence: { version: 1, data: { sessionId: "native-root" } },
      config: { cwd: root, env: {}, settings: {}, mcpServers: {}, persist: true },
    });
    await waitFor(events, (e) => e.type === "session.ready" && e.sessionId === "s-flush");
    await conn.send({
      type: "session.prompt",
      sessionId: "s-flush",
      prompt: {
        clientMessageId: "flush-msg",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Hello" }] },
      },
    });
    await waitFor(
      events,
      (e) => e.type === "session.opened" && e.sessionId === workerId,
      0,
      1000,
    );
    await conn.close();
  }
});
