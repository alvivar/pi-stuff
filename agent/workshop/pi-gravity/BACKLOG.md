# pi-gravity — backlog

> **Status:** Current. Candidate work only — listing an item here is **not** authorization to build it.
> Current behavior lives in `README.md` and source; shipped work lives in `CHANGELOG.md`. Delete an item when it ships.

## Candidates

### BL-1 — Eager-load bridged Pi MCP tools via `_meta["antigravity/alwaysLoad"]`

**Status:** Open, empirically probed on `agy 1.6.1`; design choice (threshold vs. unconditional) pending.

Today, `agy` registers tools exposed by `mcp-bridge.ts` (`codemode`, `link_list`, `link_send`, `link_compact`, etc.) as `Lazy` MCP tools. Before calling a tool with non-trivial parameters for the first time in a session, the model must spend an extra `read_file` round-trip reading `<appDataDir>/mcp/pi/<tool>.json` to inspect its schema.

**Empirical probe (`agy 1.6.1`, `gemini-4-hydrogen`, `tools/list` on loopback HTTP MCP server `"pi"`):**
- Adding `_meta: { "antigravity/alwaysLoad": true }` on a tool entry in `mcp-bridge.ts` (`tools/list`) is honored by `agy 1.6.1` over ACP HTTP MCP servers and promotes the tool to eager declaration (zero `read_file` schema round-trip).
- ACP `tool_call` shape changes from `name: "call_mcp_tool"` (`rawInput.ServerName === "pi"`) to `name: "mcp_pi_<tool>"` (`kind: "other"`, `title: "Run mcp_pi_<tool>"`, `rawInput` includes `toolSummary`).
- `isBridgedMcpTool` in `index.ts` already matches both `call_mcp_tool` (`ServerName === "pi"`) and `mcp_pi_*`, so bridged calls remain hidden from the live widget and `pi-gravity-actions` card with no change to `index.ts`.
- `agy 1.6.1` strips `toolSummary` before sending HTTP `tools/call` (and `parseToolArgs` in `mcp-bridge.ts` also strips it defensively). Older `agy` versions (`< 1.6.0`) ignore unknown `_meta` keys per MCP `2024-11-05`.

**Impact on users with many skills or extensions:**
- **Many Pi skills:** no impact — skills are forwarded via `systemPrompt.append`, not through `mcp-bridge.ts`.
- **Many MCP servers behind `codemode` / `tool-search`:** minimal impact — only the ~3–6 active tools in `system.toolsAdded` (`codemode`, `tool_search`, `link_*`) are bridged (~300–600 cached tokens).
- **Many Pi extensions declaring tools directly (without `codemode` / `tool-search`):** if a user exposes dozens of tools in `system.toolsAdded`, unconditional `alwaysLoad: true` adds every full JSON schema eagerly on top of `agy`'s ~20 native tools (~150–400 tokens/tool).

**Design options to decide before implementing:**
1. **Unconditional (`alwaysLoad: true` on all bridged tools):** 1-line change in `mcp-bridge.ts`; matches how Pi already declares `system.toolsAdded` eagerly to OpenAI, Anthropic, and Google.
2. **Defensive threshold (e.g., `alwaysLoad: true` only when `this.tools.length <= 10` or serialized schemas `<= 16 KB`):** gives zero-round-trip eager calls for typical setups while automatically falling back to `Lazy` for unusually large direct tool sets. Crossing the threshold cannot break prompt caching within an active session because `mcpKey` changes already start a fresh `agy` session.

*Outcome sought:* first-call latency and extra `read_file` turns are eliminated for bridged Pi tools without bloating context for extreme multi-extension setups.

*Constraints:* keep `isBridgedMcpTool` covering both `call_mcp_tool` and `mcp_pi_*`; add a regression test asserting `tools/list` `_meta` and `mcp_pi_*` filtering.

### BL-2 — Populate optional `Usage.reasoning` from ACP `thoughtTokens`

**Status:** Open, low priority (observed on Pi `1.10.0` / `1.11.0`; no standard Pi UI consumer yet).

`@earendil-works/pi-ai` defines an optional `Usage.reasoning?: number` field documented as a subset of `output` (`output` already includes it). Native Pi providers (`google-generative-ai`, `google-vertex`, `openai-*`, `anthropic-messages`) populate it, and Pi's `combineUsage()` preserves it when aggregating usage, though Pi `1.11.0` does not yet display it in the footer, `/session`, or HTML export, and `calculateCost()` does not read it.

In `pi-gravity`, `splitAgyUsage` intentionally uses `u.outputTokens` directly without adding `u.thoughtTokens` (because `agy`'s ACP `outputTokens` already includes `thoughtTokens`). When `u.thoughtTokens` is reported as a number, `splitAgyUsage` could attach `reasoning: toNonNegInt(u.thoughtTokens)` to `usage` (leaving it omitted on `extraUsage`, where `output` is `0`) for parity with native Pi providers in session JSONL logs and any future Pi UI breakdown.

*Outcome sought:* `agy/*` assistant messages and cancelled-turn usage entries expose the same `usage.reasoning` breakdown in session logs as Pi's built-in providers when `agy` reports `thoughtTokens`.

*Constraints:* verify TypeScript compatibility with the minimum supported `@earendil-works/pi-coding-agent` peer dependency (currently `>=1.8.0`, or bump the floor if `Usage.reasoning` was introduced later); never add `reasoning` back into `output` or `totalTokens`; add a regression assertion in `TEST_5`.
