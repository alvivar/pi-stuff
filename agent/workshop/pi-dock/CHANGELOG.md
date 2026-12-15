# Changelog

All notable changes to pi-dock are documented here.

This changelog is reconstructed from the git history from `2026-07-03` (first pi-dock commit)
through the present. A version here names a state of this checkout, dated by the day it was
completed. None of the versions documented here before 0.4.0 was published to npm; the 0.0.1
there only reserved the name.

Each entry ends with the commit that made the change. Entries under Unreleased get it when
their version is cut, so a new entry may not have one yet.

---

## 0.9.0 — 2026-12-15

### Breaking changes

- **Agents run Pi SDK 1.10.0.** The dependency moves from exactly `1.7.0` to exactly `1.10.0`.
  Agents and their extensions get the changes in Pi's changelog for 1.8.0, 1.9.0, 1.9.1 and
  1.10.0, including its breaking ones. In 1.8.0, `getShellConfig()` returns
  `commandTransport: "env"` for Git Bash on Windows. Extensions that launch it must put the
  command in the variable named by `SHELL_COMMAND_ENV_VAR` instead of appending it to `args`.
  Under Git Bash, Pi's bash tool no longer silently runs only part of a command longer than
  about 8 KB or made of newline-separated words without spaces.

  Since 1.8.0, `SessionManager.open(path)` without `sessionDir` puts new sessions created by
  `/new`, `/fork` and `/clone` in the default directory for the session's cwd, not beside the
  opened file. Pi creates the directory on first write. `pi-dock spawn --fork` creates the
  target session directory before writing the copy and still only reads the source.

  In 1.8.0, OpenRouter chat-completions image models in `models.json` must switch from
  `openrouter-images` to `openrouter-chat-images`: `openrouter-images` now means `POST /images`.
  In 1.10.0, `codemode`'s `reachesTools` returns `[]`. Extensions that register tools late
  should declare their namespace with `pi.registerPendingNamespace()` instead.

  The built-in catalog drops `radius/balanced` and `opencode/kimi-k2.7-code`. When `spawn`
  uses the provider default, `radius` now uses `deepseek-v4.1-flash` and `opencode` uses
  `kimi-k3.1-pro`. Existing agents wake with the stored model printed by `show`, not the new
  default. If that ref is no longer available, change it while the agent is off with
  `pi-dock set <name> --model <ref>`, then run `pi-dock start <name>`.

  Pi adds `google-ai-ultra` and offers `gpt-6.3-astra` on `openai` and `openai-codex` without
  `off` thinking. Pi discovers more unloaded llama.cpp models and uses the thinking
  levels their chat templates report. The system prompt's new `model` section names the current
  model even after an extension switches it.

  Two calls to `prompt()` in the same tick now respect the second call's queueing choice.
  Pi no longer keeps each skill's full text in memory per session. Codex WebSocket requests
  no longer resend the whole history when the output token limit shrinks. Pi retries more
  transient provider errors. On Windows, paths differing only in case no longer duplicate
  `AGENTS.md` or split edits to a new file across queues. Pi loads a symlinked extension file
  only once. When MCP is enabled, Pi cleans up stdio server wrappers on Windows and gives up
  after about 2.5 seconds if a child keeps the server's output open during shutdown.

  Pi updates `cross-spawn` to `7.1.2` and `minimatch` to `11.0.9` to fix security issues.
  On Windows, an MCP `command` with embedded arguments such as `"npx -y foo"` now fails; put
  the arguments in `args`. The low-severity advisory `GHSA-3924-r96c-gp9w` still applies to
  `minimatch`. (`a4eab6c`)

## 0.8.0 — 2026-11-29

### Breaking changes

- **Agents run Pi SDK 1.7.0.** The dependency moves from exactly `1.6.0` to exactly `1.7.0`.
  Agents and their extensions get the changes in Pi's changelog for 1.6.1 and 1.7.0, including
  its breaking ones: Pi migrates `showCacheMissNotices` to four settings under `notices`:
  `cacheMisses`, `cacheWarming`, `compactionCosts` and `reasoningDrops`. Extensions that used
  `SettingsManager.getShowCacheMissNotices()` or `setShowCacheMissNotices()` must use
  `getNotices()` or `setNotice()` instead. Pi no longer reports installs or updates; it removes
  `enableInstallTelemetry`, its getter and setter, and `PI_TELEMETRY`. Provider requests still
  identify Pi by user agent and version; Pi now sets its provider attribution regardless of the
  old telemetry setting.

  On OpenAI, Azure OpenAI, Anthropic and Google, `after_provider_response` now also fires for
  HTTP errors (4xx/5xx) and for each retried attempt. This does not change pi-dock's `turn`
  event. On `openai-codex`, GPT-6 requests now start at the selected thinking level instead of
  always starting at `medium`, and GPT-6.2 keeps earlier reasoning when an expired WebSocket
  reconnects.

  The built-in catalog drops 101 chat model refs. When `spawn` uses the provider default,
  `mistral` now uses `mistral-medium-latest`, `ant-ling` uses `Ling-3.1-flash`,
  `cloudflare-workers-ai` uses `@cf/zai-org/glm-5.3` and `cloudflare-ai-gateway` uses
  `workers-ai/@cf/zai-org/glm-5.3`. Existing agents wake with the stored model printed by
  `show`, not the new default. If that ref is no longer available, change it while the agent
  is off with `pi-dock set <name> --model <ref>`, then run `pi-dock start <name>`.

  An invalid `models.json` now appears as a `diagnostic` warning in the runner log. Pi can
  keep GitHub Copilot Claude models' prompt caches warm even while idle: set `cacheWarming`
  to `"streaming"` to prevent idle refreshes or `"off"` to prevent all refreshes. Pi retries
  more transient provider failures and no longer mistakes `plugin_request_too_large` for a
  context overflow. Long sessions load without overflowing the call stack on large entry
  counts or repeatedly scanning the same part of a long line. On Windows, Pi can find Git
  Bash outside Program Files via Git 2.47 or later. If saving truncated bash output to a
  temporary file fails, the tool keeps the truncated output and reports why. Gemini 4
  Hydrogen and Neon now accept `xhigh` thinking on `google` and `google-vertex`. (`c170c9f`)

- **`wait` reports unreadable status replies and other probe errors as
  `agent <name> wait request failed: <error>`** instead of saying the agent stopped or crashed.
  An absent pipe and a timeout keep their distinct messages. This also applies to
  `send --wait`. (`860d2ec`)

### Fixed

- **Failed startup handshakes include the last status error or refused reply, if any.** An
  absent pipe during startup does not overwrite this diagnostic. (`860d2ec`)
- **A runner that finds an existing manifest closes its socket before exiting.** If cleanup
  fails, the losing runner exits with an error rather than logging `failed` for the existing
  agent. (`a864869`)
- **Manifest write errors also report a temporary file that could not be removed.** The
  message includes both the original error and the cleanup error. (`a864869`)
- **A failed Unix socket probe reports the operating system's error** along with the socket
  path. A stale socket and a live owner are handled as before. (`a864869`)
- **`spawn` no longer loads extensions twice when no model is specified.** The CLI checks
  the default or fork's model without loading extensions, skills, prompt templates, themes or
  context files. Only the runner loads them. (`5ce2f8e`)
- **An agent without an available default model fails before publishing a manifest.** With no
  `--model` and no usable credentials, `spawn` reports `no model with usable credentials
  available` instead of naming the SDK placeholder `unknown/unknown`. The runner no longer
  stores that placeholder if it reaches the same condition at startup. (`5ce2f8e`)
- **Model errors include details from the catalog when available.** If `models` finds no match
  or `spawn` or `set` cannot find or authorize a model, the CLI prints the catalog detail after
  the error. A successful command prints no catalog warning. (`734e158`)
- **The CLI no longer passes the terminal's `OSC7577_TOKEN` to extensions or runners.** It
  clears the token at startup, before checking a model or launching a runner. (`288cd97`)

## 0.7.0 — 2026-11-22

### Breaking changes

- **Agents run Pi SDK 1.6.0.** The dependency moves from exactly `1.5.0` to exactly `1.6.0`.
  Agents and their extensions get the changes in Pi's changelog for 1.5.1, 1.5.2 and 1.6.0,
  including three breaking changes. OpenAI-compatible models no longer send `"tools": []` when
  all tools are disabled in a session that has used tools. A proxy that requires it needs
  `compat.requiresToolsWithToolHistory: true` in `models.json`. The grep tool no longer calls
  `GrepOperations.readFile` for context lines. Extension components now return
  `readonly string[]` from `render()`; extensions that edit the output in place must copy it
  first.

  The `find` tool now matches path patterns relative to the search directory: `src/*.ts` no
  longer matches `pkg/src/a.ts`. Use `**/src/*.ts` to match at any depth. When `spawn` uses
  the provider default, several providers pick newer models: `anthropic` uses `claude-opus-5-5`,
  and `openai`, `azure` and `openai-codex` use `gpt-6.2-sol` instead of `gpt-6.1-sol`. On
  GPT-6.2 Sol and Astra, `--thinking off` and `--thinking minimal` both use `low` reasoning
  effort; `show` prints the level requested.

  Pi now keeps eligible prompt caches warm for up to 30 minutes between runs, so an idle agent
  can make billable requests. Set `"cacheWarming": "streaming"` in Pi's global settings to
  restore the previous behavior between runs. Errors thrown by `pi.events` handlers now log
  `extension_error` with `on: events:<channel>`. If `stop` interrupts a batch of tool calls,
  the session records `Operation aborted` for calls that had not started. The agent sees those
  results when it wakes. Before it exits, the agent finishes saving any OAuth login it is
  refreshing, as Pi does. Pi updates `undici` from 8.12.3 to 8.12.4 for security fixes.
  (`ccfdcb4`, `c1edc2f`)
- **`compact` takes strict arguments, like `send`.** An unknown option fails with the usage
  line `pi-dock compact <name> [--] [instructions...]` before anything reaches the agent;
  before, `pi-dock compact w1 --help` compacted `w1` with the instructions `--help`.
  Instructions that start with `-` now follow `--`: `pi-dock compact w1 -- --help`. (`f4a1304`)
- **`compact` prints `<name> compacted`**, like `<name> stopped`, instead of `compacted`.
  (`f4a1304`)
- **Failed runner requests name the command and report the underlying error.** `start`, `send`,
  `compact` and `stop` report `agent <name> <command> request failed: <error>` for errors such
  as a connection closed before a reply. The first three used to report a stop or crash during
  `status`, `prompt` or `compact`; `stop` printed the agent name and the raw error.
  (`e00d3cb`, `ff0bd14`)
- **Refusals name the agent and the command.** `agent <name> refused start|send|stop: <reply>`:
  `start` said `refused status`, and `send` printed the bare JSON reply. A failed compaction
  prints `agent <name> compaction failed: <reason>` instead of the bare reason. (`e00d3cb`)
- **No short options.** `pi-dock -h` fails with `unknown command: -h; run pi-dock --help`, and
  `pi-dock logs <name> -f`, an undocumented alias, with `Unknown option '-f'`. Use `--help`
  and `--follow`. (`bf7e6e3`)

### Added

- **The log shows when Pi keeps an agent's prompt cache warm.** Each completed refresh, a
  billable request that Pi can make while the agent is idle or during a run, logs a
  `cache_warmed` event, with the run id if a run is on. The event has no cost field: Pi prices
  the request at API rates, which a subscription does not pay. A cancelled, failed or outdated
  refresh logs nothing. `"cacheWarming": "streaming"` prevents idle refreshes, but Pi can still
  refresh the cache during a run while the next request is slow to come. Set it to `"off"` to
  prevent those refreshes too. (`7d8ff37`, `3cdc643`)

### Changed

- **The docs say which model `ls` and `show` print.** It is the stored model, which every wake
  reapplies. `spawn` and `start` print the model in use, including any change an extension has
  already made. (`3cdc643`)

### Fixed

- **`spawn --fork` identifies a path it cannot access**: `cannot access fork source <path>:
  <error>`, with the path as entered and the original error. (`ff0bd14`)
- **The usage lines of `send` and `set` say what they require.** `send` takes the text or
  `--file`, exactly one: `pi-dock send <name> [--wait] (--file <path> | [--] <text>...)`.
  `set` takes at least one option: `pi-dock set <name> (--model <provider/id> | ...)...`.
  (`bf7e6e3`)
- **`models` finds a pasted ref whose provider id has a slash**, such as
  `pi-dock models local/llama/tiny`, which `--model` accepts. A ref matches if it contains the
  filter; a filter with `/` still also matches the provider and the model id separately, as in
  `pi-dock models anthropic/haiku`. The hints for an unknown `--model` use the same filter.
  (`bf7e6e3`)
- **A mistake in what you typed prints the usage line.** An invalid `--thinking` level, an
  invalid agent name and a name repeated in `stop` now print the reason and the command's usage
  line, like an unknown option; errors from running the command print no usage line. (`e00d3cb`)
- **`send --file` names a file it cannot read**: `cannot read prompt file <file>: <error>`,
  instead of Node's bare error. An empty file fails with `empty prompt` and no longer prints the
  usage line: that is only known once the file is read. `--file ''` fails with
  `Option '--file' must not be empty` and the usage line, like the other options. (`e00d3cb`)
- **`ls` and `show` report `stopping` when the runner answers that it is shutting down**, after
  a stop or a fatal error, instead of the `stopped` or `failed` in the log. `not-responding` now
  covers any failed status request, such as a reply that is not JSON, not only a timeout; they
  read the state from the log only when no runner is listening. (`87e0299`)
- **`stop` no longer tells you to kill a runner that is slow to exit.** The runner can be saving
  a refreshed login, and killing it then can invalidate that login.
  `did not exit within 5s; terminate PID <pid> externally` is now
  `did not exit within 5s; PID <pid> is still shutting down`. The 5 s and the exit code 1 stay.
  (`87e0299`)
- **`logs` reads the log of a spawn that created no agent.** A spawn that fails after its
  runner starts (e.g. `tools not found`) leaves a log but no manifest, and `logs` answered
  `no such agent`. It now prints any log there is. `no such agent` (no log and no manifest) and
  `no log for agent` (a manifest but no log) are unchanged. (`678a9cd`)
- **`--model` takes models whose provider id contains `/`.** `spawn`, `set` and the agent
  itself split the ref at its first slash, so such a provider, as Pi derives from a URL, was not
  found although `pi-dock models` listed it. They now match the whole `provider/id` ref.
  (`678a9cd`)

## 0.6.0 — 2026-11-07

### Breaking changes

- **Agents run Pi SDK 1.5.0.** The dependency moves from exactly `1.4.0` to exactly `1.5.0`.
  Agents and their extensions get Pi 1.5.0's changes, including its breaking one: tool
  arguments are validated with pi-schema, so TypeBox features outside JSON Schema no longer
  apply to extension tools. When no `--model` is given and Pi picks an OpenAI model by
  default, it is now `gpt-6.1-sol` instead of `gpt-5.5`. Compaction with a provider signed in
  through OAuth now uses that login, as prompts do. `npm audit` no longer flags undici. An
  extension package Pi cannot install no longer stops an agent from starting: the agent runs
  without it, and the log records a `diagnostic` warning, as for every extension package
  warning Pi reports. (`68a0900`)

### Added

- **`spawn --fork` starts an agent from a copy of an existing Pi session.** As with
  `pi --fork`, the copy is a new session in the current directory whose header names the
  source, which pi-dock only reads. The source is a session file or an exact session id, so an
  agent can fork its own conversation with `$PI_SESSION_FILE`. Without `--model`, the agent
  uses the source's model if it has credentials, and preflight checks that model. A spawn that
  fails before the agent exists removes the copy. (`c034578`)

### Changed

- **The docs no longer say that `pi --fork` leaves the agent untouched.** Pi ends an
  incomplete last line of the file it forks with a newline, a write to the agent's session if
  the agent is writing at that moment. The README and the skill now say to stop the agent
  first or fork a copy of its file; `spawn --fork` only reads it. (`3af1831`)

## 0.5.2 — 2026-11-01

### Changed

- **The docs explain how to open an agent's session in Pi and how to delete an agent.**
  The README shows `pi --fork` and `pi --session` with the file `show` prints, and that the
  agent must be stopped before its own session is opened. It also gives the manual steps to
  delete an agent, since pi-dock has no command for it. The skill states the rules and links
  there. (`8a4b634`)
- **The skill is shorter and keeps only what an agent needs to operate pi-dock.** It drops
  output formats the commands show themselves and logging internals, and moves the warnings
  up. It now says that stored settings cannot be unset, that only `set` must not overlap other
  changes or wakes, which `wait` failures may have done part of the work, and to delete an
  agent only after a successful `stop`. (`ff9dfbe`)
- **After a `stop` timeout, the docs have you confirm that the runner process exited.** They
  said to terminate the PID and then check `pi-dock ls`, but while that runner is still
  shutting down `ls` can show `failed` and `stop` can print `already stopped` or
  `already failed`. README and skill now say to confirm the process has exited before starting
  the agent again or deleting its files. (`437b2a6`)

---

## 0.5.1 — 2026-11-01

### Changed

- **The docs correct how `--tools` treats MCP tools and add two cautions.** README and skill
  said only `--no-tools` removes the MCP tools extensions register; a list that names any
  `mcp__` tool also keeps only the MCP tools it names. The skill now has agents check that a
  PID's command line contains `runner.mjs --name <name>` before terminating it, as the README
  does, and both say that `stop`, `set` and `start` on one agent must not overlap with other
  commands on it. (`f8e46be`)

### Fixed

- **A runner that fails startup no longer leaves the command waiting 20 s.** `spawn`, and
  `start`, `send` and `compact` when they wake an agent, stop waiting as soon as the runner
  they launched exits with an error, such as an unknown `--tools` name, and print the
  handshake diagnostics at once. A manifest that exists but cannot be read fails with its
  own error instead of the generic handshake failure. (`c2e44ae`)
- **Startup problems Pi reports are now logged.** An `--x` flag that no loaded extension
  defines, a value flag given without its value, and a provider or model an extension failed
  to register were dropped without a trace. Each boot now logs them as `diagnostic` events.
  A diagnostic does not itself stop startup; a failure it explains, such as a missing model,
  still does, and the log now shows the cause before `failed`. (`31ad290`)

---

## 0.5.0 — 2026-10-31

### Added

- **Per-agent system prompt and tools.** `spawn` and `set` take `--system-prompt <file>`, which
  replaces Pi's base prompt as `pi --system-prompt` does, and `--tools a,b` or `--no-tools`,
  an exact tool list applied on every wake. The agent stores the prompt's content, so the file
  can change or go. A tool no extension provides fails startup before the agent exists; `set`
  checks it at the next wake. `show` prints the prompt's size and the tools. It is not a
  sandbox: extensions whose tools are not listed stay loaded. (`3bde5e7`)

---

## 0.4.2 — 2026-10-27

### Fixed

- **On Unix, two runners can no longer both own one agent.** A crashed agent leaves its socket
  file behind, and runners waking it replace that file once nobody answers it. Two wakes could
  both find it stale and each listen in turn, the second unlinking the socket the first had
  just bound: two runners on one session, one of them unreachable, and for `spawn` two
  manifests, the last one kept. A runner now holds `~/.pi/dock/<name>.sock.lock` while it
  takes the socket, and one that finds it held exits like one that finds the agent running.
  A lock left by a runner killed meanwhile blocks the agent until removed by hand: a failed
  `spawn` or `start` names it. (`efb3463`)

---

## 0.4.1 — 2026-10-26

### Fixed

- **`spawn` works on Android (Termux).** It failed there with `EACCES`: the runner published a
  new agent's manifest with a hard link, and Android forbids hard links in app storage. The
  runner now writes the manifest to a temporary file and renames it into place, as `set` does.
  Only the runner that owns the agent's pipe creates its manifest, so concurrent spawns of one
  name rely on exclusive pipe ownership to start one agent, as wakes do. (`fdd90aa`)

---

## 0.4.0 — 2026-10-24

### Breaking changes

- **Agents run Pi SDK 1.4.0.** The dependency moves from `^0.99.2` to exactly `1.4.0`, since
  Pi ships breaking changes in minor versions. Agents, their extensions and their model names
  get Pi 1.x's changes, breaking ones included: for example the `azure-openai-responses`
  provider is now `azure`, so an agent whose manifest names the old one fails to wake until
  `set --model` changes it, and `before_agent_start` now also fires for runs extensions start.
  It also fixes `pi-dock compact <name> <instructions>` when compaction cuts inside a turn:
  the instructions now also guide the summary of that turn's start, which ignored them and,
  with no earlier history, left them unused. (`194d6fb`)

### Added

- **MIT license and npm package metadata.** pi-dock is licensed under MIT (`LICENSE`).
  `package.json` gains a description, the author, the license, `engines` (Node 22.19 or later,
  as the Pi SDK requires) and a `files` list, so the package ships only `bin`, `src`, the
  skill, the README, the changelog and the license. (`5e42799`)

### Changed

- **`pi install npm:pi-dock` is enough for Pi's AI agents.** Pi installs a package without
  putting its commands on PATH, yet the skill told agents to run `pi-dock`, so they also
  needed a global install. When `pi-dock` is not on PATH, the skill now has them run the
  package's `bin/pi-dock.mjs` with Node. The README installs pi-dock with `pi install`, with
  `npm i -g pi-dock` as an option for a `pi-dock` command on PATH. (`748f634`)

### Fixed

- **A woken agent keeps its cwd even before its first message.** Pi writes the session file
  only after the first message, so an agent stopped before any has none. Waking it from another
  directory gave its session that directory: the session file recorded it, and resuming the
  session in Pi opened there, while the agent's tools and extensions used the agent's cwd. The
  session now always takes the agent's cwd. (`507cbd8`)

- **Extensions that fail to load are logged.** An extension whose import or setup threw was
  left out without a trace, while `spawn` and `start` succeeded. Each one now logs
  `extension_error` with `on: load`, its path as `extension` and Pi's message as `reason`
  (e.g. `Failed to load extension: …`); the agent goes on without it. (`ec2f95f`)

- **Extensions get `session_shutdown` when an agent stops.** Runners disposed the session
  without it, so extensions skipped their cleanup (pi-link, for one, registers a handler). As
  Pi does on quit, the runner now emits it with reason `quit` after aborting any run, also when
  it fails after extension binding has completed, and waits for the handlers without a limit:
  a handler that hangs makes `stop` report `did not exit within 5s`. Handler errors at this
  point are not logged, so `stopped` or `failed` stays the last event. (`fa60cd6`)

---

## 0.3.0 — 2026-10-06

### Breaking changes

- **`stop` prefixes its output with the agent name.** It prints `<name> stopped`,
  `<name> already stopped` or `<name> already failed`, one line per agent, so scripts can tell
  the results of a multi-name stop apart. (`a6c9baf`)

- **`ls` aligns its columns instead of separating them with tabs.** Like `models`, each column
  is as wide as its longest cell, with two spaces between columns and no trailing spaces.
  Scripts that split `ls` output on tabs must split on whitespace; agent names and model refs
  contain no spaces. (`808fbf0`)

- **An empty `--model` or `--thinking` is a usage error.** `spawn` and `set` used to treat
  `--model ''` or `--thinking ''` as absent, so an unset variable in a script silently fell back
  to Pi's default model, the default thinking level or the manifest's value. They now exit 1
  with `Option '--model' must not be empty` (or `--thinking`) and the usage line, before
  anything is launched or rewritten. To use the default, omit the option. (`ed86c78`)

- **Manifests without `model` or `flags` are no longer supported.** Only agents spawned before
  0.1.0 have them. A wake of such an agent no longer fails with
  `manifest model missing … set --model <provider/id> to repair`; delete the agent's
  `<name>.json` and `<name>.log` and spawn it again. (`47c1dd0`)

- **Every compaction is logged, whoever started it.** Before, only `pi-dock compact` logged
  `compacted` or `compact_failed`; a compaction started by an extension (such as pi-link's
  `link_compact`) or by Pi when the context grew too large left no event. Each compaction now
  logs one outcome, with the `id` of the run it happened in, if any; it never ends that run. A
  cancelled or aborted compaction logs the new `compact_cancelled` instead of `compact_failed`,
  and `compact_failed`'s `reason` is now Pi's message (e.g.
  `Compaction failed: Nothing to compact (session too small)`); `compact` still prints the
  bare error. (`243ccde`)

### Added

- **`pi-dock stop <name>...` stops several agents.** The whole list is checked first: an
  invalid, unknown or repeated name stops nothing. Then each agent is stopped in turn; a failure
  on one (not responding, did not exit within 5 s) is reported on stderr, the others are still
  stopped, and the exit code is 1. There is no `--all` and no pattern. (`a6c9baf`)

- **The log shows when extension messages enter an agent's context.** A new
  `external {id?, type}` event is logged whenever a custom extension message (for pi-link,
  type `link`) enters the session, with the id of the run it joins, if any; `logs` prints it as
  `external [id=…] type=link`. Only the type is logged; the content stays in the session file. It
  marks entry, not cause, and its absence proves nothing: extension prompts sent as user
  messages are not seen. (`2bf2947`)

- **README recipes for unattended teams.** A watchdog script stops an explicit roster at an
  absolute deadline, one name at a time, records each result and never kills a PID. An
  observer script waits for an agreed final marker, fresh per mission, as the last line of a
  `text` event from the lead, instead of trusting `done` or idle. Both are small Node scripts
  that run on Windows and Unix, and the skill points to them. (`9d934c1`)

### Changed

- **The skill states two facts from real use.** A `done` (or an idle agent) does not mean a
  team of agents has finished: extension callbacks such as pi-link replies can start later
  work, so a team's conclusion is an agreed signal in its `text`, and the artifact still needs
  checking. And `wait` or `send --wait` printing nothing means the run's last turn wrote no
  text; the earlier text is in `logs`. (`0e09f39`)

### Fixed

- **A wake never creates an agent.** If an agent's manifest disappeared before its runner
  started, the runner used to create a new agent, with a new session in the command's current
  directory. Now only `spawn` creates; a wake without a manifest logs `failed` with the
  missing file and exits, and the command reports the failed handshake. (`0e4a616`)

- **`stop` reports `already stopped|failed` only when nothing listens on the agent's pipe.**
  Before, any pipe error other than a timeout counted as already off, so a connection closed
  before the reply, or a reply that is not JSON, printed `<name> already failed` and exited 0
  while the agent could still be running. Those errors now fail that agent with
  `agent <name> <error>` on stderr, and `stop` exits 1. (`bd53b03`)

- **Concurrent wakes start one runner.** Two `start`s (or `send`s) at once could launch two
  runners for one agent: both opened the session and loaded its extensions (pi-link connected
  twice), and the second then logged `failed` with `EADDRINUSE` in the agent's log. Now a
  runner takes the agent's pipe before it opens the session or loads extensions, and a runner
  that finds the pipe taken exits without a trace. Requests that arrive while the agent is
  starting wait until it is ready. (`fee5903`)

- **`start` wakes only an agent that is off or shutting down.** It used to launch a runner on
  any pipe error other than a timeout and on any refusal, even with a runner still listening.
  Now it follows the same rule as `send` and `compact`: it wakes only when nothing listens or
  the runner answers `terminal`. A connection closed mid-request fails with
  `agent <name> stopped or crashed during status`, and any other refusal with
  `agent <name> refused status: <reply>`. (`27f51cf`)

- **`ls` and `show` report `not-responding` for an agent that does not answer in time.** They
  used to fall back to the log and show such an agent as `failed`, even if it was alive.
  `not-responding` says only that it did not answer within 200 ms; it is computed on each call
  and never logged. (`27f51cf`)

- **A compaction started by an extension shows as `compacting` and makes `compact` busy.**
  Only a compaction started with `pi-dock compact` used to count: during one an extension
  started (for example a remote compaction through pi-link), the agent showed as `idle`, and
  `pi-dock compact` was accepted and cancelled it. (`c3ed627`)

- **Errors thrown by extension handlers are logged.** Pi catches them and the agent keeps
  working, but nothing recorded them: an extension whose `session_start` threw left only
  `spawned` in the log. Each one is now logged as
  `extension_error {id?, extension, on, reason}`: the extension's file, the event its handler
  ran for, and the error message. Errors raised once the agent is stopping are not logged, so
  the terminal event stays last. (`f6ee480`)

- **A failed log write no longer stalls the prompt queue.** A failed write while a queued
  prompt or compaction ran could leave the runner alive with its queue stuck, so every later
  prompt waited forever without a report. The runner now fails: it logs `failed` if it still
  can, and exits either way. A prompt whose `queued` event cannot be written is refused with
  the error and is not queued; the agent stays usable. (`34871e5`)

- **A torn last log line no longer breaks `wait`.** If a write was cut short (power loss, full
  disk), the next wake appended its first event onto the fragment, and `wait` failed on the
  merged line from then on, even for earlier results. A wake now truncates the log to its
  last complete line first; the fragment is discarded. (`23447f3`)

- **`set` on an agent that is shutting down says it is running.** Any reply on the agent's
  pipe now gives `agent <name> is running — stop it first`. Before, a reply other than a
  normal status, such as the refusal of a runner that is shutting down, gave the misleading
  `agent <name> liveness check failed: invalid status reply`. A reply that is not JSON now
  reports the raw parse error, as `stop` does. `set` refuses in exactly the same cases. (`b41aa08`)

- **Extensions in a runner see `ctx.hasUI` as false.** Runners gave extensions their own copy
  of Pi's no-UI context, which Pi does not recognize, so `ctx.hasUI` was true although nobody
  can answer a dialog: an extension that checks it asked for confirmations that always
  returned false instead of taking its headless path. Runners now use Pi's own no-UI context;
  `ctx.ui.theme` still works. (`3d8c017`)

---

## 0.2.0 — 2026-10-01

A usability release: prompts get ids and results you can wait for, argument validation is
stricter, and the operating instructions for AI agents ship as a Pi skill. Agents
created by 0.1.0 are not migrated: their manifest's `budget` field is ignored, and the next
`set` drops it.

### Breaking changes

- **The turn/time budget is gone; agents have no limits.** `--budget` on `spawn` and `set` is now
  an unknown option, a run is never stopped for running long, and `failed` with reason `budget`
  no longer happens. An agent runs until `stop` or a crash. (`6a85715`)

- **Arguments are strict.** Every command except `compact` rejects unknown options and extra
  arguments with its usage line instead of ignoring them; `--help`/`-h` reject extra arguments
  too. `send` now parses options, so prompt text that starts with `-` goes after `--`.
  `compact` still takes all remaining arguments as instructions. (`7d0df98`, `4b51331`,
  `2e6644f`)

- **`ls` prints `name state model age`.** The `turns`, `elapsed` and `session` columns are
  gone; age is the time since creation in its largest whole unit (`45s`, `12m`, `5h`, `43d`).
  The session file moved to `show`. (`7d0df98`, `d28c4cb`)

- **`logs` is readable by default.** Each event prints as `<ts> <event> key=value…`, with
  assistant text verbatim below it, instead of a JSON payload. `--raw` prints the stored NDJSON
  lines. (`d28c4cb`)

- **Log events changed.** A prompt now logs `queued {id}`, `run {id}`, `turn`/`text` with the
  id, and ends with `done {id}` (replacing `idle`) or `run_failed {id, reason}`. `turn` lost its
  `n` counter, `dropped` lists the lost prompt ids (`ids`) instead of a count, and
  `stopped`/`failed` carry the id of the run they interrupted. Work that extensions start while
  the agent is idle logs `turn`/`text` without an id. (`dc522b1`, `6a85715`)

- **Command output changed.** `send` prints the prompt id instead of `{"ok":true}`; `spawn` and
  `start` print `<name> <state> <provider/id>`; `set` no longer prints `budget=`. (`dc522b1`,
  `1b4a0b2`, `6a85715`)

- **Pipe replies changed.** `status` returns `{ok, state, model, pid}` (no `turns`), `prompt`
  returns `{ok, id}`, and `stop` returns `{ok, pid}`. This matters only to tools that talk to the
  pipe directly. (`1b4a0b2`, `dc522b1`, `fa99f13`)

### Added

- **`pi-dock models [filter]` lists the models you can use.** Only models with configured
  credentials appear, as `provider/id` with context, max-out, thinking and images columns. The
  `model … not found` error now points to it. (`1b4a0b2`)

- **`pi-dock show <name>` prints one agent's details.** Name, state, model, thinking, flags,
  cwd, session file and creation time, one key and value per line, without waking the agent.
  (`d28c4cb`)

- **Prompts have ids, and `pi-dock wait <name> <id>` waits for one.** `wait` prints the run's
  final text and exits 0 when it is done, or exits 1 with the reason when the run failed, the
  prompt was dropped, the agent stopped or crashed, or the id is unknown. It has no timeout and
  never wakes the agent; a run that already ended is reported at once. (`dc522b1`, `4b51331`)

- **`send --wait` and `send --file <path>`.** `--wait` sends and then waits: the id goes to
  stderr, so you can re-attach with `wait`, and only the final text goes to stdout. `--file`
  reads the prompt from a UTF-8 file. (`4b51331`)

- **A failed run no longer looks like success.** When a run's last turn ends in an unrecovered
  provider error or abort, the log says `run_failed` with the reason and `wait` exits 1. The
  agent stays on. (`dc522b1`)

- **The `compacting` state.** `ls`, `show` and `start` report `compacting` while a compaction
  runs. (`6ce3e23`)

- **`--thinking max`.** The thinking levels are now `off|minimal|low|medium|high|xhigh|max`.
  (`1b4a0b2`)

- **`logs --tail <n>`** prints only the last n events. (`d28c4cb`)

- **`pi-dock skill` and the pi-dock Pi skill.** The operating guide for AI agents (workflow,
  outcomes, recovery, warnings) moved out of `--help` into `skills/pi-dock/SKILL.md`, which
  `pi-dock skill` prints verbatim. pi-dock is now a Pi package exposing only that skill, so
  `pi install path/to/pi-dock` makes Pi agents load it when a task involves pi-dock. `--help`
  is a short human guide that points AI agents to it. (`e60bcf6`, `3c0b8f9`)

- **README.** Install steps, quick start, the commands, how resident agents work, recovery,
  data locations, and the trust and no-limits warnings. (`3c0b8f9`)

### Fixed

- **`stop` confirms the agent actually exited.** It prints `stopped` only once the runner process
  is gone; if it is still alive after 5 s, `stop` fails with
  `agent <name> did not exit within 5s; terminate PID <pid> externally`. Before, it reported
  `stopped` as soon as the runner acknowledged, so a `set` right after could find it still
  running. (`fa99f13`)

- **A stop or crash during `send` or `compact` is reported, not retried.** Before, a runner
  that closed mid-request was woken and sent the same request again. Now they wake the agent
  only when nothing is listening or the runner is shutting down, never on a mid-request close,
  which fails with `agent <name> stopped or crashed during <cmd>`. (`6ce3e23`)

- **`compact` waits for the real result.** It used to give up after 10 minutes and report the
  agent as not responding while the compaction went on. It now waits without a timeout (Ctrl-C
  only stops waiting), and a failed compaction is logged as `compact_failed` with its reason.
  (`6ce3e23`)

---

## 0.1.0 — 2026-10-01

The first complete pi-dock, developed from 2026-07-03. `package.json` called it `0.1.0-dev`.
This entry describes the code at `968f4f4`, the last code change before the 0.2.0 work. It
includes the move to Pi SDK 0.99.2 and the model suggestions from the same day: they predate
the 0.2.0 changes, and the paid end-to-end smoke test passed (69/69) on exactly this state.

### Commands

- **`spawn --name <name>`** creates an idle agent in the current directory and prints
  `<name> <state>`; it takes no prompt. Options: `--model <provider/id>`,
  `--thinking off|minimal|low|medium|high|xhigh`, `--budget <turns>[,<minutes>]|off` and
  repeatable `--x key[=value]`. (`094ce53`, `4db9c97`, `26bcfc9`)
- **`send <name> <text>`** delivers a prompt (the remaining arguments joined by spaces), wakes
  a stopped or failed agent first, and prints the pipe's reply, `{"ok":true}`. It never creates
  an agent. Replies appear as `text` events in the log. (`094ce53`)
- **`start <name>`** wakes an agent without a prompt; **`stop <name>`** powers it off and
  prints `stopped`, or `already stopped|failed`. (`094ce53`)
- **`ls`** prints `name state turns elapsed session`. States are `idle` and `running` while the
  runner answers, otherwise `stopped` or `failed` from the last complete log line. (`094ce53`)
- **`logs <name> [--follow]`** prints each event as `<ts> <event> {json}`. (`2b93a39`,
  `ab6668a`)
- **`set <name> [--model] [--thinking] [--budget] [--x ...]`** changes a powered-off agent's
  configuration for its next wake. (`4db9c97`, `26bcfc9`, `e34e8e4`)
- **`compact <name> [instructions]`** compacts an idle agent's session, waking it if needed,
  waits up to 10 minutes and prints `compacted`. (`4db9c97`)
- **`--help`/`-h`** (and bare `pi-dock`) prints usage and the resident workflow. (`26bcfc9`)

### Behavior

- **Resident agents.** Each agent is one detached runner process hosting one Pi session. It
  never exits because work finished, only on `stop`, a budget breach or a fatal error, and the
  next wake reopens the same session with its memory. There is no delete command. (`094ce53`)
- **Per-run budget, on by default.** Each prompt's run was limited to 20 turns and 30 minutes
  (`--budget <turns>[,<minutes>]`, or `off`). Exceeding it stopped the agent as
  `failed` with reason `budget`; the next `send` or `start` woke it. Work that extensions
  started while idle was not budgeted. (`094ce53`, `bf02f8e`, `26bcfc9`)
- **Preflight.** `spawn` and `set --model` check that the model exists and has credentials
  before creating or changing anything; an unknown model suggests up to five matching ones.
  (`fd437a0`, `968f4f4`)
- **Extension flags.** `--x key[=value]` passes opaque flags to the agent's extensions on every
  wake, so a docked agent can join pi-link with `--x link`. (`bf02f8e`)
- **Pi SDK 0.99.2.** pi-dock runs agents with its own `@earendil-works/pi-coding-agent`
  `^0.99.2` (previously `^0.80.3`). (`d865687`)
- **Data.** `~/.pi/dock/<name>.json` (manifest), `<name>.log` (NDJSON events: `spawned`,
  `turn {n}`, `text`, `idle`, `compacted`, `dropped {n}`, `stopped`, `failed {reason}`) and a
  named pipe (`\\.\pipe\pi-dock-<name>`, or a Unix socket in `~/.pi/dock`). (`3296490`,
  `094ce53`, `d2b4d76`)

### Hardening before 0.1.0

- **Race-safe creation.** Concurrent `spawn`s of one name produce exactly one agent; the others
  report `agent already exists`. (`1e4e2b4`)
- **Complete UTF-8 log records.** `logs --follow` and state derivation read only complete lines,
  so a half-written multibyte event is never printed or misread. (`ab6668a`)
- **`set` only on a confirmed powered-off agent.** A live, unresponsive or uncertain agent is
  refused. (`e34e8e4`)
- **Portable names.** Names are lowercase `a-z0-9` segments joined by `.`, `_` or `-`, at most
  64 characters, never a Windows device name, and are validated before any file or pipe access.
  (`507f157`)
- **The manifest's `provider/id` model is the only wake authority.** (`e0a1654`)
- **Unix stale sockets** left by a crashed runner are detected and replaced. (`d2b4d76`)
