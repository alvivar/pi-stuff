---
description: Propose the minimal implementation that meets the goal
argument-hint: "[work]"
---

Propose the minimal implementation for ${ARGUMENTS:-the work established in the current discussion}.

- Start from the original goal and what already exists, and question the need for new architecture before refining it. Aim for the simplest readable, idiomatic solution that meets the goal; don't favor fewer lines over clarity.
- Justify every addition (including abstractions, dependencies, checks, fallbacks, or tests) with a concrete need or risk for the current goal.
- Rely on contracts already guaranteed by types, callers, or other layers, and never silently mask failures. Under ambiguity, state your assumption rather than covering every interpretation.

State what you actually checked.

Do not modify files or initiate orchestration.
