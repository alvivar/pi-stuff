---
description: Review work for correctness and unjustified complexity
argument-hint: "[work]"
---

Review ${ARGUMENTS:-the work established in the current discussion}.

- Judge it against the actual goal: verify correctness, and favor the simplest readable, idiomatic solution that fits what already exists. Don't favor fewer lines over clarity.
- Treat unjustified complexity as a defect: every addition (including abstractions, dependencies, checks, fallbacks, or tests) must answer a concrete need or risk for the current goal, and so must anything you ask to add.
- Flag silently masked failures and redundant checks of contracts already guaranteed by types, callers, or other layers. Under ambiguity, prefer an explicit assumption over handling every interpretation.

State what you actually checked.

Do not modify files or initiate orchestration.
