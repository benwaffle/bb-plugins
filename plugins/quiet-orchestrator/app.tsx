import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import {
  Markdown,
  definePluginApp,
  experimental_Icon as Icon,
  experimental_showErrorToast,
  experimental_useConversationOutline,
  experimental_usePluginId,
  experimental_useThread,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalThreadHeaderRowProps } from "@get-bb/plugin-sdk";
import { REALTIME_CHANNEL, type Tone } from "./channel";
import type { Feed, FeedEntry, UserMessage, UserPrompt, rpcContract } from "./contract";
import { MIN_FRAME_HEIGHT, frameDocument, reportedHeight } from "./frame";

/** Set on the thread pane while quiet mode draws the feed (`feed`) or shows bb's timeline (`activity`). */
export const PANE_ATTRIBUTE = "data-quiet-orchestrator";
const FEED_ATTRIBUTE = "data-quiet-orchestrator-feed";

/**
 * Hides bb's timeline in a pane that shows the feed, keeping its column so the
 * composer stays at the bottom. Keyed on the pane attribute, not on rows, so it
 * never changes a row's height after bb measured it.
 */
export const PANE_CSS = `[${PANE_ATTRIBUTE}="feed"] [data-scroll-attached] > * { display: none !important; }`;

const TONE_COLORS: Record<Tone, string> = {
  info: "#3b82f6",
  progress: "#8b5cf6",
  success: "#16a34a",
  warning: "#d97706",
  error: "#dc2626",
};

const TONE_ICONS: Record<Tone, string> = {
  info: "Info",
  progress: "Loading",
  success: "CircleCheck",
  warning: "AlertTriangle",
  error: "CircleX",
};

const TONE_LABELS: Record<Tone, string> = {
  info: "Info",
  progress: "In progress",
  success: "Done",
  warning: "Needs attention",
  error: "Failed",
};

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

function revealKey(threadId: string): string {
  return `quiet-orchestrator:reveal:${threadId}`;
}

function readReveal(threadId: string): boolean {
  try {
    return globalThis.localStorage?.getItem(revealKey(threadId)) === "1";
  } catch {
    return false;
  }
}

function writeReveal(threadId: string, reveal: boolean): void {
  try {
    if (reveal) globalThis.localStorage?.setItem(revealKey(threadId), "1");
    else globalThis.localStorage?.removeItem(revealKey(threadId));
  } catch {
    // Private mode or a full store: the toggle still works for this session.
  }
}

function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** The thread's feed, refreshed when the server says it changed, a prompt is added, or the agent starts or stops. */
function useFeed(threadId: string): { feed: Feed | null; refresh: () => void } {
  const rpc = useRpc<typeof rpcContract>();
  const [feed, setFeed] = useState<Feed | null>(null);
  const latest = useRef(0);
  const refresh = useCallback(() => {
    const call = ++latest.current;
    rpc
      .call("feed", { threadId })
      .then((next) => {
        if (call === latest.current) setFeed(next);
      })
      .catch((error: unknown) => console.warn("quiet-orchestrator: could not load the feed", error));
  }, [rpc, threadId]);
  useEffect(refresh, [refresh]);
  useRealtime(REALTIME_CHANNEL, (payload) => {
    if (typeof payload === "object" && payload !== null && (payload as { threadId?: unknown }).threadId === threadId) refresh();
  });
  const connection = useRealtimeConnectionState();
  useEffect(() => {
    if (connection === "connected") refresh();
  }, [connection, refresh]);
  const outline = experimental_useConversationOutline(threadId, "user", { enabled: feed?.quiet === true });
  useEffect(() => {
    if (feed?.quiet === true) refresh();
    // Only a new prompt should refetch, not the feed this refresh produced.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outline.items]);
  return { feed, refresh };
}

interface PaneParts {
  pane: HTMLElement | null;
  /** The positioned box that holds bb's scroll viewport; the feed layer is placed in it. */
  stage: HTMLElement | null;
  /** bb's text column, which the feed lines up with. */
  column: HTMLElement | null;
  /** bb's sticky composer footer, which the feed layer stops above. */
  footer: HTMLElement | null;
}

const NO_PARTS: PaneParts = { pane: null, stage: null, column: null, footer: null };

/** The thread pane's parts, found again when bb re-renders them. */
function usePaneParts(anchor: HTMLElement | null): PaneParts {
  const [found, setFound] = useState<PaneParts>(NO_PARTS);
  useEffect(() => {
    if (anchor === null) return;
    const pane = anchor.closest<HTMLElement>("[data-split-pane-id]") ?? anchor.closest<HTMLElement>("[data-secondary-panel-layout-main]");
    if (pane === null) return;
    const find = () => {
      const viewport = pane.querySelector<HTMLElement>("[data-page-scroll-viewport]");
      const next: PaneParts = {
        pane,
        stage: viewport?.parentElement ?? null,
        column: pane.querySelector<HTMLElement>("[data-scroll-attached]"),
        footer: pane.querySelector<HTMLElement>("[data-scroll-footer]"),
      };
      setFound((previous) =>
        previous.pane === next.pane && previous.stage === next.stage && previous.column === next.column && previous.footer === next.footer ? previous : next,
      );
    };
    find();
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        find();
      });
    });
    observer.observe(pane, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
    };
  }, [anchor]);
  return found;
}

interface LayerBox {
  bottom: number;
  left: number;
  width: number;
}

/**
 * Where the feed layer goes in the stage: over bb's column, down to the top of
 * the composer. Null until all three parts are found, so the feed is never
 * drawn over the composer or into a pane it cannot line up with.
 */
function useLayerBox({ stage, column, footer }: PaneParts): LayerBox | null {
  const [box, setBox] = useState<LayerBox | null>(null);
  useEffect(() => {
    setBox(null);
    if (stage === null || column === null || footer === null) return;
    const measure = () => {
      const stageRect = stage.getBoundingClientRect();
      const columnRect = column.getBoundingClientRect();
      const next = {
        bottom: Math.round(footer.getBoundingClientRect().height),
        left: Math.round(columnRect.left - stageRect.left),
        width: Math.round(columnRect.width),
      };
      setBox((previous) =>
        previous !== null && previous.bottom === next.bottom && previous.left === next.left && previous.width === next.width ? previous : next,
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    for (const element of [stage, column, footer]) observer.observe(element);
    return () => observer.disconnect();
  }, [stage, column, footer]);
  return box;
}

export function QuietBar({ threadId }: ExperimentalThreadHeaderRowProps) {
  const { feed, refresh } = useFeed(threadId);
  const rpc = useRpc<typeof rpcContract>();
  const thread = experimental_useThread(threadId);
  const working = thread.status === "ready" && thread.thread.status === "active";
  const [reveal, setReveal] = useState(() => readReveal(threadId));
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const parts = usePaneParts(anchor);
  const box = useLayerBox(parts);
  const quiet = feed?.quiet === true;
  const { pane, stage } = parts;
  const pluginId = experimental_usePluginId();

  useEffect(() => setReveal(readReveal(threadId)), [threadId]);
  useEffect(() => {
    if (!working) refresh();
  }, [working, refresh]);
  // bb's timeline is hidden only while the feed is drawn in its place; when a
  // pane part is missing the pane keeps bb's timeline instead of going blank.
  const drawFeed = !reveal && stage !== null && box !== null;
  useEffect(() => {
    if (pane === null || !quiet) return;
    pane.setAttribute(PANE_ATTRIBUTE, drawFeed ? "feed" : "activity");
    return () => pane.removeAttribute(PANE_ATTRIBUTE);
  }, [pane, quiet, drawFeed]);

  if (feed === null || !quiet) return null;
  const toggle = () => {
    writeReveal(threadId, !reveal);
    setReveal(!reveal);
  };
  return (
    <div ref={setAnchor} className="flex items-center gap-2 border-b border-border px-4 py-1.5 text-xs text-muted-foreground">
      <style>{PANE_CSS}</style>
      <Icon name="EyeOff" className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">
        {reveal ? "Quiet thread: showing all agent activity" : "Quiet thread: only your messages and messages sent to you"}
      </span>
      {working ? <span className="shrink-0 text-foreground">· Working…</span> : null}
      <span className="flex-1" />
      <button
        type="button"
        className="shrink-0 cursor-pointer rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-muted"
        aria-pressed={reveal}
        onClick={toggle}
      >
        {reveal ? "Hide activity" : "Show activity"}
      </button>
      {drawFeed
        ? createPortal(
            // The portal renders outside this slot's plugin root, so it carries the
            // plugin's scope attribute itself for the plugin's CSS to apply.
            <div
              {...{ [FEED_ATTRIBUTE]: "", "data-bb-plugin": pluginId }}
              className="absolute top-0 right-0 left-0 z-20"
              style={{ bottom: box.bottom }}
            >
              <FeedView feed={feed} rpc={rpc} working={working} column={{ left: box.left, width: box.width }} />
            </div>,
            stage,
          )
        : null}
    </div>
  );
}

/** Pixels from the end within which the feed keeps following new messages. */
const FOLLOW_PX = 80;
/** How long after the reader's wheel, touch, key, or pointer input a scroll counts as theirs. */
const INPUT_WINDOW_MS = 1000;
/** Height of the fade at the feed's top and bottom edges, so a message cut by the edge fades out instead of being sliced. */
const FADE_PX = 16;
const FEED_MASK = `linear-gradient(to bottom, transparent 0, black ${FADE_PX}px, black calc(100% - ${FADE_PX}px), transparent 100%)`;
const ENTRY_ATTRIBUTE = "data-quiet-orchestrator-entry";

/**
 * Where the feed scrolls to show the newest message: the end, unless the
 * newest message is taller than the view, in which case its top, so it reads
 * from its first line.
 */
export function newestScrollTop({ scrollHeight, clientHeight, newestTop }: { scrollHeight: number; clientHeight: number; newestTop: number | null }): number {
  const end = Math.max(0, scrollHeight - clientHeight);
  if (newestTop === null) return end;
  return Math.max(0, Math.min(end, newestTop - FADE_PX));
}

export function FeedView({ feed, rpc, working, column }: { feed: Feed; rpc: Rpc; working: boolean; column: { left: number; width: number } | null }) {
  const count = feed.entries.length;
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  // Show the newest message, and keep showing it through late growth such as
  // an html frame reporting its height, while the reader has not scrolled up.
  useEffect(() => {
    const element = scroller.current;
    const inner = content.current;
    if (element === null || inner === null) return;
    const follow = () => {
      if (!following.current) return;
      const entries = inner.querySelectorAll<HTMLElement>(`[${ENTRY_ATTRIBUTE}]`);
      const newest = entries.length === 0 ? null : entries[entries.length - 1];
      const newestTop = newest == null ? null : newest.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      element.scrollTop = newestScrollTop({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, newestTop });
    };
    follow();
    const observer = new ResizeObserver(follow);
    observer.observe(inner);
    observer.observe(element);
    return () => observer.disconnect();
  }, [count, working]);
  // Only the reader stops the follow. A scroll event can report a position
  // read after content grew but before the follow caught up, so a scroll the
  // reader did not start never turns following off.
  const lastInput = useRef(Number.NEGATIVE_INFINITY);
  const onInput = () => {
    lastInput.current = performance.now();
  };
  const onScroll = () => {
    const element = scroller.current;
    if (element === null) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < FOLLOW_PX) following.current = true;
    else if (performance.now() - lastInput.current < INPUT_WINDOW_MS) following.current = false;
  };
  // Lines up with bb's column; the bottom padding keeps the last message clear
  // of the composer's edge and of the fade.
  const columnStyle: CSSProperties = column === null ? {} : { marginLeft: column.left, width: column.width };
  return (
    <div
      ref={scroller}
      onScroll={onScroll}
      onWheel={onInput}
      onTouchMove={onInput}
      onKeyDown={onInput}
      onPointerDown={onInput}
      className="thread-scrollbar h-full overflow-x-hidden overflow-y-auto"
      style={{ maskImage: FEED_MASK, WebkitMaskImage: FEED_MASK }}
    >
      <div ref={content} className="flex min-w-0 flex-col gap-5 px-4 pt-5 pb-10" style={columnStyle}>
        {feed.truncated ? <p className="m-0 text-center text-xs text-muted-foreground">Older messages are not shown. Show activity to read the whole thread.</p> : null}
        {count === 0 ? (
          <p className="m-0 py-8 text-center text-sm text-muted-foreground">
            Nothing for you yet. The agent's work stays hidden; the messages it sends you appear here.
          </p>
        ) : null}
        {feed.entries.map((entry) => (
          <div key={entry.type === "user" ? entry.prompt.id : entry.message.id} {...{ [ENTRY_ATTRIBUTE]: "" }} className="flex min-w-0 flex-col">
            <FeedItem entry={entry} rpc={rpc} />
          </div>
        ))}
        {working ? <p className="m-0 text-xs text-muted-foreground">Working…</p> : null}
      </div>
    </div>
  );
}

function FeedItem({ entry, rpc }: { entry: FeedEntry; rpc: Rpc }) {
  if (entry.type === "user") return <UserBubble prompt={entry.prompt} />;
  return <MessageCard message={entry.message} rpc={rpc} />;
}

function UserBubble({ prompt }: { prompt: UserPrompt }) {
  return (
    // The same width and surface as bb's own user message rows.
    <div className="ml-auto flex w-fit max-w-[70%] flex-col items-end gap-1">
      <div className="max-w-full rounded-xl border border-border-seam bg-surface-recessed px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
        {prompt.text}
        {prompt.attachments > 0 ? <span className="block text-xs text-muted-foreground">{prompt.attachments} attachment(s)</span> : null}
      </div>
      <span className="text-[11px] text-muted-foreground">{timeLabel(prompt.createdAt)}</span>
    </div>
  );
}

export function MessageCard({ message, rpc }: { message: UserMessage; rpc: Rpc }) {
  return (
    <article className="flex min-w-0 flex-col gap-1.5" data-quiet-orchestrator-message={message.kind}>
      {message.kind === "markdown" ? <Markdown content={message.text} /> : null}
      {message.kind === "status" ? <StatusCard message={message} /> : null}
      {message.kind === "decision" ? <DecisionCard message={message} rpc={rpc} /> : null}
      {message.kind === "html" ? <HtmlBlock message={message} /> : null}
      <span className="text-[11px] text-muted-foreground">{timeLabel(message.createdAt)}</span>
    </article>
  );
}

function ToneDot({ tone }: { tone: Tone }) {
  return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: TONE_COLORS[tone] }} />;
}

function StatusCard({ message }: { message: Extract<UserMessage, { kind: "status" }> }) {
  const color = TONE_COLORS[message.tone];
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-background" style={{ borderLeft: `3px solid ${color}` }}>
      <div className="flex items-center gap-2 px-4 pt-3">
        <Icon name={TONE_ICONS[message.tone]} fallback="Info" className="size-4 shrink-0" style={{ color }} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{message.title}</span>
        <span className="shrink-0 text-xs" style={{ color }}>
          {TONE_LABELS[message.tone]}
        </span>
      </div>
      <div className="px-4 pt-1 pb-3 text-sm">
        <Markdown content={message.text} />
        {message.items.length > 0 ? (
          <ul className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
            {message.items.map((item, index) => (
              <li key={index} className="flex gap-2 text-sm">
                <ToneDot tone={item.tone ?? message.tone} />
                <span className="min-w-0">
                  <span className="text-foreground">{item.label}</span>
                  {item.note !== null ? <span className="text-muted-foreground"> · {item.note}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

function DecisionCard({ message, rpc }: { message: Extract<UserMessage, { kind: "decision" }>; rpc: Rpc }) {
  const [pending, setPending] = useState<string | null>(null);
  const answer = message.answer ?? pending;
  const pick = (option: string) => {
    if (answer !== null) return;
    setPending(option);
    rpc.call("answer", { threadId: message.threadId, messageId: message.id, option }).catch((error: unknown) => {
      setPending(null);
      experimental_showErrorToast({ error, fallbackMessage: "Could not send the answer" });
    });
  };
  return (
    <div className="rounded-xl border border-border bg-background px-4 py-3">
      <div className="flex items-start gap-2">
        <Icon name="MessageQuestion" className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 text-sm">
          <Markdown content={message.text} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-2" role="group" aria-label="Options">
        {message.options.map((option) => {
          const chosen = answer === option;
          const look =
            answer === null
              ? "cursor-pointer border-border bg-background text-foreground hover:bg-muted"
              : chosen
                ? "border-foreground bg-background font-medium text-foreground"
                : "border-border bg-background text-muted-foreground opacity-60";
          return (
            <button
              key={option}
              type="button"
              disabled={answer !== null}
              aria-pressed={chosen}
              onClick={() => pick(option)}
              className={`rounded-lg border px-3 py-1.5 text-sm ${look}`}
            >
              {chosen ? "✓ " : ""}
              {option}
            </button>
          );
        })}
      </div>
      {answer !== null ? <p className="m-0 mt-2 text-xs text-muted-foreground">{message.answer === null ? "Sending…" : "Answer sent to the agent"}</p> : null}
    </div>
  );
}

function useHostIsDark(): boolean {
  const read = () => {
    const root = document.documentElement;
    return root.classList.contains("dark") || root.getAttribute("data-theme") === "dark" || getComputedStyle(root).colorScheme.includes("dark");
  };
  const [dark, setDark] = useState(read);
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(read()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

function HtmlBlock({ message }: { message: Extract<UserMessage, { kind: "html" }> }) {
  const frameId = message.id;
  const srcDoc = useMemo(() => frameDocument(message.html, frameId), [message.html, frameId]);
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(240);
  const dark = useHostIsDark();
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== frame.current?.contentWindow) return;
      const next = reportedHeight(event.data, frameId);
      if (next !== null) setHeight(Math.max(MIN_FRAME_HEIGHT, next));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [frameId]);
  return (
    <div className="flex flex-col gap-1.5">
      {message.title !== null ? <span className="text-sm font-medium text-foreground">{message.title}</span> : null}
      <Markdown content={message.text} />
      <iframe
        ref={frame}
        title={message.title ?? "Message from the agent"}
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        className="w-full rounded-xl border border-border"
        style={{ height, colorScheme: dark ? "dark" : "light", background: dark ? "#1c1d21" : "#ffffff" }}
      />
    </div>
  );
}

/** The quiet thread ids among `threadIds`, kept current. */
function useQuietThreads(threadIds: readonly string[]): { quiet: ReadonlySet<string>; set: (threadId: string, quiet: boolean) => void } {
  const rpc = useRpc<typeof rpcContract>();
  const [quiet, setQuietIds] = useState<ReadonlySet<string>>(new Set());
  const key = threadIds.join(",");
  const load = useCallback(() => {
    if (key.length === 0) return;
    rpc
      .call("quietThreads", { threadIds: key.split(",").slice(0, 500) })
      .then((result) => setQuietIds(new Set(result.quiet)))
      .catch((error: unknown) => console.warn("quiet-orchestrator: could not read quiet threads", error));
  }, [rpc, key]);
  useEffect(load, [load]);
  useRealtime(REALTIME_CHANNEL, load);
  const set = useCallback(
    (threadId: string, next: boolean) => {
      rpc
        .call("setQuiet", { threadId, quiet: next })
        .then(load)
        .catch((error: unknown) => experimental_showErrorToast({ error, fallbackMessage: "Could not change quiet mode" }));
    },
    [rpc, load],
  );
  return useMemo(() => ({ quiet, set }), [quiet, set]);
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({ id: "quiet-bar", order: 0, component: QuietBar });
  app.slots.experimental_threadAction({
    id: "quiet-mode",
    title: "Quiet mode",
    icon: "EyeOff",
    group: "3_settings",
    useData: ({ threadIds }) => useQuietThreads(threadIds),
    item: ({ thread, data }) => {
      const on = data.quiet.has(thread.id);
      return {
        label: on ? "Turn off quiet mode" : "Turn on quiet mode",
        detail: on ? "Show the agent's replies and tool calls again" : "Hide the agent's work; show only messages it sends you",
        icon: on ? "Eye" : "EyeOff",
        run: () => data.set(thread.id, !on),
      };
    },
  });
});
