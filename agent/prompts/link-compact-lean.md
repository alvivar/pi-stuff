---
description: Ask compactor for a lean compaction of this terminal and report result
argument-hint: "[focus]"
---

Check `link_list` and ask `compactor` to run `link_compact` on you and report the result via `link_send`. Provide the `link_compact` instructions focused on ${ARGUMENTS:-what matters to continue this work}, telling the compaction to replace anything that can be re-read with exact pointers to where it lives, drop closed or superseded history that is no longer needed, and keep only what cannot be reconstructed from files or tools.
