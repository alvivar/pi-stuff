---
description: Spawn or wake the pi-dock fleet for the current project
argument-hint: "[prefix or overrides]"
---

Follow the `pi-dock` skill to bring up the worker fleet for the current project (${ARGUMENTS:-infer a short project prefix from the current directory or link group}).

Fleet (in the current directory, joined to this terminal's `pi-link` group):

- `<prefix>-implementer`: Astra (`openai-codex`), `high` thinking
- `<prefix>-reviewer`: Opus (`anthropic`), `high` thinking
- `<prefix>-committer`: Sol (`openai-codex`), `medium` thinking
- `<prefix>-compactor`: Sol (`openai-codex`), `medium` thinking

- Check `link_list` first (ask if this terminal is not connected to `pi-link`) and `pi-dock ls` for existing agents.
- Resolve exact model refs with `pi-dock models` (preferring my latest enabled models, unless overridden above).
- Spawn missing workers with `pi-dock spawn --name <name> --model <provider/id> --thinking <level> --x link-name=<role>@<group>` (if ungrouped, use `<name>`), or wake existing ones for this directory with `pi-dock start <name>`. Ask before proceeding if a name belongs to another directory.
- Confirm all four appear in `link_list` and report their names, models, states, and the `pi-dock stop ...` command to shut the fleet down. Do not start any tasks.
