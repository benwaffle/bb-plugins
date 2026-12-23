import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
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
import { ACTIVITY_CHANNEL, REALTIME_CHANNEL, type Tone } from "./channel";
import type { Activity, Feed, FeedEntry, UserMessage, UserPrompt, rpcContract } from "./contract";
import { MIN_FRAME_HEIGHT, frameDocument, reportedHeight } from "./frame";
import { EMPTY_PENDING, reconcileFeed, type OutlinePrompt, type PendingState, type ShownEntry } from "./pending";

/** Set on the thread pane while quiet mode draws the feed (`feed`) or shows bb's timeline (`activity`). */
export const PANE_ATTRIBUTE = "data-quiet-orchestrator";
const FEED_ATTRIBUTE = "data-quiet-orchestrator-feed";
/**
 * The feed layer's z-index. bb's composer footer is sticky at z-index 20 in
 * the same stacking context, and its slash, mention and other typeahead menus
 * open above the composer inside it; the feed layer comes later in the
 * document, so at an equal z-index it would cover them. Below 20 it stays
 * under the footer and still over bb's (hidden) timeline. bb's dialogs, menus,
 * pickers and toasts are portaled to the body at a higher z-index.
 */
export const FEED_Z_INDEX = 10;

/**
 * Hides bb's timeline in a pane that shows the feed, keeping its column so the
 * composer stays at the bottom. Keyed on the pane attribute, not on rows, so it
 * never changes a row's height after bb measured it.
 */
export const PANE_CSS = `[${PANE_ATTRIBUTE}="feed"] [data-scroll-attached] > * { display: none !important; }`;

const BUBBLE_ATTRIBUTE = "data-quiet-orchestrator-bubble";
/** Marks a message whose bubble holds a table; see TABLE_CSS and TableMessage. */
const TABLE_MESSAGE_ATTRIBUTE = "data-quiet-orchestrator-table";
/** The widest a table bubble grows, centred on the column; bb's own table breakout uses the same limit. */
const TABLE_BREAKOUT_MAX = 1100;
/** Space a table bubble keeps from each side of the pane. */
const FEED_GUTTER = 16;
/** The feed column's horizontal padding (`px-4`), so bubbles line up with bb's composer. */
const COLUMN_PADDING = 16;

/**
 * Tables in a bubble. bb's Markdown lets a table break out of its container,
 * up to 1100px, centred on it; in a bubble that draws the table over the
 * bubble's edges. These rules keep the table inside the bubble, which grows
 * itself instead (see TableMessage): cells keep their natural width and wrap
 * when the bubble is at its widest, and a table still too wide scrolls
 * sideways in bb's own `overflow-x: auto` wrapper (`div:has(> table)`). The
 * breakout offsets are custom properties bb sets inline, so they need
 * `!important`. Prose next to a table keeps the reading width of a text
 * bubble, so a long sentence does not widen the bubble.
 */
export const TABLE_CSS = `[${BUBBLE_ATTRIBUTE}] { --md-table-start-offset: 0px; }
[${BUBBLE_ATTRIBUTE}] div:has(> div > table), [${BUBBLE_ATTRIBUTE}] div:has(> table) { --md-table-breakout-max: 100% !important; width: 100% !important; min-width: 0 !important; margin-inline: 0 !important; }
[${BUBBLE_ATTRIBUTE}] div:has(> table) { overflow-x: auto; }
[${BUBBLE_ATTRIBUTE}] table { width: auto; max-width: none; }
[${BUBBLE_ATTRIBUTE}] th, [${BUBBLE_ATTRIBUTE}] td { min-width: 4rem; white-space: normal; overflow-wrap: break-word; vertical-align: top; }
[${TABLE_MESSAGE_ATTRIBUTE}] [${BUBBLE_ATTRIBUTE}] :is(p, ul, ol, blockquote, h1, h2, h3, h4, h5, h6) { max-width: var(--quiet-orchestrator-prose, 40rem); }`;

const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)+\|?\s*$/;
const CODE_FENCE = /^\s*(```|~~~)/;

/** Whether markdown `text` has a table. */
export function hasTable(text: string): boolean {
  return text.split("\n").some((line, index, lines) => TABLE_DELIMITER.test(line) && (lines[index - 1] ?? "").includes("|"));
}

/** Whether markdown `text` has a fenced code block. */
export function hasCode(text: string): boolean {
  return text.split("\n").some((line) => CODE_FENCE.test(line));
}

/** The feed column, on bb's column, and how wide a table bubble may grow in it. */
export interface FeedColumn {
  left: number;
  width: number;
  /** A table bubble's widest: centred on the column, inside the pane's gutters, at most TABLE_BREAKOUT_MAX. */
  breakout: number;
  /** The reading width of prose in a bubble. */
  prose: number;
}

/**
 * The feed column inside a stage `stageWidth` wide: exactly bb's column at
 * `columnLeft`, `columnWidth` wide, so bubbles line up with the composer and
 * with where bb draws its own messages. Only a table bubble may grow past it,
 * by the same amount on each side, as far as the nearer side of the pane allows.
 */
export function feedColumn(stageWidth: number, columnLeft: number, columnWidth: number): FeedColumn {
  const inner = Math.max(0, columnWidth - 2 * COLUMN_PADDING);
  const room = Math.max(0, Math.min(columnLeft + COLUMN_PADDING, stageWidth - columnLeft - columnWidth + COLUMN_PADDING) - FEED_GUTTER);
  const breakout = Math.max(inner, Math.min(TABLE_BREAKOUT_MAX, inner + 2 * room));
  return { left: Math.round(columnLeft), width: Math.round(columnWidth), breakout: Math.round(breakout), prose: Math.round(inner * 0.85) };
}

const PULSE_ATTRIBUTE = "data-quiet-orchestrator-pulse";

/**
 * The working dot's pulse: opacity only, stepped like bb's own pulse so the
 * compositor draws a few frames a cycle. It stops under reduced motion.
 */
export const MOTION_CSS = `@keyframes quiet-orchestrator-pulse { 50% { opacity: 0.3; } }
[${PULSE_ATTRIBUTE}] { animation: quiet-orchestrator-pulse 1.6s steps(6, jump-none) infinite; }
@media (prefers-reduced-motion: reduce) { [${PULSE_ATTRIBUTE}] { animation: none; } }`;

/**
 * bb's own class for its shining "Working..." label. It animates a mask on the
 * compositor, pauses off screen, and drops the motion under reduced motion.
 * Without it the label is plain text and the dot still pulses.
 */
const SHINE_CLASS = "bb-motion-shine";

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

const QUIET_IDS_KEY = "quiet-orchestrator:quiet-threads";
/** Threads whose last feed is kept, so switching back to one shows it at once. */
const FEED_CACHE_SIZE = 20;

/**
 * The quiet thread ids this app has seen, kept in local storage so a quiet
 * thread hides bb's timeline on its first paint, before any request answers,
 * even right after bb starts.
 */
let quietIds: Set<string> | null = null;

function knownQuietIds(): Set<string> {
  if (quietIds !== null) return quietIds;
  quietIds = new Set();
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(QUIET_IDS_KEY) ?? "[]");
    if (Array.isArray(stored)) for (const id of stored) if (typeof id === "string") quietIds.add(id);
  } catch {
    // An unreadable entry starts the cache empty; the feed fills it again.
  }
  return quietIds;
}

export function isKnownQuiet(threadId: string): boolean {
  return knownQuietIds().has(threadId);
}

export function rememberQuiet(threadId: string, quiet: boolean): void {
  const ids = knownQuietIds();
  if (ids.has(threadId) === quiet) return;
  if (quiet) ids.add(threadId);
  else ids.delete(threadId);
  try {
    globalThis.localStorage?.setItem(QUIET_IDS_KEY, JSON.stringify([...ids].slice(-500)));
  } catch {
    // Private mode or a full store: the cache still holds for this session.
  }
}

const feedCache = new Map<string, Feed>();

const STORED_FEEDS_KEY = "quiet-orchestrator:feeds";
const storedFeedKey = (threadId: string) => `quiet-orchestrator:feed:${threadId}`;
/** Quiet threads whose last feed is kept in local storage, so one opened right after bb starts draws at once. */
const STORED_FEEDS = 8;

function isFeed(value: unknown): value is Feed {
  if (typeof value !== "object" || value === null) return false;
  const feed = value as Partial<Feed>;
  return typeof feed.threadId === "string" && feed.quiet === true && Array.isArray(feed.entries) && Array.isArray(feed.otherUserIds) && typeof feed.truncated === "boolean";
}

function storedFeedIds(): string[] {
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(STORED_FEEDS_KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** The feed kept in this app's memory, or else the one stored from an earlier app start. */
function cachedFeed(threadId: string): Feed | null {
  const kept = feedCache.get(threadId);
  if (kept !== undefined) return kept;
  try {
    const stored: unknown = JSON.parse(globalThis.localStorage?.getItem(storedFeedKey(threadId)) ?? "null");
    return isFeed(stored) && stored.threadId === threadId ? stored : null;
  } catch {
    return null;
  }
}

function storeFeed(feed: Feed): void {
  try {
    const storage = globalThis.localStorage;
    if (storage === undefined) return;
    const ids = storedFeedIds().filter((id) => id !== feed.threadId);
    if (feed.quiet) {
      storage.setItem(storedFeedKey(feed.threadId), JSON.stringify(feed));
      ids.push(feed.threadId);
    } else {
      storage.removeItem(storedFeedKey(feed.threadId));
    }
    for (const oldest of ids.splice(0, Math.max(0, ids.length - STORED_FEEDS))) storage.removeItem(storedFeedKey(oldest));
    storage.setItem(STORED_FEEDS_KEY, JSON.stringify(ids));
  } catch {
    // Private mode or a full store: the feed is still kept in memory.
  }
}

function rememberFeed(feed: Feed): void {
  rememberQuiet(feed.threadId, feed.quiet);
  storeFeed(feed);
  feedCache.delete(feed.threadId);
  feedCache.set(feed.threadId, feed);
  for (const oldest of feedCache.keys()) {
    if (feedCache.size <= FEED_CACHE_SIZE) break;
    feedCache.delete(oldest);
  }
}

/** Forgets every cached quiet id and feed in memory; for tests. */
export function resetQuietCache(): void {
  quietIds = null;
  feedCache.clear();
}

function timeLabel(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

interface FeedState {
  threadId: string;
  /** The last feed read, from this mount or kept from an earlier one; null until one arrives. */
  feed: Feed | null;
  /** The last read failed and there is no feed to show. */
  failed: boolean;
}

function initialFeed(threadId: string): FeedState {
  return { threadId, feed: cachedFeed(threadId), failed: false };
}

/**
 * The thread's feed, refreshed when the server says it changed, a prompt is
 * added, or the agent starts or stops, and the user's messages from bb's live
 * conversation outline, which has a message from the moment it is sent.
 */
function useFeed(threadId: string): { feed: Feed | null; failed: boolean; outline: readonly OutlinePrompt[]; refresh: () => void; retry: () => void } {
  const rpc = useRpc<typeof rpcContract>();
  const [stored, setState] = useState(() => initialFeed(threadId));
  let state = stored;
  if (state.threadId !== threadId) {
    state = initialFeed(threadId);
    setState(state);
  }
  const { feed, failed } = state;
  const latest = useRef(0);
  const applied = useRef(0);
  const refresh = useCallback(() => {
    const call = ++latest.current;
    rpc
      .call("feed", { threadId })
      .then((next) => {
        // A newer answer than the one shown always lands, so refreshes asked
        // for while one is slow never hold the feed back.
        if (call < applied.current) return;
        applied.current = call;
        rememberFeed(next);
        setState((current) => (current.threadId === threadId ? { threadId, feed: next, failed: false } : current));
      })
      .catch((error: unknown) => {
        console.warn("quiet-orchestrator: could not load the feed", error);
        if (call === latest.current) setState((current) => (current.threadId === threadId ? { ...current, failed: true } : current));
      });
  }, [rpc, threadId]);
  const retry = useCallback(() => {
    setState((current) => (current.threadId === threadId ? { ...current, failed: false } : current));
    refresh();
  }, [threadId, refresh]);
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
  return { feed, failed: failed && feed === null, outline: outline.items, refresh, retry };
}

/** The feed with the user's messages bb shows but the server feed does not have yet. */
function useShownEntries(feed: Feed | null, outline: readonly OutlinePrompt[]): ShownEntry[] {
  const state = useRef<PendingState>(EMPTY_PENDING);
  return useMemo(() => {
    if (feed === null) return [];
    const next = reconcileFeed(feed, outline, state.current, Date.now());
    state.current = next.state;
    return next.entries;
  }, [feed, outline]);
}

function parseActivity(value: unknown): Activity | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, text } = value as { kind?: unknown; text?: unknown };
  if ((kind === "tool" || kind === "reply" || kind === "workers") && typeof text === "string" && text.length > 0) return { kind, text };
  return null;
}

/** One line on what the agent is doing, pushed by the server as it changes. */
function useActivity(threadId: string, enabled: boolean): Activity | null {
  const rpc = useRpc<typeof rpcContract>();
  const [activity, setActivity] = useState<Activity | null>(null);
  const connection = useRealtimeConnectionState();
  /** Counts pushes, so a read answered after a newer push does not replace it. */
  const pushes = useRef(0);
  useEffect(() => {
    setActivity(null);
    if (!enabled || connection !== "connected") return;
    let live = true;
    const before = pushes.current;
    rpc
      .call("activity", { threadId })
      .then((result) => {
        if (live && pushes.current === before) setActivity(result.activity);
      })
      .catch((error: unknown) => console.warn("quiet-orchestrator: could not read the activity", error));
    return () => {
      live = false;
    };
  }, [rpc, threadId, enabled, connection]);
  useRealtime(ACTIVITY_CHANNEL, (payload) => {
    if (typeof payload !== "object" || payload === null) return;
    const message = payload as { threadId?: unknown; activity?: unknown };
    if (message.threadId !== threadId) return;
    pushes.current++;
    setActivity(parseActivity(message.activity));
  });
  return activity;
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
const PANE_ATTEMPTS = 30;

/**
 * The thread pane's parts, found again when bb re-renders them, and the pane
 * attribute that hides bb's timeline while `hide` is set and every part is
 * found. It runs as a layout effect and sets the attribute on the DOM itself,
 * so a quiet pane is never painted with bb's timeline showing.
 */
function usePaneParts(anchor: RefObject<HTMLElement | null>, shown: boolean, hide: boolean): PaneParts {
  const [found, setFound] = useState<PaneParts>(NO_PARTS);
  /** Frames waited for a bar mounted before bb placed it in its pane. */
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    const element = shown ? anchor.current : null;
    const pane = element?.closest<HTMLElement>("[data-split-pane-id]") ?? element?.closest<HTMLElement>("[data-secondary-panel-layout-main]") ?? null;
    if (pane === null) {
      setFound(NO_PARTS);
      if (element === null || attempt >= PANE_ATTEMPTS) return;
      const frame = requestAnimationFrame(() => setAttempt((count) => count + 1));
      return () => cancelAnimationFrame(frame);
    }
    const find = () => {
      const viewport = pane.querySelector<HTMLElement>("[data-page-scroll-viewport]");
      const next: PaneParts = {
        pane,
        stage: viewport?.parentElement ?? null,
        column: pane.querySelector<HTMLElement>("[data-scroll-attached]"),
        footer: pane.querySelector<HTMLElement>("[data-scroll-footer]"),
      };
      pane.setAttribute(PANE_ATTRIBUTE, hide && next.stage !== null && next.column !== null && next.footer !== null ? "feed" : "activity");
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
      pane.removeAttribute(PANE_ATTRIBUTE);
    };
  }, [anchor, shown, hide, attempt]);
  return found;
}

interface LayerBox extends FeedColumn {
  bottom: number;
}

/**
 * Where the feed layer goes in the stage: across it, with the feed column on
 * bb's column (see feedColumn), down to the top of the composer. Null until
 * all three parts are found, so the feed is never drawn over the composer or
 * into a pane it cannot line up with.
 */
function useLayerBox({ stage, column, footer }: PaneParts): LayerBox | null {
  const [box, setBox] = useState<LayerBox | null>(null);
  useLayoutEffect(() => {
    setBox(null);
    if (stage === null || column === null || footer === null) return;
    const measure = () => {
      const stageRect = stage.getBoundingClientRect();
      const columnRect = column.getBoundingClientRect();
      const next = {
        bottom: Math.round(footer.getBoundingClientRect().height),
        ...feedColumn(stageRect.width, columnRect.left - stageRect.left, columnRect.width),
      };
      setBox((previous) =>
        previous !== null && previous.bottom === next.bottom && previous.left === next.left && previous.width === next.width && previous.breakout === next.breakout ? previous : next,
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
  const { feed, failed, outline, refresh, retry } = useFeed(threadId);
  const entries = useShownEntries(feed, outline);
  const rpc = useRpc<typeof rpcContract>();
  const thread = experimental_useThread(threadId);
  const working = thread.status === "ready" && thread.thread.status === "active";
  const [revealState, setReveal] = useState(() => ({ threadId, reveal: readReveal(threadId) }));
  const reveal = revealState.threadId === threadId ? revealState.reveal : readReveal(threadId);
  const anchor = useRef<HTMLDivElement>(null);
  // The server's answer when there is one, otherwise what this app last knew,
  // so a quiet thread draws its bar and feed shell before any request answers.
  const quiet = feed === null ? isKnownQuiet(threadId) : feed.quiet;
  // bb's timeline is hidden only while the feed is drawn in its place; when a
  // pane part is missing the pane keeps bb's timeline instead of going blank.
  // With every part found, the layer box is measured in the same layout pass,
  // so the feed is drawn before the pane paints.
  const parts = usePaneParts(anchor, quiet, !reveal);
  const box = useLayerBox(parts);
  const activity = useActivity(threadId, quiet);
  const { stage } = parts;
  const pluginId = experimental_usePluginId();

  useEffect(() => {
    if (!working) refresh();
  }, [working, refresh]);
  const drawFeed = !reveal && stage !== null && box !== null;

  if (!quiet) return null;
  const toggle = () => {
    writeReveal(threadId, !reveal);
    setReveal({ threadId, reveal: !reveal });
  };
  return (
    <div ref={anchor} className="flex items-center gap-2 border-b border-border bg-background px-4 py-1.5 text-xs text-muted-foreground shadow-sm">
      <style>{`${PANE_CSS}\n${MOTION_CSS}\n${TABLE_CSS}`}</style>
      <Icon name="EyeOff" className="size-3.5 shrink-0" aria-hidden />
      <span className="min-w-0 truncate">
        {reveal ? "Quiet thread: showing all agent activity" : "Quiet thread: only your messages and messages sent to you"}
      </span>
      {working ? (
        <span className="shrink-0 text-foreground">
          · <span className={SHINE_CLASS}>Working…</span>
        </span>
      ) : null}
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
            // FEED_Z_INDEX keeps it under bb's composer footer and the
            // menus the composer opens above itself.
            <div
              {...{ [FEED_ATTRIBUTE]: "", "data-bb-plugin": pluginId }}
              className="absolute top-0 right-0 left-0"
              style={{ bottom: box.bottom, zIndex: FEED_Z_INDEX }}
            >
              <FeedView
                entries={entries}
                load={feed !== null ? "ready" : failed ? "failed" : "loading"}
                onRetry={retry}
                truncated={feed?.truncated ?? false}
                rpc={rpc}
                working={working}
                activity={activity}
                column={{ left: box.left, width: box.width, breakout: box.breakout, prose: box.prose }}
              />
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

/** What the working line says: the activity, or that the agent is working. Null hides the line. */
export function workingText(working: boolean, activity: Activity | null): string | null {
  if (working) return activity === null || activity.kind === "workers" ? "Working…" : activity.text;
  return activity?.kind === "workers" ? activity.text : null;
}

/** A pulsing dot and one shining, truncated line: bb's working row, with what the agent is doing. */
export function WorkingLine({ working, activity }: { working: boolean; activity: Activity | null }) {
  const text = workingText(working, activity);
  if (text === null) return null;
  return (
    <div className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground" data-quiet-orchestrator-working={activity?.kind ?? "working"} title={text}>
      <span aria-hidden {...{ [PULSE_ATTRIBUTE]: "" }} className="size-1.5 shrink-0 rounded-full bg-current" />
      <span className={`${SHINE_CLASS} min-w-0 max-w-full truncate`}>{text}</span>
    </div>
  );
}

/** Whether the feed's messages have loaded, are loading, or failed to load with nothing to show. */
export type FeedLoad = "ready" | "loading" | "failed";

export function FeedView({
  entries,
  load = "ready",
  onRetry,
  truncated,
  rpc,
  working,
  activity,
  column,
}: {
  entries: readonly ShownEntry[];
  load?: FeedLoad;
  onRetry?: () => void;
  truncated: boolean;
  rpc: Rpc;
  working: boolean;
  activity: Activity | null;
  column: FeedColumn | null;
}) {
  const count = entries.length;
  const showsWorking = workingText(working, activity) !== null;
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
  }, [count, showsWorking]);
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
  // On bb's column, with the room a table bubble may grow into and the prose
  // reading width as custom properties; the bottom padding keeps the last message clear
  // of the composer's edge and of the fade.
  const columnStyle: CSSProperties =
    column === null
      ? {}
      : ({
          marginLeft: column.left,
          width: column.width,
          "--quiet-orchestrator-breakout": `${column.breakout}px`,
          "--quiet-orchestrator-prose": `${column.prose}px`,
        } as CSSProperties);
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
        {truncated ? <p className="m-0 text-center text-xs text-muted-foreground">Older messages are not shown. Show activity to read the whole thread.</p> : null}
        {load === "loading" ? (
          <p className="m-0 py-8 text-center text-sm text-muted-foreground" data-quiet-orchestrator-load="loading">
            Loading messages…
          </p>
        ) : null}
        {load === "failed" ? (
          <p className="m-0 flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground" data-quiet-orchestrator-load="failed">
            Could not load messages.
            <button type="button" className="cursor-pointer rounded-md border border-border bg-background px-2 py-0.5 text-xs text-foreground hover:bg-muted" onClick={onRetry}>
              Retry
            </button>
          </p>
        ) : null}
        {load === "ready" && count === 0 ? (
          <p className="m-0 py-8 text-center text-sm text-muted-foreground">
            Nothing for you yet. The agent's work stays hidden; the messages it sends you appear here.
          </p>
        ) : null}
        {entries.map((entry) => (
          <div key={entry.key} {...{ [ENTRY_ATTRIBUTE]: "" }} data-pending={entry.pending ? "" : undefined} className="flex min-w-0 flex-col">
            <FeedItem entry={entry} rpc={rpc} />
          </div>
        ))}
        <WorkingLine working={working} activity={activity} />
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

/**
 * The agent's bubble: on the left, where the user's is on the right, on bb's
 * opaque page background with a border and a small shadow, where the user's is
 * recessed. `--background` is a solid colour in light and dark, so the bubble
 * stays readable over a wallpaper. A status message's tone colours its left edge.
 *
 * Widths follow bb's own chat column: text keeps a reading width (85% of the
 * column, like bb's user rows keep 70%); an HTML message or one with a code
 * block spans the column, as bb's code blocks do. Only a message with a table
 * sizes to its content: a narrow table keeps a narrow bubble at the column's
 * left edge, and a wider one grows past the column by the same amount on each
 * side, like bb's own table breakout, up to the room the pane has.
 */
export function MessageCard({ message, rpc }: { message: UserMessage; rpc: Rpc }) {
  const layout = messageLayout(message);
  const edge: CSSProperties = message.kind === "status" ? { borderLeft: `3px solid ${TONE_COLORS[message.tone]}` } : {};
  const bubble = (
    <div
      {...{ [BUBBLE_ATTRIBUTE]: "" }}
      className={`max-w-full min-w-0 rounded-xl rounded-bl-sm border border-border bg-background px-4 py-2.5 text-sm text-foreground shadow-sm ${layout === "text" ? "w-fit" : "w-full"}`}
      style={edge}
    >
      {message.kind === "markdown" ? <Markdown content={message.text} /> : null}
      {message.kind === "status" ? <StatusCard message={message} /> : null}
      {message.kind === "decision" ? <DecisionCard message={message} rpc={rpc} /> : null}
      {message.kind === "html" ? <HtmlBlock message={message} /> : null}
    </div>
  );
  const time = <span className="text-[11px] text-muted-foreground">{timeLabel(message.createdAt)}</span>;
  if (layout === "table") {
    // A flex row centred on the column. The bubble's right auto margin takes
    // any room left over, so a bubble narrower than the column sits at its
    // left edge; a wider one leaves no room, and the row centres it, so it
    // overflows both sides equally. The time stays on the column's left edge,
    // inside bb's column, where it is readable over a wallpaper.
    return (
      <article className="flex min-w-0 flex-col items-start gap-1" data-quiet-orchestrator-message={message.kind} {...{ [TABLE_MESSAGE_ATTRIBUTE]: "" }}>
        <div className="flex w-full min-w-0 justify-center">
          <div className="mr-auto flex-none" style={{ width: "max-content", maxWidth: "var(--quiet-orchestrator-breakout, 100%)" }}>
            {bubble}
          </div>
        </div>
        {time}
      </article>
    );
  }
  return (
    <article
      className={`mr-auto flex min-w-0 flex-col items-start gap-1 ${layout === "text" ? "max-w-[85%]" : "w-full"}`}
      data-quiet-orchestrator-message={message.kind}
      data-wide={layout === "column" ? "" : undefined}
    >
      {bubble}
      {time}
    </article>
  );
}

/** How wide a message's bubble is: a reading width, the column, or its table's width. */
export function messageLayout(message: UserMessage): "text" | "column" | "table" {
  if (message.kind === "html") return "column";
  if (hasTable(message.text)) return "table";
  return hasCode(message.text) ? "column" : "text";
}

function ToneDot({ tone }: { tone: Tone }) {
  return <span aria-hidden className="mt-1.5 size-2 shrink-0 rounded-full" style={{ background: TONE_COLORS[tone] }} />;
}

function StatusCard({ message }: { message: Extract<UserMessage, { kind: "status" }> }) {
  const color = TONE_COLORS[message.tone];
  return (
    <div className="flex min-w-0 flex-col">
      <div className="flex items-center gap-2">
        <Icon name={TONE_ICONS[message.tone]} fallback="Info" className="size-4 shrink-0" style={{ color }} aria-hidden />
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{message.title}</span>
        <span className="shrink-0 text-xs" style={{ color }}>
          {TONE_LABELS[message.tone]}
        </span>
      </div>
      <div className="pt-1 text-sm">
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
    <div className="flex min-w-0 flex-col">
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
    const threadIds = key.split(",").slice(0, 500);
    rpc
      .call("quietThreads", { threadIds })
      .then((result) => {
        const ids = new Set(result.quiet);
        for (const threadId of threadIds) rememberQuiet(threadId, ids.has(threadId));
        setQuietIds(ids);
      })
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

/** The quiet and coordinator thread ids among `threadIds`, kept current, for the thread menu. */
function useThreadModes(threadIds: readonly string[]) {
  const quiet = useQuietThreads(threadIds);
  const rpc = useRpc<typeof rpcContract>();
  const [coordinator, setCoordinatorIds] = useState<ReadonlySet<string>>(new Set());
  const key = threadIds.join(",");
  const load = useCallback(() => {
    if (key.length === 0) return;
    rpc
      .call("coordinatorThreads", { threadIds: key.split(",").slice(0, 500) })
      .then((result) => setCoordinatorIds(new Set(result.coordinator)))
      .catch((error: unknown) => console.warn("quiet-orchestrator: could not read coordinator threads", error));
  }, [rpc, key]);
  useEffect(load, [load]);
  useRealtime(REALTIME_CHANNEL, load);
  const setRole = useCallback(
    (threadId: string, on: boolean) => {
      rpc
        .call("setRole", { threadId, role: on ? "coordinator" : "none" })
        .then(load)
        .catch((error: unknown) => experimental_showErrorToast({ error, fallbackMessage: "Could not change the coordinator role" }));
    },
    [rpc, load],
  );
  return useMemo(() => ({ ...quiet, coordinator, setRole }), [quiet, coordinator, setRole]);
}

export default definePluginApp((app) => {
  app.slots.experimental_threadHeaderRow({ id: "quiet-bar", order: 0, component: QuietBar });
  app.slots.experimental_threadAction({
    id: "quiet-mode",
    title: "Quiet mode",
    icon: "EyeOff",
    group: "3_settings",
    useData: ({ threadIds }) => useThreadModes(threadIds),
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
  app.slots.experimental_threadAction({
    id: "coordinator-role",
    title: "Coordinator role",
    icon: "Layers",
    group: "3_settings",
    useData: ({ threadIds }) => useThreadModes(threadIds),
    item: ({ thread, data }) => {
      // The role applies only to quiet threads, so it is offered only there.
      if (!data.quiet.has(thread.id)) return null;
      const on = data.coordinator.has(thread.id);
      return {
        label: on ? "Turn off coordinator role" : "Turn on coordinator role",
        detail: on ? "Stop delegating to worker threads; applies when the agent's session next starts" : "Delegate the work to worker threads; applies when the agent's session next starts",
        icon: "Layers",
        run: () => data.setRole(thread.id, !on),
      };
    },
  });
});
