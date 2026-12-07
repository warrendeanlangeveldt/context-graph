---
name: ctx
description: Ask the Context Graph why a file or module is the way it is, what constraints apply to it, its decision history, or the coverage of the current session; and write a file's card after editing it. Use when asked "why is this like this", "what rules apply here", "what was decided about", when recording a decision, or when an edit was refused or a card is owed.
---

Use the `ctx` MCP tools rather than reading the graph files directly:

- `hydrate` with a file path, `L:` module id, `C:` concept id, or a short task description gives one bounded briefing: the slice, the callers with the lines that use the file (and whether they are already in context), the decision history behind the rules, what this session already holds, hints, and teammates' open files. Call it before working on anything not yet read this session, instead of reading callers one by one.
- `applies` with a repository-relative path gives the applicable set: module chain, concepts, constraints, active decisions.
- `why` with a path, `L:` module id, or `C:` concept id gives the active constraints and decisions with provenance.
- `history` gives every decision on a node, superseded ones included, oldest first.
- `coverage` summarises the current session's edits: whether a slice was injected, callers in context, applicable files that stayed dark.
- `check` validates the graph.
- `record` writes a decision: `node`, `serves` (the constraint or concept the change honours), `text` (the why); add `overrides` only when the change deliberately breaks a guided constraint.
- `card` writes or updates a file's card: `path` and `text` (what the file is for, what it relies on, who relies on it, what it must keep true), or several with `cards`. Write it after editing a file, while the file is in context.
- `propose` proposes a rule for a path's module (or an `L:` module): `target` and `text`, with `test` (the path of a test that checks it) or `rule` when it can be checked. Use it for a convention you find the code following, or one your decisions keep serving, that no rule states yet. It applies as proposed until a person ratifies it; it never changes an agreed rule. From a shell: `ctx propose <path> "<rule>"`.

The loop: before editing a file, understand it. A fresh card counts: with the slice before the edit, it is enough, so read only the lines you need. Otherwise read the file in full (`cat`, not `head` or `sed -n`); a file you already patched this session counts. What it imports reaches the patch through the slice; what imports it must be read (or carded) when the patch changes its exports. A patch without that is refused with the exact list. After the edit, the card is brought up to date, by the card writer in the background unless the session says you write it. A decision a patch owes is drafted in the background from your diff and commit messages; record one yourself when you deliberately break a rule, and answer the one ask that may come after a commit.

Before editing a file through the shell, get its slice first with `slice`.
