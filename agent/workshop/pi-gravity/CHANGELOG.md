# Changelog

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
