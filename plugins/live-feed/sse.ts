import type { FeedEvent } from "./feed.js";

/** A comment line every this often keeps proxies from closing a quiet stream. */
export const HEARTBEAT_MS = 15_000;
/** A stream with no events for this long is closed; EventSource reconnects. */
export const IDLE_TIMEOUT_MS = 30 * 60_000;
/**
 * The most bytes a page may leave unread. A page that falls this far behind
 * is disconnected; EventSource reconnects and resumes from its last event.
 */
export const MAX_QUEUED_BYTES = 16 * 1024 * 1024;
/** Pages wait this long before reconnecting after a dropped connection. */
const RETRY_MS = 2_000;

const encoder = new TextEncoder();

function frame(fields: { event?: string; id?: number; data?: string }): string {
  let text = "";
  if (fields.event !== undefined) text += `event: ${fields.event}\n`;
  if (fields.id !== undefined) text += `id: ${fields.id}\n`;
  // Feed data is single-line JSON; split defensively so a newline can never
  // end the frame early.
  for (const line of (fields.data ?? "").split("\n")) text += `data: ${line}\n`;
  return `${text}\n`;
}

export function eventFrame(event: FeedEvent): string {
  if ("skipped" in event) {
    return frame({ event: "skipped", id: event.id, data: JSON.stringify({ reason: event.skipped }) });
  }
  return frame({ event: event.done ? "done" : "message", id: event.id, data: event.data });
}

export const controlFrame = (event: "caught-up" | "reset" | "revoked" | "truncated", data: unknown = {}) =>
  frame({ event, data: JSON.stringify(data) });

export interface SseStream {
  readonly response: Response;
  send(text: string): void;
  close(): void;
  readonly closed: boolean;
}

/**
 * One server-sent-events response. `onClose` runs exactly once, whether the
 * page disconnects, the stream idles out, or the server closes it.
 */
export function openSseStream(options: {
  headers: Record<string, string>;
  onClose: () => void;
  now?: () => number;
  heartbeatMs?: number;
  idleTimeoutMs?: number;
  maxQueuedBytes?: number;
}): SseStream {
  const now = options.now ?? (() => Date.now());
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const maxQueuedBytes = options.maxQueuedBytes ?? MAX_QUEUED_BYTES;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  let lastEventAt = now();
  let timer: ReturnType<typeof setInterval> | undefined;

  const finish = () => {
    if (closed) return;
    closed = true;
    if (timer !== undefined) clearInterval(timer);
    options.onClose();
  };

  const body = new ReadableStream<Uint8Array>(
    {
    start(streamController) {
      controller = streamController;
      streamController.enqueue(encoder.encode(`retry: ${RETRY_MS}\n\n`));
      timer = setInterval(() => {
        if (now() - lastEventAt >= idleTimeoutMs) {
          stream.close();
          return;
        }
        stream.send(": heartbeat\n\n", { heartbeat: true });
      }, heartbeatMs);
      timer.unref?.();
    },
    cancel() {
      finish();
    },
    },
    { highWaterMark: maxQueuedBytes, size: (chunk) => chunk.byteLength },
  );

  const stream = {
    response: new Response(body, { status: 200, headers: options.headers }),
    get closed() {
      return closed;
    },
    send(text: string, meta?: { heartbeat: boolean }) {
      if (closed || controller === null) return;
      if (meta?.heartbeat !== true) lastEventAt = now();
      const bytes = encoder.encode(text);
      // desiredSize is the room left under highWaterMark; below zero means
      // the page is not reading fast enough.
      if ((controller.desiredSize ?? 0) - bytes.byteLength < 0) {
        // Error the body rather than closing it: a graceful close would keep
        // the queued bytes and the connection until the page read them all,
        // after onClose has already given the stream's slot back.
        controller.error(new Error("slow client"));
        finish();
        return;
      }
      try {
        controller.enqueue(bytes);
      } catch {
        finish();
      }
    },
    close() {
      if (closed) return;
      try {
        controller?.close();
      } catch {
        // already closed by the reader
      }
      finish();
    },
  };
  return stream;
}
