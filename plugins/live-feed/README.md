# Live feed

Live updates from any script to a page shown inline in bb chat. A command
appends JSON lines to a file in thread storage; a page of any design,
shown with bb's `inline-vis` directive, receives each line the moment it is
written. Updates are pushed, not polled, and it works when bb runs on a
remote machine.

https://github.com/user-attachments/assets/1a4fdf5f-a094-4339-bda5-883a5ba6f86a

```sh
bb live init build
# write live/build.html, which includes build.live.js and calls bbLive.subscribe
bb live page build   # put the client inline so the page works in every bb client
echo '{"pct":40,"msg":"built 12/30"}' >> "$BB_THREAD_STORAGE/live/build.jsonl"
echo '{"done":true}' >> "$BB_THREAD_STORAGE/live/build.jsonl"
```

The bundled `live-feed` skill teaches agents the workflow. See
[skills/live-feed/SKILL.md](skills/live-feed/SKILL.md) for the page API and
the commands.

## Install

```sh
bb plugin install git:https://github.com/benwaffle/bb-plugins.git@main --plugin live-feed
```

## How it works

```
script ──append──▶ live/<run>.jsonl ──native watch──▶ host entry ──signal──▶ server ──SSE──▶ page
                                                     (machine that owns       (bb)         (inline-vis
                                                      the thread storage)                    frame)
```

- **Feed.** One JSON value per line. An event's id is its line number, so the
  same id names the same event across reconnects, reloads and restarts.
  Lines without their newline yet are left for the next read. Lines over
  64 KiB and lines that are not JSON keep their id and arrive as `skipped`.
- **Host entry.** Runs on the machine that owns the thread's storage, local or
  remote. `bb live init` creates the files there. While a page is connected,
  the host watches the `live/` directory with the daemon's native file
  watcher, which sees the feed created, replaced or removed, and watches the
  feed file itself with `fs.watch` (kqueue on macOS, inotify on Linux), which
  sees each append. The second watcher matters on macOS: the native watcher
  reports appends only once the writer closes the file, so a script that keeps
  the feed open would otherwise show nothing until it exits. On each change
  the host reads new complete lines from its cursor and pushes them to the
  server in batches of at most 2,000 events or 512 KiB. As a safety net, each
  open watch checks the feed's size every 30 s; if the file changed and
  neither watcher reported it, the host reads the new lines and polls every
  second until a watcher reports again.
- **Server.** One watch per run, shared by every connected page. A new page
  gets the run's recorded events (the last 10,000) and then live events, over
  server-sent events. `Last-Event-ID` resumes after the last event the page
  saw, so a remount or reconnect never replays from the start. A page that has
  seen more lines than the server makes the server read the file to its end
  first, so it gets a reset only when the file really was emptied. If a pushed
  batch is lost, the server reads the gap from the file. If the host worker
  restarts, the server watches again from the same cursor.
- **Client.** `<run>.live.js` builds the stream URL from its own `src`, so it
  points at whichever bb origin served the page. When the script is inline or
  embedded as a `data:` URL, the client uses the page's base URL, which
  inline-vis sets to the served page's address.
- **Inline pages.** inline-vis renders a page from its HTML in an
  opaque-origin frame, so a sibling `<script src>` loads through bb's file
  route without a session cookie, which a signed-in browser (bb's web app,
  bb connect, a phone) refuses. `bb live page <run>` replaces the page's
  `<script src="<run>.live.js">` with a `data-bb-live="<run>"` block that holds
  the client. The host reads the client from disk, so the key never passes
  through the CLI. Every later client write (a new key, or the frozen copy
  when the run ends) rewrites those blocks in `live/*.html` too. Pages are
  scanned in one linear pass that tokenizes as an HTML parser does where it
  matters: comments, declarations, the attribute states of start and end
  tags, the content of script (with its escape states), style, textarea,
  title and the other raw-text elements, and SVG and MathML content, where
  nothing is replaced. The scan stops wherever parsers could disagree on what
  follows, and leaves pages with a `<frameset>` alone. A parse5-based fuzz
  test checks that every block lands where a parser reads a script, before
  and after inline-vis frames the page. `bb live page` names each page it
  left alone or only partly inlined, with the reason; `init` and `revoke`
  print the same notes. Frozen clients also write every character of event
  data other than ASCII letters, digits, space and `_.,:-` as a `\u` escape,
  so even a misplaced block cannot add markup, close an attribute, or end or
  interpolate into a script's comment, string or template literal. The scan stops
  once the result would pass 5 MiB. Pages that never mention the run are not
  parsed, named pipes and unreadable pages are skipped one by one, and a
  rewritten page is written with mode 0600 because it holds the key. Frozen
  clients keep the newest 4 MiB of events so an inlined page stays under
  inline-vis's 5 MiB limit.
- **End of a run.** A line whose object has `"done": true` ends the stream.
  Ten minutes later, or when the thread is archived or deleted, or 24
  hours after `init`, the key is revoked and `<run>.live.js` is rewritten with
  the run's events inline. The page then shows its final state with no
  network access.

## Security

`GET /api/v1/plugins/live-feed/http/stream` is registered with `auth: "none"`,
because the inline-vis frame has an opaque origin (`Origin: null`) that bb's
local-origin check rejects. A per-run key is the capability:

- 256 random bits per run, minted by `bb live init`. Only its SHA-256 is
  stored. Comparison is constant-time on fixed-length digests.
- The key reads one run's events and nothing else. A wrong key, a missing
  key, another run's key, an unknown run and a revoked run all get the same
  404, so a caller learns nothing about which runs exist.
- The key is never logged, printed by the CLI, or echoed in an error.
  `EventSource` carries it in the query string; bb's slow-request log records
  the path only.
- CORS `*` on that route only, GET only, no credentials.
- Run names match `[a-z0-9-]{1,64}`. Paths resolve under
  `<thread storage>/live/`. A symlinked `live/` directory or feed is refused;
  feeds are opened with `O_NOFOLLOW`.
- The host entry enforces this itself, not trusting the server: every call
  names a thread, and the host refuses any root that is not a normalized
  `<data dir>/thread-storage/<that thread>` real directory before opening
  anything under it.
- Limits: 8 pages per run and 64 in total, 64 KiB per line, 64 MiB per feed,
  a heartbeat every 15 s, and streams idle for 30 minutes are closed
  (`EventSource` reconnects and resumes). The host watch stops when the last
  page leaves, and a host worker keeps at most 64 watches.

Anyone who has a page's `<run>.live.js` can read that run until the key is
revoked, so feeds must not carry secrets or private data.

## Experimental APIs

These bb APIs are experimental and change with upstream. The plugin's use of
each is confined to the files named:

| API | Used in |
| --- | --- |
| `bb.hosts.experimental_client`, `experimental_onSignal`, `experimental_onWorkerExit` | `server.ts` |
| `experimental_defineHostEntry`, `context.experimental_emitSignal`, `context.experimental_watch` | `host.ts` |
| A plugin HTTP route returning a streaming `Response` | `runs.ts`, `sse.ts` |

`auth: "none"` HTTP routes and `bb.storage.kv` are stable.

## Development

```sh
npm run check   # types:check, typecheck, tests, build
```
