# .pi

My personal [Pi](https://pi.dev) configuration. Scrappy and opinionated.

## Extensions

- [compact-lean](agent/extensions/compact-lean.ts): compacts session context to file pointers and non-reconstructible details via `/compact-lean`.
- [pi-rules](agent/extensions/pi-rules.ts): branch-local system prompt guidance via `/rules`.
- [uppercase-pi](agent/extensions/uppercase-pi/): rewrites standalone "pi" to "PI" in outbound system instructions ([tests](agent/extensions/uppercase-pi/test.mjs)).

## Workshop

- [pi-link](agent/workshop/pi-link/): local WebSocket network between Pi terminals ([README](agent/workshop/pi-link/README.md), [skill](agent/workshop/pi-link/skills/pi-link-tools/SKILL.md)).
- [pi-dock](agent/workshop/pi-dock/): detached resident Pi agents with persistent sessions ([README](agent/workshop/pi-dock/README.md), [skill](agent/workshop/pi-dock/skills/pi-dock/SKILL.md)).
- [pi-gravity](agent/workshop/pi-gravity/): native `agy/*` model provider bridging Google Antigravity (`agy acp`) into Pi ([README](agent/workshop/pi-gravity/README.md)).

## Skills

- [browser-use](agent/skills/browser-use/SKILL.md): direct browser control over CDP.
- [clipboard-copy](agent/skills/clipboard-copy/SKILL.md): copies text with PowerShell on Windows or OSC 52 on Termux.
- [gmail-tools](agent/skills/gmail-tools/SKILL.md): operates Gmail through bundled scripts over `browser-use`.
- [pi-link-goal-loop](agent/skills/pi-link-goal-loop/SKILL.md): goal-driven implement, review, fix, commit loop over `pi-link`.

The `pi-link-tools` and `pi-dock` skills live in their workshop packages above.

## Prompts

Slash commands in [agent/prompts/](agent/prompts/):

- **Work & review:** [/alone](agent/prompts/alone.md), [/pair](agent/prompts/pair.md), [/goal](agent/prompts/goal.md), [/minimal](agent/prompts/minimal.md), [/review](agent/prompts/review.md), [/commit](agent/prompts/commit.md)
- **Fleet & link:** [/dock-up](agent/prompts/dock-up.md), [/dock-down](agent/prompts/dock-down.md), [/link-compact](agent/prompts/link-compact.md), [/link-compact-lean](agent/prompts/link-compact-lean.md), [/link-document](agent/prompts/link-document.md), [/become-documenter](agent/prompts/become-documenter.md)
- **Thinking & writing:** [/decide](agent/prompts/decide.md), [/deepen](agent/prompts/deepen.md), [/explain](agent/prompts/explain.md), [/explain-html](agent/prompts/explain-html.md), [/research-prompt](agent/prompts/research-prompt.md)

## Docs

- [dead-key-bug.md](docs/dead-key-bug.md): VSCode terminal dead-key and bare-Fn fixes for `pi-tui`.
- [fn-key-glyph-bug.md](docs/fn-key-glyph-bug.md): standalone bare-Fn Private Use Area glyph fix for `pi-tui`.
- [pi-credential-loading.md](docs/pi-credential-loading.md): Pi credential resolution order and loading options.

## Other

- **Keybindings:** [agent/keybindings.json](agent/keybindings.json) maps follow-up messages to `Alt+Enter`.
- **Archived:** [pi-link-implement-review-commit](agent/skills_archived/pi-link-implement-review-commit/SKILL.md), older plan-driven orchestration kept with its [templates](agent/skills_archived/pi-link-implement-review-commit/templates/).
