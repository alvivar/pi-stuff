#!/usr/bin/env node

// Behavior tests for connection-establishment ownership: single-flight
// initialization, cancellation of pending transports, stale-callback inertness,
// and the bounded opening handshake.
//
// The real extension is loaded and driven through its real handlers, commands and
// tools. Only the modules Pi supplies are stubbed, in-process: the `ws` stub is a
// dumb recorder that emits nothing on its own, so each test decides exactly when
// open/error/close/listening/connection arrive. No port is bound and no socket is
// dialled, so the live mesh is untouched.
//
// Usage: node test/connection-ownership-test.mjs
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

// The hub hands this server to `ws` so it can answer `GET /status` on the link
// port. Registered under both specifier spellings so no suite can bind a real one.
// `listen` never emits on its own: each test decides when `listening`/`error`
// arrive, exactly like the `ws` stub below.
const HTTP_STUB = `
  import { EventEmitter } from "node:events";
  export const httpServers = [];
  class FakeHttpServer extends EventEmitter {
    constructor(handler) {
      super();
      this.handler = handler;
      this.listening = false;
      this.closed = false;
      this.listenArgs = null;
      // Counts every call, including the idempotent ones. A close site that runs
      // after the server is already closed is invisible in \`closed\` alone, so
      // without this a teardown test can pass while its own site does nothing.
      this.closeCalls = 0;
      httpServers.push(this);
    }
    listen(...args) { this.listenArgs = args; this.listening = true; return this; }
    close() {
      this.closeCalls++;
      if (this.closed) return this;
      this.closed = true;
      this.listening = false;
      this.emit("close");
      return this;
    }
    /** Drive a request the way Node would, capturing the response. */
    request(method, url) {
      const res = {
        statusCode: null,
        headers: null,
        body: "",
        writeHead(code, headers) { res.statusCode = code; res.headers = headers ?? null; },
        end(chunk) { if (chunk) res.body += chunk; res.ended = true; },
        ended: false,
      };
      this.handler({ method, url }, res);
      return res;
    }
  }
  export function createServer(handler) { return new FakeHttpServer(handler); }
`;

const STUBS = {
  "@earendil-works/pi-coding-agent": `export const VERSION = "0.85.0";
    export const keyHint = (id, description) => description;
    // app.tools.expand is bound here; the unbound fallback is exercised in the renderer suite.
    export const keyText = () => "ctrl+e";`,
  "node:http": HTTP_STUB,
  http: HTTP_STUB,
  "@earendil-works/pi-tui": `export class Text { constructor(text) { this.text = text; } }
    export class Box { addChild() {} }`,
  typebox: `export const Type = {
    Object: () => ({}), String: () => ({}), Optional: (s) => s,
  };`,
  ws: `
    import { EventEmitter } from "node:events";
    export const sockets = [];
    export const servers = [];
    export class WebSocket extends EventEmitter {
      static OPEN = 1;
      constructor(url, options) {
        super();
        this.url = url;
        this.options = options;
        this.readyState = 1;
        this.sent = [];
        this.closed = false;
        sockets.push(this);
      }
      send(data) { this.sent.push(JSON.parse(data)); }
      // \`closed\` records that the owner asked to close. Set \`deferClose\` to hold the
      // resulting event back, the way a real abort delivers it on a later tick, and
      // release it with \`releaseClose()\`.
      close() {
        if (this.closed) return;
        this.closed = true;
        this.readyState = 3;
        if (this.deferClose) { this.closePending = true; return; }
        this.emit("close");
      }
      releaseClose() {
        if (!this.closePending) return;
        this.closePending = false;
        this.emit("close");
      }
    }
    export class WebSocketServer extends EventEmitter {
      constructor(options) {
        super();
        this.options = options;
        this.closed = false;
        servers.push(this);
        // Real ws forwards \`listening\` and \`error\` from a provided server
        // (8.21.3, websocket-server.js: addListeners). Hub election reads those
        // two events, so without forwarding it could not be tested at all.
        const provided = options && options.server;
        if (provided) {
          this.providedServer = provided;
          this._fwdListening = () => this.emit("listening");
          this._fwdError = (err) => this.emit("error", err);
          provided.on("listening", this._fwdListening);
          provided.on("error", this._fwdError);
        }
      }
      close() {
        if (this.closed) return;
        this.closed = true;
        // Real ws detaches its listeners and drops the reference but NEVER closes
        // a server it was handed \u2014 only an internally created one. A stub kinder
        // than this would make every teardown assertion below vacuous.
        if (this.providedServer) {
          this.providedServer.off("listening", this._fwdListening);
          this.providedServer.off("error", this._fwdError);
          this.providedServer = null;
        }
        this.emit("close");
      }
    }
  `,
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

const wsStub = await import("ws");
const httpStub = await import("node:http");
const createExtension = (await import(INDEX_URL)).default;

// Known-answer guard: if the resolve hook ever stopped intercepting `node:http`,
// every hub test would bind :9900 for real instead of failing visibly.
if (typeof httpStub.httpServers === "undefined") {
  console.error("FATAL: node:http is not stubbed — tests would bind a real port.");
  process.exit(1);
}

// ── Harness ─────────────────────────────────────────────────────────────────

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function until(predicate, what, ms = 2000) {
  for (let i = 0; i * 5 < ms; i++) {
    if (predicate()) return true;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Resolves once a reconnect fires, or after the 2-5s backoff ceiling. */
const RECONNECT_CEILING_MS = 6500;

// Every booted instance, so all of them can be shut down at the end.
const booted = [];

function boot({ link = false } = {}) {
  const handlers = new Map();
  const commands = new Map();
  const tools = new Map();
  const notes = [];
  const warnings = [];
  const errors = [];
  const entries = [];
  const delivered = [];
  let statusLine = "";
  let autocomplete = (current) => current;

  const api = {
    registerFlag() {},
    getFlag: (name) => (name === "link" ? link : undefined),
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, options) { commands.set(name, options); },
    registerMessageRenderer() {},
    appendEntry(customType, data) { entries.push({ customType, data }); },
    getSessionName: () => undefined,
    setSessionName() {},
    sendMessage(message) { delivered.push(message); },
  };
  const ctx = {
    cwd: "C:/probe",
    ui: {
      theme: { fg: (_role, text) => text, bold: (text) => text },
      notify: (message, level) => {
        notes.push(message);
        if (level === "warning") warnings.push(message);
        if (level === "error") errors.push(message);
      },
      setStatus: (_key, text) => { statusLine = text; },
      addAutocompleteProvider(factory) { autocomplete = factory; },
    },
    sessionManager: { getEntries: () => [] },
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 10, contextWindow: 100, percent: 10 }),
    compact() {},
  };

  const socketBase = wsStub.sockets.length;
  const serverBase = wsStub.servers.length;
  const httpBase = httpStub.httpServers.length;
  createExtension(api);

  const t = {
    notes,
    warnings,
    errors,
    entries,
    delivered,
    status: () => statusLine,
    emit: async (event, payload = {}) => {
      for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    },
    cmd: (name, args = "") => commands.get(name).handler(args, ctx),
    commands,
    wrapAutocomplete: (current) => autocomplete(current),
    tool: (name, params = {}) => tools.get(name).execute("probe", params),
    sockets: () => wsStub.sockets.slice(socketBase),
    servers: () => wsStub.servers.slice(serverBase),
    httpServers: () => httpStub.httpServers.slice(httpBase),
    /** "hub" | "client" | "disconnected", read from the real link_list tool. */
    role: async () => (await tools.get("link_list").execute("probe", {})).details?.role ?? "disconnected",
    start: async () => {
      await t.emit("session_start", { reason: "startup" });
      return t;
    },
  };
  booted.push({ t, ctx });
  return t;
}

/** A hub-side client socket: the shape `hubHandleClient` uses. */
function fakeIncoming() {
  const socket = new EventEmitter();
  socket.readyState = 1;
  socket.sent = [];
  socket.closed = false;
  socket.send = (data) => socket.sent.push(JSON.parse(data));
  socket.close = () => { socket.closed = true; socket.emit("close"); };
  socket.receive = (frame) => socket.emit("message", Buffer.from(JSON.stringify(frame)));
  return socket;
}

/** ws reports a failed or aborted dial as `error` then `close`. */
function failDial(socket) {
  socket.emit("error", new Error("ECONNREFUSED"));
  socket.close();
}

// Transports the test ends from the outside: a bind that never listened and a peer
// hangup. pi-link holds no closeable handle for either, so they are exempt from the
// teardown check below, which asserts it closes everything it does still hold.
const peerEnded = new Set();

function failBind(server, error = new Error("EADDRINUSE")) {
  peerEnded.add(server);
  // A bind that never listened holds no port, so pi-link has nothing to close on
  // the http server either — `settle` releases the handle and the object is done.
  if (server.providedServer) peerEnded.add(server.providedServer);
  server.emit("error", error);
}

function peerClose(socket) {
  peerEnded.add(socket);
  socket.emit("close");
}

/** Tracks settlement of a promise returned by /link-connect. */
function watch(promise) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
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

const registers = (socket) => socket.sent.filter((f) => f.type === "register");
const noteCount = (t, needle) => t.notes.filter((n) => n.includes(needle)).length;

/** Reads the link name without changing it: `/link-name` with no argument reports it. */
async function readName(t) {
  const before = t.notes.length;
  await t.cmd("link-name");
  return t.notes.slice(before).join(" ").match(/current name: "([^"]+)"/i)?.[1];
}

// ── 1. Single-flight initialization ─────────────────────────────────────────

{
  // Startup dial pending, then a manual /link-connect: one socket, both callers
  // settle on the same attempt, one register.
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const joined = watch(t.cmd("link-connect"));
  await tick();
  check("1a: manual connect joins the pending startup attempt (1 socket)",
    t.sockets().length === 1, `sockets=${t.sockets().length}`);
  check("1a: joined caller has not settled while the dial is pending",
    joined.settled === false);
  t.sockets()[0].emit("open");
  await tick();
  check("1a: exactly one register after both callers", registers(t.sockets()[0]).length === 1,
    JSON.stringify(t.sockets()[0].sent));
  check("1a: joined caller settles with the attempt", joined.settled === true);
  check("1a: role is client", (await t.role()) === "client");
}

{
  // Timer + command: the reconnect timer must join the command's pending attempt
  // instead of dialling again.
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  failBind(t.servers()[0]);
  await tick();
  check("1b: both phases failed -> no role", (await t.role()) === "disconnected");
  const manual = watch(t.cmd("link-connect"));
  await until(() => t.sockets().length === 2, "the command dial");
  const before = t.sockets().length;
  await new Promise((r) => setTimeout(r, RECONNECT_CEILING_MS));
  check("1b: the reconnect timer joined the in-flight attempt (no extra socket)",
    t.sockets().length === before, `sockets=${t.sockets().length} (expected ${before})`);
  check("1b: still exactly one pending server-phase-free dial",
    t.servers().length === 1, `servers=${t.servers().length}`);
  t.sockets()[1].emit("open");
  await tick();
  check("1b: the joined manual caller settles", manual.settled === true);
  check("1b: one register on the surviving dial", registers(t.sockets()[1]).length === 1);
}

// ── 2. Disconnect before the startup timer fires ────────────────────────────

{
  const t = boot({ link: true });
  const startPromise = t.start();
  await t.cmd("link-disconnect"); // lands before the 0ms startup callback
  await startPromise;
  await new Promise((r) => setTimeout(r, 60));
  check("2: disconnect before the startup timer constructs no transport",
    t.sockets().length === 0 && t.servers().length === 0,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
  check("2: persisted intent recorded", JSON.stringify(t.entries.at(-1)) === JSON.stringify({ customType: "link-active", data: { active: false } }),
    JSON.stringify(t.entries));
  check("2: notification is the disconnected-role wording",
    noteCount(t, "Already disconnected; automatic reconnect disabled") === 1 &&
      noteCount(t, "Disconnected from the link hub; reconnecting...") === 0,
    JSON.stringify(t.notes));
}

// ── 3. Late client callbacks after cancellation ─────────────────────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const attempt = watch(t.cmd("link-connect")); // handle on the same attempt
  await tick();
  const socket = t.sockets()[0];
  const nameBefore = await readName(t);
  await t.cmd("link-disconnect");
  await tick();
  check("3: cancellation physically closed the pending dial", socket.closed === true);
  check("3: the cancelled attempt settled", attempt.settled === true);

  socket.emit("open"); // late handshake
  // A stale `welcome` is the interesting message: accepting it would rename this
  // terminal and adopt the sender's membership without ever calling sendMessage.
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "welcome", name: "ghost", terminals: ["ghost", "peer"],
  })));
  socket.emit("close");
  await tick();
  check("3: late open sends no register", registers(socket).length === 0, JSON.stringify(socket.sent));
  check("3: late callbacks leave the role alone", (await t.role()) === "disconnected");
  check("3: stale welcome is not acknowledged", noteCount(t, "Joined the link") === 0, JSON.stringify(t.notes));
  check("3: stale welcome does not rename the terminal",
    (await readName(t)) === nameBefore, `${nameBefore} -> ${await readName(t)}`);
  check("3: no reconnect was scheduled", t.sockets().length === 1 && t.servers().length === 0,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
  check("3: no hub-disconnect warning was published", noteCount(t, "Disconnected from the link hub; reconnecting...") === 0,
    JSON.stringify(t.notes));

  // Membership is only observable once connected, so reconnect and look: a stale
  // welcome that had been accepted would show up here as ghost peers.
  const reconnected = t.cmd("link-connect");
  await until(() => t.sockets().length === 2, "a fresh dial");
  t.sockets()[1].emit("open");
  await reconnected;
  const list = (await t.tool("link_list")).details;
  check("3: stale welcome left no membership or identity behind",
    list.self === nameBefore && list.terminals.length === 0, JSON.stringify(list));
  check("3: the fresh dial registers under the unchanged name",
    registers(t.sockets()[1])[0]?.name === nameBefore, JSON.stringify(t.sockets()[1].sent));
}

// ── 4. Client failure → hub transfer, exactly once ──────────────────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]); // error AND close, ws's real sequence
  await until(() => t.servers().length === 1, "the hub attempt");
  await tick();
  check("4: error+close falls back exactly once (one server)",
    t.servers().length === 1 && t.sockets().length === 1,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
  t.servers()[0].emit("listening");
  await tick();
  check("4: current listening commits the hub", (await t.role()) === "hub");
  check("4: hub announced exactly once", noteCount(t, "hub started") === 1, JSON.stringify(t.notes));
  check("4: no second attempt or owner gap (one socket, one server)",
    t.sockets().length === 1 && t.servers().length === 1,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
  // The established hub, not a leftover attempt, is what accepts clients.
  const incoming = fakeIncoming();
  t.servers()[0].emit("connection", incoming);
  incoming.receive({ type: "register", name: "peer" });
  await tick();
  check("4: the transferred server is the one serving clients",
    incoming.closed === false && incoming.sent.some((f) => f.type === "welcome"),
    JSON.stringify(incoming.sent));
}

// ── 5. Pending hub cancellation, adversarial callback order ─────────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const attempt = watch(t.cmd("link-connect"));
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const server = t.servers()[0];
  await t.cmd("link-disconnect");
  await tick();
  check("5: cancellation closed the pending server", server.closed === true);
  check("5: the cancelled attempt settled", attempt.settled === true);

  server.emit("listening");
  const incoming = fakeIncoming();
  server.emit("connection", incoming);
  incoming.receive({ type: "register", name: "peer" });
  server.emit("error", new Error("late"));
  server.emit("close");
  await tick();
  check("5: late listening does not become hub", (await t.role()) === "disconnected");
  check("5: no hub announcement", noteCount(t, "hub started") === 0, JSON.stringify(t.notes));
  check("5: a cancelled listener refuses the client", incoming.closed === true);
  check("5: refused client got no welcome", incoming.sent.length === 0, JSON.stringify(incoming.sent));
  check("5: a cancelled attempt schedules no retry",
    t.sockets().length === 1 && t.servers().length === 1,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
}

// ── 6. Stale established socket cannot affect the new connection ────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const old = t.sockets()[0];
  old.emit("open");
  await tick();
  check("6: first client established", (await t.role()) === "client");
  await t.cmd("link-disconnect");
  await tick();
  const reconnected = t.cmd("link-connect"); // settles only once the dial resolves
  await until(() => t.sockets().length === 2, "the reconnect dial");
  const fresh = t.sockets()[1];
  fresh.emit("open");
  await reconnected;
  await tick();
  fresh.emit("message", Buffer.from(JSON.stringify({ type: "welcome", name: "me", terminals: ["me", "peer"] })));
  await tick();
  check("6: the new client is established and welcomed",
    (await t.role()) === "client" && (await t.tool("link_list")).details.terminals.length === 2,
    JSON.stringify((await t.tool("link_list")).details));

  t.notes.length = 0;
  t.delivered.length = 0;
  old.emit("message", Buffer.from(JSON.stringify({ type: "chat", from: "peer", to: "me", content: "stale" })));
  old.emit("close");
  await new Promise((r) => setTimeout(r, 300));
  check("6: stale message never reaches the model", t.delivered.length === 0, JSON.stringify(t.delivered));
  check("6: stale close leaves the new client established", (await t.role()) === "client");
  check("6: stale close publishes no warning", noteCount(t, "Disconnected from the link hub; reconnecting...") === 0,
    JSON.stringify(t.notes));
  check("6: stale close schedules no reconnect", t.sockets().length === 2,
    `sockets=${t.sockets().length}`);
}

// ── 7. Attempt A cannot clear owner B ───────────────────────────────────────

{
  const t = boot({ link: false });
  await t.start();
  const a = watch(t.cmd("link-connect"));
  await until(() => t.sockets().length === 1, "attempt A's dial");
  const socketA = t.sockets()[0];
  // Hold A's close event back, so A's task is still parked when B takes over and
  // its finalizer runs against a live owner rather than against nobody.
  socketA.deferClose = true;
  await t.cmd("link-disconnect"); // cancels A: close requested, event outstanding
  await tick();
  check("7: cancellation requested A's close", socketA.closed === true);
  check("7: A is still unsettled while its close event is outstanding",
    a.settled === false);

  const b = watch(t.cmd("link-connect")); // B starts while A is still awaiting close
  await until(() => t.sockets().length === 2, "attempt B's dial");
  const socketB = t.sockets()[1];
  check("7: B started while A was unsettled", b.settled === false);

  socketA.releaseClose(); // A's phase resolves; runAttempt(A) now runs its finalizer
  await tick();
  check("7: A settles only once its close arrives", a.settled === true);

  // The decisive assertion: if A's finalizer had cleared the owner slot
  // unconditionally, this caller would start a third attempt instead of joining B.
  const joined = watch(t.cmd("link-connect"));
  await tick();
  check("7: A's finalizer left B as the owner (caller joins, no third socket)",
    t.sockets().length === 2 && joined.settled === false,
    `sockets=${t.sockets().length} joinedSettled=${joined.settled}`);

  socketA.emit("open");
  socketA.emit("message", Buffer.from(JSON.stringify({ type: "welcome", name: "ghost", terminals: ["ghost"] })));
  socketA.emit("error", new Error("late"));
  await tick();
  check("7: A's callbacks send no register", registers(socketA).length === 0);
  check("7: A's callbacks do not settle B", b.settled === false);
  check("7: A's callbacks do not close B's socket", socketB.closed === false);
  check("7: role still disconnected while B is pending", (await t.role()) === "disconnected");

  socketB.emit("open");
  await tick();
  check("7: B still establishes normally after A's noise",
    b.settled === true && joined.settled === true &&
      registers(socketB).length === 1 && (await t.role()) === "client",
    JSON.stringify(socketB.sent));
}

// ── 8. Bounded opening handshake ────────────────────────────────────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const socket = t.sockets()[0];
  check("8: the dial carries handshakeTimeout: 5000",
    socket.options?.handshakeTimeout === 5000, JSON.stringify(socket.options));
  check("8: the dial targets the loopback link port",
    socket.url === "ws://127.0.0.1:9900", socket.url);
  // ws reports a handshake timeout by aborting: error then close.
  socket.emit("error", new Error("Opening handshake has timed out"));
  socket.close();
  await until(() => t.servers().length === 1, "the hub fallback");
  check("8: a timed-out handshake falls back to the hub exactly once",
    t.servers().length === 1 && t.sockets().length === 1,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
  failBind(t.servers()[0]);
  await until(() => t.sockets().length === 2, "the single reconnect", RECONNECT_CEILING_MS);
  await new Promise((r) => setTimeout(r, 200));
  check("8: EADDRINUSE schedules exactly one reconnect",
    t.sockets().length === 2 && t.servers().length === 1,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
}

// ── 9. Shutdown with pending transports ─────────────────────────────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const attempt = watch(t.cmd("link-connect"));
  const socket = t.sockets()[0];
  await t.emit("session_shutdown", { reason: "quit" });
  await tick();
  check("9a: shutdown closes the pending dial and settles it",
    socket.closed === true && attempt.settled === true);
  socket.emit("open");
  await tick();
  check("9a: post-shutdown open is inert", registers(socket).length === 0);
}

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const attempt = watch(t.cmd("link-connect"));
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const server = t.servers()[0];
  await t.emit("session_shutdown", { reason: "quit" });
  await tick();
  check("9b: shutdown closes the pending server and settles it",
    server.closed === true && attempt.settled === true);
  server.emit("listening");
  const incoming = fakeIncoming();
  server.emit("connection", incoming);
  await tick();
  check("9b: post-shutdown listening is inert",
    (await t.role()) === "disconnected" && noteCount(t, "hub started") === 0,
    JSON.stringify(t.notes));
  check("9b: post-shutdown connection is refused", incoming.closed === true);
}

// ── 10. Normal controls ─────────────────────────────────────────────────────

{
  // Client join: register, welcome, membership, status push.
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const socket = t.sockets()[0];
  socket.emit("open");
  await tick();
  const register = registers(socket)[0];
  check("10a: register carries name and cwd",
    register?.name?.startsWith("t-") && register.cwd === "C:/probe", JSON.stringify(register));
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "welcome", name: "opus", terminals: ["opus", "peer"],
  })));
  await tick();
  check("10a: welcome is accepted on the established socket",
    noteCount(t, 'Joined the link as "opus"') === 1, JSON.stringify(t.notes));
  socket.sent.length = 0;
  await t.emit("agent_start");
  await tick();
  check("10a: status pushes go out on the established socket",
    socket.sent.length === 1 && socket.sent[0].type === "status_update",
    JSON.stringify(socket.sent));
  // An unexpected close of the current socket must warn once and reconnect once.
  peerClose(socket);
  await tick();
  check("10a: current close warns exactly once",
    noteCount(t, "Disconnected from the link hub; reconnecting...") === 1, JSON.stringify(t.notes));
  await until(() => t.sockets().length === 2, "exactly one reconnect", RECONNECT_CEILING_MS);
  await new Promise((r) => setTimeout(r, 200));
  check("10a: current close schedules exactly one reconnect",
    t.sockets().length === 2, `sockets=${t.sockets().length}`);
}

{
  // Hub promotion and client adoption.
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const server = t.servers()[0];
  server.emit("listening");
  await tick();
  check("10b: hub promotion sets the hub role and status",
    (await t.role()) === "hub" && /\(hub\)/.test(t.status()), t.status());
  const incoming = fakeIncoming();
  server.emit("connection", incoming);
  incoming.receive({ type: "register", name: "peer" });
  await tick();
  const welcome = incoming.sent.find((f) => f.type === "welcome");
  check("10b: the established hub adopts and welcomes a client",
    welcome?.name === "peer" && welcome.terminals.length === 2, JSON.stringify(incoming.sent));
  check("10b: /link-connect on an established role reports it",
    (await (async () => { t.notes.length = 0; await t.cmd("link-connect"); return noteCount(t, "Already connected"); })()) === 1,
    JSON.stringify(t.notes));
}

{
  // Disconnect while established: wording and persistence differ from the
  // disconnected-role branch, and the hub is torn down.
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  t.servers()[0].emit("listening");
  await tick();
  t.notes.length = 0;
  await t.cmd("link-disconnect");
  await tick();
  check("10c: established disconnect uses the connected wording",
    noteCount(t, "Disconnected from the link; automatic reconnect disabled") === 1 &&
      noteCount(t, "Already disconnected; automatic reconnect disabled") === 0,
    JSON.stringify(t.notes));
  check("10c: established disconnect persists intent and closes the hub",
    JSON.stringify(t.entries.at(-1)) === JSON.stringify({ customType: "link-active", data: { active: false } }) &&
      t.servers()[0].closed === true && (await t.role()) === "disconnected",
    JSON.stringify(t.entries.at(-1)));
}

{
  // Client rename: reconnect requests the new preferred name.
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  t.sockets()[0].emit("open");
  await tick();
  t.sockets()[0].emit("message", Buffer.from(JSON.stringify({
    type: "welcome", name: "before", terminals: ["before"],
  })));
  await tick();
  t.notes.length = 0;
  await t.cmd("link-name", "after");
  await tick();
  check("10d: rename persists the preference and announces the reconnect",
    JSON.stringify(t.entries.at(-1)) === JSON.stringify({ customType: "link-name", data: { name: "after" } }) &&
      noteCount(t, 'requesting "after"') === 1,
    `${JSON.stringify(t.entries.at(-1))} ${JSON.stringify(t.notes)}`);
  await until(() => t.sockets().length === 2, "the rename reconnect", RECONNECT_CEILING_MS);
  t.sockets()[1].emit("open");
  await tick();
  check("10d: the reconnect registers with the requested name",
    registers(t.sockets()[1])[0]?.name === "after", JSON.stringify(t.sockets()[1].sent));
}

// ── 11. Hub `GET /status`: the endpoint, and the handle that serves it ──────

/** Bring a terminal up as an established hub and hand back its two servers. */
async function bootHub() {
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const http = t.httpServers()[0];
  http.emit("listening"); // forwarded to the wss, exactly as ws 8.21.3 does
  await tick();
  // The harness names each terminal randomly, so read the name rather than fix it.
  const self = (await t.tool("link_list")).details.self;
  return { t, http, server: t.servers()[0], self };
}

const getStatus = (http) => {
  const res = http.request("GET", "/status");
  return { res, body: JSON.parse(res.body) };
};

{
  const { t, http, server, self } = await bootHub();

  check("11: the provided server is the one that listens on the link port",
    JSON.stringify(http.listenArgs) === JSON.stringify([9900, "127.0.0.1"]),
    JSON.stringify(http.listenArgs));
  check("11: forwarded listening committed the hub", (await t.role()) === "hub");
  check("11: the ws server was handed the http server",
    server.options?.server === http && server.options?.port === undefined,
    JSON.stringify(Object.keys(server.options ?? {})));

  const { res, body } = getStatus(http);
  check("11: GET /status answers 200 JSON",
    res.statusCode === 200 && res.headers?.["content-type"] === "application/json" && res.ended,
    `${res.statusCode} ${JSON.stringify(res.headers)}`);
  check("11: payload carries hub name and port",
    body.hub === self && body.port === 9900, JSON.stringify(body));
  check("11: the hub is the first terminal and is labelled hub",
    body.terminals[0].name === self && body.terminals[0].role === "hub",
    JSON.stringify(body.terminals));
  check("11: the hub reports its own live status and context",
    body.terminals[0].status === "idle" &&
      typeof body.terminals[0].sinceSeconds === "number" &&
      body.terminals[0].context.tokens === 10 &&
      body.terminals[0].context.window === 100,
    JSON.stringify(body.terminals[0]));
  check("11: the hub reports its cwd", body.terminals[0].cwd === "C:/probe",
    JSON.stringify(body.terminals[0]));

  // Other paths and other methods are not the endpoint.
  const notFound = [
    http.request("GET", "/"),
    http.request("GET", "/statuses"),
    http.request("GET", "/status?x=1"),
    http.request("POST", "/status"),
    http.request("DELETE", "/status"),
  ];
  check("11: every other path and method is 404 with no body",
    notFound.every((r) => r.statusCode === 404 && r.body === "" && r.ended),
    JSON.stringify(notFound.map((r) => r.statusCode)));
}

{
  const { t, http, server, self } = await bootHub();

  // Two clients, registered out of alphabetical order.
  const zeta = fakeIncoming();
  server.emit("connection", zeta);
  zeta.receive({ type: "register", name: "zeta", cwd: "C:/zeta" });
  const alpha = fakeIncoming();
  server.emit("connection", alpha);
  alpha.receive({ type: "register", name: "alpha" });
  await tick();

  // All four status kinds, driven over the wire the way a real peer reports them.
  const since = Date.now() - 5_000;
  alpha.receive({
    type: "status_update",
    status: { kind: "thinking", since },
    context: { tokens: null, contextWindow: 200 },
  });
  await tick();

  const { body } = getStatus(http);
  check("11: hub first, then clients sorted by name",
    body.terminals.map((e) => e.name).join(",") === `${self},alpha,zeta`,
    JSON.stringify(body.terminals.map((e) => e.name)));
  check("11: clients are labelled client",
    body.terminals.slice(1).every((e) => e.role === "client"),
    JSON.stringify(body.terminals));

  const a = body.terminals.find((e) => e.name === "alpha");
  check("11: a reported status is flattened and dated",
    a.status === "thinking" && a.sinceSeconds === 5, JSON.stringify(a));
  check("11: tokens null survives as null, window is renamed from contextWindow",
    a.context.tokens === null && a.context.window === 200, JSON.stringify(a));
  check("11: a client that sent no cwd omits the field", !("cwd" in a), JSON.stringify(a));

  const z = body.terminals.find((e) => e.name === "zeta");
  check("11: a client heard from but not yet reporting omits status, never invents idle",
    !("status" in z) && !("sinceSeconds" in z), JSON.stringify(z));
  check("11: no context snapshot renders the whole field null", z.context === null, JSON.stringify(z));
  check("11: a client cwd from register is reported", z.cwd === "C:/zeta", JSON.stringify(z));

  for (const [kind, expected] of [
    [{ kind: "compacting", since }, "compacting"],
    [{ kind: "tool", toolName: "link_send", since }, "tool:link_send"],
    [{ kind: "idle", since }, "idle"],
  ]) {
    alpha.receive({ type: "status_update", status: kind });
    await tick();
    const seen = getStatus(http).body.terminals.find((e) => e.name === "alpha").status;
    check(`11: status kind ${expected} is reported verbatim`, seen === expected, seen);
  }

  // Read-only: observing the link must not disturb it.
  const before = {
    terminals: (await t.tool("link_list")).details.terminals.join(","),
    zetaFrames: zeta.sent.length,
    alphaFrames: alpha.sent.length,
  };
  for (let i = 0; i < 3; i++) getStatus(http);
  await tick();
  const after = (await t.tool("link_list")).details.terminals.join(",");
  check("11: /status broadcasts nothing to clients",
    zeta.sent.length === before.zetaFrames && alpha.sent.length === before.alphaFrames,
    `zeta ${before.zetaFrames}->${zeta.sent.length} alpha ${before.alphaFrames}->${alpha.sent.length}`);
  check("11: /status leaves membership untouched", after === before.terminals,
    `${before.terminals} -> ${after}`);
  check("11: clients stay connected across polling",
    zeta.closed === false && alpha.closed === false);
}

// The invariant the three teardown sites exist for: closing the ws server does
// not close a server it was handed, so pi-link must close it at every exit.
{
  const { http, server } = await bootHub();
  server.close();
  await tick();
  check("11: wss.close() alone leaves the provided http server open",
    server.closed === true && http.closed === false);
  check("11: and ws has detached its forwarding listeners",
    server.providedServer === null);
}

// Site 1 — listening arrives after the attempt was cancelled.
{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const http = t.httpServers()[0];
  const server = t.servers()[0];
  await t.cmd("link-disconnect");
  await tick();
  // Cancellation has already closed this server, and `ws` detached its forwarding
  // on `wss.close()` — so a forwarded `listening` can no longer reach the branch.
  // Drive the wss directly, the way the older adversarial tests do: that is the
  // only route to this close site, and only the call count can observe it.
  const closesBefore = http.closeCalls;
  server.emit("listening");
  await tick();
  check("11: the stale-listening branch closes the http server itself",
    http.closeCalls === closesBefore + 1, `${closesBefore} -> ${http.closeCalls}`);
  check("11: late listening does not make it the hub", (await t.role()) === "disconnected");
}

// Site 2 — cancellation while the bind is still pending.
{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const http = t.httpServers()[0];
  check("11: the pending http server is open before cancellation", http.closed === false);
  const attempt = watch(t.cmd("link-connect"));
  await t.cmd("link-disconnect");
  await tick();
  check("11: cancelConnectionAttempt closes the pending http server", http.closed === true);

  // ws has detached its forwarding listener, but a queued listen error can still arrive.
  const notesBefore = t.notes.length;
  let thrown;
  try { http.emit("error", new Error("EADDRINUSE after cancellation")); }
  catch (error) { thrown = error; }
  await tick();
  check("11: a queued HTTP error after cancellation is handled without ws forwarding",
    !thrown && t.servers()[0].providedServer === null, thrown?.message);
  check("11: the cancelled attempt stays settled and the late HTTP error stays silent",
    attempt.settled && (await t.role()) === "disconnected" && t.notes.length === notesBefore);
}

// Site 3 — an established hub disconnecting must free the port.
{
  const { t, http, server } = await bootHub();
  check("11: the established hub's http server is open", http.closed === false);
  await t.cmd("link-disconnect");
  await tick();
  check("11: disconnect closes the established http server", http.closed === true);
  check("11: disconnect closed the ws server too", server.closed === true);
  check("11: the hub is no longer serving", (await t.role()) === "disconnected");

  const notesBefore = t.notes.length;
  let thrown;
  try { http.emit("error", new Error("late HTTP error after disconnect")); }
  catch (error) { thrown = error; }
  await tick();
  check("11: a late HTTP error after established disconnect is handled without ws forwarding",
    !thrown && server.providedServer === null, thrown?.message);
  check("11: the late HTTP error neither restores the hub nor notifies",
    (await t.role()) === "disconnected" && t.notes.length === notesBefore);
}

// Election: a bind failure forwarded from the provided server still falls back.
{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const http = t.httpServers()[0];
  peerEnded.add(t.servers()[0]);
  peerEnded.add(http);
  http.emit("error", Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" }));
  await until(() => t.sockets().length === 2, "the single reconnect", RECONNECT_CEILING_MS);
  await new Promise((r) => setTimeout(r, 200));
  check("11: EADDRINUSE forwarded from the http server falls back to client, once",
    t.sockets().length === 2 && t.servers().length === 1,
    `sockets=${t.sockets().length} servers=${t.servers().length}`);
  check("11: a failed bind never became the hub", (await t.role()) !== "hub");
}

// ── 12. Groups by name convention (`local@group`) ──────────────────────────
//
// The group is the text after the FIRST `@`, and "" for a plain name, so `@g` is an
// ordinary addressable member of `g` and `a@` is plain. These cases pin the hub guard
// for every routed type, the read-time roster lens, the collision boundary and the
// toast/rename behavior. Isolation is over identities as they are now; `--status`
// still reports every group and is not tested here.

/** An established hub renamed to a chosen `local@group` name. */
async function bootHubNamed(name) {
  const hub = await bootHub();
  await hub.t.cmd("link-name", name);
  await tick();
  return hub;
}

/** A hub-side client registered under `name`; the hub stamps `from` from it. */
function register(server, name) {
  const socket = fakeIncoming();
  server.emit("connection", socket);
  socket.receive({ type: "register", name });
  return socket;
}

/** A client instance welcomed as `name` with a given roster and wire metadata. */
async function bootClientNamed(name, terminals, extra = {}) {
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  t.sockets()[0].emit("open");
  await tick();
  t.sockets()[0].emit("message", Buffer.from(JSON.stringify({
    type: "welcome", name, terminals, ...extra,
  })));
  await tick();
  return t;
}

{
  // The hub's own inbox sits behind the same guard, so the cross-group chat must not
  // be self-delivered. `delivered` fills only on the deferred flush, so an immediate
  // zero would prove nothing: a same-group chat in the same window is the control.
  const { t, server } = await bootHubNamed("h@g2");
  const foreign = register(server, "a@g1");
  const peer = register(server, "c@g2");
  await tick();
  foreign.receive({ type: "chat", from: "a@g1", to: "h@g2", content: "cross-group" });
  peer.receive({ type: "chat", from: "c@g2", to: "h@g2", content: "same-group" });
  await until(() => t.delivered.length > 0, "the flush");
  const inbox = t.delivered.map((m) => m.content).join("\n");
  check("12: a same-group chat reaches the hub's inbox within the flush window",
    inbox.includes("same-group") && inbox.includes('From "c@g2"'), inbox);
  check("12: a cross-group chat never reaches the hub's inbox",
    !inbox.includes("cross-group"), inbox);
  check("12: the cross-group sender is told the hub does not exist",
    foreign.sent.some((f) => f.type === "error" && f.message === 'Terminal "h@g2" not found'),
    JSON.stringify(foreign.sent));
  check("12: the same-group sender gets no error",
    peer.sent.every((f) => f.type !== "error"), JSON.stringify(peer.sent));
}

{
  // Infrastructure is group-blind: the hub routes for a group it does not belong to.
  const { server } = await bootHubNamed("h@g2");
  const a = register(server, "a@g1");
  const b = register(server, "b@g1");
  await tick();
  a.receive({ type: "chat", from: "a@g1", to: "b@g1", content: "hello" });
  await tick();
  check("12: same-group clients route through a hub of another group",
    b.sent.some((f) => f.type === "chat" && f.from === "a@g1" && f.content === "hello"),
    JSON.stringify(b.sent));
  check("12: routing for a foreign group raises no error",
    a.sent.every((f) => f.type !== "error"), JSON.stringify(a.sent));
}

{
  // Cross-group between two clients: refused by the hub, invisible to the target.
  const { server } = await bootHubNamed("h@g1");
  const a = register(server, "a@g1");
  const b = register(server, "b@g2");
  await tick();
  a.receive({ type: "chat", from: "a@g1", to: "b@g2", content: "nope" });
  await tick();
  check("12: a cross-group chat between clients is refused as not found",
    a.sent.some((f) => f.type === "error" && f.message === 'Terminal "b@g2" not found'),
    JSON.stringify(a.sent));
  check("12: the cross-group target receives no chat",
    b.sent.every((f) => f.type !== "chat"), JSON.stringify(b.sent));
}

{
  // `compact_request` has its own error contract. The fake `compact()` invokes no
  // callback, so an admitted request answers nothing and only announces itself —
  // which is exactly the control that separates "refused" from "admitted".
  const { t, server } = await bootHubNamed("h@g2");
  const foreign = register(server, "a@g1");
  const peer = register(server, "c@g2");
  await tick();
  t.notes.length = 0;
  foreign.receive({ type: "compact_request", id: "req-x", from: "a@g1", to: "h@g2" });
  await tick();
  const refused = foreign.sent.find((f) => f.type === "compact_response");
  check("12: a cross-group compact_request answers ok:false reason:not_found",
    refused?.id === "req-x" && refused.ok === false &&
      refused.reason === "not_found" && refused.to === "a@g1",
    JSON.stringify(foreign.sent));
  check("12: the refused compact_request starts no compaction on the hub",
    noteCount(t, "asked this terminal to compact") === 0, JSON.stringify(t.notes));
  peer.receive({ type: "compact_request", id: "req-y", from: "c@g2", to: "h@g2" });
  await tick();
  check("12: a same-group compact_request is admitted and answers nothing yet",
    noteCount(t, "asked this terminal to compact") === 1 &&
      peer.sent.every((f) => f.type !== "compact_response"),
    `${JSON.stringify(t.notes)} ${JSON.stringify(peer.sent)}`);
}

{
  // The lens filters the metadata the model reads, not just the rendered text, so
  // status/cwd/context are populated for own and foreign names alike.
  const roster = ["a@g1", "b@g1", "c@g2", "d", "@g1", "a@g@h"];
  const since = Date.now() - 1000;
  const wire = {
    statuses: Object.fromEntries(roster.map((n) => [n, { kind: "idle", since }])),
    cwds: Object.fromEntries(roster.map((n) => [n, `C:/${n}`])),
    contexts: Object.fromEntries(roster.map((n) => [n, { tokens: 1, contextWindow: 100 }])),
  };
  const t = await bootClientNamed("a@g1", roster, wire);
  const list = await t.tool("link_list");
  const visible = ["a@g1", "b@g1", "@g1"];
  // Read the names back off the bullets: a substring test would find the plain
  // name "d" inside "idle" and pass for the wrong reason.
  const listed = (text) => text.split("\n")
    .filter((line) => line.startsWith("  \u2022 "))
    .map((line) => line.slice(4).split("  ")[0]);
  check("12: link_list text lists only the group, self marked",
    JSON.stringify(listed(list.content[0].text)) ===
      JSON.stringify(["a@g1 (you)", "b@g1", "@g1"]),
    JSON.stringify(listed(list.content[0].text)));
  check("12: details.terminals is the group in roster order",
    JSON.stringify(list.details.terminals) === JSON.stringify(visible),
    JSON.stringify(list.details.terminals));
  check("12: status, cwd and context keys are exactly the visible names",
    ["statuses", "cwds", "contexts"].every(
      (key) => JSON.stringify(Object.keys(list.details[key]).sort()) ===
        JSON.stringify([...visible].sort())),
    JSON.stringify({ s: Object.keys(list.details.statuses), c: Object.keys(list.details.cwds), x: Object.keys(list.details.contexts) }));
  const miss = await t.tool("link_send", { to: "c@g2", message: "x" });
  check("12: a send to a foreign name fails locally and suggests only the group",
    miss.details.error === "not_found" &&
      miss.content[0].text === 'Terminal "c@g2" not found. Connected: a@g1, b@g1, @g1',
    miss.content[0].text);
  const plain = await bootClientNamed("d", roster, wire);
  check("12: a plain name sees only the plain group",
    JSON.stringify((await plain.tool("link_list")).details.terminals) === JSON.stringify(["d"]),
    JSON.stringify((await plain.tool("link_list")).details.terminals));
}

{
  const roster = ["a@zebra", "b@alpha", "c@alpine", "d@alpha", "plain", "empty@", "e@g@h"];
  const t = await bootClientNamed("a@zebra", roster);
  const signal = new AbortController().signal;
  const fallback = { items: [{ value: "wrapped", label: "wrapped" }], prefix: "wrapped" };
  const calls = [];
  let appliedArgs;
  let triggerArgs;
  const applied = { lines: ["applied"], cursorLine: 0, cursorCol: 7 };
  const current = {
    getSuggestions(...args) { calls.push(args); return fallback; },
    applyCompletion(...args) { appliedArgs = args; return applied; },
    shouldTriggerFileCompletion(...args) { triggerArgs = args; return false; },
  };
  const provider = t.wrapAutocomplete(current);
  const suggest = (text, options = { signal }) =>
    provider.getSuggestions([text], 0, text.length, options);

  for (const options of [{ signal }, { signal, force: true }]) {
    const all = await suggest("/link-name x@", options);
    check(`12: group provider returns every explicit group once, sorted, force=${options.force ?? false}`,
      JSON.stringify(all) === JSON.stringify({
        items: [
          { value: "x@alpha", label: "alpha" },
          { value: "x@alpine", label: "alpine" },
          { value: "x@g@h", label: "g@h" },
          { value: "x@zebra", label: "zebra" },
        ],
        prefix: "x@",
      }), JSON.stringify(all));
  }
  const filtered = await suggest("/link-name x@al");
  check("12: group provider narrows by the typed prefix",
    JSON.stringify(filtered) === JSON.stringify({
      items: [{ value: "x@alpha", label: "alpha" }, { value: "x@alpine", label: "alpine" }],
      prefix: "x@al",
    }), JSON.stringify(filtered));

  // Pi trims before the command, but keeps argument text after its first space.
  // Only the cursor line before the cursor participates in completion.
  const line = "  /link-name  build lead@g@ignored";
  const nested = await provider.getSuggestions(["/other", line], 1, line.indexOf("ignored"), { signal });
  check("12: group provider uses the first @ and preserves Pi's argument as prefix",
    JSON.stringify(nested) === JSON.stringify({
      items: [{ value: " build lead@g@h", label: "g@h" }],
      prefix: " build lead@g@",
    }), JSON.stringify(nested));

  async function checkDelegation(label, text) {
    calls.length = 0;
    const args = [[text], 0, text.length, { signal, force: true }];
    const result = await provider.getSuggestions(...args);
    check(`12: group provider delegates ${label} unchanged`,
      result === fallback && calls.length === 1 && calls[0].length === args.length &&
        calls[0].every((arg, i) => arg === args[i]));
  }
  await checkDelegation("no matching group (exact case)", "/link-name x@AL");
  await checkDelegation("an argument without @", "/link-name plain");
  await checkDelegation("another command", "/other x@");
  await t.cmd("link-disconnect");
  await checkDelegation("a disconnected terminal", "/link-name x@");

  const applyArgs = [["/link-name x@"], 0, 13, { value: "x@alpha", label: "alpha" }, "x@"];
  check("12: group provider delegates applyCompletion unchanged",
    provider.applyCompletion(...applyArgs) === applied && appliedArgs.length === applyArgs.length &&
      appliedArgs.every((arg, i) => arg === applyArgs[i]));
  const trigger = [["/link-name x@"], 0, 13];
  check("12: group provider delegates shouldTriggerFileCompletion unchanged",
    provider.shouldTriggerFileCompletion(...trigger) === false && triggerArgs.length === trigger.length &&
      triggerArgs.every((arg, i) => arg === trigger[i]));
  check("12: link-name has no redundant command argument completion",
    t.commands.get("link-name").getArgumentCompletions === undefined);
}

{
  // The collision suffix moves the local part, never the group. `@g` and `a@g@h`
  // are the inputs that kill `lastIndexOf` and an `at > 0` boundary.
  const { server } = await bootHubNamed("hub@x");
  const collisions = [
    ["archon@pi-link", "archon-2@pi-link"],
    ["a@", "a-2@"],
    ["@g", "-2@g"],
    ["a@g@h", "a-2@g@h"],
    ["builder", "builder-2"],
  ];
  for (const [requested, expected] of collisions) {
    register(server, requested);
    const second = register(server, requested);
    await tick();
    check(`12: a collision on "${requested}" suffixes the local part into "${expected}"`,
      second.sent.find((f) => f.type === "welcome")?.name === expected,
      JSON.stringify(second.sent.find((f) => f.type === "welcome")));
  }
}

{
  // Toasts follow the group of the name they announce.
  const t = await bootClientNamed("a@g1", ["a@g1"]);
  const socket = t.sockets()[0];
  t.notes.length = 0;
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "terminal_joined", name: "x@g2", terminals: ["a@g1", "x@g2"],
  })));
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "terminal_left", name: "x@g2", terminals: ["a@g1"],
  })));
  await tick();
  check("12: another group's join and leave are silent",
    t.notes.length === 0, JSON.stringify(t.notes));
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "terminal_joined", name: "y@g1", terminals: ["a@g1", "y@g1"],
  })));
  socket.emit("message", Buffer.from(JSON.stringify({
    type: "terminal_left", name: "y@g1", terminals: ["a@g1"],
  })));
  await tick();
  check("12: the own group's join and leave are announced",
    noteCount(t, '"y@g1" joined the link') === 1 &&
      noteCount(t, '"y@g1" left the link') === 1, JSON.stringify(t.notes));
}

{
  // The lens reads the current name: renaming the same hub instance moves its view.
  const { t, server } = await bootHubNamed("h@g2");
  register(server, "p@g1");
  register(server, "q@g2");
  await tick();
  check("12: the hub sees itself and its own group before the rename",
    JSON.stringify((await t.tool("link_list")).details.terminals) ===
      JSON.stringify(["h@g2", "q@g2"]),
    JSON.stringify((await t.tool("link_list")).details.terminals));
  await t.cmd("link-name", "h@g1");
  await tick();
  const after = await t.tool("link_list");
  check("12: after the rename the same instance sees its new group only",
    JSON.stringify(after.details.terminals) === JSON.stringify(["h@g1", "p@g1"]) &&
      after.details.self === "h@g1",
    JSON.stringify(after.details));
  check("12: neither the old self name nor the old group survives in the text",
    !after.content[0].text.includes("h@g2") && !after.content[0].text.includes("q@g2"),
    after.content[0].text);
}

// ── 13. One roster map set: nothing survives the network it came from ───────

{
  // A client welcomed with a fully populated network, which then goes away and
  // leaves it as the hub. Dropping the roster would not prove cleanup: the maps
  // are what `welcome` and `/status` actually read.
  const since = Date.now() - 5_000;
  const t = await bootClientNamed("c", ["c", "p", "q"], {
    statuses: { p: { kind: "thinking", since }, q: { kind: "idle", since } },
    cwds: { p: "C:/old-p", q: "C:/old-q" },
    contexts: { p: { tokens: 1, contextWindow: 10 }, q: { tokens: 2, contextWindow: 20 } },
  });
  // The old hub saw thinking, but the run settles while there is no hub.
  await t.emit("agent_start");
  const socket = t.sockets()[0];
  check("13: the client published thinking to the old hub",
    socket.sent.at(-1).status?.kind === "thinking", JSON.stringify(socket.sent));
  peerClose(socket);
  await t.emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
  await t.emit("agent_settled");
  await until(() => t.sockets().length === 2, "the reconnect dial", RECONNECT_CEILING_MS);
  failDial(t.sockets()[1]);
  await until(() => t.servers().length === 1, "the hub attempt");
  const server = t.servers()[0];
  const http = t.httpServers()[0];
  http.emit("listening");
  await tick();
  check("13: the client that lost its hub is promoted", (await t.role()) === "hub");

  // `p` registers again, this time with nothing to report.
  const p = register(server, "p");
  await tick();
  const pWelcome = p.sent.find((f) => f.type === "welcome");
  check("13: p sees the promoted hub as idle in its welcome", pWelcome.statuses.c.kind === "idle", JSON.stringify(pWelcome));
  await t.emit("agent_start");
  check("13: the old hub's last status does not suppress thinking on the new link",
    p.sent.some((f) => f.type === "status_update" && f.name === "c" && f.status.kind === "thinking"),
    JSON.stringify(p.sent));
  const carriesOld = (record) => ["p", "q"].some((name) => name in (record ?? {}));
  check("13: the promoted hub welcomes p with no snapshot from the lost network",
    !carriesOld(pWelcome.statuses) && !carriesOld(pWelcome.cwds) &&
      !carriesOld(pWelcome.contexts), JSON.stringify(pWelcome));
  const pRow = getStatus(http).body.terminals.find((e) => e.name === "p");
  check("13: /status reports p as unknown, not as its previous self",
    !("status" in pRow) && !("cwd" in pRow) && pRow.context === null, JSON.stringify(pRow));

  // `r` registers with metadata: its own snapshot must not be echoed back to it,
  // and the hub must still learn it — through its own `terminal_joined` delivery.
  const r = fakeIncoming();
  server.emit("connection", r);
  r.receive({
    type: "register", name: "r", cwd: "C:/r", context: { tokens: 3, contextWindow: 30 },
  });
  await tick();
  const rWelcome = r.sent.find((f) => f.type === "welcome");
  check("13: the newcomer's own cwd and context are absent from its welcome",
    !("r" in rWelcome.cwds) && !("r" in rWelcome.contexts), JSON.stringify(rWelcome));
  const listed = await t.tool("link_list");
  check("13: the hub records the newcomer's cwd from its own join delivery",
    listed.details.cwds.r === "C:/r", JSON.stringify(listed.details));
  r.receive({ type: "status_update", status: { kind: "thinking", since } });
  await tick();
  check("13: a status reported to the hub is read back from the one map set",
    getStatus(http).body.terminals.find((e) => e.name === "r")?.status === "thinking",
    JSON.stringify(getStatus(http).body.terminals));

  // The same name reconnects with nothing to report: the old entries are gone.
  r.close();
  await tick();
  const r2 = register(server, "r");
  await tick();
  const r2Welcome = r2.sent.find((f) => f.type === "welcome");
  check("13: a re-registering name inherits nothing from its previous connection",
    !("r" in r2Welcome.statuses) && !("r" in r2Welcome.cwds) && !("r" in r2Welcome.contexts),
    JSON.stringify(r2Welcome));
  const r2Row = getStatus(http).body.terminals.find((e) => e.name === "r");
  check("13: /status reports the reconnected name as unknown",
    !("status" in r2Row) && !("cwd" in r2Row) && r2Row.context === null, JSON.stringify(r2Row));
}

// ── 14. Snapshot records keep every accepted name ───────────────────────────

{
  // Names are keys of the snapshot records. On a plain `{}`, assigning the
  // accepted name `__proto__` hits the inherited setter and the entry vanishes.
  const { t, server } = await bootHub();
  const proto = fakeIncoming();
  server.emit("connection", proto);
  proto.receive({ type: "register", name: "__proto__", cwd: "C:/proto" });
  proto.receive({
    type: "status_update", status: { kind: "thinking", since: 1 }, context: { tokens: 5, contextWindow: 50 },
  });
  await tick();
  const keepsProto = (records) => ["statuses", "cwds", "contexts"].every(
    (field) => Object.hasOwn(records[field], "__proto__"),
  );
  const welcome = register(server, "observer").sent.find((f) => f.type === "welcome");
  check("14: welcome carries __proto__'s status, cwd and context",
    keepsProto(welcome) && welcome.cwds.__proto__ === "C:/proto" &&
      welcome.statuses.__proto__.kind === "thinking" && welcome.contexts.__proto__.tokens === 5,
    JSON.stringify(welcome));
  const { details } = await t.tool("link_list");
  check("14: link_list details carry __proto__'s status, cwd and context",
    keepsProto(details) && details.cwds.__proto__ === "C:/proto" && details.contexts.__proto__.tokens === 5,
    JSON.stringify(details));
}

// ── 15. A hub's own link_compact reports through its inbox ──────────────────

{
  // The hub reaches its targets directly and hears a departure by self-delivering
  // the terminal_left it broadcasts, so both paths differ from a client's.
  const { t, server, self } = await bootHub();
  const a = register(server, "a");
  const b = register(server, "b");
  await tick();
  const sent = await t.tool("link_compact", { to: "a" });
  const id = sent.details.id;
  const frame = a.sent.find((f) => f.type === "compact_request");
  check("15: the hub's call returns at once with the ID it routed",
    frame?.id === id && frame.from === self && sent.content[0].text.includes(`[${id}]`),
    JSON.stringify({ sent, frame }));
  a.receive({ type: "compact_response", id, from: "a", to: self, ok: true });
  const { id: leftId } = (await t.tool("link_compact", { to: "b" })).details;
  peerClose(b);
  await new Promise((resolve) => setTimeout(resolve, 300)); // one batching window
  const linkBatches = t.delivered.filter((m) => m.customType === "link");
  check("15: the routed answer and the departure arrive as inbox lines",
    linkBatches.length === 1 &&
      linkBatches[0].content ===
        `[Link: 2 message(s) received]\n\nlink_compact "a" [${id}]: compacted\n\n` +
          `link_compact "b" [${leftId}]: left the link before answering; result unknown`,
    JSON.stringify(linkBatches));
}

// ── 16. One establishment warning per outage ───────────────────────────────

const establishmentWarnings = (t) =>
  t.warnings.filter((message) => message.startsWith("Could not join or host"));

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the startup dial");
  const first = t.cmd("link-connect"); // observe the same startup attempt
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the first bind");
  const error = Object.assign(new Error("listen EACCES: permission denied 127.0.0.1:9900"), {
    code: "EACCES",
  });
  failBind(t.servers()[0], error);
  await first;
  const warnings = establishmentWarnings(t);
  check("16a: a double failure warns once with the port, EACCES reason and retry",
    t.notes.length === 1 && warnings.length === 1 &&
      warnings[0] === "Could not join or host the link on :9900 (permission denied); retrying...",
    JSON.stringify(t.notes));

  await until(() => t.sockets().length === 2, "the automatic retry", RECONNECT_CEILING_MS);
  failDial(t.sockets()[1]);
  await until(() => t.servers().length === 2, "the retry bind");
  failBind(t.servers()[1]);
  await tick();
  check("16a: another failed retry does not repeat the warning",
    t.notes.length === 1 && establishmentWarnings(t).length === 1, JSON.stringify(t.notes));

  await until(() => t.sockets().length === 3, "the recovery dial", RECONNECT_CEILING_MS);
  const recovered = t.sockets()[2];
  recovered.emit("open");
  recovered.emit("message", Buffer.from(JSON.stringify({
    type: "welcome", name: "recovered", terminals: ["recovered"],
  })));
  await tick();
  check("16a: a retry can still establish the client",
    (await t.role()) === "client" && noteCount(t, "Joined the link") === 1,
    JSON.stringify(t.notes));
  // A late error from an old failed listener must not use up the next outage's warning.
  t.servers()[0].emit("error", new Error("stale bind error"));
  await tick();
  check("16a: a stale bind error after recovery stays silent",
    establishmentWarnings(t).length === 1, JSON.stringify(t.notes));

  peerClose(recovered);
  await until(() => t.sockets().length === 4, "the new outage's dial", RECONNECT_CEILING_MS);
  failDial(t.sockets()[3]);
  await until(() => t.servers().length === 3, "the new outage's bind");
  const nextError = Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:9900"), {
    code: "EADDRINUSE",
  });
  failBind(t.servers()[2], nextError);
  await tick();
  check("16a: establishment resets the warning for a new outage (EADDRINUSE wording)",
    establishmentWarnings(t).length === 2 &&
      establishmentWarnings(t)[1] === "Could not join or host the link on :9900 (port is in use); retrying...",
    JSON.stringify(t.notes));
  await t.emit("session_shutdown", { reason: "quit" });
}

{
  const t = await boot().start();
  const first = t.cmd("link-connect");
  failDial(t.sockets()[0]);
  await until(() => t.servers().length === 1, "the manual connect bind");
  failBind(t.servers()[0]);
  await first;
  check("16b: a manual connect double failure warns once",
    establishmentWarnings(t).length === 1, JSON.stringify(t.notes));

  await t.cmd("link-disconnect");
  const next = t.cmd("link-connect");
  failDial(t.sockets()[1]);
  await until(() => t.servers().length === 2, "the next manual connect bind");
  failBind(t.servers()[1]);
  await next;
  check("16b: explicit disconnect resets the warning even while the port stays unavailable",
    establishmentWarnings(t).length === 2, JSON.stringify(t.notes));
  await t.emit("session_shutdown", { reason: "quit" });
}

{
  // Cancel both before the listen error and after it, before runAttempt resumes.
  // Neither the cancelled result nor a stale callback may warn for its successor.
  for (const timing of ["before error", "after error"]) {
    const t = await boot().start();
    const first = t.cmd("link-connect");
    failDial(t.sockets()[0]);
    await until(() => t.servers().length === 1, "the cancellable bind");
    const stale = t.servers()[0];
    if (timing === "after error") failBind(stale);
    const cancelled = t.cmd("link-disconnect");
    if (timing === "before error") stale.emit("error", new Error("cancelled bind error"));
    await Promise.all([first, cancelled]);
    check(`16c: cancelling ${timing} suppresses the failed attempt's warning`,
      establishmentWarnings(t).length === 0, JSON.stringify(t.notes));

    const next = t.cmd("link-connect");
    failDial(t.sockets()[1]);
    await until(() => t.servers().length === 2, "the successor bind");
    stale.emit("error", new Error("superseded bind error"));
    await tick();
    check(`16c: ${timing}: the superseded listener stays silent`,
      establishmentWarnings(t).length === 0, JSON.stringify(t.notes));
    const error = new Error("listen EINVAL: successor cannot bind");
    failBind(t.servers()[1], error);
    await next;
    check(`16c: ${timing}: only the current attempt warns with its own fallback error`,
      establishmentWarnings(t).length === 1 &&
        establishmentWarnings(t)[0] ===
          `Could not join or host the link on :9900 (${error.message}); retrying...`,
      JSON.stringify(t.notes));
    await t.emit("session_shutdown", { reason: "quit" });
  }
}

// ── 17. Client frames belong to the hub that accepted the socket ───────────

for (const phase of ["disconnected", "replacement hub"]) {
  const { t, server: oldServer, self } = await bootHub();
  const stale = register(oldServer, "stale-peer");
  // Hold the close handshake: buffered frames may arrive while the socket is CLOSING.
  stale.close = () => { stale.closed = true; stale.readyState = 2; };
  const unregistered = fakeIncoming();
  oldServer.emit("connection", unregistered);
  check(`17: ${phase}: the original hub accepted the registered peer`,
    stale.sent.some((f) => f.type === "welcome"));
  await t.cmd("link-disconnect");

  async function reconnectHub() {
    const connected = t.cmd("link-connect");
    failDial(t.sockets()[1]);
    await until(() => t.servers().length === 2, "the replacement hub");
    t.httpServers()[1].emit("listening");
    await connected;
  }
  if (phase === "replacement hub") await reconnectHub();

  const notesBefore = t.notes.length;
  const statusBefore = t.status();
  stale.receive({
    type: "status_update", status: { kind: "thinking", since: 1 },
    context: { tokens: 999, contextWindow: 1000 },
  });
  unregistered.receive({
    type: "register", name: "late-join", cwd: "C:/stale",
    context: { tokens: 888, contextWindow: 1000 },
  });
  stale.receive({ type: "chat", to: self, content: "stale hub message" });
  // Let any incorrectly queued chat reach the ordinary 200 ms inbox flush.
  await new Promise((resolve) => setTimeout(resolve, 250));
  check(`17: ${phase}: the old socket gets no welcome`, unregistered.sent.length === 0,
    JSON.stringify(unregistered.sent));
  check(`17: ${phase}: stale frames do not change the UI or notify`,
    t.status() === statusBefore && t.notes.length === notesBefore, JSON.stringify(t.notes));
  check(`17: ${phase}: stale chat is not delivered`, t.delivered.length === 0,
    JSON.stringify(t.delivered));

  if (phase === "disconnected") await reconnectHub();
  // A fresh client's welcome exposes the full metadata maps, including entries
  // hidden by link_list's roster filter. A first register must still be accepted.
  const observer = register(t.servers()[1], "observer");
  const welcome = observer.sent.find((f) => f.type === "welcome");
  check(`17: ${phase}: only the new hub and its new client are in the roster`,
    welcome.terminals.length === 2 && welcome.terminals.includes(self) &&
      welcome.terminals.includes("observer"), JSON.stringify(welcome.terminals));
  check(`17: ${phase}: old frames leave no status, cwd or context in the new hub`,
    ["stale-peer", "late-join"].every((name) =>
      !(name in welcome.statuses) && !(name in welcome.cwds) && !(name in welcome.contexts)),
    JSON.stringify(welcome));
  await t.emit("session_shutdown", { reason: "quit" });
}

// ── 18. Routing requires an open target; orphan answers stay silent ────────

{
  const { t, server, self } = await bootHub();
  const target = register(server, "closing");
  const sender = register(server, "sender");
  target.readyState = 2; // CLOSING: still in the roster until its close event.
  const targetBefore = target.sent.length;
  check("18: the closing target still passes the roster lookup",
    (await t.tool("link_list")).details.terminals.includes("closing"));

  const sent = await t.tool("link_send", { to: "closing", message: "cannot hand off" });
  check("18: hub link_send reports the target connection is not open",
    sent.details.error === "not_delivered" && sent.content[0].text ===
      'Failed to send to "closing": target connection is not open', JSON.stringify(sent));
  check("18: hub link_send never calls send on the closing target",
    target.sent.length === targetBefore, JSON.stringify(target.sent));

  const compact = await t.tool("link_compact", { to: "closing" });
  const id = compact.details.id;
  check("18: a compact request answered in this stack still returns its notification ID",
    typeof id === "string" && !compact.details.error && compact.content[0].text.includes(`[${id}]`),
    JSON.stringify(compact));
  check("18: hub link_compact never calls send on the closing target",
    target.sent.length === targetBefore, JSON.stringify(target.sent));

  const senderBefore = sender.sent.length;
  sender.receive({ type: "chat", to: "closing", content: "client chat" });
  sender.receive({ type: "compact_request", id: "client-to-closing", to: "closing" });
  const replies = sender.sent.slice(senderBefore);
  const chatError = replies.find((f) => f.type === "error");
  const compactError = replies.find((f) => f.type === "compact_response");
  check("18: client chat to a closing target keeps the wire error",
    chatError?.message === 'Terminal "closing" not found', JSON.stringify(replies));
  check("18: client compact_request to a closing target keeps the not_found response",
    compactError?.id === "client-to-closing" && compactError.from === self &&
      compactError.to === "sender" && compactError.ok === false && compactError.reason === "not_found",
    JSON.stringify(replies));
  check("18: neither client request is handed to the closing socket",
    target.sent.length === targetBefore, JSON.stringify(target.sent));

  await new Promise((resolve) => setTimeout(resolve, 300));
  check("18: the hub's compact failure arrives once through its inbox",
    t.delivered.length === 1 && t.delivered[0].content ===
      `[Link: 1 message(s) received]\n\nlink_compact "closing" [${id}]: not done: target not found`,
    JSON.stringify(t.delivered));
  const deliveredBefore = t.delivered.length;
  await t.cmd("link-disconnect");
  await new Promise((resolve) => setTimeout(resolve, 300));
  check("18: the synchronous answer leaves no pending request to report at disconnect",
    t.delivered.length === deliveredBefore, JSON.stringify(t.delivered));
}

for (const state of ["open", "departed", "renamed", "closing"]) {
  const { t, server } = await bootHub();
  const requester = register(server, "requester");
  const responder = register(server, "responder");
  requester.receive({ type: "compact_request", id: "answer", to: "responder" });
  check(`18: ${state}: the request reaches the open compact target`,
    responder.sent.some((f) => f.type === "compact_request" && f.id === "answer"));

  if (state === "departed" || state === "renamed") requester.close();
  if (state === "closing") requester.readyState = 2;
  // Client renaming reconnects under the new name; the outstanding answer still
  // names the original requester, not its replacement identity.
  const replacement = state === "renamed" ? register(server, "renamed-requester") : null;
  const replacementBefore = replacement?.sent.length;
  const requesterBefore = requester.sent.length;
  const responderBefore = responder.sent.length;
  responder.receive({ type: "compact_response", id: "answer", to: "requester", ok: true });

  const answers = requester.sent.slice(requesterBefore);
  check(`18: ${state}: the compact response only reaches an open requester`,
    state === "open"
      ? answers.length === 1 && answers[0].type === "compact_response" &&
        answers[0].id === "answer" && answers[0].from === "responder" && answers[0].ok === true
      : answers.length === 0 && replacement?.sent.length === replacementBefore,
    JSON.stringify({ answers, replacement: replacement?.sent }));
  check(`18: ${state}: the compact target receives no error for its answer`,
    responder.sent.length === responderBefore, JSON.stringify(responder.sent.slice(responderBefore)));
  await t.emit("session_shutdown", { reason: "quit" });
}

// ── 19. Consistent notification wording ────────────────────────────────────

{
  const t = await boot({ link: true }).start();
  await until(() => t.sockets().length === 1, "the client dial");
  const clientSocket = t.sockets()[0];
  clientSocket.emit("open");
  clientSocket.emit("message", Buffer.from(JSON.stringify({
    type: "welcome", name: "worker", terminals: ["hub", "worker"],
  })));
  await tick();

  clientSocket.emit("message", Buffer.from(JSON.stringify({
    type: "error", message: 'Terminal "ghost" not found',
  })));
  check("19: hub error toast drops the redundant Link: prefix",
    t.errors.length === 1 && t.errors[0] === 'Terminal "ghost" not found',
    JSON.stringify(t.errors));

  const beforeEmpty = t.notes.length;
  await t.cmd("link-name");
  check("19: /link-name with no argument or session name uses the concise format",
    t.notes.slice(beforeEmpty).includes(
      'No session name set (current name: "worker"); use /link-name <name>',
    ),
    JSON.stringify(t.notes.slice(beforeEmpty)));

  const beforeRename = t.notes.length;
  await t.cmd("link-name", "researcher");
  check("19: client /link-name reconnect toast stays concise and keeps requesting wording",
    t.notes.slice(beforeRename).includes('Reconnecting; requesting "researcher"...'),
    JSON.stringify(t.notes.slice(beforeRename)));
  check("19: local identity still waits for the hub's authoritative welcome",
    (await readName(t)) === "worker",
    JSON.stringify(t.notes));

  await t.emit("session_shutdown", { reason: "quit" });
}

// ── Teardown: every instance closes its own transports and timers ───────────

for (const { t, ctx } of booted) await t.emit("session_shutdown", { reason: "quit" }, ctx);

const stillOpen = (transports) =>
  transports
    .map((transport, index) => ({ transport, index }))
    .filter(({ transport }) => !peerEnded.has(transport) && !transport.closed)
    .map(({ index }) => index);
const leakedSockets = stillOpen(wsStub.sockets);
const leakedServers = stillOpen(wsStub.servers);
// An unclosed http server is the one leak that outlives the process's usefulness:
// it squats :9900 and no other terminal can ever become hub.
const leakedHttp = stillOpen(httpStub.httpServers);
check(
  `teardown: pi-link closed every transport it held (${wsStub.sockets.length} sockets, ${wsStub.servers.length} servers, ${httpStub.httpServers.length} http)`,
  leakedSockets.length === 0 && leakedServers.length === 0 && leakedHttp.length === 0,
  `still open: sockets ${JSON.stringify(leakedSockets)} servers ${JSON.stringify(leakedServers)} http ${JSON.stringify(leakedHttp)}`,
);

console.log(`\n\nPassed: ${pass}`);
console.log(`Failed: ${fail}`);
for (const f of failures) console.log("  - " + f);
process.exitCode = fail === 0 ? 0 : 1;
