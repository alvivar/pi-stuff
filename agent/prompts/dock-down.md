---
description: Stop the pi-dock fleet for the current project
argument-hint: "[prefix or agents]"
---

Follow the `pi-dock` skill to stop the worker fleet for the current project (${ARGUMENTS:-the fleet belonging to the current directory and link group}).

- Check `pi-dock ls` and `link_list`, and confirm `cwd` with `pi-dock show <name>` for active or matching agents so you only target this project's agents. Never stop agents from other directories.
- If any target agent is currently `running` or `compacting`, ask before stopping it.
- Power them off with `pi-dock stop <name>...` (do not delete manifests, logs, or sessions unless asked).
- Report the result for each agent, or note if none were running.
