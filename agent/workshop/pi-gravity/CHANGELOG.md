# Changelog

## 0.3.0 — Unreleased

- Reference API-equivalent pricing and model limits: `agy/*` models inherit `cost`, `contextWindow`, and `maxTokens` from Pi's model registry (including user overrides) and built-in `google` / `anthropic` / `openai` reference models, updating footer, `/session`, and compaction cost totals via `calculateCost()`. On multi-round turns with tiered input pricing, tiers are selected from single-round context occupancy (`usage_update.used`) rather than the cumulative prompt sum.
- Preserve `agy` file operations across Pi compaction: a `session_before_compact` hook feeds files read, written, or edited by completed `agy` tools in the compacted range into Pi's `fileOps` so `<read-files>` and `<modified-files>` stay populated. Exact normalized paths are tracked separately from truncated display labels, preserved across partial ACP tool updates, and retain platform-specific filename characters. Deduplicated `extraFileOps` paths preserve file operations beyond the 50 actions shown in a card.
- Esc now cancels ACP startup (`initialize`) and session setup (`resume`/`load`/`new`, `set_config_option`, and `onPayload`) without waiting for a reply. A stalled startup process is stopped so the next turn can start cleanly.
- If `pi.appendUsage()` fails to record a multi-round usage delta, the completed turn, action cards, and sync watermark are preserved. Pi shows a warning, or writes it to stderr in headless mode.
- Cancelled turns retain cards for finished internal actions without advancing the sync watermark. Unfinished actions are not recorded.
- On `agy` 1.5.26+, Pi tools invoked through `call_mcp_tool` on the `pi` MCP bridge appear only as native Pi calls, not as duplicate live or saved actions. Calls to other MCP servers remain visible.
- If `session/resume` and `session/load` cannot restore a session, Pi falls back to a fresh session with branch history. If neither method reports the session as missing (`-32002`), one warning lists the errors (stderr in headless mode).
- Tool display labels and tracked file paths now resolve relative paths against the session `cwd` instead of `process.cwd()`.
- ACP `initialize` now reports the package version from `package.json` instead of a hard-coded `0.1.0`.

## 0.2.0 — 2026-12-06

- Require Pi `>= 1.8.0` (`@earendil-works/pi-coding-agent`), which provides `pi.appendUsage()`.
- New `/agy-usage` command: runs `agy usage --json` in the background and prints the remaining Antigravity 5-hour and weekly quota bars with reset timers, without spending tokens or starting a conversation. Missing fractions read as 0%; invalid ones show `unavailable`.
- Exact token accounting for internal `agy` rounds: on multi-round turns the assistant message keeps usage aligned with `usage_update.used`, so Pi's context meter and overflow check are not inflated, and the remaining cumulative prompt delta is recorded via `pi.appendUsage()` so footer and `/session` totals stay exact.
- Turns cancelled while paused on a bridged Pi tool now record their ACP-reported usage via `pi.appendUsage()` without touching the context meter; if recording fails, a warning is shown (or written to stderr in headless mode).
- Telemetry is disabled on every `agy acp` subprocess (`--disable-telemetry`).
- Recover from lost ACP sessions (`-32002`, e.g. after `agy conversations clean`): if a resumed `agy` session is gone when the model and thinking level are applied, a fresh session is started with the active branch's history and the turn continues. If it is lost during `session/prompt`, the prompt is not retried: the turn reports the error and the next attempt starts a fresh session.
- A failed isolated `/compact` or `/tree` summary call no longer resets the chat's sync state.
- MCP bridge: HTTP request/response errors are handled instead of escaping unhandled; listener errors are no longer silently swallowed.
- README: states up front that context carries over when switching between `agy/*` and other Pi models in both directions.

## 0.1.1 — 2026-12-01

- Declare `@earendil-works/pi-ai`, `pi-coding-agent` and `pi-tui` as `peerDependencies`.
- Require Node `>=22.19.0`.
- Trim the built-in fallback model catalog; models are discovered dynamically from `agy acp`.
- README: no longer hard-codes specific model names.

## 0.1.0 — 2026-12-01

Initial release of **pi-gravity**.

- Native Pi model provider (`agy/*`) over `agy acp` with streaming text, thinking levels, and image attachments.
- Dual-context branch watermark synchronization (`pi-gravity-sync`) with write-ahead `pending` markers and automatic handoff across model switches, `/resume`, `/tree`, `/fork`, and `/compact`.
- Ephemeral localhost Streamable HTTP MCP bridge exposing Pi extension tools (`pi-link`, `codemode`, etc.) inside `agy` turns with native Pi `toolCall`/`toolResult` rendering.
- Live themed `@earendil-works/pi-tui` progress widget (`pi-gravity-live`) and chronological collapsible action cards (`pi-gravity-actions`).
- 24-hour persisted model catalog cache via isolated ephemeral `agy` refresh probes.
- Multi-round usage normalization aligned with `usage_update.used` to prevent false silent-overflow auto-compactions in Pi.
