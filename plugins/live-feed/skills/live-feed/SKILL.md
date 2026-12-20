---
name: live-feed
description: "Show live progress from any long-running command or program inline in bb chat, whatever its language: it appends JSON lines to a file, and a page of your own design receives them as they are written. Use with the bb live commands and the inline-vis directive when a build, test run, migration, scan or other long task should show progress the user can watch."
---

# Live feed

A run is a JSON-lines file in thread storage plus a small client script. Any
command writes progress by appending lines; a page you write includes the
client and draws whatever it wants. The page updates the moment a line is
written, without polling, and works the same when bb runs on a remote machine.

## Workflow

1. Create the run. Run names use `a-z`, `0-9` and `-`.

   ```sh
   bb live init build
   ```

   This creates `$BB_THREAD_STORAGE/live/build.jsonl` (the feed) and
   `$BB_THREAD_STORAGE/live/build.live.js` (the client). `--reset` empties the
   feed and issues a new key; use it to reuse a name.

2. Write the page next to them, at `$BB_THREAD_STORAGE/live/build.html`. It
   can be any visualization: a progress bar, a test grid, a chart, a log tail.

   ```html
   <script src="build.live.js"></script>
   <script>
     bbLive.subscribe({
       onEvent(data, { id, replay }) { /* update the drawing */ },
       onDone(data) { /* final state */ },
       onReset() { /* the feed was emptied: clear the drawing */ },
       onStatus(status) { /* connecting, live, reconnecting, done, frozen, unavailable */ },
     });
   </script>
   ```

   Pages get bb's theme variables (`--foreground`, `--muted`, `--success`,
   `--destructive`, `--brand`, ...) from inline-vis. `replay` is true for events
   recorded before the page connected, so skip animations for those.

   Then put the client inline in the page:

   ```sh
   bb live page build
   ```

   It replaces `<script src="build.live.js"></script>` with the client itself.
   bb's web app, bb connect and phones can't load a sibling script into an
   inline page, so a page that skips this step stays on "connecting" there.
   The inline block holds the run's key, so don't read, print or edit it. To
   change the page, write the whole file again with the
   `<script src="build.live.js"></script>` tag and run `bb live page build`
   again. A later `bb live init` and the end of the run update the inline copy
   for you. If it prints a line for your page (for example that it stopped
   early at a line), the page was left alone or only partly inlined: put the
   script tag before the markup it names, or simplify that markup, and run
   it again.

3. Show the page as its own block in your reply, before the long command
   starts, so the user can watch it from the beginning:

   ```text
   ::inline-vis{source="thread-storage" file="live/build.html"}
   ```

4. Run the command. Anything that can append to a file works: a shell
   script, a Python or Node program, a build tool's hook, a compiled binary.
   It appends one JSON value per line and ends with a line whose object has
   `"done": true`. For example:

   ```sh
   echo '{"pct":40,"msg":"built 12/30"}' >> "$BB_THREAD_STORAGE/live/build.jsonl"
   ```

   ```python
   import json, os
   feed = open(os.path.join(os.environ["BB_THREAD_STORAGE"], "live", "build.jsonl"), "a", buffering=1)
   feed.write(json.dumps({"pct": 40, "msg": "built 12/30"}) + "\n")
   feed.write(json.dumps({"done": True, "seconds": 31.2}) + "\n")
   ```

   `bb live send build '{"pct":40}'` and `bb live done build` do the same from
   the CLI, at the cost of one command per event.

5. When the command finishes, show the page again in your final reply, with
   the same directive. bb folds the earlier one into the turn's work summary
   once the turn ends, and the final reply is what the user sees.

## Rules

- **No secrets or private data in a feed.** The key in `<run>.live.js` is a
  bearer capability: anyone with the page can read the run's events. Write
  progress, counts and names, not tokens, credentials or customer data.
- **One JSON value per line, 64 KiB at most.** Write whole lines; the reader
  ignores a line until its newline arrives. A feed is read up to 64 MiB.
- **Many updates are fine.** Thousands of events a second reach the page in
  batches. Draw at most once per animation frame (`requestAnimationFrame`)
  rather than once per event.
- **Always end the run** with a `done` line, including on failure (for
  example from a `trap` or `finally`), so the page shows the final state. The
  key stops working 10 minutes after `done`, and the page keeps its events.
- **Clean up background commands.** When you start the long command in the
  background, stop it (and anything else you started for the run) once it has
  finished or is no longer needed.

## Commands

| Command | What it does |
| --- | --- |
| `bb live init <run> [--reset]` | Create a run, or empty it and issue a new key. |
| `bb live send <run> <json>...` | Append one event per argument. |
| `bb live done <run> [<json object>]` | Append `{"done":true}`, merged with the object. |
| `bb live list` | This thread's runs and how many pages are connected. |
| `bb live status <run>` | One run. |
| `bb live revoke <run>` | End a run now; its page keeps its final state. |
