#!/usr/bin/env node

// Behavior tests for pi-link's remote-compaction guard and settled lifecycle.
//
// The real extension is loaded and driven through its real event handlers and its
// real hub routing. Only the four modules Pi supplies are stubbed, in-process:
// `ws` never opens a socket (no port is bound and the live mesh is untouched),
// `@earendil-works/pi-coding-agent` exports a mutable VERSION so the compatibility
// floor can be probed, and pi-tui/typebox are the two values the module needs at
// load time.
//
// Usage: node test/lifecycle-compact-test.mjs
// Requires Node 22.18+ or 24+ (module.registerHooks and TypeScript type stripping).

import { registerHooks } from "node:module";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

delete process.env.PI_LINK_NAME;

const INDEX_URL = pathToFileURL(
  join(dirname(fileURLToPath(import.meta.url)), "..", "index.ts"),
).href;

// ── Stubs for the modules Pi provides ───────────────────────────────────────

const HTTP_STUB = `
  import { EventEmitter } from "node:events";
  export const httpServers = [];
  class FakeHttpServer extends EventEmitter {
    constructor(handler) {
      super();
      this.handler = handler;
      this.listening = false;
      this.closed = false;
      httpServers.push(this);
    }
    listen(...args) { this.listenArgs = args; this.listening = true; return this; }
    close() {
      if (this.closed) return this;
      this.closed = true;
      this.listening = false;
      this.emit("close");
      return this;
    }
  }
  export function createServer(handler) { return new FakeHttpServer(handler); }
`;

const STUBS = {
  "@earendil-works/pi-coding-agent": `
    export let VERSION = "0.85.0";
    export function __setVersion(v) { VERSION = v; }
    export const keyHint = (id, description) => description;
    // app.tools.expand is bound here; the unbound fallback is exercised in the renderer suite.
    export const keyText = () => "ctrl+e";
  `,
  "@earendil-works/pi-tui": `export class Text { constructor(text) { this.text = text; } }
    export class Box { addChild() {} }`,
  typebox: `export const Type = {
    Object: () => ({}), String: () => ({}), Optional: (s) => s,
  };`,
  ws: `
    import { EventEmitter } from "node:events";
    export const servers = [];
    // Dialling always fails, so the extension falls through to becoming the hub —
    // the same path it takes on a free port, without opening one.
    export class WebSocket extends EventEmitter {
      static OPEN = 1;
      constructor() {
        super();
        this.readyState = 1;
        setTimeout(() => this.emit("error", new Error("ECONNREFUSED")), 0);
      }
      send() {}
      close() { this.readyState = 3; this.emit("close"); }
    }
    export class WebSocketServer extends EventEmitter {
      constructor() { super(); servers.push(this); setTimeout(() => this.emit("listening"), 0); }
      close() {}
    }
  `,
  // The hub owns an HTTP server so it can answer `GET /status`. Stubbed under both
  // specifier spellings so no suite can ever bind a real port.
  "node:http": HTTP_STUB,
  http: HTTP_STUB,
};

registerHooks({
  resolve(specifier, context, next) {
    if (specifier in STUBS) return { url: `pi-link-stub:${specifier}`, shortCircuit: true };
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.startsWith("pi-link-stub:")) {
      return { format: "module", source: STUBS[url.slice("pi-link-stub:".length)], shortCircuit: true };
    }
    return next(url, context);
  },
});

const piStub = await import("@earendil-works/pi-coding-agent");
const wsStub = await import("ws");
const httpStub = await import("node:http");
const createExtension = (await import(INDEX_URL)).default;

// ── Harness ─────────────────────────────────────────────────────────────────

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function waitFor(predicate, what) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Records what the extension registers, and lets a test fire Pi events at it. */
function fakePi() {
  const handlers = new Map();
  const api = {
    registrations: 0,
    sentMessages: [],
    registerFlag() { api.registrations++; },
    getFlag(name) { return name === "link"; },
    on(event, handler) {
      api.registrations++;
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool() { api.registrations++; },
    registerCommand() { api.registrations++; },
    registerMessageRenderer() { api.registrations++; },
    appendEntry() {},
    getSessionName() { return undefined; },
    setSessionName() {},
    sendMessage(message, options) { api.sentMessages.push({ message, options }); },
    async emit(event, payload, ctx) {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
  };
  return api;
}

/** A hub-side client socket: the shape `hubHandleClient` actually uses. */
function fakeClient() {
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.sent = [];
  socket.send = (data) => socket.sent.push(JSON.parse(data));
  socket.close = () => { socket.readyState = 3; socket.emit("close"); };
  socket.receive = (frame) => socket.emit("message", Buffer.from(JSON.stringify(frame)));
  return socket;
}

/** A minimal ExtensionContext: only the members the extension actually reads. */
function fakeCtx(overrides = {}) {
  const notes = [];
  return {
    notes,
    cwd: "C:/test/cwd",
    ui: {
      theme: { fg: (_role, text) => text, bold: (text) => text },
      notify(message) { notes.push(message); },
      setStatus() {},
      addAutocompleteProvider() {},
    },
    sessionManager: { getEntries: () => [] },
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 100, contextWindow: 1000, percent: 10 }),
    compact() { throw new Error("compact() called unexpectedly"); },
    ...overrides,
  };
}

// Every instance booted below, so all of them can be shut down at the end.
const booted = [];

/**
 * Boot one extension instance as a hub with one registered fake client, and
 * return the handles a test needs: the client's received frames, a way to push
 * frames from that client, and the Pi event emitter.
 */
async function boot(ctxOverrides = {}) {
  const api = fakePi();
  const ctx = fakeCtx(ctxOverrides);
  booted.push({ api, ctx });
  const serverIndex = wsStub.servers.length;
  createExtension(api);
  await api.emit("session_start", { reason: "startup" }, ctx);
  // Startup connect: the dial fails, so this instance becomes the hub. Wait for the
  // hub to be listening, not merely constructed — the role is set on `listening`.
  await waitFor(
    () => ctx.notes.some((note) => note.includes("hub started")),
    "the hub to start listening",
  );

  const client = fakeClient();
  wsStub.servers[serverIndex].emit("connection", client);
  client.receive({ type: "register", name: "peer" });
  const welcome = client.sent.find((frame) => frame.type === "welcome");
  if (!welcome) throw new Error("hub did not welcome the fake client");
  const self = welcome.terminals.find((name) => name !== welcome.name);
  return { api, ctx, client, frames: client.sent, self, http: httpStub.httpServers[serverIndex] };
}

let pass = 0;
let fail = 0;
const failures = [];

function check(label, ok, detail = "") {
  if (ok) { pass++; process.stdout.write("."); return; }
  fail++;
  failures.push(`${label}${detail ? `\n  ${detail}` : ""}`);
  process.stdout.write("F");
}

const frameOf = (frames, type) => frames.filter((f) => f.type === type);
const statuses = (frames) => frameOf(frames, "status_update").map((f) => f.status.kind);
const responses = (frames) => frameOf(frames, "compact_response");

async function settleRun({ api, ctx }, stopReason, settled = {}) {
  await api.emit("agent_start", {}, ctx);
  await api.emit("agent_end", { messages: [
    { role: "assistant", stopReason: "toolUse" },
    { role: "toolResult" },
    { role: "assistant", stopReason },
  ] }, ctx);
  await api.emit("agent_settled", settled, ctx);
}

// ── A. Compatibility floor ──────────────────────────────────────────────────

for (const [version, supported] of [
  ["0.85.0", true],
  ["1.0.0", true],
  ["0.84.4", false],
  ["0.83.9", false],
  ["0.85.0-beta.1", false], // stable releases only: a prerelease is not a release
  ["0.85.0+build.1", false], // nor is a build suffix, whatever it labels
  ["not.a.version", false],
  ["", false],
]) {
  piStub.__setVersion(version);
  const api = fakePi();
  let error;
  try { createExtension(api); } catch (e) { error = e; }
  check(
    `A: Pi ${version || "(empty)"} ${supported ? "accepted" : "refused"}`,
    supported ? error === undefined && api.registrations > 0 : error !== undefined && api.registrations === 0,
    `error=${error?.message ?? "none"}, registrations=${api.registrations}`,
  );
  if (!supported && error) {
    check(
      `A: Pi ${version || "(empty)"} error names floor and detected version`,
      error.message.includes("0.85.0") && error.message.includes(version || "unknown"),
      error.message,
    );
  }
}
piStub.__setVersion("0.85.0");

// ── B. Remote compaction guard matrix ───────────────────────────────────────

const compactRequest = ({ client, self }, id = "r1") =>
  client.receive({ type: "compact_request", id, from: "peer", to: self });

{
  // 2. Not idle, gates clear -> the request waits: no answer, no compact call yet,
  // and the target is told so. Once Pi is idle, the next check starts it.
  let calls = 0;
  let idle = false;
  const hub = await boot({ isIdle: () => idle, compact: () => { calls++; } });
  compactRequest(hub);
  await tick();
  check("B2: Pi not idle -> waits, no answer, no compact()",
    responses(hub.frames).length === 0 && calls === 0, `${JSON.stringify(responses(hub.frames))} calls=${calls}`);
  check("B2: the target is told the request is waiting",
    hub.ctx.notes.at(-1) === '"peer" asked this terminal to compact; waiting until it is idle',
    JSON.stringify(hub.ctx.notes));
  idle = true;
  await waitFor(() => calls === 1, "the waiting request to start once Pi is idle");
  check("B2: once idle, one compact() call", calls === 1, `calls=${calls}`);
}

{
  // 3. Idle but a manual compaction still holds the gate -> waits on arrival,
  // before the local gate's next idle check can clear it.
  let calls = 0;
  const hub = await boot({ compact: () => { calls++; } });
  await hub.api.emit("session_before_compact", { reason: "manual" }, hub.ctx);
  compactRequest(hub);
  await tick();
  check("B3: idle + manual gate -> waits, no answer, no compact()",
    responses(hub.frames).length === 0 && calls === 0, `${JSON.stringify(responses(hub.frames))} calls=${calls}`);
}

{
  // 4/5. Idle and ungated -> exactly one compact(); a second request is refused
  // with its own reason; completion answers the first request.
  let calls = 0;
  let complete;
  const hub = await boot({
    compact: (options) => { calls++; complete = options.onComplete; },
  });
  const frames = hub.frames;
  await settleRun(hub, "aborted"); // Still free to compact immediately.
  compactRequest(hub, "first");
  await tick();
  check("B5: idle + ungated -> one compact() call", calls === 1, `calls=${calls}`);
  check("B5: the target is told who asked",
    hub.ctx.notes.at(-1) === '"peer" asked this terminal to compact', JSON.stringify(hub.ctx.notes));
  compactRequest(hub, "second");
  await tick();
  const second = responses(frames).find((r) => r.id === "second");
  check("B4: request during our own compaction -> already_requested, no second compact()", second?.reason === "already_requested" && calls === 1, `${JSON.stringify(second)} calls=${calls}`);
  check("B5: compacting terminal reports compacting", statuses(frames).includes("compacting"), statuses(frames).join(","));
  complete?.({});
  await tick();
  const first = responses(frames).find((r) => r.id === "first");
  check("B5: completion answers the accepted request", first?.ok === true, JSON.stringify(first));
}

// ── C. Settled lifecycle ────────────────────────────────────────────────────

{
  const { api, ctx, frames } = await boot();
  frames.length = 0;
  await api.emit("agent_start", {}, ctx);
  await api.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash" }, ctx);
  await api.emit("tool_execution_end", { toolCallId: "t1", toolName: "bash" }, ctx);
  await api.emit("agent_end", { messages: [] }, ctx);
  check(
    "C1: agent_end stays thinking (no idle before settlement)",
    statuses(frames).join(",") === "thinking,tool,thinking",
    statuses(frames).join(","),
  );
  await api.emit("agent_settled", {}, ctx);
  check("C1: agent_settled publishes idle once", statuses(frames).join(",") === "thinking,tool,thinking,idle", statuses(frames).join(","));
}

{
  // A tool call left unmatched at agent_end must fall back to thinking, not stay pinned.
  const { api, ctx, frames } = await boot();
  await api.emit("agent_start", {}, ctx);
  await api.emit("tool_execution_start", { toolCallId: "t1", toolName: "read" }, ctx);
  frames.length = 0;
  await api.emit("agent_end", { messages: [] }, ctx);
  check("C2: stale tool at agent_end -> thinking", statuses(frames).join(",") === "thinking", statuses(frames).join(","));
}

{
  // Settlement that finds Pi busy again must not publish idle or clear the newer run.
  const { api, frames } = await boot();
  const busyCtx = fakeCtx({ isIdle: () => false });
  await api.emit("agent_start", {}, busyCtx);
  frames.length = 0;
  await api.emit("agent_settled", { aborted: true }, busyCtx);
  check("C3: settled while a newer run is active -> no resting status", statuses(frames).length === 0, statuses(frames).join(","));
}

{
  // Automatic compaction is never labelled compacting, and stays thinking.
  const { api, ctx, frames } = await boot();
  await api.emit("agent_start", {}, ctx);
  await api.emit("agent_end", { messages: [] }, ctx);
  frames.length = 0;
  await api.emit("session_before_compact", { reason: "threshold" }, ctx);
  await api.emit("session_compact", { reason: "threshold" }, ctx);
  // session_compact force-pushes, so there is a status to inspect and the
  // assertion cannot pass by finding nothing.
  const kinds = statuses(frames);
  check(
    "C4: automatic compaction stays thinking until settled, never compacting",
    kinds.length > 0 && kinds.every((k) => k === "thinking"),
    kinds.join(","),
  );
}

{
  // A provider error does not prevent a chat from starting the next turn.
  const hub = await boot();
  await settleRun(hub, "error");
  const { api, client, self } = hub;
  client.receive({ type: "chat", from: "peer", to: self, content: "hello" });
  await new Promise((resolve) => setTimeout(resolve, 300));
  check(
    "C5: link_send delivery unchanged",
    api.sentMessages.length === 1 && api.sentMessages[0].options.triggerTurn === true &&
      api.sentMessages[0].message.content.includes('From "peer"'),
    JSON.stringify(api.sentMessages),
  );
}

for (const [reason, settled, expected] of [
  ["stop", {}, "idle"],
  ["error", {}, "error"],
  ["aborted", {}, "aborted"], // Pi 0.85.0: no settled flag
  ["error", { aborted: true }, "aborted"], // An explicit abort takes precedence over the prior error.
]) {
  const hub = await boot();
  await settleRun(hub, reason, settled);
  const kinds = statuses(hub.frames);
  check(`C6: ${reason} + ${JSON.stringify(settled)} settles as ${expected}`,
    kinds.join(",") === `thinking,${expected}`, kinds.join(","));

  let snapshot;
  hub.http.handler({ method: "GET", url: "/status" }, {
    writeHead() {},
    end(body) { snapshot = JSON.parse(body); },
  });
  check(`C6: GET /status reports ${expected}`,
    snapshot.terminals[0].status === expected, JSON.stringify(snapshot));
}

{
  const { api, ctx, frames } = await boot();
  for (const stopReason of ["error", "stop"]) {
    await api.emit("agent_start", {}, ctx);
    await api.emit("agent_end", { messages: [{ role: "assistant", stopReason }] }, ctx);
  }
  await api.emit("agent_settled", {}, ctx);
  check("C7: a recovered retry stays thinking until it settles idle",
    statuses(frames).join(",") === "thinking,idle", statuses(frames).join(","));
}

{
  const hub = await boot();
  await settleRun(hub, "error");
  await settleRun(hub, "stop");
  check("C8: a new run replaces the previous error without an intermediate idle",
    statuses(hub.frames).join(",") === "thinking,error,thinking,idle", statuses(hub.frames).join(","));
}

for (const [event, payload] of [
  ["session_compact", { reason: "manual" }],
  ["session_tree", {}],
]) {
  const hub = await boot();
  await settleRun(hub, "aborted");
  const { api, ctx, frames } = hub;
  if (event === "session_compact") await api.emit("session_before_compact", payload, ctx);
  frames.length = 0;
  await tick();
  const resetAt = Date.now();
  await api.emit(event, payload, ctx);
  const updates = frameOf(frames, "status_update");
  check(`C9: ${event} clears the outcome and publishes a fresh idle clock`,
    updates.length > 0 && updates.every(({ status }) => status.kind === "idle" && status.since >= resetAt),
    JSON.stringify(updates));
}

// Shut every booted instance down through the real lifecycle. The process exits
// on its own only once every instance has cleaned up its timers and sockets.
for (const { api, ctx } of booted) await api.emit("session_shutdown", {}, ctx);

console.log(`\n\nPassed: ${pass}`);
console.log(`Failed: ${fail}`);
for (const f of failures) console.log("  - " + f);
process.exitCode = fail === 0 ? 0 : 1;
