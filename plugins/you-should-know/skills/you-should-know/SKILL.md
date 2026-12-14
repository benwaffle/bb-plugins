---
name: you-should-know
description: "Inspect, answer, or turn off the You should know notes (Heads up / You should know cards above the composer after long agent turns), check a thread on demand, see what checks cost, or forget known topics, with the bb you-should-know commands."
---

# You should know

After a long turn, the plugin sends one tool-less `claude -p` request on the
primary machine that rereads the thread. Most checks return nothing. When the
turn holds something the user would probably miss, such as a risk, a
consequence, a quiet assumption, or a decision made for them, a card appears
above the thread's composer:

- **Heads up** marks a risk. **You should know** marks missing context.
- **Learn more** fetches a short explainer of 2 to 4 bullets, then offers
  **Understood**, **Chat in main session**, and **Dismiss**.
- **Knew this already** and **Understood** mark the topic known, and it is never
  raised again.
- **Dismiss** closes the note without marking the topic known. A
  `Dismissed.` line then offers to turn suggestions off for the thread or the
  project for 20 seconds.
- **Chat in main session** puts `Here is a note offered by a side agent:` and
  the quoted note in the composer. It never sends. The thread's agent sees a
  note only when the user sends it this way.

A check runs on `thread.idle` only when the turn that just finished ran at
least **Minimum tool calls** (default 5) or lasted at least **Minimum turn
length** (default 120 s). Only one check runs per thread at a time, and none
runs while a note is on screen. A turn is checked once. A new turn expires the
note on screen and cancels a running check.

The plugin never checks, and `check` refuses too:

- hidden, archived, or deleted threads;
- threads with a non-null `originPluginId` (created by a plugin, such as
  composer-predictions helpers), except `originPluginId: "automations"`:
  automation runs are checked like user threads;
- threads whose `providerId` is not `claude-code`, unless the
  `otherProviders` setting is on, because a check sends the transcript to
  Anthropic through the primary machine's Claude Code login.

`status --thread <id>` prints the rule that skips a thread (`Skipped: …`), or
`Never skipped`. The plugin reads only bb's normalized event log, so any
provider's thread works once `otherProviders` allows it.

## Commands

```
bb you-should-know status [--thread <id>] [--json]
bb you-should-know list [--thread <id>] [--known | --checks] [--json]
bb you-should-know show <threadId> [--json]
bb you-should-know check <threadId> [--json]
bb you-should-know learn <noteId> [--json]
bb you-should-know known <noteId> [--json]
bb you-should-know dismiss <noteId> [--json]
bb you-should-know quote <noteId> [--json]
bb you-should-know forget <topic|noteId> | --all [--json]
bb you-should-know off|on [--thread <id> | --project <id>] [--json]
bb you-should-know reset --thread <id> | --project <id> [--json]
```

- `status` prints the settings, whether `claude` is found and logged in, the
  overrides, how many checks ran and their outcomes, and the average tokens
  and list-price cost of a check and of an explainer. `--thread` adds whether
  that thread is on, which setting decided it, any skip rule, and its note.
- `list` prints recent notes with their ids, tags, topics, and statuses:
  `shown`, `known`, `discussed`, `dismissed`, or `expired`. `--known` prints
  the known topics instead. `--checks` prints the check log: each check and
  explainer with its outcome, duration, transcript size, tokens, and
  list-price cost, or the error.
- `show` prints the note on screen in a thread.
- `check` checks a thread now. It ignores the turn-size gate, the on/off
  settings, and the note already on screen, and prints the outcome and its
  cost. The outcome is `note`, `none`, `duplicate` (a known or recent topic),
  `stale`, or `error`.
- `learn`, `known`, `dismiss`, and `quote` do what Learn more, Knew this
  already or Understood, Dismiss, and Chat in main session do. `quote` prints
  the text instead of filling a composer.
- `forget` removes a topic from the known topics and the recent notes, so a
  later check may raise it again. It takes the topic text or a note id.
  `--all` clears everything.
- `off` and `on` with no flag set the global **Suggestions** setting. With
  `--thread` or `--project` they store an override. A thread override wins
  over a project override, which wins over the global setting. `reset` drops
  an override.

## Settings

`bb plugin config you-should-know set <key> <value>`:

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Suggestions on or off globally. |
| `model` | `claude-sonnet-5-5` | Model passed to `claude --model`. |
| `minToolCalls` | `5` | Tool calls that make a turn long enough to check. |
| `minTurnSeconds` | `120` | Seconds that make a turn long enough to check. |
| `contextCharacters` | `60000` | Most transcript characters sent with a check. |
| `otherProviders` | `false` | Also check threads of providers other than Claude Code. |
| `claudePath` | empty | Absolute path to `claude`; empty searches `PATH`. |

The plugin settings page also lists project and thread overrides, each with a
button to drop it.

## Storage and cost

Notes (newest 60), known topics (newest 100), the last 100 check records, and
overrides are stored in the plugin's KV store. Each check sends the topics and
the 20 newest notes back so it does not repeat them. Every check costs a
request on the primary machine's Claude Code login and counts toward that
plan's limits. `status` shows the measured average.
