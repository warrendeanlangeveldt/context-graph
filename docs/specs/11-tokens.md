# 11. What Context Graph costs in tokens

**Status:** built
**Outcome:** Context Graph saves an agent more tokens than it spends: it stops asking for reads and steps the agent's work doesn't need, does its own bookkeeping in the background, and shows what it cost against what it saved.
**Actors:** the hooks (gate, briefings, the asks); the card writer (drafts cards and decisions); the agent (reads, edits, commits); the person (reads `ctx status`)
**Depends on:** 04-card-writer, 10-cost

Issue #33 measured a session in which Context Graph cost more than it saved:

- **The gate asked for reads the edit didn't need.** On a miss it required every import read in full, and with a fresh card it still required the imports that carried decisions or rules. An agent's own earlier edit didn't count as holding the file, so the next edit to it was refused until it read the file again.
- **Decisions held turns.** Every edit of a file under a rule asked for a decision on the next tool call and held the turn until one was recorded: a model step each, for reasons the diff and the commit message usually already gave.
- **The briefing was opt-in.** `hydrate` gives the slice, the callers and the rules' history in one call, but only when the agent thinks to call it, so agents rebuilt the same context by reading file after file.
- **Nobody could see the cost.** Nothing counted what the hooks put in context or the steps they asked for.

## In scope

- What the read-before-edit gate requires.
- How a decision owed by an edit is asked for, and who drafts it.
- When the hydrate briefing arrives without being asked.
- Counting the tokens spent and saved, and `ctx status`.

## Out of scope

- A partial read standing in for a full one. A card can't vouch for lines nobody wrote down.
- Pricing tokens in money. The counts are tokens and steps; a step's cost depends on the model and the context it runs in.

## Data

| Entity        | Where                                                       | Fields                                                                                 |
| ------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Cost counters | `~/.ctx/observations/<repo>/<session>.cost.json`            | per key (`inject:*`, `step:*`, `saved:read`, `background:*`): count and tokens          |
| Ask after commit | the agent's session state, `askAfterCommit`               | true once a commit leaves decisions owed; cleared when the ask is made                  |

## Requirements

### TOK-1 A fresh card is enough to edit on

Before an edit, the file must be understood: a fresh card (which, with the slice before the edit, stands in for reading it), or a full read, a whole write or an earlier edit by the same agent this session. What the file imports is not required: the decisions and rules an import carries reach the edit in the slice's "from what it imports" lines. When the edit changes what the file exports, its importers are still required, as before. The first time a file with a fresh card is read, the agent is told the card and the slice are enough to edit on, so it reads only the lines it needs.

**Acceptance**

- Given a file read in full whose imports were never read, then its edit is allowed, and the refusal for an unread file names only the file.
- Given an agent that edited a file, then its next edit of the file is allowed without reading it again.
- Given a file with a fresh card, then a range read of it is shown that line, and its edit is allowed and counted as a read saved.

### TOK-2 Decisions drafted in the background

`[record] demand` is `background` by default. An owed decision never holds the turn. `ctx agents` lists each agent's owed decisions with their rules. The card writer, writing an owed file's card, asks for the decision in the same request and records it when the change keeps a rule it is owed under (`DECISION SERVES <id>: <why>`). It leaves an override, a change it can't read, an unknown rule or a thin reason for the agent. `block` keeps the old ask on the next call and the held turn, and `off` records a finding; from before the modes, `true` (which `ctx init` wrote for every repository) reads as `background`, and `false` as `off`.

**Acceptance**

- Given an edit of a file under a rule, then nothing is asked on the next call and Stop doesn't block.
- Given that edit, then `ctx agents --json` lists the file under `decisionsOwed` with its rules, and once any process records a decision on the file, it no longer does.
- Given a card writer reply ending `DECISION SERVES <owed rule>: <reason>`, then the card and the decision are recorded; given `DECISION UNSURE`, a rule not owed, or a reason under ten characters, then only the card is.
- Given `demand = "block"`, then the next call asks and Stop blocks, as before.
- Given `demand = true`, then the mode is `background`; given `false`, `off`.

### TOK-3 What's left is asked once

In the background mode, what is still owed is asked on the agent's tool call after its next successful `git commit`, once, saying the card writer drafts the rest and nothing is held. A subagent is held once at SubagentStop, as it hands back. A command that only mentions `git commit`, or a commit that fails, asks nothing.

**Acceptance**

- Given an owed decision and a successful `git commit`, then the next tool call asks once, and the call after it doesn't.
- Given `echo "git commit"` or a failed commit, then nothing is asked.
- Given a subagent owing a decision, then SubagentStop blocks with "before you hand back", and the main session's Stop doesn't.

### TOK-4 The briefing on first touch

The first time an agent reads or greps under a module, the hydrate briefing for the file (or, for a search, the module) arrives before the call, bounded by `hydrate_touch_budget` (600 tokens), in place of the module card. Each agent gets it once per module, and gets at most one per call. With `hydrate_on_touch = false`, the module card comes instead. The session-start text says which.

**Acceptance**

- Given a first read under a module, then the hook's context starts with `hydrate <path>`; a second read under it gets no briefing; another module, or another agent, gets its own.
- Given `hydrate_on_touch = false`, then the module card comes instead.

### TOK-5 What it cost, against what it saved

Each session counts, beside its log: the tokens every hook put in an agent's context, by event; the decisions and cards agents recorded, with their tokens; the edits refused until a read and the turn ends held; the full reads a fresh card stood in for, at the file's size; and the decisions and cards the card writer recorded. `ctx status [--session <id> | --all] [--json]` reports them and the net: saved minus spent.

**Acceptance**

- Given a session with a session start, an edit on a fresh card and a refused edit, then `ctx status` reports the injected tokens, one refusal, one read saved, and a net equal to the saved minus the spent.
- Given the log compacted, then the counters are unchanged.

## Open questions

| Question                                                                                     | Owner  | Blocks |
| -------------------------------------------------------------------------------------------- | ------ | ------ |
| Should the card writer run by default once `ctx status` shows the decisions it saves outweigh its requests | Warren | none   |
