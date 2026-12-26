#!/usr/bin/env node

// Behavior tests for the incoming-message renderer (collapsed messages keep the
// first six *visual* rows and gain a hint; expanded ones render exactly as before),
// the outgoing link_send / link_compact tool-call renderers (collapsed to a normalized
// 60-character preview, expanded to the original text), and link_list result colors.
//
// The renderer registered by the real extension is captured and called directly.
// Pi's `Text` is stubbed with a controlled component whose `render(width)` returns
// width-dependent rows, which is what proves our seam: we slice rendered rows at
// the supplied width rather than splitting the raw string on newlines. The stub
// deliberately does not reimplement Pi's wrapping algorithm — how a paragraph
// breaks is Pi's business, and the checks below never assert on it. Where the real
// pi-tui is installed, a final block repeats the load-bearing claims against the
// genuine `Text` and reports whether it ran.
//
// Only the /link command checks connect, through an in-memory WebSocket stub.
// No socket is dialled or port bound.
//
// Usage: node test/message-renderer-test.mjs
// Requires Node 22.18+ or 24+ (module.registerHooks and TypeScript type stripping).

import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const INDEX_URL = pathToFileURL(join(HERE, "..", "index.ts")).href;

// Controlled stand-ins for Pi's Text and Box. Text rows depend on the width they are
// rendered at, so a single long logical line becomes several rows as it would on screen.
// Box reproduces only the structure this extension depends on — the width it hands its
// child, the padding rows, and invalidate delegation — and marks the background instead
// of painting it. It is NOT a model of Pi's real ANSI background algorithm; block 9
// exercises the genuine installed components.
const TUI_STUB = `
export class Text {
  constructor(text = "", paddingX = 1, paddingY = 1) {
    this.text = text;
    this.paddingX = paddingX;
    this.paddingY = paddingY;
    this.renders = [];
    this.invalidated = 0;
  }
  setText(text) { this.text = text; }
  invalidate() { this.invalidated++; }
  render(width) {
    this.renders.push(width);
    if (this.text === "") return [];
    const rows = [];
    for (const line of this.text.split("\\n")) {
      for (let i = 0; i < Math.max(line.length, 1); i += width) {
        rows.push(line.slice(i, i + width));
      }
    }
    return rows;
  }
}

export class Box {
  constructor(paddingX = 1, paddingY = 1, bgFn) {
    this.paddingX = paddingX;
    this.paddingY = paddingY;
    this.bgFn = bgFn;
    this.children = [];
    this.childWidths = [];
    this.invalidated = 0;
  }
  addChild(child) { this.children.push(child); }
  invalidate() {
    this.invalidated++;
    for (const child of this.children) child.invalidate?.();
  }
  render(width) {
    if (this.children.length === 0) return [];
    // Mirrors Pi's Box: the child never sees the full width, only what padding leaves.
    const contentWidth = Math.max(1, width - this.paddingX * 2);
    const leftPad = " ".repeat(this.paddingX);
    const childLines = [];
    for (const child of this.children) {
      this.childWidths.push(contentWidth);
      for (const line of child.render(contentWidth)) childLines.push(leftPad + line);
    }
    if (childLines.length === 0) return [];
    const bg = (line) => (this.bgFn ? this.bgFn(line) : line);
    return [
      ...Array.from({ length: this.paddingY }, () => bg("")),
      ...childLines.map(bg),
      ...Array.from({ length: this.paddingY }, () => bg("")),
    ];
  }
}
`;

const STUBS = {
  "@earendil-works/pi-coding-agent": `
    export const VERSION = "0.85.0";
    // Mirrors the installed keyHint, which is theme.fg("dim", keys) + theme.fg("muted",
    // description); every installed theme.fg span opens a FOREGROUND SELECTOR and closes
    // it with a bare foreground reset (\`\${ansi}\${text}\\x1b[39m\`). 90m stands in for the
    // configured colour: what matters is that 39m ends it, which is why punctuation
    // appended after a hint renders in the default foreground.
    export const keyHint = (id, description) => \`\\x1b[90m<\${id}:\${description}>\\x1b[39m\`;
    // The binding is mutable so one suite can move between bound, rebound and unbound
    // without rebuilding anything: the renderer must resolve it on every render rather
    // than snapshot it when the component is constructed. Unbound is the empty string,
    // which is what the installed formatKeys returns for a keybinding with no keys.
    let expandKeys = "ctrl+e";
    export const setExpandKeys = (keys) => { expandKeys = keys; };
    export const keyText = (id) => (id === "app.tools.expand" ? expandKeys : "ctrl+x");
  `,
  "@earendil-works/pi-tui": TUI_STUB,
  typebox: `export const Type = {
    Object: () => ({}), String: () => ({}), Optional: (s) => s,
  };`,
  ws: `
    import { EventEmitter } from "node:events";
    export class WebSocket extends EventEmitter {
      constructor() { super(); WebSocket.client = this; }
      send() {}
      close() {}
    }
    export class WebSocketServer {}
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

const { Text, Box } = await import("@earendil-works/pi-tui");
const createExtension = (await import(INDEX_URL)).default;
// The same stub module instance the extension imported, so moving the binding here is
// exactly what a user rebinding or clearing app.tools.expand does.
const { setExpandKeys } = await import("@earendil-works/pi-coding-agent");

// ── Harness ─────────────────────────────────────────────────────────────────

// `fg`/`bg` mark their role so styling is observable without asserting on real ANSI.
const theme = {
  fg: (role, text) => `{${role}}${text}`,
  bg: (role, text) => `{bg:${role}}${text}`,
  bold: (text) => text,
};
const BG = "{bg:customMessageBg}";

let renderer;
const tools = new Map();
const api = {
  registerFlag() {},
  getFlag: () => false,
  on() {},
  // Capture the production tool definitions so the outgoing renderers under test are the
  // real registered ones, not a copy that could drift from the shipped code.
  registerTool(definition) { tools.set(definition.name, definition); },
  registerCommand() {},
  registerMessageRenderer(type, fn) { if (type === "link") renderer = fn; },
  appendEntry() {},
  getSessionName: () => undefined,
  setSessionName() {},
  sendMessage() {},
};
createExtension(api);

const component = (content, { expanded = false, details, outputPad = 0 } = {}) =>
  renderer({ content, details, customType: "link" }, { expanded, outputPad }, theme);

// The renderer returns a Box, so `render` strips that frame: one background row above
// and below, and outputPad columns of left padding. Every assertion below therefore
// keeps speaking about CONTENT rows, exactly as it did before the panel was added —
// which is also the point of the six-row budget: the frame sits outside it.
const unframe = (rows, outputPad) =>
  rows.slice(1, -1).map((row) => row.replace(BG, "").slice(outputPad));

const render = (content, options = {}) =>
  unframe(
    component(content, options).render(options.width ?? 40),
    options.outputPad ?? 0,
  );

const lines = (n, prefix = "line") =>
  Array.from({ length: n }, (_, i) => `${prefix}${i + 1}`).join("\n");

// The hint may wrap, so it is matched against the joined rows: a row boundary can
// fall anywhere inside the phrase, exactly as it would on a narrow screen.
const hasHint = (rows) => rows.join("").includes("more lines");
const hidden = (rows) => Number(rows.join("").match(/\((\d+) more lines/)?.[1]);

let pass = 0;
let fail = 0;
const failures = [];

function check(label, ok, detail = "") {
  if (ok) { pass++; process.stdout.write("."); return; }
  fail++;
  failures.push(`${label}${detail ? `\n  ${detail}` : ""}`);
  process.stdout.write("F");
}

check("renderer: the extension registers a renderer for the link type", typeof renderer === "function");

// ── 1. Expanded renders exactly what it always did ──────────────────────────

{
  const long = lines(30);
  const rows = render(long, { expanded: true });
  const expected = new Text(
    `{accent}⚡ ` + `{text}${long}`,
    0,
    0,
  ).render(40);
  check("1: expanded output equals the plain full-content Text",
    JSON.stringify(rows) === JSON.stringify(expected),
    `got ${rows.length} rows, expected ${expected.length}`);
  check("1: expanded shows every row, no hint",
    rows.length === 30 && !hasHint(rows));
}

{
  // A batched delivery is one message whose content carries several blocks. Its
  // header already says where it came from, so no `[link]` label precedes it.
  const batch = `[Link: 2 message(s) received]\n\nFrom "a":\nfirst\n\nFrom "b":\nsecond`;
  const rows = render(batch, { expanded: true, details: { batched: true, count: 2 } });
  const expected = new Text(`{accent}⚡ ` + `{text}${batch}`, 0, 0).render(40);
  check("1: an expanded batch opens with its header, not a [link] label",
    JSON.stringify(rows) === JSON.stringify(expected));
}

{
  // A historical message restored from a session: same path, no new data needed.
  const rows = render("restored", { expanded: true, details: { from: "sol" } });
  check("1: expanded historical message keeps details.from attribution",
    rows.join("").includes("[sol]"), rows.join("|"));
}

// ── 2. The six-row budget and its boundaries ────────────────────────────────

{
  const rows = render(lines(3));
  check("2: three rows render whole", rows.length === 3);
  check("2: three rows carry no hint", !hasHint(rows), rows.join("|"));
}

{
  const rows = render(lines(6));
  check("2: exactly six rows render whole", rows.length === 6, `got ${rows.length}`);
  check("2: exactly six rows carry no hint", !hasHint(rows), rows.join("|"));
}

{
  const rows = render(lines(7));
  // The budget covers content only: the hint itself may occupy more than one row
  // at a narrow width, so the assertion is on the content prefix, not the total.
  check("2: seven rows keep exactly six content rows",
    rows.slice(0, 6).join("|").includes("line6") && !rows.slice(0, 6).join("|").includes("line7"),
    rows.slice(0, 6).join("|"));
  check("2: everything after the sixth row is hint",
    rows.slice(6).length >= 1 && rows.slice(6).every((r) => !r.includes("line7")),
    rows.slice(6).join("|"));
  check("2: seven rows report one hidden row", hidden(rows) === 1, rows.join("|"));
}

// ── 3. Hidden count and the keybinding hint ─────────────────────────────────

{
  const rows = render(lines(30));
  check("3: thirty rows keep six", rows.slice(0, 6).length === 6 && rows[5].includes("line6"));
  check("3: the hint reports the exact hidden count", hidden(rows) === 24, rows.join("|"));
  check("3: the hint resolves the binding through keyHint",
    rows.join("").includes("<app.tools.expand:to expand>"), rows.join("|"));
  check("3: the hint is dimmed, not plain", rows.join("").includes("{muted}... ("), rows.join("|"));
}

// ── 4. Width changes are respected by the same component ────────────────────

{
  // One logical line, no newlines at all: raw-line counting would call this 1 row.
  const single = "x".repeat(2000);
  const wide = render(single, { width: 100 });
  const narrow = render(single, { width: 20 });
  check("4: a long single line is collapsed, not counted as one raw line",
    hasHint(wide), `${wide.length} rows`);
  check("4: a narrower width hides more rows",
    hidden(narrow) > hidden(wide), `narrow=${hidden(narrow)} wide=${hidden(wide)}`);

  // The same component instance, queried twice: the second answer must be current.
  const c = component(single);
  const first = unframe(c.render(100), 0);
  const second = unframe(c.render(20), 0);
  check("4: the same component re-renders for a new width",
    JSON.stringify(first) !== JSON.stringify(second));
  check("4: each render reports the count for the width it was asked about",
    JSON.stringify(second) === JSON.stringify(narrow), second.join("|"));
  check("4: re-rendering at the original width restores the original answer",
    JSON.stringify(unframe(c.render(100), 0)) === JSON.stringify(first));
}

// ── 5. Invalidation and degenerate input ────────────────────────────────────

{
  const c = component(lines(30));
  c.render(40); // creates the hint, so both children exist to be invalidated
  const before = Text.prototype.invalidate;
  let invalidated = 0;
  Text.prototype.invalidate = function patched() { invalidated++; return before.call(this); };
  c.invalidate();
  Text.prototype.invalidate = before;
  check("5: invalidate is forwarded to the content and the hint", invalidated === 2, `calls=${invalidated}`);
}

{
  const c = component(lines(3));
  check("5: invalidate is safe before the hint has ever been built",
    (() => { try { c.invalidate(); return true; } catch { return false; } })());
}

{
  const rows = render("");
  check("5: empty content renders the attribution row only", rows.length === 1, rows.join("|"));
  check("5: empty content carries no hint", !hasHint(rows));
}

{
  const rows = render("one line");
  check("5: a short message renders whole with no hint",
    rows.length === 1 && !hasHint(rows), rows.join("|"));
}

// ── 6. Attribution: absent, legacy, and collapsed ───────────────────────────

{
  const rows = render("hello");
  check("6: a message with no details has no sender label",
    rows[0].startsWith(`{accent}⚡ {text}hello`), rows.join("|"));
}

{
  const rows = render("hello", { details: {} });
  check("6: details without a from have no sender label",
    rows[0].startsWith(`{accent}⚡ {text}hello`), rows.join("|"));
}

{
  const rows = render(lines(30), { details: { from: "opus@pi-link" } });
  check("6: a collapsed message keeps its attribution in the first row",
    rows[0].includes("[opus@pi-link]"), rows[0]);
}

// ── 7. The native panel around both states ─────────────────────────────

{
  check("7: the collapsed state is wrapped in a Box", component(lines(30)) instanceof Box);
  check("7: the expanded state is wrapped in the same Box",
    component(lines(30), { expanded: true }) instanceof Box);
  // Tolerant of a missing frame, so losing the Box reports failed assertions rather
  // than throwing out of the suite.
  check("7: the Box holds exactly one child", component(lines(30)).children?.length === 1);
}

{
  const framed = component(lines(3)).render(40);
  check("7: the frame adds one row above and one below the content",
    framed.length === 5, `got ${framed.length}`);
  check("7: the padding rows are background, not content",
    framed[0] === BG && framed[4] === BG, JSON.stringify([framed[0], framed[4]]));
  check("7: every row carries the extension-message background",
    framed.every((row) => row.startsWith(BG)));
  check("7: the background is customMessageBg, not a tool state colour",
    !framed.join("").match(/\{bg:(success|error|warning|toolBg)/), framed.join("|"));
}

{
  // The frame sits outside the six-row budget: content is still six rows, and the
  // panel adds its own rows on top of them.
  const framed = component(lines(30)).render(40);
  const content = unframe(framed, 0);
  check("7: the budget still counts six CONTENT rows inside the frame",
    content.slice(0, 6).join("|").includes("line6") && !content.slice(0, 6).join("|").includes("line7"));
  check("7: the framed total exceeds the content rows by the padding",
    framed.length === content.length + 2, `framed=${framed.length} content=${content.length}`);
}

{
  // outputPad is the user's configured output padding and must reach the child.
  const zero = component(lines(30), { outputPad: 0 });
  zero.render(40);
  check("7: with pad 0 the child receives the full width",
    zero.childWidths?.[0] === 40, `got ${zero.childWidths?.[0]}`);

  const padded = component(lines(30), { outputPad: 2 });
  padded.render(40);
  check("7: with pad 2 the child width is reduced by both sides",
    padded.childWidths?.[0] === 36, `got ${padded.childWidths?.[0]}`);

  const rows = padded.render(40);
  check("7: padded content rows are indented by the pad",
    rows[1].startsWith(`${BG}  `), JSON.stringify(rows[1]?.slice(0, 30)));

  // A narrower child wraps sooner, so the hidden count must follow the pad. lines(30) is
  // useless here — its lines are short enough to occupy one row at either width.
  // Fixture: 10 logical lines of 38 characters. The first also carries the 16-character
  // prefix (`{accent}` 8 + `⚡ ` 2 + `{text}` 6), so it is 54 long.
  //   child width 40 (pad 0): ceil(54/40)=2, plus 9 x ceil(38/40)=1  → 11 rows → 11-6 =  5
  //   child width 36 (pad 2): ceil(54/36)=2, plus 9 x ceil(38/36)=2  → 20 rows → 20-6 = 14
  // Counting at the panel width rather than the child width would report 5 for both.
  const wrapping = Array.from({ length: 10 }, () => "x".repeat(38)).join("\n");
  const hiddenNoPad = hidden(unframe(component(wrapping, { outputPad: 0 }).render(40), 0));
  const hiddenPadded = hidden(unframe(component(wrapping, { outputPad: 2 }).render(40), 2));
  check("7: at the full child width exactly 5 rows are hidden",
    hiddenNoPad === 5, `got ${hiddenNoPad}`);
  check("7: padding narrows the child, so exactly 14 rows are hidden",
    hiddenPadded === 14, `got ${hiddenPadded}`);
}

{
  // Degenerate geometry must not throw: the child is still left a positive width and
  // still renders. Visible width is not asserted here — the stub's `{bg:...}` marker is
  // structural, not ANSI, so it is not evidence about terminal columns.
  const narrow = component(lines(30), { outputPad: 1 });
  const rows = narrow.render(3);
  check("7: width 3 with pad 1 leaves the child a positive width",
    narrow.childWidths?.[0] === 1, `got ${narrow.childWidths?.[0]}`);
  check("7: a very narrow panel still renders rows", rows.length > 2);
}

{
  // Invalidation must survive the extra layer: Box -> preview -> content and hint.
  const c = component(lines(30));
  c.render(40);
  const before = Text.prototype.invalidate;
  let invalidated = 0;
  Text.prototype.invalidate = function patched() { invalidated++; return before.call(this); };
  c.invalidate();
  Text.prototype.invalidate = before;
  check("7: invalidate reaches the content through the Box", invalidated === 2, `calls=${invalidated}`);
  check("7: the Box itself is invalidated too", c.invalidated === 1);
}

// ── 7b. Local mouse expansion of received messages ──────────────────────────

// The stub Box has no mouse router: exercise the production child directly here.
// Block 9 separately drives the real Box's routing and caches.
const leftClick = { type: "click", button: "left" };
const clickChild = (panel, event = leftClick) => panel.children[0].handleMouse?.(event);

for (const initiallyExpanded of [false, true]) {
  const panel = component(lines(30), { expanded: initiallyExpanded });
  const initial = panel.render(80);
  check(`7b: initial expanded=${initiallyExpanded} matches the host option`,
    hasHint(initial) === !initiallyExpanded);
  check(`7b: initial expanded=${initiallyExpanded}: left click is handled`,
    clickChild(panel)?.handled === true);
  check(`7b: initial expanded=${initiallyExpanded}: first click flips the view`,
    hasHint(panel.render(80)) === initiallyExpanded);
  check(`7b: initial expanded=${initiallyExpanded}: second click is handled`,
    clickChild(panel, { ...leftClick, clickCount: 1 })?.handled === true);
  check(`7b: initial expanded=${initiallyExpanded}: second click restores the view`,
    JSON.stringify(panel.render(80)) === JSON.stringify(initial));
}

{
  const panel = component(lines(6));
  const before = panel.render(80);
  check("7b: six visual rows do not consume a click",
    clickChild(panel) === undefined &&
      JSON.stringify(panel.render(80)) === JSON.stringify(before));
}

{
  const panel = component("x".repeat(200), { outputPad: 2 });
  panel.render(30);
  check("7b: one logical line wrapping past six rows is toggleable",
    clickChild(panel)?.handled === true && !hasHint(panel.render(30)));
  const wide = panel.render(300);
  check("7b: the same text at a wider width no longer consumes clicks",
    clickChild(panel) === undefined &&
      JSON.stringify(panel.render(300)) === JSON.stringify(wide));
  check("7b: returning to a narrow width preserves local expansion",
    !hasHint(panel.render(30)) && clickChild(panel)?.handled === true &&
      hasHint(panel.render(30)));
}

{
  const panel = component(lines(30));
  const before = panel.render(80);
  for (const event of [
    ...["press", "drag", "release", "wheel"].map((type) => ({ ...leftClick, type })),
    ...["right", "middle"].map((button) => ({ ...leftClick, button })),
    ...[2, 3].map((clickCount) => ({ ...leftClick, clickCount })),
  ]) {
    check(`7b: ${JSON.stringify(event)} is not consumed or toggled`,
      clickChild(panel, event) === undefined &&
        JSON.stringify(panel.render(80)) === JSON.stringify(before));
  }
  clickChild(panel);
  panel.invalidate();
  check("7b: invalidation preserves local expansion", !hasHint(panel.render(80)));
  check("7b: a host rebuild restores collapsed global state",
    hasHint(component(lines(30), { expanded: false }).render(80)));
  check("7b: a host rebuild restores expanded global state",
    !hasHint(component(lines(30), { expanded: true }).render(80)));
}

// ── 8. Outgoing tool calls: link_send and link_compact ─────────────────────

// Each tool's own argument key and its established behavior for absent or non-string
// input, so both are driven through one table of claims. link_send substitutes a "..."
// placeholder; link_compact omits the preview line entirely.
const OUTGOING = [
  { tool: "link_send", key: "message", title: "link_send ", partialBody: "..." },
  { tool: "link_compact", key: "instructions", title: "link_compact ", partialBody: null },
];

// The complete string these renderers produce under the marking theme above: header,
// target, then the preview on its own indented line. Comparing against this locks the
// whole body, so appended or dropped text cannot hide inside a substring match.
const expectedCall = (title, body, target = "peer") =>
  `{toolTitle}${title}{accent}${target}` + (body === null ? "" : `\n  {dim}${body}`);

// The role-marking theme above cannot express a reset, so it cannot see colour bleed at
// all. The theme below preserves the installed foreground-select / foreground-reset
// semantics: Theme.fg returns `${open}${text}\x1b[39m`, where the opener is a foreground
// selector (`38;5;N` or `38;2;r;g;b`) and 39m resets foreground colour only, with no
// re-open (dist/modes/interactive/theme/theme.js). The codes below stand in for the
// configured theme colours — they are not the real bytes, and they must not be an
// intensity attribute such as SGR 2, which 39m would not clear.
const DIM = "\x1b[90m";
const RESET = "\x1b[39m";
const ansiTheme = {
  fg: (role, text) => `${role === "dim" ? DIM : "\x1b[36m"}${text}${RESET}`,
  bg: (_role, text) => text,
  bold: (text) => text,
};

// The third argument is Pi's ToolRenderContext. Only `expanded` is read by these
// renderers; the rest of the real context is irrelevant to what they compute.
// `width` only controls where the stub wraps. The preview limit is counted in
// characters, never in visual rows, so checks about the limit render wide enough that
// wrapping cannot manufacture or hide a boundary.
const callRows = (tool, args, expanded = false, width = 200) =>
  tools.get(tool).renderCall(args, theme, { expanded }).render(width);

const callText = (tool, args, expanded = false, width = 200) =>
  callRows(tool, args, expanded, width).join("\n");

for (const { tool, key, title, partialBody } of OUTGOING) {
  check(`8: ${tool} is registered with a renderCall`,
    typeof tools.get(tool)?.renderCall === "function");

  // — boundary: the limit counts NORMALIZED characters, not visual rows —
  for (const [n, truncated] of [[59, false], [60, false], [61, true]]) {
    const text = callText(tool, { to: "peer", [key]: "x".repeat(n) });
    check(`8: ${tool} at ${n} normalized chars ${truncated ? "truncates" : "does not truncate"}`,
      text.includes("...") === truncated, text.slice(-40));
    check(`8: ${tool} at ${n} chars shows the hint only when truncated`,
      text.includes("to expand") === truncated);
  }

  // The kept prefix is exactly the first 60 normalized characters — not merely "some"
  // truncation. Without this, shortening the slice would go undetected.
  const alphabet = "abcdefghij".repeat(10);
  const clipped = callText(tool, { to: "peer", [key]: alphabet });
  check(`8: ${tool} keeps exactly the first 60 normalized characters`,
    clipped.includes(`${alphabet.slice(0, 60)}... (`) &&
      !clipped.includes(alphabet.slice(0, 61)), clipped);

  // — the punctuation around the hint stays dim, including the closing parenthesis —
  const ansi = tools
    .get(tool)
    .renderCall({ to: "peer", [key]: "w".repeat(100) }, ansiTheme, { expanded: false })
    .render(1000)
    .join("\n");
  check(`8: ${tool} opens one dim span over the preview text and its "... ("`,
    ansi.includes(`${DIM}${"w".repeat(60)}... (`), JSON.stringify(ansi));
  check(`8: ${tool} reopens dim for the closing parenthesis after the hint`,
    ansi.includes(`${DIM})`), JSON.stringify(ansi));
  check(`8: ${tool} leaves no punctuation stranded beyond the hint's reset`,
    !ansi.includes(`${RESET})`), JSON.stringify(ansi));

  // — collapsed normalizes whitespace; expanded is byte-for-byte the original —
  // Leading and trailing whitespace are part of the fixture: total equality below is what
  // stops the expanded branch from trimming or reindenting the caller's text.
  const multiline = "\n \tfirst line\n\n   second\tline\n  third \t\n";
  const collapsed = callText(tool, { to: "peer", [key]: multiline });
  check(`8: ${tool} collapsed puts the whole preview on one content line`,
    collapsed.includes("first line second line third"), collapsed);
  check(`8: ${tool} collapsed short whitespace-rich text gets no hint`,
    !collapsed.includes("to expand"), collapsed);
  // Equality, not `includes`: leading, trailing and internal whitespace are locked, and
  // any text appended to the original would fail here.
  const expandedMultiline = callText(tool, { to: "peer", [key]: multiline }, true, 1000);
  check(`8: ${tool} expanded renders the original body and nothing more`,
    expandedMultiline === expectedCall(title, multiline),
    JSON.stringify(expandedMultiline));
  check(`8: ${tool} collapsed and expanded differ for whitespace-rich text`,
    collapsed !== callText(tool, { to: "peer", [key]: multiline }, true));

  // A long original stays complete when expanded, with no ellipsis or hint.
  const long = "y".repeat(500);
  const full = callText(tool, { to: "peer", [key]: long }, true, 1000);
  check(`8: ${tool} expanded renders all 500 characters and nothing more`,
    full === expectedCall(title, long), full.slice(-40));

  // — header and target survive both states —
  for (const state of [false, true]) {
    const text = callText(tool, { to: "peer", [key]: "z".repeat(100) }, state);
    check(`8: ${tool} keeps its title when expanded=${state}`,
      text.includes(`{toolTitle}${title}`), text.slice(0, 40));
    check(`8: ${tool} keeps the target when expanded=${state}`,
      text.includes("{accent}peer"), text.slice(0, 40));
  }

  // — the hint resolves through the configured binding, not a hardcoded key —
  const hinted = callText(tool, { to: "peer", [key]: "w".repeat(100) });
  check(`8: ${tool} hint resolves app.tools.expand through keyHint`,
    hinted.includes("<app.tools.expand:to expand>"), hinted.slice(-50));
  check(`8: ${tool} hint is wrapped in the plan's parentheses`,
    hinted.includes("... (") && hinted.trimEnd().endsWith(")"), hinted.slice(-50));

  // — streaming: missing and non-string arguments keep each tool's existing fallback —
  // Asserting the exact output, not merely that nothing threw: a changed placeholder or
  // a preview line invented for non-string input has to fail here.
  const empty = callText(tool, {});
  check(`8: ${tool} shows a placeholder before the target arrives`,
    empty === expectedCall(title, partialBody, "..."), empty);
  for (const partial of [{ to: "peer" }, { to: "peer", [key]: 42 }, { to: "peer", [key]: null }]) {
    for (const state of [false, true]) {
      let rendered = null;
      try { rendered = callText(tool, partial, state, 1000); } catch (e) { rendered = String(e); }
      check(`8: ${tool} keeps its fallback for ${JSON.stringify(partial[key])} with expanded=${state}`,
        rendered === expectedCall(title, partialBody), JSON.stringify(rendered));
    }
  }

  // — the renderer must not mutate the arguments it is handed —
  const args = { to: "peer", [key]: multiline };
  const before = JSON.stringify(args);
  callText(tool, args, false);
  callText(tool, args, true);
  check(`8: ${tool} does not mutate its args`, JSON.stringify(args) === before, before);

  // — renderResult is untouched by expansion —
  const definition = tools.get(tool);
  const results = [
    { content: [{ type: "text", text: "Sent to \"peer\"" }], details: { to: "peer" } },
    { content: [{ type: "text", text: "Failed" }], details: { to: "peer", error: "not_delivered" } },
  ];
  for (const result of results) {
    const snapshot = JSON.stringify(result);
    const off = definition.renderResult(result, { expanded: false }, theme, {}).render(200).join("\n");
    const on = definition.renderResult(result, { expanded: true }, theme, {}).render(200).join("\n");
    check(`8: ${tool} renderResult ignores expansion (${result.details.error ?? "success"})`,
      off === on, `${off} | ${on}`);
    check(`8: ${tool} renderResult keeps its icon (${result.details.error ?? "success"})`,
      off.includes(result.details.error ? "✗" : "✓"), off);
    check(`8: ${tool} renderResult does not mutate the result`,
      JSON.stringify(result) === snapshot);
  }

  // — the icon also follows the host's own error flag —
  // These host errors have empty details. Pi flags them in the fourth argument, the render
  // context; Oh My Pi flags them in result.isError and passes the call's arguments as
  // the fourth argument instead.
  const callArgs = { to: "peer", [key]: "hi" };
  const [success, linkError] = results;
  const hostError = { content: [{ type: "text", text: "Invalid arguments" }], details: {} };
  const iconCases = [
    ["Pi host error", hostError, { isError: true }, "{error}✗ Invalid arguments"],
    ["OMP host error", { ...hostError, isError: true }, callArgs, "{error}✗ Invalid arguments"],
    ["pi-link error under Pi", linkError, { isError: false }, "{error}✗ Failed"],
    ["pi-link error under OMP", { ...linkError, isError: false }, callArgs, "{error}✗ Failed"],
    ["success under Pi", success, { isError: false }, "{success}✓ Sent to \"peer\""],
    ["success under OMP", { ...success, isError: false }, callArgs, "{success}✓ Sent to \"peer\""],
    ["success with no fourth argument", success, undefined, "{success}✓ Sent to \"peer\""],
  ];
  for (const [label, result, fourth, expected] of iconCases) {
    const row = definition.renderResult(result, { expanded: false }, theme, fourth)
      .render(200).join("\n").trimEnd();
    check(`8: ${tool} renderResult icon, ${label}`, row === expected, row);
  }
}

{
  // (link_compact's optional instructions are covered exactly by the fallback table
  // above: the `{ to: "peer" }` case asserts header-only output in both states.)

  // The incoming six-row preview must not have leaked into the tool path: a 10-line
  // message collapses to ONE line here, not six.
  const rows = callRows("link_send", { to: "peer", message: lines(10) });
  check("8: the tool preview is one line, not the incoming six-row budget",
    rows.length === 2, `rows=${rows.length}`);
}

// ── 9. The installed Text/Box assumptions the stubs above rely on ──────────────
//
// This block checks the generic pi-tui behavior both seams are built on — real wrapping,
// padding and invalidation — against the genuine installed components. It does NOT
// exercise the production outgoing renderCall seam; block 8 does that.
//
// The pi-tui used is the managed install's active release, the one
// `current-version` names, or else a global npm install of Pi. The managed root
// is PI_MANAGED_INSTALL_ROOT, which Pi sets for its own processes, or else
// <agent dir>/install, the default an installer uses. With neither, the block is
// skipped, and the final summary says so.

function findInstalledTui() {
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  const managedRoot = process.env.PI_MANAGED_INSTALL_ROOT || join(agentDir, "install");
  const currentVersion = join(managedRoot, "current-version");
  const candidates = [];
  if (existsSync(currentVersion)) {
    const version = readFileSync(currentVersion, "utf8").trim();
    candidates.push(join(managedRoot, "releases", version,
      "node_modules", "@earendil-works", "pi-tui", "dist", "index.js"));
  }
  candidates.push(join(
    process.env.APPDATA ?? "",
    "npm", "node_modules", "@earendil-works", "pi-coding-agent",
    "node_modules", "@earendil-works", "pi-tui", "dist", "index.js",
  ));
  return candidates.find((path) => existsSync(path));
}

const REAL_TUI = findInstalledTui();

if (REAL_TUI) {
  const { Text: RealText, Box: RealBox } = await import(pathToFileURL(REAL_TUI).href);
  // Rebuild the seam over the real Text: same shape as the renderer's own call.
  const build = (text) => new RealText(text, 0, 0);

  const six = build(lines(6)).render(40);
  const seven = build(lines(7)).render(40);
  check("9: real Text agrees that six lines are six visual rows", six.length === 6, `got ${six.length}`);
  check("9: real Text agrees that seven lines are seven visual rows", seven.length === 7, `got ${seven.length}`);

  const wrapped = build("x".repeat(2000)).render(40);
  check("9: real Text wraps one long logical line into many visual rows",
    wrapped.length > 6, `got ${wrapped.length}`);
  check("9: real Text yields more rows at a narrower width",
    build("x".repeat(2000)).render(20).length > wrapped.length);
  check("9: real Text rows never exceed the requested width",
    wrapped.every((r) => r.length <= 40 || r.replace(/\x1b\[[0-9;]*m/g, "").length <= 40));

  // The real Box, composed exactly as the renderer composes it. This is the only
  // check here that touches Pi's actual padding and background painting; the stub
  // above deliberately models structure only.
  const realPanel = (paddingX) => {
    const box = new RealBox(paddingX, 1, (t) => `\x1b[48;5;236m${t}\x1b[49m`);
    box.addChild(build(lines(3)));
    return box;
  };
  const flat = realPanel(0).render(40);
  check("9: real Box adds one padding row above and below",
    flat.length === 5, `got ${flat.length}`);

  // Width reduction is observed through the child, not asserted about ANSI bytes.
  let seen;
  const probe = { render(width) { seen = width; return ["probe"]; }, invalidate() {} };
  const box = new RealBox(2, 1, undefined);
  box.addChild(probe);
  box.render(40);
  check("9: real Box hands the child the padding-reduced width", seen === 36, `got ${seen}`);

  let childInvalidated = false;
  const invalidatable = { render: () => ["x"], invalidate() { childInvalidated = true; } };
  const box2 = new RealBox(0, 1, undefined);
  box2.addChild(invalidatable);
  box2.invalidate();
  check("9: real Box delegates invalidate to its child", childInvalidated);
  // Load the production renderer again, changing only its pi-tui import to the
  // installed module. Other host dependencies stay stubbed; no session starts.
  const realIndexUrl = INDEX_URL + "?real-tui";
  const realHook = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@earendil-works/pi-tui" && context.parentURL === realIndexUrl) {
        return { url: pathToFileURL(REAL_TUI).href, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  let realFactory;
  try { realFactory = (await import(realIndexUrl)).default; }
  finally { realHook.deregister(); }
  let realRenderer;
  realFactory({
    ...api,
    registerTool() {},
    registerMessageRenderer(type, fn) { if (type === "link") realRenderer = fn; },
  });
  const plainTheme = { fg: (_role, text) => text, bg: (_role, text) => text };
  const realMessage = (text) =>
    realRenderer({ content: text }, { expanded: false, outputPad: 2 }, plainTheme);
  const panel = realMessage(lines(30));
  const initial = panel.render(80);
  const mouse = (x, y, height) => ({
    ...leftClick, clickCount: 1, x, y, screenX: x, screenY: y,
    width: 80, height, shift: false, alt: false, ctrl: false,
  });
  check("9: production renderer returns the real Box", panel instanceof RealBox);
  check("9: real Box ignores side and top padding clicks",
    panel.handleMouse(mouse(0, 1, initial.length)) === undefined &&
      panel.handleMouse(mouse(2, 0, initial.length)) === undefined &&
      JSON.stringify(panel.render(80)) === JSON.stringify(initial));
  // Click the hint row, then content: both are part of the preview component.
  check("9: real Box routes a hint click to the production preview",
    panel.handleMouse(mouse(2, 7, initial.length))?.handled === true);
  const expanded = panel.render(80);
  check("9: real Box cache reflects expansion without parent invalidation",
    !hasHint(expanded) && expanded.length === 32);
  check("9: real Box routes a content click to collapse",
    panel.handleMouse(mouse(2, 1, expanded.length))?.handled === true);
  check("9: real Box cache restores the exact preview",
    JSON.stringify(panel.render(80)) === JSON.stringify(initial));
  const shortPanel = realMessage(lines(6));
  const shortRows = shortPanel.render(80);
  check("9: real renderer leaves short-message clicks unhandled",
    shortPanel.handleMouse(mouse(2, 1, shortRows.length)) === undefined &&
      JSON.stringify(shortPanel.render(80)) === JSON.stringify(shortRows));

  console.log(`\n  (block 9 ran against ${REAL_TUI})`);
} else {
  console.log("\n  (block 9 SKIPPED: installed pi-tui not found — stub-only evidence)");
}

// ── 10. The expansion hint follows the live app.tools.expand binding ────────
//
// keyText returns "" when the binding is cleared, and the native hint would then read
// " to expand" with no key in it — an offer to press nothing. Both seams name the action
// instead. Only the hint segment changes: budgets, counts and punctuation do not.

const BOUND = "ctrl+e";
const FALLBACK = "bind app.tools.expand to expand";
const NATIVE = "<app.tools.expand:to expand>";

// Always restores the bound default, so these blocks cannot leak into each other or
// depend on the order they run in.
const withBinding = (keys, fn) => {
  setExpandKeys(keys);
  try { return fn(); } finally { setExpandKeys(BOUND); }
};

{
  const boundRows = withBinding(BOUND, () => render(lines(30)));
  const reboundRows = withBinding("ctrl+alt+9", () => render(lines(30)));
  const unboundRows = withBinding("", () => render(lines(30)));
  const joined = (rows) => rows.join("");

  check("10: incoming keeps the native hint while a key is bound",
    joined(boundRows).includes(NATIVE) && !joined(boundRows).includes(FALLBACK));
  check("10: incoming keeps the native hint after the key is rebound",
    joined(reboundRows).includes(NATIVE) && !joined(reboundRows).includes(FALLBACK));
  // Incoming passes theme.fg("muted", ...), so the fallback must arrive already styled
  // by the caller's role function, not as a bare string the helper returned unstyled.
  check("10: incoming names the action to take, in the caller's role",
    joined(unboundRows).includes(`{muted}${FALLBACK}`), joined(unboundRows));
  check("10: the unbound incoming hint offers no keyless native hint",
    !joined(unboundRows).includes(NATIVE), joined(unboundRows));

  // The fallback is a hint, not content: the budget and the count it reports are the
  // same numbers the bound render produced.
  check("10: the unbound hidden count is unchanged",
    hidden(unboundRows) === 24 && hidden(boundRows) === 24,
    `unbound=${hidden(unboundRows)} bound=${hidden(boundRows)}`);
  check("10: the six content rows are byte-equal to the bound render",
    JSON.stringify(unboundRows.slice(0, 6)) === JSON.stringify(boundRows.slice(0, 6)),
    unboundRows.slice(0, 6).join("|"));
}

{
  // One component, one width, three answers: a binding read at construction or cached
  // after the first render would repeat a stale hint here.
  const c = component(lines(30));
  const first = withBinding(BOUND, () => unframe(c.render(40), 0).join(""));
  const then = withBinding("", () => unframe(c.render(40), 0).join(""));
  const again = withBinding("ctrl+alt+9", () => unframe(c.render(40), 0).join(""));

  check("10: the same instance switches to the fallback when the key is cleared",
    first.includes(NATIVE) && !first.includes(FALLBACK) &&
      then.includes(FALLBACK) && !then.includes(NATIVE), then);
  check("10: the same instance returns to the native hint when rebound",
    again.includes(NATIVE) && !again.includes(FALLBACK), again);
}

for (const { tool, key, title } of OUTGOING) {
  // 61 normalized characters: one past the threshold, so this is the truncated path.
  const long = "y".repeat(61);
  const unbound = withBinding("", () => callText(tool, { to: "peer", [key]: long }));
  check(`10: ${tool} names the action to take, in the caller's role`,
    unbound.includes(`{dim}${FALLBACK}`) && !unbound.includes(NATIVE), unbound);
  check(`10: ${tool} still clips at 60 characters when unbound`,
    unbound.includes(`${"y".repeat(60)}... (`) && !unbound.includes("y".repeat(61)), unbound);

  // Exactly 60 characters and short whitespace-rich text hide nothing, so neither hint
  // may appear — the fallback is not a licence to advertise an expansion that does
  // nothing.
  const exactly60 = "z".repeat(60);
  check(`10: ${tool} offers no hint for 60 characters when unbound`,
    withBinding("", () => callText(tool, { to: "peer", [key]: exactly60 })) ===
      expectedCall(title, exactly60));
  check(`10: ${tool} offers no hint for short whitespace-rich text when unbound`,
    withBinding("", () => callText(tool, { to: "peer", [key]: "  a\n\n b \t c  " })) ===
      expectedCall(title, " a b c "));

  // Expanded output is the caller's bytes, fallback or not.
  const raw = "\n \tfirst line\n\n   second\tline\n  third \t\n";
  check(`10: ${tool} expanded is unchanged when unbound`,
    withBinding("", () => callText(tool, { to: "peer", [key]: raw }, true)) ===
      expectedCall(title, raw));

  // Rebinding between calls must be visible on the next render, not the one after.
  const definition = tools.get(tool);
  const args = { to: "peer", [key]: long };
  const before = withBinding("", () =>
    definition.renderCall(args, theme, { expanded: false }).render(200).join("\n"));
  const after = withBinding(BOUND, () =>
    definition.renderCall(args, theme, { expanded: false }).render(200).join("\n"));
  check(`10: ${tool} picks the binding up again on the next renderCall`,
    before.includes(FALLBACK) && after.includes(NATIVE) && !after.includes(FALLBACK), after);

  // The 00582f2 styling rule holds in the fallback state too: the fallback ends with a
  // foreground reset exactly as a native hint does, so the ")" needs its own dim span.
  const ansi = withBinding("", () =>
    definition.renderCall(args, ansiTheme, { expanded: false }).render(1000).join("\n"));
  check(`10: ${tool} reopens dim for the closing parenthesis when unbound`,
    ansi.includes(`${DIM})`), JSON.stringify(ansi));
  check(`10: ${tool} strands no punctuation beyond the fallback's reset when unbound`,
    !ansi.includes(`${RESET})`), JSON.stringify(ansi));
}

// ── 11. link_list and /link: saved results and live notifications ───────────

{
  // Mark both ends of each span, so spaces, punctuation and bold are observable.
  const listTheme = {
    fg: (role, text) => `${role}[${text}]`,
    bold: (text) => `bold[${text}]`,
  };
  const renderList = (details) => tools.get("link_list").renderResult(
    { content: [{ type: "text", text: "Not connected" }], details }, {}, listTheme,
  ).render(200);
  const rows = renderList({
    role: "hub", self: "me", terminals: ["me", "peer"],
    statuses: { me: "idle (1h)" }, cwds: { peer: join(homedir(), "work") },
  });
  check("11: header reserves accent for the self name",
    rows[0] === "toolTitle[bold[link ]]muted[(hub) · 2 terminals]", rows[0]);
  check("11: self marker and idle status",
    rows[1] === "  dim[• ]accent[me]muted[ (you)]  dim[idle (1h)]", rows[1]);
  check("11: peer with no status and a shortened cwd",
    rows[2] === "  dim[• ]text[peer]" && rows[3] === "    dim[cwd: ~/work]", rows.join("|"));

  const isWin = process.platform === "win32";
  const key = isWin ? "USERPROFILE" : "HOME";
  const previous = process.env[key];
  try {
    process.env[key] = isWin ? "C:\\Users\\User\\" : "/home/user/";
    const home = isWin ? "c:/users/user" : "/home/user";
    const paths = renderList({
      terminals: ["child", "sibling"],
      cwds: { child: home + "/Project/", sibling: home + "2" },
    });
    check("11: home matching preserves the suffix's case and separator",
      paths[2] === "    dim[cwd: ~/Project]", paths.join("|"));
    check("11: home must match a whole path segment",
      paths[4] === `    dim[cwd: ${home}2]`, paths.join("|"));
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }

  for (const [status, expected] of [
    ["thinking (3s)", "success[thinking] dim[(3s)]"],
    ["tool:read (2m)", "success[tool:read] dim[(2m)]"],
    ["compacting (1s)", "warning[compacting] dim[(1s)]"],
    ["aborted (7m)", "warning[aborted] dim[(7m)]"],
    ["error (4h)", "error[error] dim[(4h)]"],
    ["aborted", "warning[aborted]"],
    ["other", "success[other]"],
    ["", ""],
  ]) {
    const [, row] = renderList({ terminals: ["peer"], statuses: { peer: status } });
    check(`11: status ${JSON.stringify(status)}`,
      row === "  dim[• ]text[peer]" + (expected ? "  " + expected : ""), row);
  }

  // 70.4% and 90.4% must not change color before the displayed number does.
  for (const [tokens, expected] of [
    [null, "dim[?/1K]"],
    [704, "dim[704/1K (70%)]"],
    [706, "warning[706/1K (71%)]"],
    [904, "warning[904/1K (90%)]"],
    [906, "error[906/1K (91%)]"],
  ]) {
    const [, row] = renderList({ terminals: ["peer"], contexts: { peer: { tokens, contextWindow: 1000 } } });
    check(`11: context ${tokens} keeps the separator dim`, row === `  dim[• ]text[peer]dim[  · ]${expected}`, row);
  }
  // Replaying JSON restores Object.prototype, even on originally null-prototype maps.
  const saved = renderList({ terminals: ["constructor"], statuses: {}, contexts: {}, cwds: {} });
  check("11: an unreported peer value is not an inherited property",
    saved[1] === "  dim[• ]text[constructor]" && saved.length === 2, saved.join("|"));
  check("11: missing terminals keeps the plain-text fallback", renderList({}).join("\n") === "Not connected");

  // Exercise the command through a real welcome so it sees the live roster.
  const { WebSocket } = await import("ws");
  const events = new Map();
  const commands = new Map();
  createExtension({
    ...api,
    on: (event, handler) => events.set(event, handler),
    registerCommand: (name, command) => commands.set(name, command.handler),
  });
  const notes = [];
  const ctx = {
    mode: "tui", hasUI: true, cwd: join(homedir(), "work"),
    getContextUsage: () => ({ tokens: 706, contextWindow: 1000 }),
    sessionManager: { getEntries: () => [] },
    ui: {
      theme: listTheme, addAutocompleteProvider() {}, setStatus() {},
      notify: (text, level) => notes.push({ text, level }),
    },
  };
  await events.get("session_start")({}, ctx);
  await commands.get("link")("", ctx);
  const offline = notes.pop();
  check("11: /link warns when disconnected",
    offline.level === "warning" && offline.text === "Not connected to the link", JSON.stringify(offline));

  const connecting = commands.get("link-connect")("", ctx);
  WebSocket.client.emit("open");
  await connecting;
  WebSocket.client.emit("message", JSON.stringify({
    type: "welcome", name: "me", terminals: ["me", "peer"],
    statuses: { peer: { kind: "thinking", since: Date.now() - 120_000 } },
    contexts: { peer: { tokens: 906, contextWindow: 1000 } },
  }));

  const { content } = await tools.get("link_list").execute("probe", {});
  check("11: the model still gets plain text with an absolute cwd",
    content[0].text.replace(/\(\d+[smh]\)/, "(age)") === [
      "Connected terminals:",
      "  • me (you)  idle (age)  · 706/1K (71%)",
      "    cwd: " + ctx.cwd,
      "  • peer  thinking (2m)  · 906/1K (91%)",
    ].join("\n"), content[0].text);

  await commands.get("link")("", ctx);
  const tui = notes.pop();
  check("11: /link clears the outer dim and uses link_list colors in the TUI",
    tui.level === "info" && tui.text.replace(/\(\d+[smh]\)/, "(age)") === [
      "\x1b[22mtoolTitle[bold[link ]]muted[(client) · 2 terminals]",
      "  dim[• ]accent[me]muted[ (you)]  dim[idle (age)]dim[  · ]warning[706/1K (71%)]",
      "    dim[cwd: ~/work]",
      "  dim[• ]text[peer]  success[thinking] dim[(2m)]dim[  · ]error[906/1K (91%)]",
    ].join("\n"), JSON.stringify(tui));

  await commands.get("link")("", { ...ctx, mode: "rpc" });
  const rpc = notes.pop();
  check("11: /link sends the same layout as plain text in RPC despite hasUI and a theme",
    rpc.level === "info" && rpc.text.replace(/\(\d+[smh]\)/, "(age)") === [
      "link (client) · 2 terminals",
      "  • me (you)  idle (age)  · 706/1K (71%)",
      "    cwd: ~/work",
      "  • peer  thinking (2m)  · 906/1K (91%)",
    ].join("\n"), JSON.stringify(rpc));
  await events.get("session_shutdown")();
}

console.log(`\n\nPassed: ${pass}`);
console.log(`Failed: ${fail}`);
if (!REAL_TUI)
  console.log("Skipped: block 9 — no installed pi-tui found, so its real-component checks did not run");
for (const f of failures) console.log("  - " + f);
process.exitCode = fail === 0 ? 0 : 1;
