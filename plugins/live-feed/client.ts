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

export function frozenClientSource(run: string, events: readonly FrozenEvent[], truncatedBefore: number): string {
  return `// Written by the bb live-feed plugin when run "${run}" ended. The run's
// events are inline; this page no longer connects anywhere.
(function () {
  "use strict";
  var events = ${JSON.stringify(events).replace(/</g, "\\u003c")};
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
