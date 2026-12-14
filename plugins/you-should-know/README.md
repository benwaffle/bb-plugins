# You should know

A second reader for long agent turns in bb. After a turn that ran many tools or
for a long time, the plugin rereads the conversation with one tool-less
`claude -p` request. Most of the time it says nothing. When the turn holds
something you would probably miss or skim past, such as a risk, a consequence,
a quiet assumption, or a decision made on your behalf, a small card appears
above the composer:

> ⚠ **Heads up** · We added automatic retries to the payment call, but a retry
> could charge a customer twice.
>
> Learn more · Knew this already · Dismiss

The idea comes from Claude Code's built-in "You should know" mod. This plugin
uses its own prompt. It checks Claude Code threads by default, and threads of
any provider once **Check threads of other providers** is on.

## Install

```sh
bb plugin install git:https://github.com/benwaffle/bb-plugins.git@main --plugin you-should-know
```

From a local checkout:

```sh
bb plugin install path:. --plugin you-should-know
```

It needs Claude Code installed and logged in on bb's primary machine
(`claude auth login`). Check it with `bb you-should-know status`.

## The card

- **Heads up** marks a risk. **You should know** marks context you are likely
  to lack.
- **Learn more** fetches a short explainer of 2 to 4 bullets, then offers:
  - **Understood**: closes the note and marks the topic known.
  - **Chat in main session**: puts `Here is a note offered by a side agent:`
    and the quoted note in the composer, after any text already there. It never
    sends. Add your question and send it yourself.
  - **Dismiss**: closes the note without marking the topic known.
- **Knew this already** closes the note and marks the topic known.
- **Dismiss** closes the note. For 20 seconds afterwards a line offers to turn
  suggestions off for the thread or the project.

The thread's agent never sees a note unless you send it with Chat in main
session. The card uses buttons only, so it does not take any keys from the
composer. It sits above the composer, outside the text box, and leaves
Composer Predictions' ghost text alone. A new turn in the thread expires the
note on screen.

## When it checks

When a thread goes idle, the plugin measures the turn that just finished from
bb's event log. It checks only when that turn ran at least **Minimum tool
calls** (5) or lasted at least **Minimum turn length** (120 s). It also skips
the check when:

- the thread or its project is turned off,
- a check for the thread is already running,
- a note is already on screen in the thread,
- or the turn has already been checked.

It never checks:

- hidden, archived, or deleted threads;
- threads a plugin created (a non-null `originPluginId`), such as this
  plugin's or Composer Predictions' helpers. Automation runs are the
  exception: bb stamps their threads `originPluginId: "automations"`, and they
  are checked like any thread you started;
- threads whose provider is not Claude Code, unless **Check threads of other
  providers** is on. A check sends the transcript to Anthropic through the
  primary machine's Claude Code login, so a Codex or Pi transcript does not go
  there unless you ask for it.

`bb you-should-know status --thread <id>` prints which of these rules skips a
thread. A new turn cancels a running check.

The check sends three things:

- the conversation as text, up to **Transcript budget** characters (60,000):
  user messages, assistant replies, and each tool call with its command,
  output, or diff, each cut to a few thousand characters
- the topics you marked known
- the 20 newest notes

The reply is either `{"note": null}` or a tag, one sentence, and a short topic
label. A topic that matches a known or recent one is dropped. Reasoning is
never sent. Only bb's normalized events are read, so any provider's thread
can be checked once the setting allows it.

`claude` runs on the primary machine from an empty temporary directory with
`--tools ""`, `--strict-mcp-config`, `--setting-sources ""`, no slash commands,
no session file, and thinking off. It uses that machine's Claude Code login,
and every check counts toward that plan's usage.

## Commands

| Command | What it does |
| --- | --- |
| `bb you-should-know status [--thread <id>]` | Settings, claude login, overrides, outcomes, and the average tokens and cost of a check and an explainer. |
| `bb you-should-know list [--thread <id>] [--known \| --checks]` | Recent notes, the topics marked known, or the check log with each check's outcome, tokens, and cost. |
| `bb you-should-know show <threadId>` | The note on screen in a thread. |
| `bb you-should-know check <threadId>` | Check a thread now, ignoring the turn-size gate; prints the outcome and its cost. |
| `bb you-should-know learn <noteId>` | Learn more. |
| `bb you-should-know known <noteId>` | Knew this already / Understood. |
| `bb you-should-know dismiss <noteId>` | Dismiss. |
| `bb you-should-know quote <noteId>` | Prints the Chat in main session text and marks the note discussed. |
| `bb you-should-know forget <topic\|noteId> \| --all` | Let a topic be raised again. |
| `bb you-should-know off\|on [--thread <id> \| --project <id>]` | Turn checks off or on globally, or for one thread or project. |
| `bb you-should-know reset --thread <id> \| --project <id>` | Drop an override. |

Every command takes `--json`.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| Suggestions | on | Check threads at all. Projects and threads can override it with `off`/`on`; a thread override wins over a project override. The settings page lists the overrides. |
| Claude model | `claude-sonnet-5-5` | Model or alias passed to `claude --model`. |
| Minimum tool calls | 5 | A turn with this many tool calls is checked. |
| Minimum turn length (seconds) | 120 | A turn that ran this long is checked. |
| Transcript budget (characters) | 60000 | Most conversation sent with a check. |
| Check threads of other providers | off | Also check Codex, Pi, and other non-Claude Code threads, sending their transcripts to Anthropic. |
| claude path | empty | Absolute path to `claude` on the primary machine. Empty searches `PATH`, `~/.local/bin`, `~/.claude/local`, and the Homebrew bin directories. |

## Storage

The plugin's KV store holds:

- the 60 newest notes
- the 100 newest known topics
- the 100 newest check records, with their token usage
- the project and thread overrides
- the last checked event of each thread

Archiving or deleting a thread drops its override. `forget` clears topics.

## Develop

```sh
npm install            # at the repository root
npm run check --workspace plugins/you-should-know
```

## SDK surfaces

Server:

- `bb.events.on`: `thread.idle`, `thread.active`, `thread.archived`,
  `thread.deleted`
- `bb.sdk.threads.events.list` and `threads.get`
- `bb.sdk.system.config`
- `bb.storage.kv`, `bb.settings.define`, `bb.rpc.register`,
  `bb.realtime.publish`, and `bb.cli.register`
- `bb.hosts.experimental_client`, with a host entry from
  `experimental_defineHostEntry` that runs `claude`

App:

- `app.composer.customize` with a bare composer banner
- `app.slots.settingsSection`
- `useComposer` (`replace`, `insert`, `focus`), `useRpc`, `useRealtime`, and
  `useRealtimeConnectionState`
- `Markdown` and `experimental_Icon`
