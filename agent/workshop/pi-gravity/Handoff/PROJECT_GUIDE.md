# pi-gravity — Project Guide (Implementer & Reviewer Reference)

**pi-gravity** is an npm-published Pi model provider extension (`agy/*`) that bridges Google Antigravity CLI (`agy acp`) into Pi (`@earendil-works/pi-coding-agent >= 1.8.0`).

- **Working directory:** `C:\Users\andre\.pi\agent\workshop\pi-gravity` (synced externally via FreeFileSync to the user's publish repo; **do not** run `git commit`, bump `package.json` version, or `npm publish` unless explicitly requested).
- **Release state:** `0.2.0` is published; `0.3.0 — Unreleased` changes are implemented and verified on disk (see `CHANGELOG.md`).
- **Packaging:** `package.json` uses a strict `"files"` allowlist (`index.ts`, `acp-client.ts`, `context-sync.ts`, `mcp-bridge.ts`, `tool-ui.ts`, `README.md`, `CHANGELOG.md`, `LICENSE`). Anything inside `test/` or `Handoff/` is automatically excluded from the npm tarball.

---

## 1. Codebase Map

| File | Responsibility |
| --- | --- |
| `index.ts` | Pi provider registration (`agy`, `API_NAME = "pi-gravity-acp"`), ACP subprocess lifecycle, streaming, live TUI widget mount, MCP ↔ Pi `toolUse` pause/resume loop, usage scaling & API-equivalent pricing, `session_before_compact` hook, `/agy-usage` command, isolated 24h catalog refresh. |
| `acp-client.ts` | Minimal stdio NDJSON JSON-RPC 2.0 client for `agy acp`, `resolveAgyBinary()`, and `CLIENT_VERSION` read directly from `./package.json`. |
| `context-sync.ts` | Pure dual-context watermark logic (`pi-gravity-sync`, WAL `pending` markers), branch/session isolation (`/tree`, `/fork`), cross-model handoff (`pi-gravity-actions` injection), `getAgyFileOpKind()`, and `collectCompactionAgyFileOps()`. |
| `mcp-bridge.ts` | Ephemeral loopback-only (`127.0.0.1`) Streamable HTTP MCP server exposing non-core Pi extension tools (everything except `read`, `write`, `edit`, `bash`) into `agy`, with per-process random bearer token and `toolSummary` stripping. |
| `tool-ui.ts` | ACP `tool_call`/`tool_call_update` metadata extraction (`normalizeFilePath`, `upsertAcpToolRecord`), live themed `@earendil-works/pi-tui` spinner widget (`pi-gravity-live`), and collapsible transcript card (`renderAgyActionsEntry`). |
| `test/regression.mjs` | Self-contained 8-suite regression harness (`TEST_1`..`TEST_8`) loading `.ts` modules via Pi's `jiti` and testing against real Pi internals (`prepareCompaction`, `calculateCost`, `getBuiltinModels`) plus mock ACP binaries and live loopback HTTP MCP calls. |

---

## 2. Non-Negotiable Invariants (Do Not Break)

1. **Dual-context watermark & WAL safety (`context-sync.ts`, `index.ts`):**
   - Persist `{ sessionId, pending: true }` **before** mutating a resumed ACP session (`session/prompt`).
   - `resolveBranchSyncState()` must invalidate the watermark on `pending`, `piSessionId` mismatch (`/fork`), or any sync entry for the same `sessionId` outside the active branch (`/tree` rollback).
   - Isolated `/compact` and `/tree` summary calls (`isSummaryCall`) must never mutate `syncState`, never bridge Pi tools, and must close their temporary ACP session in `finally`.
2. **Usage scaling & tiered pricing (`index.ts`):**
   - `resolveScaledOccupancy(rawPrompt, used)` (`used > 0 && rawPrompt > used ? used : undefined`) is the **single rule** used for both token scaling and tiered pricing across `splitAgyUsage()` (`usage` + `extraUsage`) and paused-MCP cancel (`fullUsage`).
   - Never let `Math.floor` rounding on split prompt buckets drop a `used > 200_000` turn into the lower pricing tier, and never use `used` for tier selection on single-round turns where `used >= rawPrompt` (because `used` includes output tokens).
   - Never hardcode price tables in production code or tests; derive prices from Pi's registry (`ctx.modelRegistry.getAll()`) and `getBuiltinModels("google" | "anthropic" | "openai")` via `@earendil-works/pi-ai/providers/all`.
3. **Exact `filePath` tracking & compaction `fileOps` (`tool-ui.ts`, `context-sync.ts`, `index.ts`):**
   - `normalizeFilePath(rawPath, cwd, pathMod = path)` resolves relative paths against the **session `cwd`** (never `process.cwd()`), preserves POSIX filename characters (trailing spaces, literal `\`, consecutive spaces, `:digits`), and converts `\` → `/` and strips leading `/C:/` **only on Windows** (`pathMod.sep === "\\"`).
   - Display `target` and `formatDisplayTitle()` derive from `normalizeFilePath()` so UI labels never disagree with tracked `filePath`.
   - Keep `record.filePath` in memory across partial ACP `tool_call`/`tool_call_update` events in `upsertAcpToolRecord()`; strip `filePath` **only when persisting** in `flushTurnActions()` for any tool where `getAgyFileOpKind(t)` is `undefined` (failed, unfinished, or non-file tools).
   - `session_before_compact` must return `undefined` (never hijack Pi's compaction) and pass `[...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages]` to `collectCompactionAgyFileOps()` so files from kept tails survive across multiple compactions.
4. **Catalog refresh isolation (`index.ts`):**
   - `fetchLiveCatalog()` must run in an **isolated ephemeral `AcpClient`** killed on `signal` abort and in `finally`. Never couple it to the live chat `client`, and do not add `session/close` timeouts to ephemeral catalog probes.
   - `fromStoredModels()` and offline `DEFAULT_CATALOG` fallback must both hydrate `cost`, `contextWindow`, and `maxTokens` from `registryModels` + built-in reference models.
5. **ACP `-32002` recovery (`index.ts`):**
   - Recover transparently (fresh session + full history) if `-32002` occurs during `applyModelAndThinking()` on a resumed session.
   - **Never** auto-retry `session/prompt` on `-32002`; clear cached state so the next user attempt starts fresh.
6. **No silent failure masking:**
   - `acp-client.ts` reads `CLIENT_VERSION` directly from `./package.json` and throws if missing/invalid (no `"0.0.0"` fallback).
   - Do not swallow errors in MCP bridge HTTP listeners or `pi.appendUsage()` cancellation paths.

---

## 3. Engineering & Communication Standards

- **User language:** Respond to the user in **Spanish**. Write all code, comments, tests, and documentation in **English**.
- **Simplicity first:** Write the simplest readable, idiomatic code that satisfies the requirements. Never favor fewer lines over clarity.
- **Minimalism:** Add abstractions, dependencies, checks, fallbacks, and tests **only** for a concrete need or risk in the current task. No backwards-compatibility shims or unnecessary config knobs.
- **Trust existing contracts:** Don't re-check invariants already guaranteed by types, callers, or other layers.
- **Empirical verification:** Validate assumptions against the real `agy` binary and installed Pi `1.8.0` runtime files before proposing or implementing protocol/API changes.

---

## 4. Environment & Verification Gate

### Local Tool Paths (Windows)
- **Pi `1.8.0` runtime & types:** `C:\Users\andre\.pi\agent\install\releases\1.8.0\node_modules\@earendil-works\` (`pi-ai`, `pi-coding-agent`, `pi-tui`, `jiti`). *(If Pi upgrades beyond `1.8.0`, update the version segment in `test/tsconfig.check.json`; `test/regression.mjs` auto-discovers the latest release.)*
- **TypeScript compiler (`tsc`):** `C:\Users\andre\.pi\agent\workshop\pi-sub\node_modules\typescript\bin\tsc`
- **Antigravity CLI (`agy` `1.5.25`):** `C:\Users\andre\AppData\Local\agy\bin\agy.exe`
- **Pi user state:** `C:\Users\andre\.pi\agent\` (`models-store.json`, `sessions\`, `npm\node_modules\pi-gravity`)
- **`agy` ACP logs:** `C:\Users\andre\.gemini\antigravity-cli\log\acp-server-*.log`

### Required Verification Commands (Run After Every Change)

1. **Strict TypeScript check (0 diagnostics across all 5 `.ts` files):**
   ```powershell
   node C:\Users\andre\.pi\agent\workshop\pi-sub\node_modules\typescript\bin\tsc -p C:\Users\andre\.pi\agent\workshop\pi-gravity\test\tsconfig.check.json
   ```
2. **Full regression suite (all 8 blocks must print `TEST_1_TOOL_UI_OK` .. `TEST_8_COMPACTION_FILE_OPS_OK`):**
   ```powershell
   node C:\Users\andre\.pi\agent\workshop\pi-gravity\test\regression.mjs
   ```
   *(Note: requires localhost TCP bind for the MCP bridge tests on Windows; if running in a restricted sandbox, run outside sandbox.)*
3. **Package allowlist sanity check (must list exactly 9 files, excluding `test/` and `Handoff/`):**
   ```powershell
   npm pack C:\Users\andre\.pi\agent\workshop\pi-gravity --dry-run --ignore-scripts
   ```

### Windows / PowerShell Notes
- Windows PowerShell 5.1 does not support `&&` / `||` (use `;` and check `$LASTEXITCODE`) and strips double quotes inside single-quoted inline `node -e` arguments (prefer short `.mjs` scripts for non-trivial probes).
- Never use `npm pack` without `--dry-run` inside the repo root (it leaves a `.tgz` artifact).
