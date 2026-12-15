---
description: Run the goal loop for the current work
argument-hint: "[goal]"
---

Follow the `pi-link-goal-loop` skill. The goal is ${ARGUMENTS:-the work established in the current discussion}; ask if it is unclear.

Between tasks, compact any agent over 200k of context, with instructions on what to preserve. Before declaring the goal done, judge the integrated result as a whole, not only each task in isolation.

Apply these principles when planning tasks, and include them in every TASK and REVIEW:

- Build the simplest readable, idiomatic solution that achieves the actual goal and fits what already exists. Don't favor fewer lines over clarity.
- Every addition (including abstractions, dependencies, checks, fallbacks, or tests) must answer a concrete need or risk in the current task; remove what becomes obsolete.
- Never silently mask failures or re-check contracts already guaranteed by types, callers, or other layers. Under ambiguity, state an assumption instead of coding for every interpretation.
- Reviewers: treat unjustified complexity as a defect, and justify every addition you request.
