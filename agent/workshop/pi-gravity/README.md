# pi-gravity

Use any model in your Google Antigravity (`agy`) account inside [Pi](https://github.com/earendil-works/pi) as a native model provider over `agy acp`.

Models are discovered dynamically from your account. Pick any `agy/*` model from `/model`, toggle thinking depth with `Shift+Tab`, watch real context usage in Pi's footer, and switch freely between `agy/*` and other Pi models in the same conversation.

---

## Quick Start

### Prerequisites

- **Node.js** `>= 22.19.0`
- **Pi** (`@earendil-works/pi-coding-agent` `>= 1.8.0`)
- **Google Antigravity CLI (`agy`)**, installed and authenticated (`agy --login` or `agy`)

### Install

```bash
pi install npm:pi-gravity
```

Run `/reload` inside Pi (or open a new session), then check your available models:

```bash
pi --list-models agy
```

Pick any `agy/*` model with `/model`, or run `/agy-usage` anytime to see your remaining 5-hour and weekly quota without spending tokens or starting a conversation.

### Configuration

- `AGY_BIN` _(optional)_: explicit path to the `agy` binary if it is not on `PATH` or in the default install location.
- Telemetry is disabled automatically on all `agy acp` subprocesses (`--disable-telemetry`).

---

## How It Works

`agy acp` is a stateful agent session, while Pi's standard providers are stateless. `pi-gravity` bridges the two so Pi stays your primary interface:

### 1. Session Context & Model Switching

Pi is the source of truth for the conversation, so you can switch models freely in either direction. A companion session in `agy` stays synced so consecutive turns (and returning to `agy`) keep its in-session state and cache:

- **Consecutive `agy` turns:** `agy` remembers the conversation, so Pi sends only your new message and attached images, not the history. If Pi's `codemode` or MCP server tool listings change, Pi sends those updates too.
- **`agy` → another model:** the other model gets the full Pi transcript plus a compact summary of the internal actions `agy` ran (files touched, commands, exit codes), so it can pick up right where `agy` left off without cluttering the chat.
- **Another model → `agy`:** only the new turns since the last `agy` message are forwarded as a delta.
- **`/resume`, `/tree`, `/fork`, `/compact`:** resuming reconnects to the matching `agy` session when possible. If the branch diverges, rolls back, forks, compacts, recovers from an interrupted turn, or changes working directory, `pi-gravity` automatically starts a fresh `agy` session seeded with your active Pi branch or compaction summary.
- **Pi skills:** if your version of `agy` supports adding skills to its prompt, Pi automatically shares a list of active skills with descriptions and `SKILL.md` paths at the start of each new `agy` session. If the shared list changes or is cleared, `pi-gravity` starts a fresh `agy` session with your current branch history. On older `agy` versions without this support, CLI-based skills can still be placed in `~/.gemini/config/skills/` or referenced directly.

### 2. Which Tools Run Where

- **Coding & terminal tools (in `agy`):** `agy` runs its own file, search, web, and shell tools without interactive permission prompts. These tools bypass Pi's `tool_call` hooks. Progress streams in a live widget above Pi's editor, and finished actions collapse into chronological cards (`Ctrl+O` to expand outputs and durations).
- **Pi extension tools (in Pi):** active non-core Pi tools (`codemode`, `pi-link`, MCP servers, etc. — everything except `read`, `write`, `edit`, and `bash`) are exposed to `agy` over a loopback-only local MCP bridge (`127.0.0.1` with a per-process random token). When `agy` calls one, the `agy` turn pauses, Pi runs the tool natively with your real session, hooks, and UI, and the result is fed back into the same `agy` turn.

### 3. Context Meter, Costs & Compaction

- **Live window vs. total usage:** Pi's context meter reflects `agy`'s live window occupancy (not the inflated sum of internal tool rounds), while footer and `/session` totals still account for all internal rounds.
- **Estimated costs & limits:** reference API-equivalent costs and model limits are inherited from Pi's model catalog so footer, `/session`, and compaction notices stay meaningful.
- **Isolated compaction & branch summaries:** `/compact` and `/tree` summaries run in isolated one-off calls without disrupting your active `agy` session, and files read, written, or edited by `agy` are carried into Pi's compaction summary.

---

## Current Trade-offs

- **Internal `agy` tools bypass Pi's `tool_call` hooks:** `agy` uses its native file reader to load `SKILL.md` files as needed. Pi extensions cannot intercept those reads, file edits, or shell commands run inside `agy`. Bridged Pi extension tools _do_ run through Pi's full tool lifecycle.
- **`agy` keeps its own system prompt and built-in skills:** Pi does not send its general system prompt. Besides the skill list, the only parts it shares are the active `codemode` and MCP server tool listings. Pi sends those when a session opens or reconnects and whenever the listings change.
- **One active `agy` turn per Pi process:** concurrent `agy` streams in the same Pi process are not supported.
- **24-hour model catalog cache:** `agy` does not report context windows or pricing, so `pi-gravity` pairs discovered models with Pi's model catalog (falling back to defaults for unknown models) and caches the list for 24 hours in `~/.pi/agent/models-store.json`. Remove the `"agy"` entry from that file to force an immediate refresh.

---

## License

MIT
