import { useCallback, useEffect, useRef, useState } from "react";
import {
  Markdown,
  definePluginApp,
  experimental_Icon as Icon,
  useComposer,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { REALTIME_CHANNEL, TAG_LABELS, quoteNote } from "./channel";
import type { Note, NoteAction, Overrides, ThreadState, rpcContract } from "./contract";

/** How long the "Dismissed" line with the turn-off choices stays. */
export const DISMISSED_LINE_MS = 20_000;

const BUTTON =
  "inline-flex items-center rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";
const PRIMARY = `${BUTTON} text-foreground`;

/**
 * Fills the composer with the quoted note. An empty draft is replaced; a draft
 * with text keeps it and gets the quote appended as its own block. Never sends.
 */
export function fillDraft(composer: PluginComposerApi, note: Pick<Note, "text">): void {
  const quote = quoteNote(note.text);
  if (composer.isEmpty) composer.replace({ text: quote, mentions: [] });
  else composer.insert(quote.trimEnd(), { at: "end", block: true });
  composer.focus();
}

function isThreadPayload(payload: unknown, threadId: string, projectId: string | null): boolean {
  if (payload === null || typeof payload !== "object") return false;
  const value = payload as { threadId?: unknown; projectId?: unknown };
  return value.threadId === threadId || (projectId !== null && value.projectId === projectId);
}

interface DismissedLine {
  readonly threadId: string;
  readonly projectId: string;
}

export function NoteCard() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const [state, setState] = useState<ThreadState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [pending, setPending] = useState(false);
  const [explaining, setExplaining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissedLine, setDismissedLine] = useState<DismissedLine | null>(null);
  const request = useRef(0);

  const load = useCallback(() => {
    if (threadId === null) return;
    const id = ++request.current;
    rpc
      .call("get", { threadId })
      .then((next) => {
        if (id === request.current) setState(next);
      })
      .catch(() => {
        if (id === request.current) setState(null);
      });
  }, [rpc, threadId]);

  useEffect(() => {
    setState(null);
    setExpanded(false);
    setError(null);
    setDismissedLine(null);
    load();
  }, [threadId, load]);
  useEffect(() => {
    if (connection === "connected") load();
  }, [connection, load]);
  useRealtime(REALTIME_CHANNEL, (payload) => {
    if (threadId !== null && isThreadPayload(payload, threadId, state?.note?.projectId ?? dismissedLine?.projectId ?? null)) {
      load();
    }
  });
  useEffect(() => {
    if (dismissedLine === null) return;
    const timer = setTimeout(() => setDismissedLine(null), DISMISSED_LINE_MS);
    return () => clearTimeout(timer);
  }, [dismissedLine]);

  const note = state?.threadId === threadId ? (state?.note ?? null) : null;
  // A new note collapses the explainer of the previous one. This resets during
  // render rather than in an effect: an effect runs after the note is on
  // screen, so a click that lands before it runs would be undone by it.
  const noteId = note?.id ?? null;
  const [shownNoteId, setShownNoteId] = useState(noteId);
  if (shownNoteId !== noteId) {
    setShownNoteId(noteId);
    setExpanded(false);
    setError(null);
  }

  const act = useCallback(
    async (action: NoteAction) => {
      if (note === null) return;
      setPending(true);
      setError(null);
      try {
        await rpc.call("act", { noteId: note.id, action });
        if (action === "dismiss" && !expanded) {
          setDismissedLine({ threadId: note.threadId, projectId: note.projectId });
        }
        setState((current) => (current === null ? current : { ...current, note: null }));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        setPending(false);
      }
    },
    [rpc, note, expanded],
  );

  const learnMore = useCallback(async () => {
    if (note === null) return;
    setExpanded(true);
    if (note.explanation !== null) return;
    setExplaining(true);
    setError(null);
    try {
      const next = await rpc.call("learn", { noteId: note.id });
      setState((current) => (current === null || current.note?.id !== next.id ? current : { ...current, note: next }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setExplaining(false);
    }
  }, [rpc, note]);

  const chat = useCallback(async () => {
    if (note === null) return;
    fillDraft(composer, note);
    await act("discussed");
  }, [composer, note, act]);

  const turnOff = useCallback(
    async (scope: "thread" | "project", id: string) => {
      setDismissedLine(null);
      try {
        await rpc.call("setOverride", { scope, id, enabled: false });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [rpc],
  );

  if (threadId === null) return null;

  if (note === null) {
    if (dismissedLine === null) return null;
    return (
      <div
        data-you-should-know="dismissed"
        className="flex flex-wrap items-center gap-x-1 px-3 py-1 text-xs text-muted-foreground"
      >
        <span>Dismissed.</span>
        <span>Turn off suggestions for</span>
        <button type="button" className={`${BUTTON} underline underline-offset-2`} onClick={() => void turnOff("thread", dismissedLine.threadId)}>
          this thread
        </button>
        <span>or</span>
        <button type="button" className={`${BUTTON} underline underline-offset-2`} onClick={() => void turnOff("project", dismissedLine.projectId)}>
          this project
        </button>
      </div>
    );
  }

  const headsUp = note.tag === "heads_up";
  const explanationLoading = expanded && note.explanation === null && (explaining || state?.explaining === true);
  return (
    <section
      data-you-should-know="note"
      data-tag={note.tag}
      aria-label={`${TAG_LABELS[note.tag]}: ${note.text}`}
      className="mb-2 rounded-lg border border-border bg-background/95 px-3 py-2 text-sm shadow-sm"
    >
      <p className="m-0 flex min-w-0 items-start gap-2">
        <Icon
          name={headsUp ? "AlertTriangle" : "Info"}
          fallback="Info"
          aria-hidden
          className={`mt-0.5 size-3.5 shrink-0 ${headsUp ? "text-amber-600 dark:text-amber-400" : "text-sky-600 dark:text-sky-400"}`}
        />
        <span className="min-w-0 break-words">
          <span className={`font-medium ${headsUp ? "text-amber-700 dark:text-amber-300" : "text-sky-700 dark:text-sky-300"}`}>
            {TAG_LABELS[note.tag]}
          </span>
          <span className="text-muted-foreground"> · </span>
          <span className="text-foreground">{note.text}</span>
        </span>
      </p>
      {expanded ? (
        <div className="mt-1.5 pl-5.5 text-sm" aria-live="polite">
          {note.explanation !== null ? (
            <Markdown content={note.explanation} className="text-sm" />
          ) : explanationLoading ? (
            <p className="m-0 text-xs text-muted-foreground">Writing a short explanation…</p>
          ) : null}
        </div>
      ) : null}
      {error !== null ? <p className="m-0 mt-1 pl-5.5 text-xs text-destructive">{error}</p> : null}
      <div className="mt-1 flex flex-wrap items-center gap-1 pl-4">
        {expanded ? (
          <>
            <button type="button" className={PRIMARY} disabled={pending} onClick={() => void act("known")}>
              Understood
            </button>
            <button type="button" className={BUTTON} disabled={pending} onClick={() => void chat()}>
              Chat in main session
            </button>
            <button type="button" className={BUTTON} disabled={pending} onClick={() => void act("dismiss")}>
              Dismiss
            </button>
          </>
        ) : (
          <>
            <button type="button" className={PRIMARY} disabled={pending || explaining} onClick={() => void learnMore()}>
              Learn more
            </button>
            <button type="button" className={BUTTON} disabled={pending} onClick={() => void act("known")}>
              Knew this already
            </button>
            <button type="button" className={BUTTON} disabled={pending} onClick={() => void act("dismiss")}>
              Dismiss
            </button>
          </>
        )}
      </div>
    </section>
  );
}

/** Lists thread and project overrides on the plugin's settings page. */
export function OverridesSection() {
  const rpc = useRpc<typeof rpcContract>();
  const [overrides, setOverrides] = useState<Overrides | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    rpc.call("overrides", {}).then(setOverrides, (cause: unknown) => setError(String(cause)));
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime(REALTIME_CHANNEL, load);

  const clear = async (scope: "thread" | "project", id: string) => {
    try {
      setOverrides(await rpc.call("setOverride", { scope, id, enabled: null }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (error !== null) return <p className="text-sm text-destructive">{error}</p>;
  if (overrides === null) return null;
  const rows = [
    ...Object.entries(overrides.projects).map(([id, enabled]) => ({ scope: "project" as const, id, enabled })),
    ...Object.entries(overrides.threads).map(([id, enabled]) => ({ scope: "thread" as const, id, enabled })),
  ];
  if (rows.length === 0) {
    return (
      <p className="text-sm text-muted-foreground">
        Every project and thread follows the Suggestions setting. Turn one off from a note's Dismiss line or with{" "}
        <code>bb you-should-know off --project &lt;id&gt;</code>.
      </p>
    );
  }
  return (
    <ul className="m-0 list-none space-y-1 p-0 text-sm">
      {rows.map((row) => (
        <li key={`${row.scope}:${row.id}`} className="flex flex-wrap items-center gap-2">
          <span>
            {row.scope} <code>{row.id}</code>: {row.enabled ? "on" : "off"}
          </span>
          <button type="button" className={BUTTON} onClick={() => void clear(row.scope, row.id)}>
            Follow the global setting
          </button>
        </li>
      ))}
    </ul>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: "you-should-know",
    scopes: ["thread"],
    banners: [{ id: "note", chrome: "bare", component: NoteCard }],
  });
  app.slots.settingsSection({
    id: "overrides",
    title: "Project and thread overrides",
    description: "Projects and threads where suggestions are turned off or on regardless of the global setting.",
    component: OverridesSection,
  });
});
