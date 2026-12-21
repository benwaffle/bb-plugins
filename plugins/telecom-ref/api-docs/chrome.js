// Shared chrome for the spec viewer, exposed as window.G5:
//  - G5.mountNav(page, specs): sticky nav bar above the reference (list,
//    jump-to-spec, YAML/spec links)
//  - G5.routesPlugin(page): a Scalar plugin that renders a dense, filterable
//    table of every route in Scalar's "content.start" view, with its own
//    sidebar entry
//  - G5.post(message): sends a message to the host page
//  - G5.followAnchor(): reports the page's anchor to the host as it changes
//  - G5.pageUrl(fragment): this page's URL with that fragment
// `page` is { name, branch, title, version, ts, routes: [[METHOD, path, operationId, summary, tag]] };
// `specs` is the manifest's spec list.
//
// The viewer runs in a sandboxed iframe with no network access and never
// navigates itself. Every link that would leave the page becomes a message to
// the host: { source: "telecom-ref-api-docs", type: "spec", name } opens a
// spec, type "index" the list, type "url" an http(s) URL in the browser, and
// type "anchor" reports the current #anchor.
(() => {
  const SOURCE = "telecom-ref-api-docs";
  const el = (tag, attrs = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) k === "class" ? (e.className = v) : e.setAttribute(k, v);
    e.append(...kids);
    return e;
  };
  const post = (message) => window.parent.postMessage({ source: SOURCE, ...message }, "*");
  const specLink = (name, text) => el("a", { href: "#", "data-g5-spec": name }, text);

  const linkOf = (event) => (event.target instanceof Element ? event.target.closest("a[href]") : null);

  // Spec, list, and external links go to the host before anything else sees them.
  const onLink = (event) => {
    const a = linkOf(event);
    if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (a.hasAttribute("data-g5-spec")) {
      event.preventDefault();
      post({ type: "spec", name: a.getAttribute("data-g5-spec") });
    } else if (a.hasAttribute("data-g5-index")) {
      event.preventDefault();
      post({ type: "index" });
    } else if (!href.startsWith("#")) {
      event.preventDefault();
      if (event.type === "click" && /^https?:\/\//i.test(href)) post({ type: "url", url: href });
    }
  };
  document.addEventListener("click", onLink, true);
  document.addEventListener("auxclick", onLink, true);

  // An about:srcdoc page resolves "#x" against the host page's URL, so following
  // one would load the host page in the frame. A fragment link Scalar has not
  // handled itself moves this page's own fragment instead.
  const pageUrl = (fragment) => `${location.href.split("#")[0]}#${fragment}`;
  window.addEventListener("click", (event) => {
    const a = linkOf(event);
    const href = a?.getAttribute("href") ?? "";
    if (event.defaultPrevented || !href.startsWith("#")) return;
    event.preventDefault();
    if (href.length > 1) location.replace(pageUrl(href.slice(1)));
  });

  const followAnchor = () => {
    let last = location.hash;
    const report = () => {
      if (location.hash === last) return;
      last = location.hash;
      post({ type: "anchor", anchor: decodeURIComponent(last.replace(/^#/, "")) });
    };
    window.addEventListener("hashchange", report);
    setInterval(report, 500);
  };

  // Scalar's anchor for an operation: #tag/<tag slug>/<METHOD><path>.
  const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
  const anchorFor = ([method, path, , , tag]) => `#tag/${slug(tag || "default")}/${method}${path}`;

  const METHODS = ["get", "put", "post", "patch", "delete", "options", "head"];
  const routesOf = (doc) => {
    const routes = [];
    for (const [p, item] of Object.entries(doc.paths ?? {})) {
      for (const m of METHODS) {
        const op = item?.[m];
        if (op) routes.push([m.toUpperCase(), p, op.operationId ?? "", op.summary ?? "", op.tags?.[0] ?? ""]);
      }
    }
    return routes;
  };

  const mountNav = (page, specs) => {
    if (document.querySelector(".g5-nav")) return;
    const forge = `https://forge.3gpp.org/rep/all/5G_APIs/-/blob/${page.branch}/${page.name}.yaml`;
    const archive = page.ts ? `https://www.3gpp.org/ftp/Specs/archive/${page.ts.slice(0, 2)}_series/${page.ts}/` : null;
    const list = el("datalist", { id: "g5-specs" });
    for (const s of specs) list.append(el("option", { value: s.name }, `${s.group} · ${s.label}`));
    const jump = el("input", { class: "g5-jump", list: "g5-specs", placeholder: "Jump to spec…", spellcheck: "false" });
    jump.addEventListener("change", () => {
      const v = jump.value.trim().toLowerCase();
      const hit = specs.find((s) => s.name.toLowerCase() === v) || specs.find((s) => `${s.name} ${s.label}`.toLowerCase().includes(v));
      if (hit) post({ type: "spec", name: hit.name });
    });
    document.documentElement.classList.add("g5-scalar");
    document.body.prepend(el(
      "nav",
      { class: "g5-nav" },
      el("a", { class: "g5-home", href: "#", "data-g5-index": "" }, "5G APIs ", el("span", {}, page.branch)),
      el("div", { class: "g5-title" }, page.ts ? el("span", { class: "g5-ts" }, `TS ${page.ts}`) : "", `${page.title} `, el("span", { class: "g5-ver" }, `v${page.version}`)),
      jump,
      list,
      el("a", { class: "g5-btn", href: forge }, "YAML ↗"),
      archive ? el("a", { class: "g5-btn", href: archive }, "Spec ↗") : "",
    ));
  };

  const buildRoutes = (page) => {
    const filter = el("input", { class: "g5-filter", placeholder: "Filter routes…", spellcheck: "false" });
    const tbody = el("tbody");
    for (const r of page.routes) {
      const [method, path, opId, summary] = r;
      const link = el("a", { href: anchorFor(r) }, path);
      const tr = el("tr", { "data-s": `${method} ${path} ${opId} ${summary} ${r[4]}`.toLowerCase() },
        el("td", {}, el("span", { class: `g5-m g5-${method.toLowerCase()}` }, method)),
        el("td", { class: "g5-path" }, link),
        el("td", { class: "g5-op" }, opId),
        el("td", { class: "g5-sum" }, summary));
      tr.addEventListener("click", (e) => { if (e.target !== link) link.click(); });
      tbody.append(tr);
    }
    filter.addEventListener("input", () => {
      const v = filter.value.toLowerCase().trim();
      for (const tr of tbody.children) tr.hidden = v && !tr.dataset.s.includes(v);
    });
    return el("section", { class: "g5-routes" },
      el("div", { class: "g5-routes-head" },
        el("h2", {}, "Routes ", el("span", {}, String(page.routes.length))), filter),
      el("table", {},
        el("thead", {}, el("tr", {}, ...["Method", "Path", "operationId", "Summary"].map((h) => el("th", {}, h)))),
        tbody));
  };

  // A Vue component that renders nothing itself: Scalar wraps every plugin view
  // in its own <div>, and the table is mounted into that wrapper. This avoids
  // needing Vue's h(), which the standalone bundle does not expose.
  const routesPlugin = (page) => () => ({
    name: "g5-routes",
    extensions: [],
    views: page.routes.length
      ? {
          "content.start": [{
            component: {
              name: "G5Routes",
              mounted() {
                const host = this.$el?.parentNode;
                if (host && !host.querySelector(".g5-routes")) host.append(buildRoutes(page));
              },
              render: () => null,
            },
            sidebar: { show: true, label: `Routes (${page.routes.length})` },
          }],
        }
      : {},
  });

  window.G5 = { el, specLink, routesOf, mountNav, routesPlugin, post, followAnchor, pageUrl };
})();
