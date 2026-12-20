/**
 * Source of `<run>.live.js`, the script a page includes to receive a run's
 * events. Both forms define the same `window.bbLive.subscribe(handlers)`:
 *
 * - live: opens an EventSource to the plugin's stream route. The URL is
 *   resolved against the script's own `src`, so it points at whichever bb
 *   origin served the page, local or remote. When inline-vis embeds the
 *   script as a `data:` URL, it resolves against the page's base URL
 *   instead, which inline-vis sets to the served page's address.
 * - frozen: written once a run's key is revoked. It carries the run's events
 *   inline and replays them, with no network access.
 *
 * Handlers: onEvent(data, { id, replay }), onSkipped({ id, reason }),
 * onReset(), onDone(data, { id }), onStatus(status). `replay` is true for
 * events recorded before the page connected, so a page can skip animations.
 * Status is "connecting", "live", "reconnecting", "done", "frozen" or
 * "unavailable".
 */

export interface LiveClientConfig {
  streamPath: string;
  thread: string;
  run: string;
  key: string;
}

export interface FrozenEvent {
  id: number;
  data?: unknown;
  skipped?: string;
  done?: boolean;
}

const SHARED = String.raw`
  function call(handler, args) {
    if (typeof handler !== "function") return;
    try { handler.apply(null, args); } catch (error) { setTimeout(function () { throw error; }); }
  }`;

export function liveClientSource(config: LiveClientConfig): string {
  return `// Written by the bb live-feed plugin for run "${config.run}". The key below
// is a read-only bearer capability for this run's events.
(function () {
  "use strict";
  var config = ${JSON.stringify(config)};
  var script = document.currentScript;
  ${SHARED}
  function isHttp(href) { return /^https?:/i.test(href || ""); }
  function streamUrl() {
    var base = script && isHttp(script.src) ? script.src : document.baseURI;
    if (!isHttp(base)) return null;
    var url = new URL(config.streamPath, base);
    url.searchParams.set("thread", config.thread);
    url.searchParams.set("run", config.run);
    url.searchParams.set("key", config.key);
    return url.href;
  }
  window.bbLive = {
    run: config.run,
    subscribe: function (handlers) {
      handlers = handlers || {};
      var replay = true;
      var finished = false;
      var status = function (value) { call(handlers.onStatus, [value]); };
      status("connecting");
      var url = streamUrl();
      if (url === null) {
        status("unavailable");
        return function unsubscribe() {};
      }
      var source = new EventSource(url);
      var finish = function (value) {
        finished = true;
        source.close();
        status(value);
      };
      source.onopen = function () { if (!finished) status(replay ? "connecting" : "live"); };
      source.onerror = function () {
        if (finished) return;
        status(source.readyState === EventSource.CLOSED ? "unavailable" : "reconnecting");
      };
      source.addEventListener("caught-up", function () { replay = false; status("live"); });
      source.addEventListener("message", function (message) {
        call(handlers.onEvent, [JSON.parse(message.data), { id: Number(message.lastEventId), replay: replay }]);
      });
      source.addEventListener("skipped", function (message) {
        call(handlers.onSkipped, [{ id: Number(message.lastEventId), reason: JSON.parse(message.data).reason }]);
      });
      source.addEventListener("reset", function () { call(handlers.onReset, []); });
      source.addEventListener("done", function (message) {
        call(handlers.onDone, [JSON.parse(message.data), { id: Number(message.lastEventId) }]);
        finish("done");
      });
      source.addEventListener("revoked", function () { finish("frozen"); });
      return function unsubscribe() { finish("done"); };
    },
  };
})();
`;
}

/**
 * `value` as JSON in which every string character other than ASCII letters,
 * digits, space and `_.,:-` is written as a `\u` escape. Event data then
 * holds nothing that can end a script, open a tag, close an HTML attribute,
 * or end or interpolate into a JS comment, string or template literal,
 * wherever the client ends up in a page.
 *
 * One pass over the `JSON.stringify` output, where a `"` outside a string
 * always opens one, and a string runs to the next `"` that its own backslash
 * escapes do not consume.
 */
export function frozenJson(value: unknown): string {
  const json = JSON.stringify(value);
  const parts: string[] = [];
  let at = 0;
  for (let open = json.indexOf('"'); open !== -1; open = json.indexOf('"', at)) {
    let close = open + 1;
    while (json[close] !== '"') close += json[close] === "\\" ? 2 : 1;
    parts.push(json.slice(at, open), '"', escapeText(JSON.parse(json.slice(open, close + 1)) as string), '"');
    at = close + 1;
  }
  parts.push(json.slice(at));
  return parts.join("");
}

function isPlain(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) || // a-z
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x30 && code <= 0x3a) || // 0-9 and :
    code === 0x20 ||
    code === 0x5f || // _
    code === 0x2e || // .
    code === 0x2c || // ,
    code === 0x2d // -
  );
}

function escapeText(text: string): string {
  const parts: string[] = [];
  let plain = 0;
  for (let at = 0; at < text.length; at += 1) {
    const code = text.charCodeAt(at);
    if (isPlain(code)) continue;
    parts.push(text.slice(plain, at), `\\u${code.toString(16).padStart(4, "0")}`);
    plain = at + 1;
  }
  parts.push(text.slice(plain));
  return parts.join("");
}

/**
 * `json` (frozenJson output) as the source of a JS expression that evaluates
 * to the same value: `JSON.parse` of a string literal, with the only two
 * characters a JS string treats specially, `\` and `"`, written as `\u`
 * escapes. Evaluating the JSON as a JS literal instead would turn a
 * `__proto__` key into the object's prototype.
 */
export function frozenValueSource(json: string): string {
  return `JSON.parse("${json.replace(/[\\"]/g, (char) => (char === "\\" ? "\\u005c" : "\\u0022"))}")`;
}

export function frozenClientSource(run: string, events: readonly FrozenEvent[], truncatedBefore: number): string {
  return `// Written by the bb live-feed plugin when run "${run}" ended. The events
// of the run are inline; this page no longer connects anywhere.
(function () {
  "use strict";
  var events = ${frozenValueSource(frozenJson(events))};
  var truncatedBefore = ${truncatedBefore};
  ${SHARED}
  window.bbLive = {
    run: ${JSON.stringify(run)},
    truncatedBefore: truncatedBefore,
    subscribe: function (handlers) {
      handlers = handlers || {};
      var stopped = false;
      call(handlers.onStatus, ["connecting"]);
      Promise.resolve().then(function () {
        for (var i = 0; i < events.length && !stopped; i++) {
          var event = events[i];
          if (event.skipped) call(handlers.onSkipped, [{ id: event.id, reason: event.skipped }]);
          else if (event.done) call(handlers.onDone, [event.data, { id: event.id }]);
          else call(handlers.onEvent, [event.data, { id: event.id, replay: true }]);
        }
        if (!stopped) call(handlers.onStatus, ["frozen"]);
      });
      return function unsubscribe() { stopped = true; };
    },
  };
})();
`;
}
