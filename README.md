# bb-plugins

Third-party [bb](https://getbb.app) plugins and browser extensions I maintain
outside the bb fork, so they install like any other third-party plugin and do
not add commits that have to be carried through every upstream sync.

## Plugins

| Plugin | Directory | What it does |
| --- | --- | --- |
| `claude-title` | [plugins/claude-title](plugins/claude-title) | Thread titles and commit messages from your Claude Code login, with a small model. |
| `plugin-update-review` | [plugins/plugin-update-review](plugins/plugin-update-review) | Agent skill that reviews each plugin update's diff for exfiltration or abuse before applying it. |
| `leader-keys` | [plugins/leader-keys](plugins/leader-keys) | Doom Emacs style leader keys with a which-key popup and a cheat sheet. |
| `pr-review` | [plugins/pr-review](plugins/pr-review) | Review queue for open PRs, agent review threads in PR worktrees, and PR/ticket refs per thread. |
| `project-emoji` | [plugins/project-emoji](plugins/project-emoji) | An emoji before each project name in the sidebar, picked automatically or chosen by hand. |
| `telecom-ref` | [plugins/telecom-ref](plugins/telecom-ref) | Searchable 3GPP Rel-18 reference: Diameter apps, commands, and AVPs, GTP and PFCP messages, IEs, and causes, EPC/5GC interfaces, and network functions, REL-19 SBI APIs, and the full REL-19 5G API docs. |
| `usage-stats` | [plugins/usage-stats](plugins/usage-stats) | A Usage page with token and API-equivalent cost history per day, model, project, and thread. |
| `wallpaper` | [plugins/wallpaper](plugins/wallpaper) | A local image behind the thread and New thread panes, with optional dim and blur. |
| `voice-whisper-local` | [plugins/voice-whisper-local](plugins/voice-whisper-local) | Transcribe voice input locally with whisper.cpp. |
| `you-should-know` | [plugins/you-should-know](plugins/you-should-know) | After a long agent turn, a short note above the composer when there is something you would likely miss. |
| `live-feed` | [plugins/live-feed](plugins/live-feed) | Live updates from any script to a page shown inline in chat: append JSON lines, and the page receives them as they are written. |
| `quiet-orchestrator` | [plugins/quiet-orchestrator](plugins/quiet-orchestrator) | Quiet threads: the agent's work is hidden, and you see only your own messages and the ones it sends you, as markdown, decisions, status cards, or small HTML pages. |

https://github.com/user-attachments/assets/1a4fdf5f-a094-4339-bda5-883a5ba6f86a

`live-feed` in action: a test runner appends a JSON line per result, and a page shown inline in the chat fills in as each line is written.

Install one at a time, naming the entry from `.bb/plugins.json`:

```sh
bb plugin install git:https://github.com/benwaffle/bb-plugins.git@main --plugin voice-whisper-local
```

`--subdirectory plugins/voice-whisper-local` does the same thing without
consulting the collection manifest. Inside a clone,
`bb plugin install path:. --plugin voice-whisper-local` installs from the working tree.

## Extensions

| Extension | Directory | What it does |
| --- | --- | --- |
| `chrome-github-bb-button` | [extensions/chrome-github-bb-button](extensions/chrome-github-bb-button) | Adds a bb button to GitHub pull requests. |

Browser extensions are not bb plugins; each one has its own README with load
instructions.

## Layout

```
.bb/plugins.json        collection manifest bb reads for `--plugin <name>`
plugins/<name>/         one bb plugin per directory, its own package.json
extensions/<name>/      one browser extension per directory
```

The repository is an npm workspace so that one `npm install` at the root sets
every plugin up. Each plugin pins `@get-bb/plugin-sdk` to the exact version
bundled in the `bb-app` release the repository builds against, which
`bb plugin types --check` enforces.

## Develop

```sh
npm install
npm run check      # every plugin: types:check, typecheck, test, build
npm run build      # every plugin: bb plugin build
npm run check:isolated  # every plugin built as `bb plugin install git:...` does
```

`bb plugin install git:...` runs `npm install --omit=dev` in the plugin's own
directory, so `@get-bb/plugin-sdk` (a devDependency) is absent when bb bundles
the frontend. Code reachable from the `bb.app` entry may use
`@get-bb/plugin-sdk/app` but not the bare `@get-bb/plugin-sdk`, so `app.tsx`
imports `contract.ts` type-only and takes shared runtime constants from
`channel.ts`. The workspace install hides a mistake here;
`npm run check:isolated` catches it.

Plugin scripts shell out to the `bb` CLI from the `bb-app` devDependency, and
run it as `env -u BB_CLI bb` so an installed bb desktop app does not take over
the build.

Bumping bb: raise `bb-app` at the root, then run `npm run types:refresh` in
each plugin to repin its SDK devDependency, and `npm install`.
