# Projects (plugin id `quiet-orchestrator`)

A coordinator thread with hidden work, in the spirit of Claude Projects: a
chat that shows only reports, whose agent delegates the work to worker
threads and hides the steps. It is two per-thread settings:

- **Quiet mode** hides the agent's work (below).
- **The coordinator role** gives a quiet thread's agent generic rules for any
  project: delegate all hands-on work to child worker threads
  (`bb thread spawn --parent-self`), one worker per coherent piece of work;
  give each a self-contained prompt (goal, context and constraints, what done
  means, how to verify, what not to do, report back once with
  `bb thread tell`); authorise all phases up front; ask the user only for
  real product decisions; verify before reporting done; send short,
  outcome-first messages; ship finished work before taking on new requests;
  archive finished workers; leave threads it did not spawn alone. The text is
  in [role.ts](role.ts).

`bb quiet-orchestrator new` starts a thread with both on. A project's
standing instructions come after the role, so a project adds its own rules.
The role is instructions only: bb gives plugins no way to deny an agent its
built-in tools or veto a tool call before it runs, so nothing stops a
coordinator from editing files itself if it ignores the rules.

Quiet mode was built for long-lived orchestrator threads whose timelines fill up with
tool calls, worker reports, and status prose. In a quiet thread the agent's
work is hidden, and you see a clean conversation: your own messages and the
messages the agent sends you with its `send_user_message` tool. **Show
activity** in the bar under the thread header brings back bb's full timeline;
**Hide activity** returns to the clean view.

`send_user_message` sends one of four kinds:

- **markdown**: a short message, rendered like a chat message.
- **decision**: a question with 2-6 options. One click sends your pick to the
  agent as `Answer to "<question>": <option>` and locks the card. The agent
  does not wait for it.
- **status**: a card with a title, a tone (info, progress, success, warning,
  error), a summary, and optional checklist rows, for example one per worker.
- **html**: a small page for a chart, table, or diagram, in a sandboxed frame
  with scripts but no network and no access to bb, on an opaque light or dark
  background.

Each project can hold standing instructions that every quiet thread in it
gets, in the spirit of a project's instructions in Claude Projects.

Messages other threads send a quiet thread (worker reports) stay hidden with
the rest of the agent's activity; the agent reads them and tells you what
matters.

## Use

```sh
bb quiet-orchestrator new "Coordinate the 2.4 release" --title "Release coordinator"
bb quiet-orchestrator new --role none "..."  # quiet mode only
bb quiet-orchestrator role set coordinator <threadId>   # or Thread menu → Turn on coordinator role
bb quiet-orchestrator role show <threadId>
bb quiet-orchestrator on <threadId>          # or Thread menu → Turn on quiet mode
bb quiet-orchestrator instructions set "Delegate code changes to worker threads; report blockers at once."
bb quiet-orchestrator messages <threadId>
bb quiet-orchestrator answer <messageId> "release"
```

An agent gets `send_user_message` and the quiet-mode instructions when its
session starts. `new` starts a thread that has them from its first message,
in the same environment and provider as the thread you run it from (or
`--like <threadId>`). Turning quiet mode on for a thread that is already
running changes your view at once, but its agent keeps the session it started
with until bb restarts that session, after the thread sits idle or when bb
restarts.

The skill in [skills/quiet-orchestrator](skills/quiet-orchestrator/SKILL.md)
is given to agents in quiet threads. It tells them when and how to send
messages, and lists every command.

## How it works

- Quiet mode is `{ "quiet": true }` in the thread's metadata for this plugin,
  and the coordinator role is `{ "role": "coordinator" }` beside it.
  `bb.agents.configure` gives quiet threads the tool, the skill, and the
  instructions (quiet-mode guidance, then the role when set, then the
  project's instructions); other threads get nothing from this plugin,
  whatever their role says. bb reads the
  selection when a provider session starts, so turning quiet mode off removes
  all three from the thread's next session.
- Sent messages live in the plugin's key-value store, at most 300 per
  thread, and are deleted with the thread. Project instructions live there
  too.
- The view is a thread header row. In a quiet thread it marks the pane, hides
  bb's timeline column with one CSS rule keyed on that mark, and draws its
  own scrolling feed in the timeline's place, above bb's composer. Your
  messages come from the thread's conversation outline, keeping only
  messages you sent; messages from other threads, the system, or agents are
  left out. **Show activity** removes the mark, so bb's timeline is
  untouched.
- The server reads each of your user-role messages once and keeps what it
  learned (yours or not) in its key-value store, so a feed costs one outline
  read however long the thread is. A feed reads at most 8 unknown messages,
  newest first, before it answers; the rest are read in the background and
  the app is told to refresh when they are in. The app keeps the last feed of
  recent quiet threads in local storage and draws it at once on open, even
  right after bb starts, while it fetches a fresh one.
- A message you send shows in the feed as soon as bb draws it, busy agent or
  not. The app reads bb's live conversation outline, which has bb's
  optimistic row from the moment you press send, and draws it before the
  server feed has the stored row. When bb swaps in the stored row and the
  server feed then returns it, the same bubble stays in place under the same
  key. A stored row that bb did not draw optimistically first (another
  thread's message, a notice from bb) waits for the server feed, which knows
  who sent it, so it never flashes as yours. A message queued behind a
  running turn shows in bb's queued card above the composer, which the feed
  does not cover, and enters the feed when it is sent.
- While the agent works, the bottom of the feed shows a pulsing dot and one
  line in bb's shining "Working" style saying what it is doing: the work item
  in flight (a command's description, else its command; a file read; a
  search; a tool's label), else the agent's latest reply line. While the
  thread is idle but its workers (child threads) run, it says "Waiting on N
  workers" and names up to three. The server reads the thread's newest
  events when bb reports new ones (at most once a second) and when the
  thread or one of its workers starts or stops, and pushes the line only when
  it changes. It shows only what **Show activity** shows. Under reduced
  motion the dot and the shine stay still. Claude Code sends a command's
  description only with its `commandDescriptionsEnabled` setting on.

## Limits

- The feed is drawn by the plugin, not by bb's timeline, so it does not have
  bb's message actions (copy, edit, fork) or links into the timeline. Use
  **Show activity** for those.
- It shows your last 100 messages and the last 300 entries.
- A running agent session does not pick up quiet mode until it restarts; see
  above.
- The feed depends on bb's page structure, which is not a plugin API; see
  below.

### The DOM hooks the feed depends on

No plugin slot can hide timeline rows or draw inside the timeline, so the
feed reaches into bb's thread pane. These hooks are internal to bb and can
change in any release without notice:

| Hook | Used for |
| --- | --- |
| `[data-split-pane-id]` (or `[data-secondary-panel-layout-main]`) | Finding the pane that holds the header row, to mark it. |
| `[data-page-scroll-viewport]` | Its parent is the box the feed layer is placed in. |
| `[data-scroll-attached]` | bb's text column: the feed lines up with it, and the one CSS rule hides its children. |
| `[data-scroll-footer]` | bb's composer footer: the feed layer stops at its top edge. |
| The `dark` class or `data-theme="dark"` on the root element, else its `color-scheme` | The colour scheme of html message frames. |
| The `thread-scrollbar` class | The feed's scrollbar matches bb's. |
| The `bb-motion-shine` class | The working line shines like bb's own "Working..." row; without it the line is plain text and the dot still pulses. |
| Row ids starting `optimistic-user-` in the conversation outline | Telling a message bb drew the moment you sent it from a stored row of unknown sender. Without them a sent message shows when the server feed returns it, a few hundred milliseconds later. |

The feed is drawn, and bb's timeline hidden, only while the pane, the
viewport, the column and the footer are all found. If a bb release renames
one of them, the bar still shows and bb's normal timeline stays visible; the
pane does not go blank and the composer is not covered. A change that keeps
the names but moves the elements, for example moving the composer out of
the stage or putting the timeline rows in a wrapper inside the column, could
still misplace the feed or leave the timeline showing beneath it. Nothing
in bb tests these hooks for plugins, so check the clean view after each bb
update.

The feed scrolls in its own layer rather than in bb's scroll viewport,
because bb's scroll keeper pins that viewport to its own content.

### What would make this simpler in bb

bb folds a plugin tool's row into the turn's "ran N tools" summary, so a
plugin cannot show `send_user_message` rows inline in bb's own timeline, and
no slot lets a plugin hide timeline rows. One small bb change would let the
plugin drop its feed and use bb's timeline: a per-thread timeline filter slot
(or a tool `presentation` flag) that keeps a tool's row at the top level with
its plugin renderer and collapses every other agent row for that thread.

## Develop

```sh
npm install            # at the repository root
npm run check          # types:check, typecheck, test, build
```
