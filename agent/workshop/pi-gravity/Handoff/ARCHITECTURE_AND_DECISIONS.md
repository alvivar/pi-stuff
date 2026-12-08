# pi-gravity — Architecture, Empirical Notes & Decision Log

Deep technical reference for the **Orchestrator** (planning & task decomposition) and **Reviewer** (adversarial auditing). For day-to-day implementation rules and verification commands, see `Handoff/PROJECT_GUIDE.md`.

---

## 1. End-to-End Architecture

`agy acp` is a **stateful** agent protocol (it maintains conversation memory and executes its own file/search/web/shell tools), whereas Pi's standard providers are **stateless** (Pi sends the full `TranscriptContext` on every turn and owns the branching session tree). `pi-gravity` bridges these two models with Pi remaining the single source of truth.

### 1.1 Dual-Context Branch Synchronization (`context-sync.ts`, `index.ts`)
- **Watermark entry (`pi-gravity-sync`):** After each successful non-summary `agy` turn, `buildNextSyncState()` persists `{ sessionId, cwd, syncedCount, prefixHash, piSessionId }`.
  - `hashMessages()` hashes only stable fields: user text/image metadata, assistant text & `toolCall` name/id (deliberately ignoring `thinking` blocks, which may be stripped across providers or reloads), and `toolResult` metadata/prefix.
- **Write-ahead pending marker (WAL):** Before sending `session/prompt` to a **resumed** ACP session, `index.ts` appends `{ sessionId, pending: true }`. If the turn aborts, crashes, or Pi exits mid-turn, `resolveBranchSyncState()` sees `pending` as the last sync entry and forces a fresh ACP session next turn.
- **Branch/session isolation (`resolveBranchSyncState`):** Returns `undefined` (forcing `mode: "fresh"`) if:
  1. Last sync entry on branch is missing or has `pending: true`.
  2. `piSessionId` does not match `ctx.sessionManager.getSessionId()` (protects `/fork`).
  3. Any entry anywhere in `allEntries` references the same `sessionId` outside the current branch's `branchIds` (protects `/tree` rollback).
- **Prompt planning (`buildPromptPlan`):**
  - `mode: "continue"` requires `cwd` match, `syncedCount > 0`, **strict** `nonSys.length > state.syncedCount` (so retries/rollbacks start fresh), and matching `prefixHash`. Sends only messages after `syncedCount` (wrapping any intervening turns from other models in `<pi_conversation_delta>`).
  - `mode: "fresh"` sends `<pi_conversation_history>` + latest message, preserving any leading Pi compaction/branch summary (`SUMMARY_PREFIXES` pinning) so the 80,000-char budget trims old messages without ever dropping the summary.

### 1.2 Cross-Model Handoff (`pi-gravity-actions`)
- Internal `agy` tool calls are persisted in `pi-gravity-actions` custom entries keyed by `assistantTimestamp` (up to `MAX_STORED_TOOLS = 50` per flush, retaining `totalCount` and `durationMs`).
- `pi.on("context")` runs whenever the active model's provider is **not** `"agy"`. It collects `pi-gravity-actions` from the active branch and calls `injectAgyActionsForHandoff()` to non-destructively append a compact markdown summary of `agy`'s internal actions onto matching `agy` assistant messages.
- Across MCP pause/resume segments within a single `agy` turn, `resumePausedTurn()` guarantees strictly monotonic `output.timestamp = Math.max(output.timestamp, turn.lastAssistantTimestamp + 1)` so action entries for different segments never collide on `assistantTimestamp`.

### 1.3 MCP Bridge & Pause/Resume Continuation Loop (`mcp-bridge.ts`, `index.ts`)
- `selectBridgedTools()` filters out `AGY_NATIVE_TOOLS = { read, write, edit, bash }` so only Pi extension tools (`pi-link`, `codemode`, user MCP tools, etc.) are exposed to `agy`.
- `McpBridge` binds an ephemeral HTTP server on `127.0.0.1:0` with a per-process 48-hex-char random bearer token.
- `parseToolArgs()` strips `toolSummary`, which `agy` automatically injects into MCP tool calls, unless the Pi tool's JSON schema explicitly declares `toolSummary`.
- **Pause/resume mechanics:**
  1. When `agy` invokes a bridged MCP tool (`tools/call`), `handleBridgedToolCall()` returns a pending Promise and queues the call in `turn.queuedMcpCalls`.
  2. `scheduleMcpFlush()` waits 10ms to batch parallel MCP calls from the same `agy` step into a single Pi `AssistantMessage` with `stopReason: "toolUse"`.
  3. `flushQueuedMcpCalls()` emits Pi `toolcall_start`/`delta`/`end` events, clears the live widget, flushes **only finished** internal `agy` tools (`flushTurnActions(..., onlyFinished = true)` so tools still running across the MCP pause stay live), sets `turn.stream = null`, and ends the Pi stream with `reason: "toolUse"`.
  4. Pi executes the tool(s) natively (running Pi hooks, UI, permissions, session identity) and calls `streamAgy()` again with `ToolResultMessage`(s).
  5. `findContinuationResults()` walks backward to the last `assistant` message to match `awaitingResults` IDs **and** captures any steered `user` messages (text or images, e.g., incoming `pi-link` messages) appended while the tool ran.
  6. `resumePausedTurn()` opens a new Pi stream, remounts the live widget if internal tools/plan survived the pause, resolves the pending MCP HTTP Promises (appending steered content to the last tool result), and resolves any orphaned parallel calls as errors so `agy` never hangs.
  7. If Pi aborts during tool execution (`agent_end` with `activeTurn && !activeTurn.stream`), `cancelActiveTurn()` rejects pending MCP calls and notifies `session/cancel`.
  8. If the set of bridged Pi tools changes (`existing.mcpKey !== mcpKey`, e.g., `/link-connect`), `ensureAcpSession()` closes the old ACP session and starts a fresh one so `agy` discovers the updated tool list.
- Internal ACP `tool_call` notifications for bridged MCP tools (`mcp_pi_*`) and `update_steps` (already shown via `plan` updates) are suppressed via `turn.ignoredToolCallIds` so they aren't duplicated in `agy`'s action card.

### 1.4 Live Tool UI & Exact `filePath` Tracking (`tool-ui.ts`, `context-sync.ts`, `index.ts`)
- **Two distinct fields on `AgyToolRecord`:**
  - `target?: string` — display-oriented, single-line, clipped to 200 chars, may include `:StartLine-EndLine` suffix.
  - `filePath?: string` — exact machine-readable path normalized via `normalizeFilePath(rawPath, cwd, pathMod = path)`.
- **`normalizeFilePath()` rules:**
  - On Windows (`pathMod.sep === "\\"`): strip leading `/C:/` quirk and normalize separators to `/`.
  - On POSIX (`pathMod.sep === "/"`): preserve filename characters literally (including trailing spaces, consecutive spaces, literal `\`, and `:digits` suffixes).
  - Resolve relative paths against session `cwd` (`pathMod.isAbsolute(p) ? p : pathMod.resolve(cwd, p)`), never `process.cwd()`.
  - Convert paths inside `cwd` to relative paths; leave paths outside `cwd` absolute.
- **Lifecycle of `filePath`:**
  - `extractTargetInfo()` computes `filePath` first via `normalizeFilePath()`, then derives `target` (adding `:start-end` and `clipInline()`). `formatDisplayTitle()` also uses `normalizeFilePath()`.
  - `upsertAcpToolRecord()` **always preserves `record.filePath`** across partial ACP updates (because ACP may send `locations[0].path` in an `in_progress` update before sending `kind: "read"` in the `completed` update).
  - `flushTurnActions()` filters persisted records with `getAgyFileOpKind(t)`: if a tool is failed, unfinished, or not a file `read`/`write`/`edit`, `filePath` is omitted before calling `pi.appendEntry()` — preventing unbounded path strings (e.g., 64 KiB failed `read_file`) from bloating `.jsonl` while keeping the error card (`status: "failed"`) intact.
- **TUI rendering quirks:**
  - `makeBgFn()` re-injects the box background ANSI escape after every `\x1b[0m` emitted by `TruncatedText` / `truncateToWidth`.
  - Successful `read_file` outputs drop `outputPreview` to keep cards compact; failed `read_file` keeps the error preview.

### 1.5 Usage Normalization, `pi.appendUsage()`, and API-Equivalent Pricing (`index.ts`)
- **Reference model resolution (`resolveReferenceModel`):**
  - Looks up `modelId` (after `REFERENCE_MODEL_ALIASES`: `gemini-pro-orchestrator-neon` → `gemini-4-neon`, `gemini-pro-orchestrator` → `gemini-4-carbon`, `gemini-pro-orchestrator-argon` → `gemini-4-argon`).
  - Priority: (1) `ctx.modelRegistry.getAll()` preferring `"google"`, `"anthropic"`, `"openai"` (so user custom overrides win), (2) any other non-`"agy"` provider in `registryModels`, (3) pre-indexed `BUILTIN_REFERENCE_MODELS` from `getBuiltinModels("google" | "anthropic" | "openai")`.
  - Unknown models fall back to `ZERO_COST` and prefix-based `guessWindow()` (`claude-*` → `1_000_000 / 128_000`, `gpt-*` → `128_000 / 32_768`, default → `1_048_576 / 65_536`).
  - Both `toModel()` and `fromStoredModels()` hydrate `cost`, `contextWindow`, and `maxTokens` so stale cached `models-store.json` entries upgrade immediately without waiting 24h.
- **Multi-round usage split & tiered pricing:**
  - `agy` returns **cumulative** multi-round prompt tokens in `session/prompt`'s `res.usage`, whereas `usage_update.used` reports **current single-round context window occupancy**.
  - `resolveScaledOccupancy(rawPrompt, used)` returns `used` iff `used > 0 && rawPrompt > used`, else `undefined`.
  - When `scaledUsed !== undefined`:
    - `usage` (attached to `AssistantMessage`) scales `input`, `cacheRead`, `cacheWrite` down proportionally (`Math.floor(raw * scaledUsed / rawPrompt)`) so Pi's context meter and overflow detector see real window occupancy.
    - `extraUsage` (the exact remainder `raw - scaled`) is recorded via `pi.appendUsage({ kind: "agy_rounds", ... })` so footer and `/session` token & cost totals stay exact.
  - **Tiered pricing (`priceAgyUsage`):**
    - Passes `scaledUsed` as `tierPromptTokens` to both `usage` and `extraUsage` (and to `fullUsage` on paused-MCP cancellation).
    - This guarantees: (a) multi-round cumulative sums (e.g. 600k total across 4 rounds at 150k window) are priced at the 150k base tier, not the >200k tier; (b) `Math.floor` rounding at `used = 200_001` never drops `usage` to 200,000 and splits tiers; (c) single-round turns where `used` includes output (`199_999` prompt + `2` output, `used = 200_001`) leave `scaledUsed = undefined` so `calculateCost` uses the true prompt sum (`199_999`, base tier); (d) paused-MCP cancellations with `contextUsed = 0` pass `undefined` rather than `0`.

### 1.6 Compaction & Branch Summaries (`index.ts`, `context-sync.ts`)
- Detected via `systemPrompt.startsWith("You are a context summarization assistant.")` (`PI_SUMMARY_PROMPT_PREFIX`).
- Summary calls run in a fresh ACP session without MCP tools, instruct `agy` not to invoke tools, leave `syncState` untouched, and close their temporary session in `finally`.
- `pi.on("session_before_compact")` returns `undefined` (Pi runs its normal compaction) and calls `collectCompactionAgyFileOps()` with `[...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages]`.
- Matching `pi-gravity-actions` by `assistantTimestamp` of Pi's exact selected messages ensures that across compaction #1 → compaction #2, files touched in compaction #1's kept tail (which appear physically *before* the compaction #1 entry in `branchEntries`) are still collected during compaction #2.

### 1.7 Catalog Discovery & Refresh (`index.ts`)
- `fetchLiveCatalog()` spawns an isolated ephemeral `AcpClient`, registers it in `activeRefreshClients` (killed on shutdown), wires `signal` abort → `ephemeral.kill()`, calls `session/new` (`mcpServers: []`), parses `configOptions` (`id: "model"`) + `models.availableModels` (`${id}-${lvl}`), hydrates via `toModel()`, and kills the process in `finally`.
- `refreshModels()` caches for `CATALOG_TTL_MS = 24h` in Pi's `models-store.json`. When `allowNetwork === false` and cache is empty, it still maps `DEFAULT_CATALOG` through `toModel(entry, registryModels)` so user registry overrides apply offline.

---

## 2. Empirical Facts: `agy` (`1.5.25`) & Pi (`1.8.0`)

All points below were verified empirically against installed binaries and production logs (Dec 2026 audit of 6 Pi sessions: 143 `agy` turns, 36 MCP `pi-link` pauses, 76 `agy_rounds` entries, 396 internal tools, 4 compactions, ~54.9M tokens, and 21 `acp-server-*.log` files — 0 errors, 0 WAL leaks, 0 `-32002` failures).

### `agy` (`1.5.25`)
- **Model windows:** Live probe confirmed `claude-sonnet-5-5` emits `usage_update: { used: 14118, size: 1000000 }` (**1M context window**, matching Pi's `ANTHROPIC_MODELS`).
- **`usage_update` timing:** `agy` emits `usage_update: { used: 0, size: ... }` at turn start before generating tokens. Always treat `used <= 0` as "no occupancy sample yet".
- **Ephemeral `session/close` is a no-op for disk cleanup:** Empirically tested on `agy 1.5.25`: `session/new` creates an empty directory in `brain/<id>` either way; `conversations/<id>.pb` is **not** created by a bare `session/new` either way; `session/close` only cancels in-memory cascade/background tasks, so `ephemeral.kill()` releases everything an ephemeral catalog probe owns.
- **No `models/list` RPC:** ACP has no standalone model listing endpoint; `session/new` is the only source of `configOptions` + `models.availableModels`.
- **MCP `toolSummary` injection:** `agy` injects an extra `toolSummary` argument on MCP `tools/call` requests even when not declared in `inputSchema`. `mcp-bridge.ts` must strip it unless the Pi tool declares it.
- **`agy usage --json` quirks:**
  - Go `omitempty` omits `remaining_fraction` when it equals `0.0` → missing means `0%`, whereas a present non-numeric/non-finite value renders `"unavailable"`.
  - Untouched buckets (100% remaining) report Unix epoch `1970-01-01T00:00:00Z` for `reset_time` → ignore `resetMs <= 0`.
  - Non-JSON preamble may appear on stdout → slice between first `{` and last `}`.
- **Telemetry:** Passed `--disable-telemetry` in `ACP_ARGS`.

### Pi (`1.8.0`)
- **Extension loader aliases (`dist/core/extensions/loader.js`):** Pi aliases `@earendil-works/pi-ai/providers/all` (NOT `/providers/google.models`). Always import `getBuiltinModels` from `@earendil-works/pi-ai/providers/all` and keep the matching alias in `test/regression.mjs`.
- **Provider refresh publishing (`provider-composer.js`):** Pi always publishes the model array returned by `extension.refreshModels()`, even when `allowNetwork: false` or cache is fresh. Therefore hydrating `fromStoredModels()` takes effect immediately on startup/reload.
- **Compaction hook (`session_before_compact`):** Passes `event.preparation.fileOps` (`{ read, written, edited }` `Set<string>`s) **by reference** into `compact()` for both manual and automatic compaction. Returning `undefined` lets Pi perform its standard compaction while incorporating any paths added to `fileOps`.
- **Usage & footer:**
  - Pi's context meter & silent-overflow detector inspect `AssistantMessage.usage` (`input + cacheRead > contextWindow`).
  - `pi.appendUsage()` adds to session/footer token and cost totals **without** affecting context meter or overflow checks.
  - Pi's footer appends `(sub)` only when `oauth.isSubscription === true` (or hardcoded `kimi-coding`). The user explicitly confirmed they want API-equivalent reference costs displayed for `agy/*` even without `(sub)`.

---

## 3. Decision Log & "Do Not Re-Propose" Cemetery

Do **not** re-propose or re-implement any of the following without new contradictory empirical evidence:

| Rejected Idea | Why It Was Rejected |
| --- | --- |
| **Cross-process lockfile for 24h catalog refresh** | High Windows filesystem/stale-lock complexity for a rare, harmless ~3.4s background refresh. |
| **Reusing the live chat `AcpClient` inside `fetchLiveCatalog()`** | Breaks `AbortSignal` cancellation: Pi aborts prior refresh generations via `signal`, and killing the live chat client would destroy an active user conversation. |
| **Calling `session/close` + timeout in ephemeral `fetchLiveCatalog()`** | Empirically proven on `agy 1.5.25` to release zero extra disk resources beyond `ephemeral.kill()`, while adding hang/timeout complexity. |
| **Reconstructing `filePath` from legacy pre-0.3.0 `pi-gravity-actions`** | Legacy `target` strings are lossy (clipped to 200 chars, stripped spaces, `:line` suffix ambiguous with POSIX filenames like `notes/revision:2026`). Only exact `tool.filePath` is read. |
| **`--include-default-customizations=false` on `agy acp`** | Empirically measured to save 0 tokens while removing useful Antigravity defaults. |
| **Safe mode / `--sandbox` / `autoReview` permission prompts** | Pi itself operates permissionlessly; `--dangerously-skip-permissions` intentionally matches Pi's workflow. |
| **ACP `session/fork`** | Pi owns branching via `TranscriptContext` + `pi-gravity-sync` watermarks; fresh session seeding from Pi's branch is simpler and strictly consistent with `/tree` and `/fork`. |
| **Hardcoded price tables or price assertions in tests** | Breaks whenever Pi updates upstream model prices; always resolve from Pi's registry + `getBuiltinModels()` and compare dynamically in tests. |

---

## 4. Reviewer Adversarial Checklist

Every code review of `pi-gravity` should actively test or verify these concrete failure modes (all of which occurred during development):

1. **Partial ACP updates:** What happens if update #1 sends `locations[0].path` with `status: "in_progress"` (no `kind`/`name`), and update #2 sends `kind: "read", status: "completed"` without repeating the path? (`filePath` must survive and reach `fileOps.read`.)
2. **POSIX vs Windows filenames:** Test `notes/a\b`, `notes/name ` (trailing space), `project  v2/main.ts` (double space), `notes/revision:2026`, Windows `C:\repo\a.ts`, and `/C:/repo/a.ts`. Ensure `target` and `filePath` stay consistent when `process.cwd()` is a subdirectory of session `cwd` (`cwd = path.dirname(process.cwd())`).
3. **Failed / unfinished tools:** Ensure failed tools (`status: "failed"` or `exitCode !== 0`) and `in_progress` tools NEVER enter `compaction.fileOps`, NEVER persist unbounded `filePath` (e.g., 64 KiB path) into `pi-gravity-actions`, **and** still keep their error card (`status: "failed"`) in the persisted entry.
4. **Tiered pricing boundaries:** Test (a) multi-round cumulative >200k with `used = 150_000` → base tier; (b) `used = 200_001` where `Math.floor` splits buckets to sum `200_000` → high tier on both `usage` and `extraUsage`; (c) single-round `199_999` prompt + `2` output with `used = 200_001` → base tier; (d) paused-MCP cancel with `contextUsed = 0` on a tiered model → base/raw tier (not forced to 0).
5. **Multi-compaction kept tails:** Verify via real Pi `prepareCompaction()` that files touched in compaction #1's kept tail are collected during compaction #2.
6. **Offline & stale cache refresh:** Verify `refreshModels({ allowNetwork: false })` with stale cached models (missing costs / wrong windows) and with empty cache + `registryModels` overrides.
7. **Assertion strength in tests:** Never accept optional-chaining assertions (`rec?.filePath === undefined`) that would vacuously pass if the entire record disappeared — assert record presence & status first.
8. **Pack cleanliness:** Confirm `npm pack --dry-run --ignore-scripts` lists strictly the 9 allowlisted files (no `test/`, no `Handoff/`, no temp files).

---

## 5. Diagnostic & Audit Recipes

- **Inspect real Pi sessions using `pi-gravity`:** Session transcripts are NDJSON files under `C:\Users\andre\.pi\agent\sessions\*\*.jsonl`. Look for:
  - `type === "message"` with `message.provider === "agy"` (check `stopReason`, `errorMessage`, `usage`, `usage.cost.total`).
  - `type === "custom"` with `customType === "pi-gravity-sync"` (detect orphan `pending: true` WAL markers).
  - `type === "custom"` with `customType === "pi-gravity-actions"` (inspect tool counts, `filePath`, serialized byte sizes).
  - `type === "usage"` with `kind === "agy_rounds"` (multi-round deltas and cancelled-MCP usage).
  - `type === "compaction"` (check `details.readFiles` / `details.modifiedFiles` and `<read-files>` / `<modified-files>`).
- **Inspect `agy` server logs:** `C:\Users\andre\.gemini\antigravity-cli\log\acp-server-*.log` (search for `-32002`, `EPIPE`, `session/cancel`, `usage_update`).
- **Run a quick live `agy acp` probe:** Spawn `C:\Users\andre\AppData\Local\agy\bin\agy.exe` with `["acp", "--dangerously-skip-permissions", "--disable-telemetry"]`, send JSON-RPC `initialize` → `session/new` (`{ cwd, mcpServers: [] }`) over stdio NDJSON, inspect returned `configOptions`/`models`, and kill the process when done.
