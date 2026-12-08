(() => {
  "use strict";
  const pristineExportRoot = window.__CODEVIZ_STATIC_PAYLOAD__ ? document.documentElement.cloneNode(true) : null;
  pristineExportRoot?.querySelectorAll("#codeviz-payload, #review-dialog").forEach((node) => node.remove());

  const SVG_NS = "http://www.w3.org/2000/svg";
  const REFRESH_MS = 2000;
  const MODES = ["changes", "graph", "treemap", "sequence", "context", "dataflow", "domain", "state"];
  const INTERPRETED_MODES = ["context", "dataflow", "domain", "state"];
  const DIAGRAM_MODES = ["changes", "sequence", ...INTERPRETED_MODES];
  const VIEW_MODE_LABELS = {
    sequence: "Execution sequence",
    context: "System context",
    dataflow: "Data flow",
    domain: "Domain model",
    state: "State machine",
  };
  const EMBED =
    new URLSearchParams(window.location.search).get("embed") === "1" || window.location.href === "about:srcdoc";
  const ELK_CACHE_MAX = 24;
  const elkLayoutCache = new Map();
  let elkWorkerFailed = false;
  let elkMainThread = null;
  let elkWorkerUrl = null;
  function createElkInstance() {
    if (typeof ELK !== "function") return null;
    if (
      !window.__CODEVIZ_STATIC_PAYLOAD__ &&
      !elkWorkerFailed &&
      typeof Worker === "function" &&
      typeof Blob === "function" &&
      window.location.protocol !== "file:" &&
      window.location.protocol !== "about:"
    ) {
      try {
        const elkScriptUrl = new URL("./vendor/elk.bundled.js", window.location.href).href;
        // elk.bundled.js lazily requires elk-worker.min.js inside new ELK() to register self.onmessage.
        const blob = new Blob(
          [`importScripts(${JSON.stringify(elkScriptUrl)}); new ELK();`],
          { type: "application/javascript" }
        );
        elkWorkerUrl = URL.createObjectURL(blob);
        return new ELK({
          workerFactory: () => new Worker(elkWorkerUrl),
          algorithms: ["layered"],
        });
      } catch (_err) {
        elkWorkerFailed = true;
      }
    }
    if (!elkMainThread) elkMainThread = new ELK({ algorithms: ["layered"] });
    return elkMainThread;
  }
  let elk = createElkInstance();
  async function runElkLayout(input) {
    if (!elk) return null;
    try {
      const result = await elk.layout(input);
      if (elkWorkerUrl) {
        URL.revokeObjectURL(elkWorkerUrl);
        elkWorkerUrl = null;
      }
      return result;
    } catch (err) {
      const msg = String(err?.message || err || "");
      const isDomainError = /java\.|org\.eclipse\.elk|Unsupported/i.test(msg);
      if (!isDomainError && !elkWorkerFailed && elk !== elkMainThread) {
        elkWorkerFailed = true;
        if (elkWorkerUrl) {
          URL.revokeObjectURL(elkWorkerUrl);
          elkWorkerUrl = null;
        }
        elkMainThread = new ELK({ algorithms: ["layered"] });
        elk = elkMainThread;
        return await elk.layout(input);
      }
      throw err;
    }
  }
  function elkCacheGet(key) {
    if (!elkLayoutCache.has(key)) return null;
    const val = elkLayoutCache.get(key);
    elkLayoutCache.delete(key);
    elkLayoutCache.set(key, val);
    return val;
  }
  function elkCacheSet(key, val) {
    if (!val) return;
    if (elkLayoutCache.has(key)) elkLayoutCache.delete(key);
    elkLayoutCache.set(key, val);
    if (elkLayoutCache.size > ELK_CACHE_MAX) {
      const oldestKey = elkLayoutCache.keys().next().value;
      elkLayoutCache.delete(oldestKey);
    }
  }

  const state = {
    payload: null,
    rawPayload: null,
    model: null,
    modelVersion: 0,
    etag: "",
    signature: "",
    lastUpdatedLabel: "",
    loading: false,
    booted: false,
    legendOpen: false,
    restoringHistory: false,
    restoreGen: 0,
    lastSyncedHash: "",
    isStatic: Boolean(window.__CODEVIZ_STATIC_PAYLOAD__),
    noticeCollapsed: false,
    diagramVersion: "current",
    versionPicks: new Map(),
    pickGen: 0,
    mode: "graph",
    graph: {
      query: "",
      status: "all",
      depth: "auto",
      resolvedDepth: "1",
      drillPath: "",
      hideTests: null,
      hideTypeOnly: false,
      cyclesOnly: false,
      focusOnly: false,
      focusDirection: "both",
      focusHops: "1",
      focusAnchor: null,
      expanded: new Set(),
      collapsed: new Set(),
      selected: null,
      hover: null,
      suppressHoverUntilMove: false,
      highlightQuery: "",
      scaleHintDismissed: false,
      minimapBounds: null,
      searchIndex: -1,
      searchMatches: [],
      layout: null,
      renderGen: 0,
    },
    sequence: { name: "", step: null },
    interpreted: {
      context: { name: "", selected: null, hover: null, layout: null, renderGen: 0 },
      dataflow: { name: "", selected: null, hover: null, layout: null, renderGen: 0 },
      domain: { name: "", selected: null, hover: null, layout: null, renderGen: 0 },
      state: { name: "", selected: null, hover: null, layout: null, renderGen: 0 },
    },
    treemap: { path: "", selected: null, hover: null, tree: null },
    changes: { status: "all", nature: "all", mergeTests: false, testsOpen: false, expanded: new Set(), review: null, reviewAt: null },
  };

  const $ = (id) => document.getElementById(id);

  const INTERPRETED_CONFIG = {
    context: {
      payloadKey: "contexts",
      direction: "RIGHT",
      emptyText: "No system context",
      kinds: { person: "PERSON", system: "EXTERNAL SYSTEM", focal: "FOCAL SYSTEM" },
    },
    dataflow: {
      payloadKey: "dataflows",
      direction: "RIGHT",
      emptyText: "No data flow",
      kinds: { external: "EXTERNAL", process: "PROCESS", store: "DATA STORE" },
    },
    domain: {
      payloadKey: "domains",
      direction: "RIGHT",
      emptyText: "No domain model",
      kinds: { entity: "ENTITY", value: "VALUE" },
    },
    state: {
      payloadKey: "states",
      direction: "DOWN",
      emptyText: "No state machine",
      kinds: { initial: "INITIAL", state: "STATE", final: "FINAL" },
    },
  };

  function parseHashRef(raw) {
    if (!raw) return null;
    const idx = raw.indexOf(":");
    if (idx <= 0) return null;
    const type = raw.slice(0, idx);
    const key = raw.slice(idx + 1);
    return (type === "node" || type === "edge") && key ? { type, key } : null;
  }

  function defaultHideTests() {
    if (!state.model) return null;
    const totalNonTest = state.model.nodes.filter((n) => !n.isTest).length;
    const totalTests = state.model.nodes.filter((n) => n.isTest).length;
    return state.model.nodes.length > 25 && totalTests > 0 && totalNonTest > 0;
  }

  function graphLayoutSignature() {
    const gs = state.graph;
    return JSON.stringify({
      d: gs.depth,
      drill: gs.drillPath,
      exp: [...gs.expanded].sort(),
      col: [...gs.collapsed].sort(),
      tests: gs.hideTests === null ? defaultHideTests() : gs.hideTests,
      tc: gs.hideTypeOnly,
      cyc: gs.cyclesOnly,
      f: gs.focusOnly,
      fa: gs.focusOnly ? gs.focusAnchor : null,
      fd: gs.focusOnly ? gs.focusDirection : "both",
      fh: gs.focusOnly ? gs.focusHops : "1",
    });
  }

  function splitUrlHash() {
    const raw = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : window.location.hash;
    const qIdx = raw.indexOf("?");
    return qIdx >= 0 ? { mode: raw.slice(0, qIdx), query: raw.slice(qIdx + 1) } : { mode: raw, query: "" };
  }

  function applyStateFromHash() {
    const { mode: rawMode, query: rawQuery } = splitUrlHash();
    state.mode = MODES.includes(rawMode) ? availableMode(rawMode) : "graph";

    const gs = state.graph;
    gs.depth = "auto";
    gs.drillPath = "";
    gs.expanded = new Set();
    gs.collapsed = new Set();
    gs.hideTests = state.model ? defaultHideTests() : null;
    gs.hideTypeOnly = false;
    gs.cyclesOnly = false;
    gs.selected = null;
    gs.hover = null;
    gs.focusOnly = false;
    gs.focusAnchor = null;
    gs.focusDirection = "both";
    gs.focusHops = "1";
    state.treemap.path = "";
    state.treemap.selected = null;
    state.treemap.hover = null;
    state.sequence.step = null;
    for (const mode of INTERPRETED_MODES) {
      state.interpreted[mode].selected = null;
      state.interpreted[mode].hover = null;
    }
    applyReviewQuery(state.mode === "changes" ? rawQuery : "");
    const params = new URLSearchParams(rawQuery);
    if (DIAGRAM_MODES.includes(state.mode)) state.diagramVersion = diagramVersionOf(rawQuery);
    readVersionParams(params);
    if (!rawQuery) return;

    const d = params.get("d");
    if (d && ["1", "2", "all", "auto"].includes(d)) gs.depth = d;
    if (params.has("drill")) gs.drillPath = params.get("drill") || "";
    if (params.has("exp")) gs.expanded = new Set((params.get("exp") || "").split(",").filter(Boolean));
    if (params.has("col")) gs.collapsed = new Set((params.get("col") || "").split(",").filter(Boolean));
    if (params.get("tests") === "1") gs.hideTests = true;
    else if (params.get("tests") === "0") gs.hideTests = false;
    gs.hideTypeOnly = params.get("tc") === "1";
    gs.cyclesOnly = params.get("cyc") === "1";
    gs.selected = parseHashRef(params.get("sel"));
    gs.focusOnly = params.get("f") === "1";
    gs.focusAnchor = parseHashRef(params.get("fa"));
    const fd = params.get("fd");
    if (fd && ["both", "upstream", "downstream"].includes(fd)) gs.focusDirection = fd;
    const fh = params.get("fh");
    if (fh && ["1", "2"].includes(fh)) gs.focusHops = fh;

    if (params.has("tp")) state.treemap.path = params.get("tp") || "";
    const ts = params.get("ts");
    state.treemap.selected = ts ? { type: "file", key: ts } : null;

    const viewName = params.get("v");
    if (viewName) {
      if (state.mode === "sequence") state.sequence.name = viewName;
      else if (INTERPRETED_MODES.includes(state.mode)) state.interpreted[state.mode].name = viewName;
    }
    if (state.mode === "sequence" && params.has("step")) {
      const idx = Number(params.get("step"));
      state.sequence.step = Number.isInteger(idx) && idx >= 0 ? idx : null;
    }
    if (INTERPRETED_MODES.includes(state.mode)) {
      const ref = parseHashRef(params.get("isel"));
      state.interpreted[state.mode].selected = ref?.type === "edge" ? { type: "relationship", key: ref.key } : ref;
    }
  }

  function applyReviewQuery(query) {
    const params = new URLSearchParams(query);
    state.changes.review = params.get("review");
    state.changes.reviewAt = params.get("at");
  }

  function availableMode(mode) {
    return mode === "changes" && state.payload && !state.payload.diff ? "graph" : mode;
  }

  function interpretedHashRef(item) {
    return `${item.type === "relationship" ? "edge" : item.type}:${item.key}`;
  }

  function syncUrlHash(historyMode = "push") {
    if (!state.booted || state.restoringHistory || review.closing) return;
    const params = new URLSearchParams();
    if (state.mode === "graph") {
      const gs = state.graph;
      if (gs.depth !== "auto") params.set("d", gs.depth);
      if (gs.drillPath) params.set("drill", gs.drillPath);
      if (gs.expanded.size) params.set("exp", [...gs.expanded].slice(0, 25).join(","));
      if (gs.collapsed.size) params.set("col", [...gs.collapsed].slice(0, 25).join(","));
      if (state.model && gs.hideTests !== null) {
        const defaultHide = defaultHideTests();
        if (gs.hideTests !== defaultHide) params.set("tests", gs.hideTests ? "1" : "0");
      }
      if (gs.hideTypeOnly) params.set("tc", "1");
      if (gs.cyclesOnly) params.set("cyc", "1");
      if (gs.selected) params.set("sel", `${gs.selected.type}:${gs.selected.key}`);
      if (gs.focusOnly) {
        params.set("f", "1");
        if (gs.focusAnchor) params.set("fa", `${gs.focusAnchor.type}:${gs.focusAnchor.key}`);
        if (gs.focusDirection !== "both") params.set("fd", gs.focusDirection);
        if (gs.focusHops !== "1") params.set("fh", gs.focusHops);
      }
    } else if (state.mode === "treemap") {
      if (state.treemap.path) params.set("tp", state.treemap.path);
      if (state.treemap.selected?.key) params.set("ts", state.treemap.selected.key);
    } else if (state.mode === "sequence") {
      if (state.sequence.name) params.set("v", state.sequence.name);
      if (state.sequence.step !== null) params.set("step", String(state.sequence.step));
    } else if (INTERPRETED_MODES.includes(state.mode)) {
      const st = state.interpreted[state.mode];
      if (st.name) params.set("v", st.name);
      if (st.selected) params.set("isel", interpretedHashRef(st.selected));
    } else if (state.mode === "changes" && state.changes.review) {
      params.set("review", state.changes.review);
      if (state.changes.reviewAt) params.set("at", state.changes.reviewAt);
    }
    if (DIAGRAM_MODES.includes(state.mode) && showDiagramHistory()) {
      params.set("b", DIAGRAM_PARAMS[shownVersion()]);
      if (state.mode !== "changes") setVersionParams(params, state.mode);
    }
    const qs = params.toString();
    const nextHash =
      state.mode === "graph" && !qs && !state.payload.diff ? "" : `#${state.mode}${qs ? `?${qs}` : ""}`;
    if (window.location.hash === nextHash) {
      state.lastSyncedHash = nextHash;
      return;
    }
    state.lastSyncedHash = nextHash;
    if (EMBED) {
      replaceEmbedHash(nextHash);
      postToParent("hash", { hash: nextHash, mode: historyMode });
      return;
    }
    const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
    if (historyMode === "replace") history.replaceState(history.state, "", nextUrl);
    else history.pushState(params.has("review") ? { reviewDepth: (history.state?.reviewDepth || 0) + 1 } : null, "", nextUrl);
  }

  function setVersionParams(params, mode) {
    const view = rawShownView(mode);
    if (!view) return;
    const pair = versionPair(mode, view);
    const fallback = defaultVersions(view);
    for (const side of ["a", "b"]) {
      if (pair[side] !== fallback[side]) params.set(VERSION_PARAMS[side], pair[side].slice(0, 12));
    }
  }

  function readVersionParams(params) {
    if (state.mode !== "sequence" && !INTERPRETED_MODES.includes(state.mode)) return;
    const key = `${state.mode}/${params.get("v") || shownViewName(state.mode)}`;
    const raw = { a: params.get(VERSION_PARAMS.a), b: params.get(VERSION_PARAMS.b) };
    if (raw.a || raw.b) state.versionPicks.set(key, raw);
    else state.versionPicks.delete(key);
  }

  function handleHistoryNavigation() {
    if (review.closing) {
      review.closing = false;
      if (window.location.hash !== changesHash()) replaceUrlHash(changesHash());
      state.lastSyncedHash = window.location.hash;
      return;
    }
    if (window.location.hash === state.lastSyncedHash) return;
    const prevMode = state.mode;
    const prevGraphSig = graphLayoutSignature();
    const prevDiagram = state.diagramVersion;
    state.lastSyncedHash = window.location.hash;
    const next = splitUrlHash();
    if (prevMode === "changes" && next.mode === "changes") {
      applyReviewQuery(next.query);
      state.diagramVersion = diagramVersionOf(next.query);
      if (state.diagramVersion !== prevDiagram) renderDiagramDiffState();
      renderReviewPopup();
      return;
    }
    state.restoringHistory = true;
    const gen = ++state.restoreGen;
    applyStateFromHash();
    if (state.diagramVersion !== prevDiagram) renderDiagramDiffState();
    if (prevMode === "changes") renderReviewPopup();

    if (
      prevMode === "graph" &&
      state.mode === "graph" &&
      graphLayoutSignature() === prevGraphSig &&
      state.graph.layout
    ) {
      updateGraphSelectionClasses();
      renderGraphInspector();
      updateGraphMinimapSelection();
      state.restoringHistory = false;
      return;
    }

    if (state.mode === "graph") viewports.graph.fitted = false;
    renderTabCounts();
    Promise.resolve(renderActiveMode(true)).finally(() => {
      if (gen === state.restoreGen) {
        state.restoringHistory = false;
        state.lastSyncedHash = window.location.hash;
      }
    });
  }

  let toastTimer = null;
  function showToast(message, actionLabel = "", onAction = null, durationMs = 5500) {
    const toast = $("toast");
    if (!toast) return;
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    toast.replaceChildren(element("span", "", message));
    if (actionLabel && typeof onAction === "function") {
      const btn = element("button", "toast-action", actionLabel);
      btn.type = "button";
      btn.addEventListener("click", () => {
        toast.hidden = true;
        toast.replaceChildren();
        if (toastTimer) {
          window.clearTimeout(toastTimer);
          toastTimer = null;
        }
        onAction();
      });
      toast.appendChild(btn);
    }
    toast.hidden = false;
    toastTimer = window.setTimeout(() => {
      toast.hidden = true;
      toast.replaceChildren();
      toastTimer = null;
    }, durationMs);
  }

  function asRecord(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  }

  function asText(value, fallback = "") {
    return value === null || value === undefined ? fallback : String(value);
  }

  function plural(count, noun) {
    return `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function truncate(value, length) {
    const text = asText(value);
    return text.length > length ? text.slice(0, Math.max(0, length - 1)) + "…" : text;
  }

  function formatDocText(value) {
    const raw = asText(value).replace(/\r\n?/g, "\n").trim();
    if (!raw) return "";
    return raw
      .split(/\n\s*\n/)
      .map((para) => {
        const lines = para.split("\n").map((line) => line.replace(/\s+$/, ""));
        const preserveLines = lines.some((line) => /^(\s{2,}|[-*•]\s|\d+\.\s|>>>|#)/.test(line));
        return preserveLines
          ? lines.join("\n")
          : lines.map((line) => line.trim()).filter(Boolean).join(" ");
      })
      .filter(Boolean)
      .join("\n\n");
  }

  function firstDocSummary(value, maxLen = 100) {
    const cleaned = formatDocText(value);
    if (!cleaned) return "";
    const firstLine = cleaned.split("\n")[0] || "";
    return truncate(firstLine, maxLen);
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgElement(tag, attrs = {}) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [key, value] of Object.entries(attrs)) {
      node.setAttribute(key, String(value));
    }
    return node;
  }

  function svgText(parent, x, y, text, className, attrs = {}) {
    const node = svgElement("text", { x, y, class: className, ...attrs });
    node.textContent = asText(text);
    parent.appendChild(node);
    return node;
  }

  function wrapLines(value, limit, maxLines = 2) {
    let remainder = asText(value).trim().replace(/\s+/g, " ");
    if (!remainder) return [];
    const lines = [];
    while (remainder && lines.length < maxLines) {
      if (remainder.length <= limit) {
        lines.push(remainder);
        remainder = "";
        break;
      }
      const slice = remainder.slice(0, limit + 1);
      const space = slice.lastIndexOf(" ");
      const take = space > Math.floor(limit * 0.4) ? space : limit;
      lines.push(remainder.slice(0, take));
      remainder = remainder.slice(take).trimStart();
    }
    if (remainder && lines.length) {
      lines[lines.length - 1] = lines[lines.length - 1].slice(0, Math.max(0, limit - 1)) + "…";
    }
    return lines;
  }

  function estimateTextWidth(text, charPx = 6.5) {
    return [...asText(text)].reduce(
      (sum, ch) => sum + (ch.charCodeAt(0) > 0xff ? charPx * 1.55 : charPx),
      0
    );
  }

  function stableStringify(value) {
    if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
    if (value && typeof value === "object") {
      return (
        "{" +
        Object.keys(value)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + stableStringify(value[k]))
          .join(",") +
        "}"
      );
    }
    return JSON.stringify(value);
  }

  class CanvasViewport {
    constructor(mode) {
      this.mode = mode;
      this.stage = $(`${mode}-stage`);
      this.svg = $(`${mode}-svg`);
      this.scene = null;
      this.scale = 1;
      this.x = 0;
      this.y = 0;
      this.contentWidth = 800;
      this.contentHeight = 500;
      this.contentBounds = null;
      this.stageW = 0;
      this.stageH = 0;
      this.svgRect = null;
      this.fitted = false;
      this.pointer = null;
      this.dragged = false;
      this.onTransform = null;
      this._rafId = 0;
      this._stopPanTimer = 0;
      this.bind();
    }

    refreshSize() {
      if (!this.stage || !this.svg) return false;
      const w = this.stage.clientWidth;
      const h = this.stage.clientHeight;
      if (!w || !h) {
        this.stageW = 0;
        this.stageH = 0;
        this.svgRect = null;
        return false;
      }
      this.stageW = w;
      this.stageH = h;
      this.svgRect = this.svg.getBoundingClientRect();
      return true;
    }

    setScene(sceneGroup, contentWidth, contentHeight, autoFit = false, contentBounds = null) {
      this.scene = sceneGroup;
      this.contentWidth = Math.max(100, contentWidth);
      this.contentHeight = Math.max(100, contentHeight);
      this.contentBounds = contentBounds;
      this.refreshSize();
      if (autoFit || !this.fitted) {
        this.fit();
      } else {
        this.apply();
      }
    }

    apply() {
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = 0;
      }
      if (this.scene) {
        this.scene.style.transform = `translate3d(${this.x.toFixed(2)}px, ${this.y.toFixed(2)}px, 0) scale(${this.scale.toFixed(4)})`;
      }
      this.onTransform?.();
    }

    scheduleApply() {
      if (this._rafId) return;
      this._rafId = requestAnimationFrame(() => {
        this._rafId = 0;
        this.apply();
      });
    }

    fit(options = {}) {
      if (!this.stage) return;
      if (!this.stageW || !this.stageH) this.refreshSize();
      const w = this.stageW;
      const h = this.stageH;
      if (!w || !h) {
        this.fitted = false;
        return;
      }
      let box = this.contentBounds || { x: 0, y: 0, width: this.contentWidth, height: this.contentHeight };
      if (!this.contentBounds && this.scene && this.scene.isConnected) {
        try {
          const measured = this.scene.getBBox();
          if (measured.width > 0 && measured.height > 0) box = measured;
        } catch (_err) {
          // Keep fallback content dimensions when SVG is hidden
        }
      }
      const pad = 32;
      const sx = (w - pad * 2) / Math.max(1, box.width);
      const sy = (h - pad * 2) / Math.max(1, box.height);
      const rawScale = clamp(Math.min(sx, sy, 1.15), 0.02, 1.15);
      const minReadable =
        this.mode === "graph" ? 0.35 : this.mode === "state" || this.mode === "sequence" ? 0.68 : 0.02;
      if (!options.allowTiny && rawScale < minReadable) {
        if (options.toggleOverview && Math.abs(this.scale - minReadable) < 0.02) {
          this.scale = rawScale;
          this.x = (w - box.width * this.scale) / 2 - box.x * this.scale;
          this.y = (h - box.height * this.scale) / 2 - box.y * this.scale;
        } else {
          this.scale = minReadable;
          if (this.mode === "graph") {
            const gs = state.graph;
            const focusRef =
              (gs.selected?.type === "node" && gs.selected.key) ||
              (gs.focusOnly && gs.focusAnchor?.type === "node" && gs.focusAnchor.key) ||
              null;
            const focusPos = focusRef ? gs.layout?.nodePositions.get(focusRef) : null;
            const cx = focusPos ? focusPos.x + focusPos.width / 2 : box.x + box.width / 2;
            const cy = focusPos ? focusPos.y + focusPos.height / 2 : box.y + box.height / 2;
            this.x = w / 2 - cx * this.scale;
            this.y = h / 2 - cy * this.scale;
          } else {
            this.x =
              box.width * this.scale > w - pad * 2
                ? pad - box.x * this.scale
                : (w - box.width * this.scale) / 2 - box.x * this.scale;
            this.y =
              box.height * this.scale > h - pad * 2
                ? pad - box.y * this.scale
                : (h - box.height * this.scale) / 2 - box.y * this.scale;
          }
        }
      } else {
        this.scale = rawScale;
        this.x = (w - box.width * this.scale) / 2 - box.x * this.scale;
        this.y = (h - box.height * this.scale) / 2 - box.y * this.scale;
      }
      this.fitted = true;
      this.apply();
    }

    zoomAt(factor, clientX, clientY, deferApply = false) {
      if (!this.svgRect || !this.svgRect.width) this.refreshSize();
      const rect = this.svgRect;
      if (!rect || !rect.width || !rect.height) return;
      const px = clientX === undefined ? rect.width / 2 : clientX - rect.left;
      const py = clientY === undefined ? rect.height / 2 : clientY - rect.top;
      const nextScale = clamp(this.scale * factor, 0.02, 4.0);
      const ratio = nextScale / this.scale;
      this.x = px - (px - this.x) * ratio;
      this.y = py - (py - this.y) * ratio;
      this.scale = nextScale;
      this.fitted = true;
      if (deferApply) this.scheduleApply();
      else this.apply();
    }

    centerOn(boxX, boxY, boxW, boxH) {
      if (!this.stageW || !this.stageH) this.refreshSize();
      const w = this.stageW;
      const h = this.stageH;
      if (!w || !h) return;
      this.scale = clamp(Math.max(this.scale, 0.75), 0.02, 2.0);
      this.x = w / 2 - (boxX + boxW / 2) * this.scale;
      this.y = h / 2 - (boxY + boxH / 2) * this.scale;
      this.fitted = true;
      this.apply();
    }

    bind() {
      if (!this.svg || !this.stage) return;
      this.svg.addEventListener(
        "wheel",
        (event) => {
          event.preventDefault();
          const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
          this.zoomAt(factor, event.clientX, event.clientY, true);
        },
        { passive: false }
      );
      this.svg.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        this.dragged = false;
        if (event.target.closest?.("[data-interactive='true']")) return;
        this.refreshSize();
        this.pointer = {
          id: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          originX: this.x,
          originY: this.y,
        };
        this.svg.classList.add("is-panning");
        this.svg.setPointerCapture(event.pointerId);
      });
      this.svg.addEventListener("pointermove", (event) => {
        if (!this.pointer) return;
        const dx = event.clientX - this.pointer.startX;
        const dy = event.clientY - this.pointer.startY;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) this.dragged = true;
        this.x = this.pointer.originX + dx;
        this.y = this.pointer.originY + dy;
        this.fitted = true;
        this.scheduleApply();
      });
      const stopPan = () => {
        if (this.pointer && this._rafId) this.apply();
        this.pointer = null;
        this.svg.classList.remove("is-panning");
        if (this.dragged) {
          if (this._stopPanTimer) clearTimeout(this._stopPanTimer);
          this._stopPanTimer = window.setTimeout(() => {
            this._stopPanTimer = 0;
            this.dragged = false;
          }, 0);
        }
      };
      this.svg.addEventListener("pointerup", stopPan);
      this.svg.addEventListener("pointercancel", stopPan);
      this.svg.addEventListener("dblclick", (event) => {
        if (!event.target.closest?.("[data-interactive='true']")) this.fit({ toggleOverview: true });
      });

      const controls = document.querySelector(`[data-zoom-for="${this.mode}"]`);
      if (controls) {
        controls.addEventListener("click", (event) => {
          const btn = event.target.closest?.("[data-zoom]");
          if (!btn) return;
          const action = btn.dataset.zoom;
          if (action === "in") this.zoomAt(1.22);
          else if (action === "out") this.zoomAt(1 / 1.22);
          else if (action === "fit") this.fit({ toggleOverview: true });
        });
      }
      if ("ResizeObserver" in window) {
        new ResizeObserver(() => {
          const hadSize = this.stageW > 0;
          this.refreshSize();
          if (!this.fitted && this.stageW > 0 && this.scene) {
            this.fit();
          } else if (hadSize && this.mode === "graph" && state.payload) {
            updateGraphMinimapViewport();
            updateGraphViewportCulling(true);
          }
        }).observe(this.stage);
      }
    }
  }

  const viewports = {
    graph: new CanvasViewport("graph"),
    sequence: new CanvasViewport("sequence"),
    context: new CanvasViewport("context"),
    dataflow: new CanvasViewport("dataflow"),
    domain: new CanvasViewport("domain"),
    state: new CanvasViewport("state"),
  };

  function normalizeEvidence(value) {
    return {
      path: asText(value.path),
      symbol: asText(value.symbol),
      doc: asText(value.doc),
      savedDoc: asText(value.savedDoc),
      stale: Boolean(value.stale),
      staleReason: asText(value.staleReason),
      docRows: Array.isArray(value.docRows) ? value.docRows : null,
      line: Number.isFinite(Number(value.line)) ? Number(value.line) : null,
      change: value.change && typeof value.change === "object" ? value.change : null,
      impacts: Array.isArray(value.impacts) ? value.impacts : [],
    };
  }

  function normalizeNetworkView(rawView, viewIndex, key, allowedKinds, fallbackTitle) {
    const view = asRecord(rawView);
    const ids = new Set();
    const nodes = (Array.isArray(view.nodes) ? view.nodes : []).map((rawNode, idx) => {
      const item = asRecord(rawNode);
      const reqId = asText(item.id, `node-${idx + 1}`);
      const id = ids.has(reqId) ? `${reqId}-${idx + 1}` : reqId;
      ids.add(id);
      const kind = allowedKinds.includes(asText(item.kind)) ? asText(item.kind) : allowedKinds[0];
      const attributes = Array.isArray(item.attributes)
        ? item.attributes.map((a) => asText(a).trim()).filter(Boolean)
        : [];
      return {
        id,
        kind,
        label: asText(item.label, id),
        description: asText(item.description),
        icon: asText(item.icon),
        attributes,
        index: idx,
        ...normalizeEvidence(item),
      };
    });
    const knownIds = new Set(nodes.map((n) => n.id));
    const relationships = (Array.isArray(view.relationships) ? view.relationships : [])
      .map((rawRel, relIndex) => {
        const item = asRecord(rawRel);
        const src = asText(item.source);
        const dst = asText(item.target);
        return {
          id: asText(item.id, `rel-${relIndex + 1}`),
          source: src,
          target: dst,
          label: asText(item.label, "Relationship"),
          sourceCardinality: asText(item.sourceCardinality),
          targetCardinality: asText(item.targetCardinality),
          valid: knownIds.has(src) && knownIds.has(dst),
          index: relIndex,
          ...normalizeEvidence(item),
        };
      })
      .filter((r) => r.valid);
    const name = asText(view.name, `${key}-${viewIndex + 1}`);
    const requestedSystem = asText(view.system);
    const system =
      key === "contexts"
        ? knownIds.has(requestedSystem)
          ? requestedSystem
          : nodes.find((n) => n.kind === "system")?.id || ""
        : "";
    return { name, title: asText(view.title, fallbackTitle), system, nodes, relationships };
  }

  function normalizeSequence(rawSeq, idx) {
    const item = asRecord(rawSeq);
    const steps = Array.isArray(item.steps)
      ? item.steps.map((rawStep, index) => {
          const s = asRecord(rawStep);
          return {
            source: asText(s.source, "?"),
            target: asText(s.target, "?"),
            label: asText(s.label, "Call"),
            index,
            ...normalizeEvidence(s),
          };
        })
      : [];
    return {
      name: asText(item.name, `sequence-${idx + 1}`),
      title: asText(item.title, asText(item.name, "Execution sequence")),
      steps,
    };
  }

  const NETWORK_VIEW_KINDS = {
    contexts: [["person", "system"], "System context"],
    dataflows: [["external", "process", "store"], "Data flow"],
    domains: [["entity", "value"], "Domain model"],
    states: [["initial", "state", "final"], "State machine"],
  };
  const VIEW_KEYS = ["sequences", ...Object.keys(NETWORK_VIEW_KINDS)];
  const HISTORY_STATUSES = ["matched", "new", "removed", "unavailable"];
  const SHA256_RE = /^[0-9a-f]{64}$/;

  function normalizeView(key, rawView, index) {
    return key === "sequences" ? normalizeSequence(rawView, index) : normalizeNetworkView(rawView, index, key, ...NETWORK_VIEW_KINDS[key]);
  }

  function normalizeHistory(rawHistory, key, index) {
    const history = asRecord(rawHistory);
    const status = asText(history.status);
    if (!HISTORY_STATUSES.includes(status)) return null;
    const pairs = asRecord(history.pairs);
    const position = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
    const rows = (kind) =>
      (Array.isArray(pairs[kind]) ? pairs[kind] : []).map((rawPair) => {
        const pair = asRecord(rawPair);
        return {
          before: position(pair.before),
          after: position(pair.after),
          status: asText(pair.status, "same"),
          fields: Array.isArray(pair.fields) ? pair.fields.map((field) => asText(field)) : [],
          moved: Boolean(pair.moved),
        };
      });
    return {
      status,
      reason: asText(history.reason),
      viewFields: Array.isArray(history.viewFields) ? history.viewFields.map((field) => asText(field)) : [],
      before: history.before && typeof history.before === "object" ? normalizeView(key, history.before, index) : null,
      pairs: { nodes: rows("nodes"), relationships: rows("relationships"), steps: rows("steps") },
      versions: (Array.isArray(history.versions) ? history.versions : [])
        .map(asRecord)
        .filter((entry) => SHA256_RE.test(asText(entry.hash)))
        .map((entry) => ({ hash: entry.hash, ts: asText(entry.ts), head: asText(entry.head) || null, clean: Boolean(entry.clean) })),
      selected: asText(history.selected) || null,
      currentHash: asText(history.currentHash) || null,
    };
  }

  function normalizeViewList(source, key) {
    return (Array.isArray(source[key]) ? source[key] : []).map((rawView, index) => ({
      ...normalizeView(key, rawView, index),
      history: normalizeHistory(asRecord(rawView).history, key, index),
    }));
  }

  function normalizeRemovedViews(source, key) {
    const list = asRecord(source.removedViews)[key];
    return (Array.isArray(list) ? list : []).map((rawEntry, index) => {
      const entry = asRecord(rawEntry);
      return {
        ...normalizeView(key, { name: entry.name, title: entry.title }, index),
        history: normalizeHistory(entry.history, key, index),
        removed: true,
      };
    });
  }

  function normalizePayload(raw) {
    const source = asRecord(raw);
    const currentRaw = asRecord(source.current);
    const current = {
      nodes: asRecord(currentRaw.nodes),
      edges: asRecord(currentRaw.edges),
      errors: Array.isArray(currentRaw.errors) ? currentRaw.errors.map((v) => asText(v)) : [],
    };
    const baseRaw = source.base && typeof source.base === "object" ? source.base : null;
    const base = baseRaw ? { nodes: asRecord(baseRaw.nodes), edges: asRecord(baseRaw.edges) } : null;

    return {
      projectName: asText(source.projectName),
      projectWorktree: asText(source.projectWorktree),
      current,
      base,
      diff: Boolean(source.diff),
      rawImpacts: Boolean(source.rawImpacts),
      baseLabel: asText(source.baseLabel, "Baseline snapshot"),
      // Short id of the compared Git commit; empty when the base is not a commit.
      baseCommit: asText(source.baseCommit),
      moduleDiffs: asRecord(source.moduleDiffs),
      moduleViews: asRecord(source.moduleViews),
      viewErrors: Array.isArray(source.viewErrors) ? source.viewErrors.map((v) => asText(v)) : [],
      icons: asRecord(source.icons),
      ...Object.fromEntries(VIEW_KEYS.map((key) => [key, normalizeViewList(source, key)])),
      hasHistory: Boolean(source.removedViews && typeof source.removedViews === "object"),
      removedViews: Object.fromEntries(VIEW_KEYS.map((key) => [key, normalizeRemovedViews(source, key)])),
      historyNote: asText(source.historyNote),
    };
  }

  function nodeStatusFor(current, base, compare) {
    if (!compare) return "same";
    if (!current && base) return "removed";
    if (current && !base) return "added";
    if (
      current.hash !== base.hash ||
      (current.doc || "") !== (base.doc || "") ||
      Boolean(current.isTest) !== Boolean(base.isTest)
    ) {
      return "modified";
    }
    return "same";
  }

  function edgeStatusFor(current, base, compare, sourceUnparsed, rawImpacts = false) {
    if (!compare) return "same";
    if (sourceUnparsed) return "unknown";
    if (!current && base) return "removed";
    if (current && !base) return "added";
    if (
      Boolean(current.typeOnly) !== Boolean(base.typeOnly) ||
      (rawImpacts && (current.line || null) !== (base.line || null))
    ) {
      return "modified";
    }
    const a = Array.isArray(current.imports) ? current.imports : [];
    const b = Array.isArray(base.imports) ? base.imports : [];
    if (a.length !== b.length) return "modified";
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return "modified";
    }
    return "same";
  }

  function statusLabel(status) {
    return { added: "Added", modified: "Modified", removed: "Removed", same: "Unchanged", unknown: "Unknown" }[status] || status;
  }

  function countSymbolChanges(moduleDiff) {
    const counts = { added: 0, modified: 0, removed: 0 };
    for (const symbol of Object.values(asRecord(moduleDiff?.symbols))) {
      const status = asRecord(symbol).status;
      if (status in counts) counts[status] += 1;
    }
    return counts;
  }

  function deriveModel(payload) {
    state.modelVersion += 1;
    elkLayoutCache.clear();
    treemapTreeCache = null;
    symbolSourceCache.clear();
    const cNodes = payload.current.nodes;
    const cEdges = payload.current.edges;
    const bNodes = payload.base ? payload.base.nodes : {};
    const bEdges = payload.base ? payload.base.edges : {};
    const compare = Boolean(payload.base);

    const nodePaths = new Set([...Object.keys(cNodes), ...Object.keys(bNodes)]);
    for (const edge of [...Object.values(cEdges), ...Object.values(bEdges)]) {
      const e = asRecord(edge);
      if (e.source) nodePaths.add(asText(e.source));
      if (e.target) nodePaths.add(asText(e.target));
    }

    const searchIndex = new Map();
    const nodes = [...nodePaths].sort((a, b) => a.localeCompare(b, "en")).map((path) => {
      const current = cNodes[path] || null;
      const base = bNodes[path] || null;
      const moduleDiff = compare ? asRecord(payload.moduleDiffs)[path] : null;
      const diff = moduleDiff && typeof moduleDiff === "object" ? moduleDiff : null;
      const lowerPath = path.toLocaleLowerCase();
      const slash = lowerPath.lastIndexOf("/");
      const fileName = slash >= 0 ? lowerPath.slice(slash + 1) : lowerPath;
      const stem = fileName.endsWith(".py") ? fileName.slice(0, -3) : fileName;
      const active = current || base;
      const rawSyms = Object.keys(asRecord(active?.symbols));
      searchIndex.set(path, {
        lowerPath,
        fileName,
        stem,
        docLower: asText(active?.doc).toLocaleLowerCase(),
        syms: rawSyms.map((name) => ({ name, lower: name.toLocaleLowerCase() })),
      });
      return {
        path,
        current,
        base,
        status: nodeStatusFor(current, base, compare),
        isTest: Boolean(active?.isTest),
        parseError: asText(active?.parseError),
        symbolsUnknown: Boolean(current?.parseError || base?.parseError),
        diff,
        symbolCounts: countSymbolChanges(diff),
      };
    });
    const unparsedPaths = new Set(nodes.filter((n) => n.symbolsUnknown).map((n) => n.path));

    const edgeKeys = new Set([...Object.keys(cEdges), ...Object.keys(bEdges)]);
    const outgoingByPath = new Map();
    const incomingByPath = new Map();
    const edges = [...edgeKeys].sort((a, b) => a.localeCompare(b, "en")).map((key) => {
      const current = cEdges[key] || null;
      const base = bEdges[key] || null;
      const ref = current || base || {};
      const source = asText(ref.source, "?");
      const edge = {
        key,
        current,
        base,
        status: edgeStatusFor(current, base, compare, unparsedPaths.has(source), payload.rawImpacts),
        source,
        target: asText(ref.target, "?"),
        line: ref.line || null,
        typeOnly: Boolean(ref.typeOnly),
        imports: Array.isArray(ref.imports) ? ref.imports.map((v) => asText(v)).filter(Boolean) : [],
        reexports: Object.fromEntries(
          Object.entries(asRecord(ref.reexports)).map(([name, chain]) => [
            name,
            Array.isArray(chain) ? chain.map((v) => asText(v)).filter(Boolean) : [],
          ])
        ),
      };
      let outList = outgoingByPath.get(edge.source);
      if (!outList) {
        outList = [];
        outgoingByPath.set(edge.source, outList);
      }
      outList.push(edge);
      let inList = incomingByPath.get(edge.target);
      if (!inList) {
        inList = [];
        incomingByPath.set(edge.target, inList);
      }
      inList.push(edge);
      return edge;
    });

    return {
      nodes,
      edges,
      nodeByPath: new Map(nodes.map((n) => [n.path, n])),
      edgeByKey: new Map(edges.map((e) => [e.key, e])),
      outgoingByPath,
      incomingByPath,
      searchIndex,
      compare,
      changes: payload.diff ? deriveChanges(payload, nodes) : null,
    };
  }

  function viewKey(mode) {
    return mode === "sequence" ? "sequences" : INTERPRETED_CONFIG[mode].payloadKey;
  }

  function viewsOfMode(payload, mode) {
    return payload[viewKey(mode)];
  }

  function viewItems(mode, view) {
    if (mode === "sequence") return view.steps.map((step, index) => ({ item: step, target: { step: index } }));
    return [
      ...view.nodes.map((node) => ({ item: node, target: { type: "node", key: node.id } })),
      ...view.relationships.map((rel) => ({ item: rel, target: { type: "relationship", key: rel.id } })),
    ];
  }

  function mergeDiagramItems(pairs, afterItems, beforeItems, ghostId = null) {
    const afterAt = new Map(afterItems.map((item) => [item.index, item]));
    const beforeAt = new Map(beforeItems.map((item) => [item.index, item]));
    const merged = [];
    for (const pair of pairs) {
      const after = pair.after === null ? null : afterAt.get(pair.after);
      const before = pair.before === null ? null : beforeAt.get(pair.before) || null;
      if (pair.after !== null && !after) continue;
      if (!after && !before) continue;
      const item = after || (ghostId ? { ...before, id: ghostId(before) } : before);
      merged.push({
        ...item,
        diagram: { status: pair.status, fields: pair.fields, moved: pair.moved, before: after ? before : null, after: pair.after },
      });
    }
    return merged;
  }

  const diagramViewCache = new WeakMap();

  function mergeVersions(mode, shell, before, after, change) {
    const empty = normalizeView(viewKey(mode), {}, 0);
    const then = before || empty;
    const now = after || empty;
    const merged = { ...shell, diagramMode: true, titleBefore: change.viewFields.includes("title") ? then.title : null };
    if (mode === "sequence") {
      merged.steps = mergeDiagramItems(change.pairs.steps, now.steps, then.steps);
      return merged;
    }
    merged.nodes = mergeDiagramItems(change.pairs.nodes, now.nodes, then.nodes);
    const ids = new Set(merged.nodes.map((node) => node.id));
    merged.relationships = mergeDiagramItems(
      change.pairs.relationships,
      now.relationships,
      then.relationships,
      (rel) => `rel-removed-${rel.index + 1}`
    ).filter((rel) => ids.has(rel.source) && ids.has(rel.target));
    if (!after) merged.system = then.system;
    return merged;
  }

  function diagramView(mode, view) {
    let merged = diagramViewCache.get(view);
    if (merged) return merged;
    const history = view.history;
    const sides = defaultVersions(view);
    merged =
      history && history.status !== "unavailable"
        ? { ...mergeVersions(mode, view, history.before, view.removed ? null : view, history), sides }
        : { ...view, diagramMode: true, titleBefore: null, sides };
    diagramViewCache.set(view, merged);
    return merged;
  }

  const BASE_MISSING = {
    new: "This view did not exist at the base.",
    "no-base-commit": "The base is before the first commit, so there is no saved version.",
    unavailable: "No saved version at the base.",
  };

  function baseView(view) {
    const history = view.history;
    const sides = defaultVersions(view);
    if (history?.before) {
      return { ...history.before, name: view.name, history, removed: view.removed, baseMode: true, pairs: history.pairs, sides };
    }
    const missing = history?.status === "new" ? "new" : history?.reason === "no-base-commit" ? "no-base-commit" : "unavailable";
    return { ...view, nodes: [], relationships: [], steps: [], baseMode: true, missing: BASE_MISSING[missing], sides };
  }

  const NO_VERSION = "none";
  const VERSION_PARAMS = { a: "va", b: "vb" };
  const comparisons = new Map();
  const comparedIcons = {};

  function defaultVersions(view) {
    return { a: view.history?.selected || NO_VERSION, b: "current" };
  }

  function canPickVersions(view) {
    return !state.isStatic && Boolean(view?.history?.versions.length);
  }

  function resolveVersion(view, side, raw) {
    if (raw === "current") return raw;
    if (raw === NO_VERSION) return side === "a" && !view.history.selected ? raw : null;
    if (!raw || raw.length < 7) return null;
    return view.history.versions.find((entry) => entry.hash.startsWith(raw))?.hash || null;
  }

  function isDefaultPair(view, pair) {
    const fallback = defaultVersions(view);
    return pair.a === fallback.a && pair.b === fallback.b;
  }

  function versionPair(mode, view) {
    const fallback = defaultVersions(view);
    const raw = canPickVersions(view) ? state.versionPicks.get(`${mode}/${view.name}`) : null;
    if (!raw) return fallback;
    return { a: resolveVersion(view, "a", raw.a) || fallback.a, b: resolveVersion(view, "b", raw.b) || fallback.b };
  }

  function isEmptyVersion(view, version) {
    return version === NO_VERSION || (version === "current" && Boolean(view.removed));
  }

  async function fetchComparison(mode, view, pair) {
    const key = viewKey(mode);
    const emptyA = isEmptyVersion(view, pair.a);
    const emptyB = isEmptyVersion(view, pair.b);
    if (emptyA && emptyB) return { a: null, b: null, viewFields: [], pairs: { nodes: [], relationships: [], steps: [] } };
    const query = new URLSearchParams({ type: mode, name: view.name, a: emptyA ? pair.b : pair.a, b: emptyB ? pair.a : pair.b });
    const response = await fetch(`./view-compare.json?${query}`, { cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const raw = asRecord(await response.json());
    Object.assign(comparedIcons, asRecord(raw.icons));
    const compared = normalizeHistory({ status: "matched", viewFields: raw.viewFields, pairs: raw.pairs }, key, 0);
    const oneSided = (status, gone) =>
      Object.fromEntries(
        Object.entries(compared.pairs).map(([kind, rows]) => [
          kind,
          rows.map((row) => ({ ...row, [gone]: null, status, fields: [], moved: false })),
        ])
      );
    return {
      a: emptyA ? null : normalizeView(key, raw.a, 0),
      b: emptyB ? null : normalizeView(key, raw.b, 0),
      viewFields: emptyA || emptyB ? [] : compared.viewFields,
      pairs: emptyA ? oneSided("added", "before") : emptyB ? oneSided("removed", "after") : compared.pairs,
    };
  }

  function comparisonKey(mode, view, pair) {
    const current = pair.a === "current" || pair.b === "current" ? view.history.currentHash : "";
    return [mode, view.name, pair.a, pair.b, current].join("|");
  }

  function comparisonEntry(mode, view, pair) {
    const key = comparisonKey(mode, view, pair);
    let entry = comparisons.get(key);
    if (entry) return entry;
    entry = { status: "loading", memo: null };
    entry.ready = fetchComparison(mode, view, pair)
      .then(
        (data) => Object.assign(entry, data, { status: "ok" }),
        () => {
          entry.status = "error";
        }
      )
      .then(() => {
        const shown = rawShownView(mode);
        if (state.mode === mode && shown && comparisonKey(mode, shown, versionPair(mode, shown)) === key) renderActiveMode(false);
      });
    comparisons.set(key, entry);
    return entry;
  }

  function pickedView(mode, view, pair, version) {
    const entry = comparisonEntry(mode, view, pair);
    const flags = version === "diff" ? { diagramMode: true, titleBefore: null } : { baseMode: true };
    const shell = { ...view, nodes: [], relationships: [], steps: [], ...flags, picked: true, sides: pair };
    if (entry.status !== "ok") {
      return { ...shell, missing: entry.status === "error" ? "This version cannot be read." : "Loading this version…" };
    }
    if (entry.memo?.view === view && entry.memo.version === version) return entry.memo.shown;
    const before = pair.a === "current" && entry.a ? view : entry.a;
    const after = pair.b === "current" && entry.b ? view : entry.b;
    const named = (content) => ({ ...content, name: view.name, history: view.history, removed: view.removed, picked: true, sides: pair });
    let shown;
    if (version === "diff") shown = { ...mergeVersions(mode, after ? named(after) : view, before, after, entry), picked: true, sides: pair };
    else if (before) shown = { ...named(before), baseMode: true, pairs: entry.pairs };
    else shown = { ...shell, missing: pair.a === NO_VERSION ? baseView(view).missing : "This view does not exist now." };
    entry.memo = { view, version, shown };
    return shown;
  }

  const DIAGRAM_PARAMS = { diff: "1", base: "base" };

  function diagramVersionOf(query) {
    const value = new URLSearchParams(query).get("b");
    return Object.keys(DIAGRAM_PARAMS).find((version) => DIAGRAM_PARAMS[version] === value) || "current";
  }

  function shownVersion() {
    return state.model?.changes?.diagram.ready ? state.diagramVersion : "current";
  }

  function showDiagramHistory() {
    return shownVersion() !== "current";
  }

  function viewList(mode) {
    const key = viewKey(mode);
    const current = state.payload?.[key] || [];
    return showDiagramHistory() ? [...current, ...state.payload.removedViews[key]] : current;
  }

  function shownView(mode, name) {
    const view = viewList(mode).find((v) => v.name === name) || null;
    if (!view) return null;
    const version = shownVersion();
    if (version === "current") return view;
    const pair = versionPair(mode, view);
    if (!isDefaultPair(view, pair)) return pickedView(mode, view, pair, version);
    return version === "diff" ? diagramView(mode, view) : baseView(view);
  }

  function shownViewName(mode) {
    return mode === "sequence" ? state.sequence.name : state.interpreted[mode].name;
  }

  function rawShownView(mode) {
    return viewList(mode).find((view) => view.name === shownViewName(mode)) || null;
  }

  function viewLabel(view) {
    return view.removed ? `${view.title} (removed)` : view.title;
  }

  function markOf(view, item) {
    if (view.baseMode) return { key: "plain", module: false };
    if (!view.diagramMode) return changeMark(item);
    const change = item.diagram;
    if (!change) return { key: "plain", module: false };
    if (change.status === "same") return change.moved ? { key: "moved", module: false } : null;
    return { key: `diagram-${change.status}`, module: false, moved: change.moved };
  }

  function oldLabel(item) {
    const change = item.diagram;
    return change?.before && change.fields.includes("label") ? change.before.label : "";
  }

  const MARKS = {
    added: {
      cls: "mk-added",
      glyph: "+",
      diff: true,
      legend: { changes: "+ Added (symbol)", graph: "+ Added", view: "+ Added (symbol)", sequence: "+ Added" },
    },
    modified: {
      cls: "mk-modified",
      glyph: "~",
      diff: true,
      legend: { changes: "~ Modified (symbol)", graph: "~ Modified", view: "~ Modified (symbol)", sequence: "~ Modified" },
    },
    removed: {
      cls: "mk-removed",
      glyph: "−",
      diff: true,
      legend: { changes: "− Removed", graph: "− Removed", view: "− Removed", sequence: "− Removed" },
    },
    module: {
      cls: "mk-modified mk-module",
      glyph: "~ mod",
      diff: true,
      title: "Evidence points to the whole file, not one symbol",
      legend: { changes: "Whole-module match", view: "Whole-module match", sequence: "Whole-module match" },
    },
    indirect: {
      cls: "mk-indirect",
      glyph: "↳",
      diff: true,
      legend: { changes: "↳ Indirect (via imports)", view: "↳ Indirect (via imports)", sequence: "↳ Indirect (via imports)" },
    },
    unknown: { cls: "mk-unknown", glyph: "?", diff: true, sample: "edge", legend: { graph: "? Unknown (parse error)" } },
    same: {
      cls: "mk-same",
      diff: true,
      legend: { changes: "Unchanged", graph: "Unchanged (dimmed)", view: "Unchanged", sequence: "Unchanged" },
    },
    "diagram-added": {
      cls: "mk-added",
      glyph: "+",
      diagram: true,
      legend: { changes: "+ Added to diagram", view: "+ Added to diagram", sequence: "+ Added to diagram" },
    },
    "diagram-modified": {
      cls: "mk-modified",
      glyph: "~",
      diagram: true,
      legend: { changes: "~ Changed in diagram", view: "~ Changed in diagram", sequence: "~ Changed in diagram" },
    },
    "diagram-removed": {
      cls: "mk-removed mk-ghost",
      glyph: "−",
      diagram: true,
      legend: { changes: "− Removed from diagram", view: "− Removed from diagram", sequence: "− Removed from diagram" },
    },
    moved: { cls: "mk-moved", glyph: "↕", diagram: true, legend: { changes: "↕ Moved step", sequence: "↕ Moved step" } },
    "diagram-same": {
      cls: "mk-same",
      diagram: true,
      legend: { changes: "Unchanged in diagram", view: "Unchanged in diagram", sequence: "Unchanged in diagram" },
    },
    plain: { cls: "", legend: {} },
    import: { cls: "", sample: "edge", legend: { graph: "Import" } },
    step: { cls: "", legend: { sequence: "Call step" } },
    typeonly: { cls: "mk-typeonly", sample: "edge", legend: { graph: "TYPE_CHECKING" } },
    cycle: { cls: "mk-cycle", tag: "tag-cycle", glyph: "↻", sample: "edge", legend: { graph: "Dependency cycle" } },
    stale: {
      cls: "",
      tag: "tag-stale",
      glyph: "⟳ STALE",
      short: "⟳",
      sample: "tag",
      legend: { view: "⟳ Stale (saved view outdated)", sequence: "⟳ Stale (saved view outdated)" },
    },
    focus: { cls: "is-selected is-focus-anchor", tag: "tag-focus", glyph: "◎ Focus", legend: { graph: "Focus anchor" } },
    selected: { cls: "is-selected", legend: { graph: "Selected", view: "Selected", sequence: "Selected" } },
    "kind-person": { cls: "kind-person", legend: { context: "Person" } },
    "kind-system": { cls: "kind-system", legend: { context: "External system" } },
    "kind-focal": { cls: "kind-system is-focal", legend: { context: "Focal system" } },
    "kind-external": { cls: "kind-external", legend: { dataflow: "External" } },
    "kind-process": { cls: "kind-process", legend: { dataflow: "Process" } },
    "kind-store": { cls: "kind-store", legend: { dataflow: "Store" } },
    "kind-entity": { cls: "kind-entity", legend: { domain: "Entity" } },
    "kind-value": { cls: "kind-value", legend: { domain: "Value" } },
    "kind-initial": { cls: "kind-initial", legend: { state: "● Initial" } },
    "kind-state": { cls: "kind-state", legend: { state: "State" } },
    "kind-final": { cls: "kind-final", legend: { state: "◉ Final" } },
  };

  function changeMark(item) {
    if (item.change) return { key: asText(item.change.status, "modified"), module: item.change.scope === "module" };
    return item.impacts.length ? { key: "indirect", module: false } : null;
  }

  function markClass(mark) {
    if (!mark) return MARKS.same.cls;
    return mark.module ? `${MARKS[mark.key].cls} mk-module` : MARKS[mark.key].cls;
  }

  function markGlyph(mark, item) {
    if (mark.key === "indirect") return `${MARKS.indirect.glyph} via ${item.impacts.length}`;
    const glyph = MARKS[mark.key].glyph || "";
    if (mark.moved) return `${glyph} ${MARKS.moved.glyph}`;
    return mark.module ? `${glyph} mod` : glyph;
  }

  function markTag(view, item) {
    const mark = markOf(view, item);
    return mark ? markGlyph(mark, item) : "";
  }

  function legendLabel(row, screen) {
    return row.legend[screen] ?? (INTERPRETED_MODES.includes(screen) ? row.legend.view : undefined);
  }

  function legendSample(screen, key, row) {
    if (screen === "changes") return element("span", `changes-cell ${row.cls}`);
    const svg = svgElement("svg", { class: "legend-sample", "aria-hidden": "true" });
    let width = 44;
    if (row.sample === "tag") {
      width = appendTag(svg, 2, 5.5, row.glyph, row.tag) + 4;
    } else if (screen === "graph" || INTERPRETED_MODES.includes(screen)) {
      const isGraph = screen === "graph";
      const isEdge = isGraph && row.sample === "edge";
      const g = svgElement("g", { class: `${isGraph ? (isEdge ? "g-edge" : "g-node") : "i-node"} ${row.cls}`.trim() });
      if (isEdge) {
        g.appendChild(
          svgElement("path", {
            class: "g-edge-line",
            d: row.glyph ? "M 3 13 H 22" : "M 3 13 H 38",
            style: "--w:1.6px",
            "marker-end": `url(#legend-arrow-${arrowFor(key)})`,
          })
        );
        if (row.glyph) appendTag(g, 25, 5.5, row.glyph, row.tag);
      } else {
        g.setAttribute("transform", "translate(12, 8)");
        appendRings(g, 20, 10, 3, isGraph);
        g.appendChild(svgElement("rect", { class: isGraph ? "file-card-rect" : "i-node-card", width: "20", height: "10", rx: "3" }));
      }
      svg.appendChild(g);
    } else {
      const g = svgElement("g", { class: `sequence-step ${row.cls}`.trim() });
      const arrow = svgElement("path", { class: "sequence-arrow", d: row.glyph ? "M 3 13 H 22" : "M 3 13 H 38", "data-arrow": arrowFor(key) });
      setLineArrow(arrow, "legend", key === "selected");
      g.appendChild(arrow);
      if (row.glyph) width = 25 + appendTag(g, 25, 5.5, row.glyph) + 2;
      svg.appendChild(g);
    }
    svg.style.width = `${width}px`;
    svg.style.height = "26px";
    return svg;
  }

  function legendRows(screen) {
    const version = shownVersion();
    const shown = screen === "graph" ? "current" : screen === "changes" && version === "base" ? "diff" : version;
    const rows = [];
    for (const [key, row] of Object.entries(MARKS)) {
      const label = legendLabel(row, screen);
      if (!label || (row.diff && !state.model.compare)) continue;
      if (shown === "current" ? row.diagram : shown === "diff" ? row.diff : row.diff || row.diagram) continue;
      rows.push([key, row, label]);
    }
    return rows;
  }

  function renderLegends() {
    for (const box of document.querySelectorAll("[data-legend]")) {
      const screen = box.dataset.legend;
      const entries = legendRows(screen).map(([key, row, label]) => {
        const entry = element("span", "legend-entry");
        if (row.title) entry.title = row.title;
        entry.append(legendSample(screen, key, row), element("span", "legend-label", label));
        return entry;
      });
      box.replaceChildren(...entries);
    }
  }

  function setLegendOpen(open) {
    state.legendOpen = open;
    for (const btn of document.querySelectorAll("[data-legend-toggle]")) btn.setAttribute("aria-pressed", String(open));
    for (const panel of document.querySelectorAll(".legend-panel")) panel.hidden = !open;
  }

  function changesHash() {
    return showDiagramHistory() ? `#changes?b=${DIAGRAM_PARAMS[shownVersion()]}` : "#changes";
  }

  const DIAGRAM_VERSION_TITLES = {
    current: "Draw the current diagram with code change marks",
    diff: "Draw each saved diagram against its version at the base",
    base: "Draw each saved diagram as it was saved at the base",
  };

  function versionTime(entry) {
    const time = new Date(entry.ts);
    if (Number.isNaN(time.getTime())) return entry.ts;
    const pad = (value) => String(value).padStart(2, "0");
    const date = `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
    return `${date} ${pad(time.getHours())}:${pad(time.getMinutes())}`;
  }

  function versionOption(view, version) {
    if (version === "current") return view.removed ? "Current (removed)" : "Current";
    if (version === NO_VERSION) return "None at the base";
    const entry = view.history.versions.find((candidate) => candidate.hash === version);
    const meta = [versionTime(entry), entry.head ? entry.head.slice(0, 7) : "no commit", entry.clean ? "clean" : "uncommitted changes"];
    const notes = [version === view.history.selected ? "(base)" : "", version === view.history.currentHash ? "(= current)" : ""];
    return [meta.join(" · "), ...notes].filter(Boolean).join(" ");
  }

  function versionPhrase(view, version) {
    if (version === "current") return view.removed ? "the current files (view removed)" : "the current diagram";
    if (version === NO_VERSION) return "no version at the base";
    const entry = view.history.versions.find((candidate) => candidate.hash === version);
    return `the version saved ${versionTime(entry)} (${entry.head ? entry.head.slice(0, 7) : "no commit"})`;
  }

  function pickedModeLine(version, mode) {
    const view = rawShownView(mode);
    if (!view) return "";
    const pair = versionPair(mode, view);
    if (isDefaultPair(view, pair)) return "";
    if (version === "diff") {
      return `Diagram changes from ${versionPhrase(view, pair.a)} to ${versionPhrase(view, pair.b)}. Code change marks are hidden.`;
    }
    return `Showing ${versionPhrase(view, pair.a)} on its own.`;
  }

  function renderModeLine(line, version) {
    const mode = line.closest(".panel")?.id.replace(/-panel$/, "");
    const picked = version !== "current" && mode !== "changes" && DIAGRAM_MODES.includes(mode) ? pickedModeLine(version, mode) : "";
    const text = picked || diagramModeLine(version, mode === "changes");
    line.hidden = !text;
    line.textContent = text;
  }

  function renderVersionPicks(mode) {
    const panel = $(`${mode}-panel`);
    const box = panel.querySelector("[data-version-picks]");
    const view = rawShownView(mode);
    const version = shownVersion();
    box.hidden = version === "current" || !canPickVersions(view);
    if (!box.hidden) {
      const pair = versionPair(mode, view);
      const hashes = view.history.versions.map((entry) => entry.hash);
      const choices = { a: [...(view.history.selected ? [] : [NO_VERSION]), "current", ...hashes], b: ["current", ...hashes] };
      for (const select of box.querySelectorAll("[data-version-pick]")) {
        const side = select.dataset.versionPick;
        select.replaceChildren(
          ...choices[side].map((value) => {
            const option = element("option", "", versionOption(view, value));
            option.value = value;
            return option;
          })
        );
        select.value = pair[side];
      }
      for (const el of box.querySelectorAll("[data-version-b]")) el.hidden = version === "base";
    }
    for (const line of panel.querySelectorAll("[data-diagram-mode-line]")) renderModeLine(line, version);
  }

  function diagramModeLine(version, onChanges) {
    const base = state.payload.baseLabel;
    if (version === "diff") return `Diagram changes since ${base}. Code change marks are hidden.`;
    if (version !== "base") return "";
    if (onChanges) return `Base version at ${base}. Cards list diagram changes, and views open as they were saved then.`;
    return `Base version at ${base}. Diagrams are drawn as they were saved then.`;
  }

  function renderDiagramToggles() {
    const visible = Boolean(state.payload?.diff && state.payload.hasHistory);
    const ready = Boolean(state.model?.changes?.diagram.ready);
    const note = visible && !ready ? state.payload.historyNote : "";
    const version = shownVersion();
    for (const group of document.querySelectorAll("[data-diagram-toggle]")) {
      group.hidden = !visible;
      for (const btn of group.querySelectorAll("[data-diagram-version]")) {
        btn.disabled = !ready;
        btn.title = note || DIAGRAM_VERSION_TITLES[btn.dataset.diagramVersion];
        btn.setAttribute("aria-pressed", String(btn.dataset.diagramVersion === version));
      }
    }
    for (const line of document.querySelectorAll("[data-diagram-mode-line]")) renderModeLine(line, version);
    const noteEl = $("changes-diagram-note");
    noteEl.hidden = !note;
    noteEl.textContent = note;
  }

  function renderDiagramDiffState() {
    if (!state.model) return;
    renderDiagramToggles();
    renderLegends();
    renderTabCounts();
    if (state.mode === "changes" && state.model.changes) {
      renderChangesSummary(state.model.changes);
      renderChangesViews(state.model.changes);
    }
  }

  function itemIdentity(view, kind, item) {
    const sides = view.sides || { a: "", b: "current" };
    let after = item.index;
    if (item.diagram) after = item.diagram.after;
    else if (view.baseMode) after = view.pairs[kind].find((pair) => pair.before === item.index)?.after ?? null;
    return after === null ? `before:${sides.a}:${item.index}` : `after:${sides.b}:${after}`;
  }

  function selectedItemIdentity(mode) {
    const st = state.interpreted[mode];
    const view = shownView(mode, st.name);
    if (!view || !st.selected) return null;
    const kind = st.selected.type === "node" ? "nodes" : "relationships";
    const item = view[kind].find((it) => it.id === st.selected.key);
    return item ? { kind, id: itemIdentity(view, kind, item) } : null;
  }

  function setDiagramVersion(version) {
    keepSelection(() => {
      state.diagramVersion = version;
    });
  }

  async function setVersionPick(mode, side, value) {
    const view = rawShownView(mode);
    if (!view) return;
    const pair = { ...versionPair(mode, view), [side]: value };
    const gen = ++state.pickGen;
    if (!isDefaultPair(view, pair)) await comparisonEntry(mode, view, pair).ready;
    if (gen !== state.pickGen) return;
    keepSelection(() => {
      if (isDefaultPair(view, pair)) state.versionPicks.delete(`${mode}/${view.name}`);
      else state.versionPicks.set(`${mode}/${view.name}`, pair);
    });
  }

  function keepSelection(change) {
    const sequence = shownView("sequence", state.sequence.name);
    const step = sequence?.steps[state.sequence.step];
    const stepId = step ? itemIdentity(sequence, "steps", step) : null;
    const picked = new Map(INTERPRETED_MODES.map((mode) => [mode, selectedItemIdentity(mode)]));
    change();
    const nextSequence = shownView("sequence", state.sequence.name);
    const nextStep = stepId === null || !nextSequence ? -1 : nextSequence.steps.findIndex((s) => itemIdentity(nextSequence, "steps", s) === stepId);
    state.sequence.step = nextStep >= 0 ? nextStep : null;
    for (const mode of INTERPRETED_MODES) {
      const st = state.interpreted[mode];
      const view = shownView(mode, st.name);
      const pick = picked.get(mode);
      const item = pick && view?.[pick.kind].find((it) => itemIdentity(view, pick.kind, it) === pick.id);
      st.selected = item ? { type: st.selected.type, key: item.id } : null;
      st.hover = null;
    }
    renderDiagramDiffState();
    renderActiveMode(true);
  }

  function viewItemHash(mode, name, target, version = "current") {
    const params = new URLSearchParams({ v: name });
    if (target && mode === "sequence") params.set("step", String(target.step));
    else if (target) params.set("isel", interpretedHashRef(target));
    if (version !== "current") params.set("b", DIAGRAM_PARAMS[version]);
    return `#${mode}?${params}`;
  }

  function moduleReviewHash(path, isTest) {
    const ref = `node:file:${path}`;
    const params = new URLSearchParams({ d: "all", sel: ref, f: "1", fa: ref });
    if (isTest) params.set("tests", "0");
    return `#graph?${params}`;
  }

  function changedSymbolNames(node) {
    const symbols = { ...asRecord(node.base?.symbols), ...asRecord(node.current?.symbols) };
    const line = (name) => Number(asRecord(symbols[name]).line) || 0;
    return Object.entries(asRecord(node.diff?.symbols))
      .filter(([, entry]) => (asRecord(entry).status || "same") !== "same")
      .map(([name]) => name)
      .sort((a, b) => line(a) - line(b) || a.localeCompare(b, "en"));
  }

  function deriveChanges(payload, nodes) {
    const viewModes = Object.keys(VIEW_MODE_LABELS);
    const titles = new Map();
    const cards = [];
    const quiet = [];
    let viewCount = 0;
    for (const mode of viewModes) {
      let quietCount = 0;
      for (const view of viewsOfMode(payload, mode)) {
        viewCount += 1;
        titles.set(`${mode}:${view.name}`, view.title);
        const cells = viewItems(mode, view).map(({ item, target }) => ({
          label: asText(item.label),
          target,
          mark: changeMark(item),
        }));
        const isDirect = (cell) => cell.mark && cell.mark.key !== "indirect";
        const isIndirect = (cell) => cell.mark?.key === "indirect";
        const direct = cells.filter(isDirect).length;
        const indirect = cells.filter(isIndirect).length;
        if (!direct && !indirect) {
          quietCount += 1;
          continue;
        }
        const first = cells.find(isDirect) || cells.find(isIndirect);
        cards.push({
          key: `view:${mode}:${view.name}`,
          mode,
          name: view.name,
          title: view.title,
          cells,
          direct,
          indirect,
          target: first.target,
          hash: viewItemHash(mode, view.name, first.target),
        });
      }
      if (quietCount) quiet.push({ mode, count: quietCount });
    }
    cards.sort(
      (a, b) =>
        b.direct - a.direct ||
        b.indirect - a.indirect ||
        viewModes.indexOf(a.mode) - viewModes.indexOf(b.mode) ||
        a.name.localeCompare(b.name, "en")
    );
    const diagram = deriveDiagramChanges(payload, viewModes);

    const modules = nodes
      .filter((node) => node.status !== "same")
      .map((node) => {
        const diff = asRecord(payload.moduleDiffs[node.path]);
        const linked = asRecord(payload.moduleViews[node.path]);
        const titled = (key) => (Array.isArray(linked[key]) ? linked[key] : []).map((ref) => titles.get(ref) || asText(ref));
        const views = { direct: titled("direct"), indirect: titled("indirect"), referenced: titled("referenced") };
        const lines = diff.lines && typeof diff.lines === "object" ? diff.lines : null;
        const slash = node.path.lastIndexOf("/");
        return {
          key: `module:${node.path}`,
          path: node.path,
          folder: slash >= 0 ? node.path.slice(0, slash) : "",
          name: node.path.slice(slash + 1),
          node,
          status: node.status,
          isTest: node.isTest,
          interface: typeof diff.interface === "boolean" ? diff.interface : null,
          lines: lines ? { added: Number(lines.added) || 0, removed: Number(lines.removed) || 0 } : null,
          readable: Array.isArray(diff.rows),
          symbols: changedSymbolNames(node),
          views,
          unreached: !views.direct.length && !views.indirect.length,
          hash: moduleReviewHash(node.path, node.isTest),
        };
      })
      .sort((a, b) => a.folder.localeCompare(b.folder, "en") || a.name.localeCompare(b.name, "en"));

    return { cards, quiet, viewCount, modules, diagram };
  }

  function diagramCard(mode, view) {
    const merged = diagramView(mode, view);
    const items = viewItems(mode, merged);
    const cells = items.map(({ item, target }) => ({ label: asText(item.label), target, mark: markOf(merged, item) }));
    const counts = { added: 0, modified: 0, removed: 0, moved: 0 };
    for (const { item } of items) {
      if (item.diagram.status in counts) counts[item.diagram.status] += 1;
      if (item.diagram.moved) counts.moved += 1;
    }
    const total = counts.added + counts.modified + counts.removed + counts.moved;
    const status = view.history.status;
    if (status === "matched" && !total && merged.titleBefore === null) return null;
    const first = cells.find((cell) => cell.mark);
    return {
      key: `view:${mode}:${view.name}`,
      mode,
      name: view.name,
      title: view.title,
      status,
      titleBefore: merged.titleBefore,
      cells,
      counts,
      total,
      hash: viewItemHash(mode, view.name, first?.target || null, "diff"),
    };
  }

  function deriveDiagramChanges(payload, viewModes) {
    const result = { ready: false, cards: [], quiet: [], unavailable: [] };
    for (const mode of viewModes) {
      let quietCount = 0;
      let unavailableCount = 0;
      for (const view of [...viewsOfMode(payload, mode), ...payload.removedViews[viewKey(mode)]]) {
        if (!view.history || view.history.status === "unavailable") {
          unavailableCount += 1;
          continue;
        }
        result.ready = true;
        const card = diagramCard(mode, view);
        if (card) result.cards.push(card);
        else quietCount += 1;
      }
      if (quietCount) result.quiet.push({ mode, count: quietCount });
      if (unavailableCount) result.unavailable.push({ mode, count: unavailableCount });
    }
    result.cards.sort(
      (a, b) =>
        b.total - a.total ||
        viewModes.indexOf(a.mode) - viewModes.indexOf(b.mode) ||
        a.name.localeCompare(b.name, "en")
    );
    return result;
  }

  const initialDocumentTitle = document.title;

  function renderProjectIdentity() {
    const name = state.payload?.projectName || "";
    const worktree = state.payload?.projectWorktree || "";
    const label = worktree ? `${name} · ${worktree}` : name;
    const target = $("project-name");
    target.replaceChildren();
    target.hidden = !name;
    target.title = name ? label : "";
    if (name) {
      target.append(name);
      if (worktree) target.appendChild(element("span", "brand-worktree", worktree));
    }
    document.title = name ? `${label} · Codeviz` : initialDocumentTitle;
  }

  function renderMetricsAndNotice() {
    const model = state.model;
    const metrics = $("repo-metrics");
    metrics.replaceChildren();
    if (!model) return;
    const activeNodes = model.nodes.filter((n) => n.current).length;
    const activeEdges = model.edges.filter((e) => e.current).length;
    metrics.append(
      element("span", "metric-pill", `${plural(activeNodes, "module")}`),
      element("span", "metric-pill", `${plural(activeEdges, "edge")}`)
    );
    if (model.compare) {
      const added = model.nodes.filter((n) => n.status === "added").length;
      const modified = model.nodes.filter((n) => n.status === "modified").length;
      const removed = model.nodes.filter((n) => n.status === "removed").length;
      metrics.append(
        element("span", "metric-pill added", `+${added}`),
        element("span", "metric-pill modified", `~${modified}`),
        element("span", "metric-pill removed", `-${removed}`)
      );
    }

    const errors = [...(state.payload?.current.errors || []), ...(state.payload?.viewErrors || [])];
    const notice = $("notice");
    notice.replaceChildren();
    if (!errors.length) {
      notice.hidden = true;
      return;
    }
    notice.hidden = false;
    const item = element("div", "notice-item");
    const textWrap = element("div");
    textWrap.appendChild(element("strong", "", `${plural(errors.length, "analysis/view error")}`));
    if (!state.noticeCollapsed) {
      for (const err of errors.slice(0, 5)) textWrap.appendChild(element("div", "", err));
      if (errors.length > 5) textWrap.appendChild(element("div", "", `and ${plural(errors.length - 5, "more error")}`));
    }
    const toggleBtn = element("button", "notice-toggle", state.noticeCollapsed ? "Expand" : "Collapse");
    toggleBtn.type = "button";
    toggleBtn.addEventListener("click", () => {
      state.noticeCollapsed = !state.noticeCollapsed;
      renderMetricsAndNotice();
    });
    item.append(textWrap, toggleBtn);
    notice.appendChild(item);
  }

  function renderTabCounts() {
    const activeCount = state.model ? state.model.nodes.filter((n) => n.current).length : 0;
    const counts = {
      changes: state.model?.changes?.modules.length || 0,
      graph: activeCount,
      treemap: activeCount,
      sequence: state.payload?.sequences.length || 0,
      context: state.payload?.contexts.length || 0,
      dataflow: state.payload?.dataflows.length || 0,
      domain: state.payload?.domains.length || 0,
      state: state.payload?.states.length || 0,
    };
    const diagram = showDiagramHistory();
    const cards = (diagram ? state.model.changes.diagram.cards : state.model?.changes?.cards) || [];
    document.querySelectorAll(".mode-tab").forEach((tab) => {
      const mode = tab.dataset.mode;
      const dot = tab.querySelector(".tab-change");
      if (dot) {
        const ofMode = cards.filter((card) => card.mode === mode);
        const level = ofMode.some((card) => diagram || card.direct) ? "direct" : ofMode.length ? "indirect" : "";
        dot.className = `tab-change${level ? ` is-${level}` : ""}`;
        dot.hidden = !level;
        dot.title = diagram
          ? level ? "Diagram changed since the base" : ""
          : level === "direct" ? "Changed in this diff" : level === "indirect" ? "Reached through imports" : "";
      }
      const count = counts[mode] || 0;
      $(`${mode}-tab-count`).textContent = count.toLocaleString();
      tab.classList.toggle("is-empty", mode !== "graph" && mode !== "treemap" && count === 0);
      tab.setAttribute("aria-selected", String(mode === state.mode));
      if (mode === "changes") tab.hidden = !state.model?.changes;
    });
    for (const mode of MODES) {
      $(`${mode}-panel`).hidden = mode !== state.mode;
    }
  }

  // ---------- Dependency Graph: Hierarchy, Bundling, SCC, ELK ----------

  function tarjanCycles(nodeIds, edges) {
    let index = 0;
    const indices = new Map();
    const lowlink = new Map();
    const onStack = new Set();
    const stack = [];
    const adj = new Map(nodeIds.map((id) => [id, []]));
    const selfLoops = new Set();
    for (const e of edges) {
      if (e.source === e.target) selfLoops.add(e.source);
      else adj.get(e.source)?.push(e.target);
    }
    const cycleNodes = new Set(selfLoops);
    const sccOf = new Map();
    let sccId = 0;

    function strongConnect(v) {
      indices.set(v, index);
      lowlink.set(v, index);
      index += 1;
      stack.push(v);
      onStack.add(v);
      for (const w of adj.get(v) || []) {
        if (!indices.has(w)) {
          strongConnect(w);
          lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
        }
      }
      if (lowlink.get(v) === indices.get(v)) {
        const comp = [];
        let w;
        do {
          w = stack.pop();
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > 1) {
          const cid = ++sccId;
          for (const member of comp) {
            cycleNodes.add(member);
            sccOf.set(member, cid);
          }
        }
      }
    }

    for (const v of nodeIds) {
      if (!indices.has(v)) strongConnect(v);
    }
    const cycleEdgeKeys = new Set();
    for (const e of edges) {
      if (e.source === e.target && selfLoops.has(e.source)) cycleEdgeKeys.add(e.key);
      else if (sccOf.has(e.source) && sccOf.get(e.source) === sccOf.get(e.target)) cycleEdgeKeys.add(e.key);
    }
    return { cycleNodes, cycleEdgeKeys };
  }

  function buildDirTree(nodes, drillPath) {
    const root = { id: drillPath, label: drillPath || "All", dirs: new Map(), files: [] };
    for (const node of nodes) {
      const rel = drillPath ? node.path.slice(drillPath.length + 1) : node.path;
      const parts = rel.split("/").filter(Boolean);
      let cursor = root;
      let prefix = drillPath;
      for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i];
        prefix = prefix ? `${prefix}/${part}` : part;
        let child = cursor.dirs.get(part);
        if (!child) {
          child = { id: prefix, label: part, dirs: new Map(), files: [] };
          cursor.dirs.set(part, child);
        }
        cursor = child;
      }
      cursor.files.push(node);
    }

    function compress(dirNode, isRoot = false) {
      const compressedChildren = [];
      for (const sub of dirNode.dirs.values()) {
        compressedChildren.push(compress(sub, false));
      }
      dirNode.dirsList = compressedChildren.sort((a, b) => a.label.localeCompare(b.label, "en"));
      dirNode.files.sort((a, b) => a.path.localeCompare(b.path, "en"));
      if (!isRoot && dirNode.files.length === 0 && dirNode.dirsList.length === 1) {
        const only = dirNode.dirsList[0];
        return {
          id: only.id,
          label: `${dirNode.label}/${only.label}`,
          dirsList: only.dirsList,
          files: only.files,
        };
      }
      return dirNode;
    }

    const compressed = compress(root, true);

    function annotate(node, depth) {
      let fileCount = node.files.length;
      const stats = { added: 0, modified: 0, removed: 0 };
      const allPaths = node.files.map((f) => f.path);
      for (const f of node.files) {
        if (f.status !== "same") stats[f.status] += 1;
      }
      for (const sub of node.dirsList) {
        annotate(sub, depth + 1);
        fileCount += sub.fileCount;
        stats.added += sub.stats.added;
        stats.modified += sub.stats.modified;
        stats.removed += sub.stats.removed;
        allPaths.push(...sub.allPaths);
      }
      node.depth = depth;
      node.fileCount = fileCount;
      node.stats = stats;
      node.allPaths = allPaths;
      return node;
    }

    return annotate(compressed, 0);
  }

  function countNodesAtDepth(tree, maxDepth) {
    let total = tree.files.length;
    for (const sub of tree.dirsList) {
      if (maxDepth === 1 || sub.dirsList.length === 0) total += 1;
      else if (maxDepth === 2) total += sub.files.length + sub.dirsList.length;
      else total += sub.fileCount;
    }
    return total;
  }

  function packageCardStatus(stats) {
    if (!state.model?.compare) return "same";
    const total = stats.added + stats.modified + stats.removed;
    if (!total) return "same";
    if (stats.added === total) return "added";
    if (stats.removed === total) return "removed";
    return "modified";
  }

  function aggregateBundleStatus(items) {
    if (!state.model?.compare) return "same";
    const changed = items.filter((e) => e.status !== "same");
    if (!changed.length) return "same";
    const first = changed[0].status;
    return changed.every((e) => e.status === first) ? first : "modified";
  }

  function collectFocusSubgraph(focusSeeds, bundles, direction, hops) {
    const allowed = new Set(focusSeeds);
    const matchedKeys = new Set();
    const frontier = new Set();
    const expandHop = (seeds) => {
      const nextFrontier = new Set();
      for (const b of bundles) {
        const hitDown =
          (direction === "both" || direction === "downstream") && seeds.has(b.source);
        const hitUp =
          (direction === "both" || direction === "upstream") && seeds.has(b.target);
        if (!hitDown && !hitUp) continue;
        matchedKeys.add(b.key);
        if (!allowed.has(b.source)) {
          allowed.add(b.source);
          nextFrontier.add(b.source);
        }
        if (!allowed.has(b.target)) {
          allowed.add(b.target);
          nextFrontier.add(b.target);
        }
      }
      return nextFrontier;
    };

    const hop1 = expandHop(focusSeeds);
    for (const id of hop1) frontier.add(id);

    if (hops === "2") expandHop(frontier);
    return { allowed, matchedKeys };
  }

  function buildGraphSceneData() {
    const model = state.model;
    const gs = state.graph;
    if (!model) return null;

    const totalNonTest = model.nodes.filter((n) => !n.isTest).length;
    const totalTests = model.nodes.filter((n) => n.isTest).length;
    if (gs.hideTests === null) {
      gs.hideTests = model.nodes.length > 25 && totalTests > 0 && totalNonTest > 0;
    }

    // Filter nodes and edges by drill, tests, typeOnly, status
    const drill = gs.drillPath;

    let keptNodes = model.nodes.filter((node) => {
      if (drill && !(node.path === `${drill}.py` || node.path.startsWith(`${drill}/`))) return false;
      if (gs.hideTests && node.isTest) return false;
      return true;
    });
    let keptPaths = new Set(keptNodes.map((n) => n.path));

    let keptEdges = model.edges.filter((edge) => {
      if (!keptPaths.has(edge.source) || !keptPaths.has(edge.target)) return false;
      if (gs.hideTypeOnly && edge.typeOnly) return false;
      return true;
    });

    const hiddenTestCount = model.nodes.filter((n) => {
      if (drill && !(n.path === `${drill}.py` || n.path.startsWith(`${drill}/`))) return false;
      return n.isTest;
    }).length;
    const hiddenTypeOnlyCount = model.edges.filter(
      (e) => keptPaths.has(e.source) && keptPaths.has(e.target) && e.typeOnly
    ).length;

    let externalEdgeCount = 0;
    if (drill) {
      for (const edge of model.edges) {
        if (gs.hideTypeOnly && edge.typeOnly) continue;
        const srcNode = model.nodeByPath.get(edge.source);
        const dstNode = model.nodeByPath.get(edge.target);
        if (gs.hideTests && (srcNode?.isTest || dstNode?.isTest)) continue;
        if (keptPaths.has(edge.source) !== keptPaths.has(edge.target)) externalEdgeCount += 1;
      }
    }

    if (model.compare && gs.status !== "all") {
      const matchEdge = (e) => (gs.status === "changed" ? e.status !== "same" : e.status === gs.status);
      const matchNode = (n) => (gs.status === "changed" ? n.status !== "same" : n.status === gs.status);
      const endpoints = new Set();
      keptEdges = keptEdges.filter((e) => {
        if (matchEdge(e)) {
          endpoints.add(e.source);
          endpoints.add(e.target);
          return true;
        }
        return false;
      });
      keptNodes = keptNodes.filter((n) => matchNode(n) || endpoints.has(n.path));
      keptPaths = new Set(keptNodes.map((n) => n.path));
      keptEdges = keptEdges.filter((e) => keptPaths.has(e.source) && keptPaths.has(e.target));
    }

    const tree = buildDirTree(keptNodes, drill);
    if (gs.depth === "auto") {
      if (keptNodes.length <= 25) gs.resolvedDepth = "all";
      else if (countNodesAtDepth(tree, 2) <= 28) gs.resolvedDepth = "2";
      else gs.resolvedDepth = "1";
    } else {
      gs.resolvedDepth = gs.depth;
    }

    const isExpandedDir = (dirNode) => {
      if (gs.expanded.has(dirNode.id)) return true;
      if (gs.collapsed.has(dirNode.id)) return false;
      if (gs.resolvedDepth === "all") return true;
      if (gs.resolvedDepth === "2") return dirNode.depth < 2;
      return false;
    };

    const visibleOwner = new Map();
    const leafById = new Map();
    const groupById = new Map();
    const pkgByPath = new Map();

    function collectItems(dirNode, parentGroupId) {
      const children = [];
      for (const sub of dirNode.dirsList) {
        pkgByPath.set(sub.id, sub);
        if (isExpandedDir(sub)) {
          const gid = `grp:${sub.id}`;
          const groupNode = {
            kind: "group",
            id: gid,
            pkgPath: sub.id,
            label: sub.label,
            fileCount: sub.fileCount,
            stats: sub.stats,
            internalEdges: 0,
            children: [],
          };
          groupById.set(gid, groupNode);
          groupNode.children = collectItems(sub, gid);
          if (groupNode.children.length) children.push(groupNode);
        } else {
          const pid = `pkg:${sub.id}`;
          const pkgLeaf = {
            kind: "package",
            id: pid,
            pkgPath: sub.id,
            label: sub.label,
            fileCount: sub.fileCount,
            stats: sub.stats,
            status: packageCardStatus(sub.stats),
            internalEdges: 0,
            allPaths: sub.allPaths,
            width: 232,
            height: 74,
            parentGroupId,
          };
          leafById.set(pid, pkgLeaf);
          for (const p of sub.allPaths) visibleOwner.set(p, pid);
          children.push(pkgLeaf);
        }
      }
      for (const fileNode of dirNode.files) {
        const fid = `file:${fileNode.path}`;
        const fileName = fileNode.path.split("/").pop();
        const fileLeaf = {
          kind: "file",
          id: fid,
          path: fileNode.path,
          label: fileName,
          node: fileNode,
          status: fileNode.status,
          width: 218,
          height: 66,
          parentGroupId,
        };
        leafById.set(fid, fileLeaf);
        visibleOwner.set(fileNode.path, fid);
        children.push(fileLeaf);
      }
      return children;
    }

    let rootItems = collectItems(tree, null);

    // Aggregate bundle edges across visible leaf owners
    const bundleMap = new Map();
    for (const edge of keptEdges) {
      const u = visibleOwner.get(edge.source);
      const v = visibleOwner.get(edge.target);
      if (!u || !v) continue;
      if (u === v) {
        const owner = leafById.get(u);
        if (owner) owner.internalEdges += 1;
        continue;
      }
      const key = `${u}|${v}`;
      let bundle = bundleMap.get(key);
      if (!bundle) {
        bundle = { key, source: u, target: v, items: [] };
        bundleMap.set(key, bundle);
      }
      bundle.items.push(edge);
    }

    let bundles = [...bundleMap.values()].map((b) => ({
      ...b,
      weight: b.items.length,
      typeOnly: b.items.every((item) => item.typeOnly),
      status: aggregateBundleStatus(b.items),
    }));

    const { cycleNodes, cycleEdgeKeys } = tarjanCycles([...leafById.keys()], bundles);

    let allowedLeaves = null;
    if (gs.cyclesOnly) {
      allowedLeaves = new Set(cycleNodes);
      bundles = bundles.filter((b) => cycleEdgeKeys.has(b.key));
    }

    if (gs.focusOnly && gs.focusAnchor) {
      const anc = gs.focusAnchor;
      const focusSeeds = new Set();
      if (anc.type === "node") {
        if (leafById.has(anc.key)) {
          focusSeeds.add(anc.key);
        } else if (groupById.has(anc.key)) {
          const grp = pkgByPath.get(groupById.get(anc.key).pkgPath);
          if (grp) {
            for (const p of grp.allPaths) {
              const ownerId = visibleOwner.get(p);
              if (ownerId) focusSeeds.add(ownerId);
            }
          }
        } else if (anc.key.startsWith("file:")) {
          const ownerId = visibleOwner.get(anc.key.slice(5));
          if (ownerId) focusSeeds.add(ownerId);
        }
      } else if (anc.type === "edge") {
        const b = bundles.find((item) => item.key === anc.key);
        if (b) {
          focusSeeds.add(b.source);
          focusSeeds.add(b.target);
        }
      }
      if (focusSeeds.size) {
        const { allowed: nextAllowed, matchedKeys } = collectFocusSubgraph(
          focusSeeds,
          bundles,
          gs.focusDirection,
          gs.focusHops
        );
        allowedLeaves = allowedLeaves
          ? new Set([...allowedLeaves].filter((id) => nextAllowed.has(id)))
          : nextAllowed;
        bundles = bundles.filter((b) => matchedKeys.has(b.key));
      }
    }

    if (allowedLeaves) {
      const prune = (items) =>
        items
          .map((item) => {
            if (item.kind === "group") {
              const kept = prune(item.children);
              if (!kept.length) return null;
              const visibleFileCount = kept.reduce(
                (sum, c) => sum + (c.kind === "group" ? c.visibleFileCount : c.kind === "package" ? c.fileCount : 1),
                0
              );
              return { ...item, children: kept, visibleFileCount };
            }
            return allowedLeaves.has(item.id) ? item : null;
          })
          .filter(Boolean);
      rootItems = prune(rootItems);
      bundles = bundles.filter((b) => allowedLeaves.has(b.source) && allowedLeaves.has(b.target));
    }

    const visibleLeafCount = [...leafById.keys()].filter((id) => !allowedLeaves || allowedLeaves.has(id)).length;

    return {
      rootItems,
      bundles,
      leafById,
      groupById,
      bundleByKey: new Map(bundles.map((b) => [b.key, b])),
      cycleNodes,
      cycleEdgeKeys,
      visibleLeafCount,
      keptModuleCount: keptNodes.length,
      hiddenTestCount,
      hiddenTypeOnlyCount,
      externalEdgeCount,
    };
  }

  function formatAnchorLabel(anchor) {
    if (!anchor) return "";
    if (anchor.type === "edge") return anchor.key.split("|").map((p) => p.split("/").pop()).join(" → ");
    const raw = anchor.key.replace(/^(file|pkg|grp):/, "");
    const parts = raw.split("/");
    return parts.length > 2 ? parts.slice(-2).join("/") : raw;
  }

  function updateGraphToolbar(sceneData) {
    const gs = state.graph;
    const hasManualDepth = gs.expanded.size > 0 || gs.collapsed.size > 0;
    document.querySelectorAll("[data-depth]").forEach((btn) => {
      const d = btn.dataset.depth;
      const active =
        !hasManualDepth && (gs.depth === d || (gs.depth === "auto" && gs.resolvedDepth === d));
      btn.setAttribute("aria-pressed", String(active));
    });
    const hiddenTests = sceneData?.hiddenTestCount || 0;
    const testBtn = $("toggle-tests");
    testBtn.setAttribute("aria-pressed", String(Boolean(gs.hideTests)));
    testBtn.textContent = hiddenTests ? `Hide tests (${hiddenTests})` : "Hide tests";
    testBtn.disabled = hiddenTests === 0 && !gs.hideTests;

    const hiddenTypeOnly = sceneData?.hiddenTypeOnlyCount || 0;
    const typeBtn = $("toggle-typeonly");
    typeBtn.setAttribute("aria-pressed", String(gs.hideTypeOnly));
    typeBtn.textContent = hiddenTypeOnly ? `Hide TYPE_CHECKING (${hiddenTypeOnly})` : "Hide TYPE_CHECKING";
    typeBtn.disabled = hiddenTypeOnly === 0 && !gs.hideTypeOnly;

    const cycleCount = sceneData?.cycleNodes.size || 0;
    const cycleBtn = $("toggle-cycles");
    cycleBtn.setAttribute("aria-pressed", String(gs.cyclesOnly));
    cycleBtn.textContent = cycleCount ? `Cycles only (${cycleCount})` : "Cycles only";
    cycleBtn.disabled = cycleCount === 0 && !gs.cyclesOnly;

    $("status-filter").hidden = !state.model?.compare;
    $("focus-toggle").setAttribute("aria-pressed", String(gs.focusOnly));
    $("focus-direction").hidden = !gs.focusOnly;
    $("focus-direction").value = gs.focusDirection;
    $("focus-hops").hidden = !gs.focusOnly;
    $("focus-hops").value = gs.focusHops;

    const anchorPill = $("focus-anchor-pill");
    if (gs.focusOnly && gs.focusAnchor) {
      anchorPill.hidden = false;
      $("focus-anchor-label").textContent = `Focus: ${formatAnchorLabel(gs.focusAnchor)}`;
    } else {
      anchorPill.hidden = true;
    }

    const drillbar = $("graph-drillbar");
    const bc = $("graph-breadcrumb");
    const extBadge = $("graph-drill-external");
    bc.replaceChildren();
    if (!gs.drillPath) {
      drillbar.hidden = true;
      extBadge.hidden = true;
    } else {
      drillbar.hidden = false;
      const parts = gs.drillPath.split("/");
      const crumbs = [{ label: "All", path: "" }];
      parts.forEach((part, idx) => crumbs.push({ label: part, path: parts.slice(0, idx + 1).join("/") }));
      crumbs.forEach((c, idx) => {
        if (idx > 0) bc.appendChild(element("span", "crumb-sep", "/"));
        const btn = element("button", "crumb-btn", c.label);
        btn.type = "button";
        if (idx === crumbs.length - 1) btn.setAttribute("aria-current", "page");
        btn.addEventListener("click", () => {
          if (c.path === gs.drillPath) return;
          gs.drillPath = c.path;
          gs.selected = null;
          gs.focusAnchor = null;
          viewports.graph.fitted = false;
          renderGraph(true);
        });
        bc.appendChild(btn);
      });
      const extCount = sceneData?.externalEdgeCount || 0;
      if (extCount > 0) {
        extBadge.textContent = `${plural(extCount, "external edge")} hidden`;
        extBadge.hidden = false;
      } else {
        extBadge.hidden = true;
      }
    }

    const scaleHint = $("graph-scale-hint");
    if (sceneData && sceneData.visibleLeafCount >= 50 && !gs.focusOnly && !gs.scaleHintDismissed) {
      $("graph-scale-hint-text").textContent =
        `Showing ${sceneData.visibleLeafCount} nodes · Cmd+click a node (F) or drill into a package (↘) to narrow down`;
      scaleHint.hidden = false;
    } else {
      scaleHint.hidden = true;
    }

    const emptyTitle = $("graph-empty-title");
    const emptyDesc = $("graph-empty-desc");
    if (gs.cyclesOnly && (!sceneData || !sceneData.rootItems.length)) {
      emptyTitle.textContent = "No dependency cycles.";
      emptyDesc.textContent = "No circular imports in the current scope.";
    } else {
      emptyTitle.textContent = "No modules to show.";
      emptyDesc.textContent = "Loosen the search or filters, or show tests.";
    }

    if (sceneData) {
      const hint = gs.focusOnly && !gs.focusAnchor ? " · Cmd+click or double-click to pick a focus" : "";
      $("graph-summary").textContent = `${sceneData.visibleLeafCount} shown (${plural(sceneData.keptModuleCount, "module")}) · ${plural(sceneData.bundles.length, "edge")}${hint}`;
    }
    syncUrlHash();
  }

  function toElkGraphNode(item) {
    if (item.kind === "group") {
      return {
        id: item.id,
        layoutOptions: {
          "elk.padding": "[top=40,left=18,bottom=18,right=18]",
        },
        children: item.children.map(toElkGraphNode),
      };
    }
    return { id: item.id, width: item.width, height: item.height };
  }

  function collectElkPositions(elkNode, offsetX, offsetY, outNodes) {
    const absX = offsetX + (elkNode.x || 0);
    const absY = offsetY + (elkNode.y || 0);
    if (elkNode.id !== "root") {
      outNodes.set(elkNode.id, {
        x: absX,
        y: absY,
        width: elkNode.width || 0,
        height: elkNode.height || 0,
      });
    }
    for (const child of elkNode.children || []) {
      collectElkPositions(child, absX, absY, outNodes);
    }
  }

  function buildSectionPath(sections, offsetX, offsetY) {
    if (!sections || !sections.length) return { d: "", mid: { x: 0, y: 0 }, minX: 0, minY: 0, maxX: 0, maxY: 0 };
    const pts = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const pushPt = (x, y) => {
      pts.push({ x, y });
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    };
    for (const s of sections) {
      pushPt(s.startPoint.x + offsetX, s.startPoint.y + offsetY);
      for (const b of s.bendPoints || []) {
        pushPt(b.x + offsetX, b.y + offsetY);
      }
      pushPt(s.endPoint.x + offsetX, s.endPoint.y + offsetY);
    }
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) {
      d += ` L ${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}`;
    }
    const midIdx = Math.floor(pts.length / 2);
    const a = pts[Math.max(0, midIdx - 1)];
    const b = pts[midIdx];
    return { d, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, minX, minY, maxX, maxY };
  }

  function findEdgeTagAnchor(sections, offsetX, offsetY, lblRect, tagsW) {
    if (!sections || !sections.length) return null;
    const segs = [];
    for (let si = 0; si < sections.length; si++) {
      const s = sections[si];
      const pts = [s.startPoint, ...(s.bendPoints || []), s.endPoint].map((p) => ({
        x: p.x + offsetX,
        y: p.y + offsetY,
      }));
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        if (Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5) continue;
        segs.push({
          a,
          b,
          isHoriz: Math.abs(a.y - b.y) < 1,
          isVert: Math.abs(a.x - b.x) < 1,
          isEnd: si === sections.length - 1 && i === pts.length - 2,
        });
      }
    }
    if (!segs.length) return null;
    if (!lblRect) {
      let best = segs[0];
      let bestLen = -1;
      for (const seg of segs) {
        const len = Math.hypot(seg.b.x - seg.a.x, seg.b.y - seg.a.y);
        if (len > bestLen) {
          bestLen = len;
          best = seg;
        }
      }
      return { left: (best.a.x + best.b.x) / 2 - tagsW / 2, y: (best.a.y + best.b.y) / 2 - TAG_HEIGHT / 2 };
    }
    const cx = lblRect.x + lblRect.width / 2;
    const cy = lblRect.y + lblRect.height / 2;
    let best = segs[0];
    let bestDist2 = Infinity;
    let bestPt = { x: cx, y: cy };
    for (const seg of segs) {
      const dx = seg.b.x - seg.a.x;
      const dy = seg.b.y - seg.a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((cx - seg.a.x) * dx + (cy - seg.a.y) * dy) / len2)) : 0;
      const px = seg.a.x + t * dx;
      const py = seg.a.y + t * dy;
      const d2 = (cx - px) * (cx - px) + (cy - py) * (cy - py);
      if (d2 < bestDist2) {
        bestDist2 = d2;
        best = seg;
        bestPt = { x: px, y: py };
      }
    }
    const { a, b } = best;
    if (best.isHoriz) {
      const minX = Math.min(a.x, b.x);
      const maxX = Math.max(a.x, b.x);
      const lo = minX + (b.x >= a.x ? 6 : best.isEnd ? 14 : 6);
      const hi = maxX - (b.x >= a.x ? (best.isEnd ? 14 : 6) : 6);
      const x = hi - lo >= tagsW ? Math.max(lo + tagsW / 2, Math.min(hi - tagsW / 2, cx)) : (lo + hi) / 2;
      return { left: x - tagsW / 2, y: a.y - TAG_HEIGHT / 2 };
    }
    if (best.isVert) {
      const minY = Math.min(a.y, b.y);
      const maxY = Math.max(a.y, b.y);
      const topBound = minY + (b.y >= a.y ? 6 : best.isEnd ? 14 : 6);
      const botBound = maxY - (b.y >= a.y ? (best.isEnd ? 14 : 6) : 6);
      if (topBound <= lblRect.y - TAG_HEIGHT - 4) {
        return { left: a.x - tagsW / 2, y: lblRect.y - TAG_HEIGHT - 4 };
      }
      if (lblRect.y + lblRect.height + 4 + TAG_HEIGHT <= botBound) {
        return { left: a.x - tagsW / 2, y: lblRect.y + lblRect.height + 4 };
      }
      return {
        left: cx >= a.x ? a.x - 4 - tagsW : a.x + 4,
        y: cy - TAG_HEIGHT / 2,
      };
    }
    return { left: bestPt.x - tagsW / 2, y: bestPt.y - TAG_HEIGHT / 2 };
  }

  const ARROWS = {
    normal: ["#6b899c", "solid"],
    added: ["#63d8d3", "solid"],
    modified: ["#f5c86b", "solid"],
    removed: ["#ff8f82", "hollow"],
    indirect: ["#a9c4dc", "chevron"],
    unknown: ["#8a99aa", "solid"],
    typeonly: ["#5e7b91", "chevron"],
    cycle: ["#e879c8", "solid"],
    select: ["#eef5fc", "solid"],
    active: ["#63d8d3", "solid"],
    out: ["#dce8f5", "solid"],
    incoming: ["#aa9cff", "solid"],
    moved: ["#aa9cff", "solid"],
  };

  function arrowFor(key) {
    const name = key?.startsWith("diagram-") ? key.slice("diagram-".length) : key;
    return name && name in ARROWS ? name : "normal";
  }

  function arrowPath(shape, color) {
    if (shape === "solid") return { d: "M 0 1 L 9 5 L 0 9 z", fill: color };
    const outline = { stroke: color, "stroke-width": "1.4", "stroke-linejoin": "round" };
    return shape === "hollow"
      ? { d: "M 1 1.6 L 8.4 5 L 1 8.4 z", fill: "#0b1118", ...outline }
      : { d: "M 1.5 1.5 L 8.5 5 L 1.5 8.5", fill: "none", ...outline };
  }

  function makeMarkerDefs(prefix) {
    const defs = svgElement("defs");
    for (const [name, [color, shape]] of Object.entries(ARROWS)) {
      const marker = svgElement("marker", {
        id: `${prefix}-arrow-${name}`,
        viewBox: "0 0 10 10",
        markerUnits: "userSpaceOnUse",
        refX: "8.5",
        refY: "5",
        markerWidth: "10",
        markerHeight: "10",
        orient: "auto",
      });
      marker.appendChild(svgElement("path", arrowPath(shape, color)));
      defs.appendChild(marker);
    }
    return defs;
  }

  function setLineArrow(line, prefix, active) {
    const base = line.dataset.arrow;
    line.setAttribute("marker-end", `url(#${prefix}-arrow-${active && base === "normal" ? "select" : base})`);
  }

  const TAG_HEIGHT = 15;

  function tagWidth(text) {
    return Math.round(estimateTextWidth(text, 5.6) + 10);
  }

  function appendTag(parent, x, y, text, cls = "", anchor = "start") {
    const width = tagWidth(text);
    const left = anchor === "end" ? x - width : anchor === "middle" ? x - width / 2 : x;
    const tag = svgElement("g", { class: `mk-tag ${cls}`.trim(), transform: `translate(${left}, ${y})` });
    tag.appendChild(svgElement("rect", { width, height: String(TAG_HEIGHT), rx: String(TAG_HEIGHT / 2) }));
    svgText(tag, width / 2, 10.8, text, "", { "text-anchor": "middle" });
    parent.appendChild(tag);
    return width;
  }

  function appendRings(parent, width, height, radius, withOuter = false) {
    parent.appendChild(
      svgElement("rect", { class: "mk-ring", x: -4, y: -4, width: width + 8, height: height + 8, rx: radius + 4 })
    );
    if (withOuter) {
      parent.appendChild(
        svgElement("rect", { class: "mk-ring-outer", x: -8, y: -8, width: width + 16, height: height + 16, rx: radius + 8 })
      );
    }
  }

  async function renderGraph(forceFit = false, centerNodeKey = null, preserveAnchor = null) {
    const svg = $("graph-svg");
    const gs = state.graph;
    if (!state.model) return;
    gs.hover = null;
    gs.suppressHoverUntilMove = true;
    const gen = ++gs.renderGen;
    const sceneData = buildGraphSceneData();
    updateGraphToolbar(sceneData);

    if (!sceneData || !sceneData.rootItems.length) {
      svg.replaceChildren();
      $("graph-empty").hidden = false;
      gs.layout = null;
      renderGraphInspector();
      return;
    }
    $("graph-empty").hidden = true;

    const layoutCacheKey = `g|${state.modelVersion}|${gs.status}|${graphLayoutSignature()}`;
    let laidOut = elkCacheGet(layoutCacheKey);
    if (!laidOut) {
      const layoutOptions = {
        "elk.algorithm": "layered",
        "elk.direction": "RIGHT",
        "elk.hierarchyHandling": "INCLUDE_CHILDREN",
        "elk.edgeRouting": "ORTHOGONAL",
        "elk.layered.spacing.nodeNodeBetweenLayers": "60",
        "elk.spacing.nodeNode": "26",
        "elk.layered.spacing.edgeNodeBetweenLayers": "24",
        "elk.separateConnectedComponents": "true",
      };
      if (sceneData.leafById.size > 60 || sceneData.bundles.length > 200) {
        layoutOptions["elk.layered.thoroughness"] = "3";
      }
      const elkInput = {
        id: "root",
        layoutOptions,
        children: sceneData.rootItems.map(toElkGraphNode),
        edges: sceneData.bundles.map((b) => ({
          id: b.key,
          sources: [b.source],
          targets: [b.target],
        })),
      };

      try {
        laidOut = await runElkLayout(elkInput);
      } catch (_err) {
        // Fallback without hierarchy if ELK rejects edge configuration
        const visibleIds = new Set();
        const collectIds = (items) => {
          for (const item of items) {
            if (item.kind === "group") collectIds(item.children);
            else visibleIds.add(item.id);
          }
        };
        collectIds(sceneData.rootItems);
        const flatChildren = [];
        for (const id of visibleIds) {
          const leaf = sceneData.leafById.get(id);
          if (leaf) flatChildren.push({ id: leaf.id, width: leaf.width, height: leaf.height });
        }
        laidOut = await runElkLayout({
          id: "root",
          layoutOptions: { "elk.algorithm": "layered", "elk.direction": "RIGHT" },
          children: flatChildren,
          edges: elkInput.edges,
        });
      }
      if (gen !== gs.renderGen || !laidOut) return;
      elkCacheSet(layoutCacheKey, laidOut);
    }

    const nodePositions = new Map();
    collectElkPositions(laidOut, 0, 0, nodePositions);
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    for (const pos of nodePositions.values()) {
      if (pos.x < bMinX) bMinX = pos.x;
      if (pos.y < bMinY) bMinY = pos.y;
      if (pos.x + pos.width > bMaxX) bMaxX = pos.x + pos.width;
      if (pos.y + pos.height > bMaxY) bMaxY = pos.y + pos.height;
    }
    const sceneBounds =
      bMinX < Infinity
        ? { x: bMinX, y: bMinY, width: Math.max(100, bMaxX - bMinX), height: Math.max(80, bMaxY - bMinY) }
        : { x: 0, y: 0, width: laidOut.width || 900, height: laidOut.height || 600 };

    const outBundles = new Map();
    const inBundles = new Map();
    for (const b of sceneData.bundles) {
      let outList = outBundles.get(b.source);
      if (!outList) {
        outList = [];
        outBundles.set(b.source, outList);
      }
      outList.push(b);
      let inList = inBundles.get(b.target);
      if (!inList) {
        inList = [];
        inBundles.set(b.target, inList);
      }
      inList.push(b);
    }
    const groupLeaves = new Map();
    const leafAncestors = new Map();
    function indexHierarchy(items, ancestors) {
      const collected = [];
      for (const item of items) {
        if (item.kind === "group") {
          const nextAncestors = [...ancestors, item.id];
          const desc = indexHierarchy(item.children, nextAncestors);
          groupLeaves.set(item.id, desc);
          for (const lid of desc) collected.push(lid);
        } else {
          leafAncestors.set(item.id, ancestors);
          collected.push(item.id);
        }
      }
      return collected;
    }
    indexHierarchy(sceneData.rootItems, []);

    const cullItems = [];
    const nodeEls = new Map();
    const groupEls = new Map();
    const edgeEls = new Map();

    svg.replaceChildren(makeMarkerDefs("graph"));
    const scene = svgElement("g", { class: "canvas-scene" });
    const groupLayer = svgElement("g", { class: "group-layer" });
    const edgeLayer = svgElement("g", { class: "edge-layer" });
    const nodeLayer = svgElement("g", { class: "node-layer" });

    gs.layout = {
      sceneData,
      nodePositions,
      bounds: sceneBounds,
      cullItems,
      cullWindow: null,
      outBundles,
      inBundles,
      groupLeaves,
      leafAncestors,
      sceneEl: scene,
      edgeLayerEl: edgeLayer,
      nodeEls,
      groupEls,
      edgeEls,
      litState: {
        active: false,
        anchorSig: "",
        focusKey: null,
        selectedNode: null,
        hoverNode: null,
        selectedEdge: null,
        hoverEdge: null,
        nodes: new Set(),
        groups: new Set(),
        edges: new Set(),
      },
    };

    // Render expanded compound groups in tree order (parents before children)
    function drawGroups(items) {
      for (const item of items) {
        if (item.kind !== "group") continue;
        const pos = nodePositions.get(item.id);
        if (pos) {
          const g = svgElement("g", {
            class: "pkg-group",
            transform: `translate(${pos.x}, ${pos.y})`,
            "data-graph-type": "node",
            "data-graph-key": item.id,
          });
          g.appendChild(
            svgElement("rect", {
              class: "pkg-group-box",
              x: "0",
              y: "0",
              width: pos.width,
              height: pos.height,
              rx: "10",
            })
          );
          g.appendChild(
            svgElement("rect", {
              class: "pkg-group-header",
              x: "1",
              y: "1",
              width: Math.max(0, pos.width - 2),
              height: "28",
              rx: "9",
              "data-interactive": "true",
            })
          );
          const countLabel =
            item.visibleFileCount !== undefined && item.visibleFileCount !== item.fileCount
              ? `${item.visibleFileCount}/${item.fileCount}`
              : `${item.fileCount}`;
          svgText(
            g,
            12,
            19,
            `${truncate(item.label, Math.max(12, Math.floor((pos.width - 80) / 7)))} (${countLabel})`,
            "pkg-group-title"
          );
          const colBtn = svgElement("g", {
            class: "pkg-group-btn",
            transform: `translate(${Math.max(10, pos.width - 54)}, 5)`,
            "data-interactive": "true",
            "data-pkg-toggle": item.pkgPath,
            "data-pkg-action": "collapse",
          });
          colBtn.appendChild(svgElement("rect", { width: "20", height: "18", rx: "4" }));
          svgText(colBtn, 10, 13, "−", "", { "text-anchor": "middle" });
          const colTip = svgElement("title");
          colTip.textContent = "Collapse package";
          colBtn.appendChild(colTip);
          g.appendChild(colBtn);
          const drillBtn = svgElement("g", {
            class: "pkg-group-btn",
            transform: `translate(${Math.max(32, pos.width - 30)}, 5)`,
            "data-interactive": "true",
            "data-pkg-drill": item.pkgPath,
          });
          drillBtn.appendChild(svgElement("rect", { width: "22", height: "18", rx: "4" }));
          svgText(drillBtn, 11, 13, "↘", "", { "text-anchor": "middle" });
          const drillTip = svgElement("title");
          drillTip.textContent = "Show only this package (drill down)";
          drillBtn.appendChild(drillTip);
          g.appendChild(drillBtn);
          groupLayer.appendChild(g);
          groupEls.set(item.id, g);
          cullItems.push({ el: g, minX: pos.x - 4, minY: pos.y - 4, maxX: pos.x + pos.width + 4, maxY: pos.y + pos.height + 4, hidden: false });
        }
        drawGroups(item.children);
      }
    }
    drawGroups(sceneData.rootItems);

    // Render bundle edges
    for (const edge of laidOut.edges || []) {
      const bundle = sceneData.bundleByKey.get(edge.id);
      if (!bundle) continue;
      const containerPos = edge.container && edge.container !== "root" ? nodePositions.get(edge.container) : null;
      const ox = containerPos ? containerPos.x : 0;
      const oy = containerPos ? containerPos.y : 0;
      const { d, mid, minX, minY, maxX, maxY } = buildSectionPath(edge.sections, ox, oy);
      if (!d) continue;

      const isCycle = sceneData.cycleEdgeKeys.has(bundle.key);
      const isSelected = isGraphSelected("edge", bundle.key);
      const changed = bundle.status !== "same";
      const baseMarker = changed ? bundle.status : isCycle ? "cycle" : bundle.typeOnly ? "typeonly" : "normal";
      const markerKind = isSelected && !changed ? "select" : baseMarker;
      const strokeWidth = (1.4 + Math.min(4.2, Math.log2(bundle.weight) * 1.1)).toFixed(2);

      const classes = ["g-edge", MARKS[bundle.status].cls];
      if (bundle.typeOnly) classes.push(MARKS.typeonly.cls);
      if (isCycle) classes.push(MARKS.cycle.cls);
      if (isSelected) classes.push("is-selected");
      const g = svgElement("g", {
        class: classes.join(" "),
        "data-graph-type": "edge",
        "data-graph-key": bundle.key,
        "data-interactive": "true",
      });
      g.appendChild(svgElement("path", { d, class: "g-edge-hit", tabindex: "0", role: "button", "aria-label": `${plural(bundle.weight, "import")} from ${bundle.source} to ${bundle.target}` }));
      const lineEl = svgElement("path", {
        d,
        class: "g-edge-line",
        style: `--w:${strokeWidth}px`,
        "marker-end": `url(#graph-arrow-${markerKind})`,
      });
      g.appendChild(lineEl);
      let tagX = mid.x - 8;
      if (bundle.weight > 1) {
        const label = String(bundle.weight);
        const bw = Math.max(20, label.length * 8 + 10);
        g.appendChild(svgElement("rect", { class: "g-weight-box", x: mid.x - bw / 2, y: mid.y - 9, width: bw, height: 18, rx: "9" }));
        svgText(g, mid.x, mid.y + 3.5, label, "g-weight-text", { "text-anchor": "middle" });
        tagX = mid.x + bw / 2 + 4;
      }
      if (bundle.status === "unknown") tagX += appendTag(g, tagX, mid.y - 7.5, MARKS.unknown.glyph) + 3;
      if (isCycle) appendTag(g, tagX, mid.y - 7.5, MARKS.cycle.glyph, MARKS.cycle.tag);
      edgeLayer.appendChild(g);
      edgeEls.set(bundle.key, { g, line: lineEl, changed, baseMarker, marker: markerKind });
      cullItems.push({ el: g, minX: minX - 24, minY: minY - 24, maxX: maxX + 24, maxY: maxY + 24, hidden: false });
    }

    // Render leaf nodes (collapsed packages and files)
    function drawLeaves(items) {
      for (const item of items) {
        if (item.kind === "group") {
          drawLeaves(item.children);
          continue;
        }
        const pos = nodePositions.get(item.id);
        if (!pos) continue;
        const isCycle = sceneData.cycleNodes.has(item.id);
        const isSelected = isGraphSelected("node", item.id);
        const g = svgElement("g", {
          class: `g-node ${MARKS[item.status].cls}${isCycle ? ` ${MARKS.cycle.cls}` : ""}${isSelected ? " is-selected" : ""}`,
          transform: `translate(${pos.x}, ${pos.y})`,
          tabindex: "0",
          role: "button",
          "data-graph-type": "node",
          "data-graph-key": item.id,
          "data-interactive": "true",
          "aria-label": `${item.label}`,
        });

        const statusGlyph = state.model.compare ? MARKS[item.status].glyph : "";
        const appendStatus = (cx) => {
          g.appendChild(svgElement("circle", { class: statusGlyph ? "g-status-badge" : "g-status-dot", cx, cy: "18", r: statusGlyph ? "6.5" : "4" }));
          if (statusGlyph) svgText(g, cx, 21.5, statusGlyph, "g-status-glyph", { "text-anchor": "middle" });
        };
        if (item.kind === "package") {
          appendRings(g, item.width, item.height, 8, true);
          g.appendChild(svgElement("rect", { class: "pkg-card-rect", x: "0", y: "0", width: item.width, height: item.height, rx: "8" }));
          appendStatus(14);
          svgText(g, 25, 22, truncate(item.label, 21), "g-node-title");
          const expBtn = svgElement("g", {
            class: "g-node-badge",
            transform: `translate(${item.width - 30}, 10)`,
            "data-interactive": "true",
            "data-pkg-toggle": item.pkgPath,
            "data-pkg-action": "expand",
          });
          expBtn.appendChild(svgElement("rect", { class: "g-node-badge", width: "20", height: "18", rx: "4" }));
          svgText(expBtn, 10, 13, "+", "g-node-badge-text", { "text-anchor": "middle" });
          const expTip = svgElement("title");
          expTip.textContent = "Expand in place";
          expBtn.appendChild(expTip);
          g.appendChild(expBtn);
          const diffSummary =
            state.model.compare && (item.stats.added || item.stats.modified || item.stats.removed)
              ? ` · +${item.stats.added} ~${item.stats.modified} -${item.stats.removed}`
              : "";
          svgText(g, 13, 44, `${item.fileCount} files${diffSummary}`, "g-node-meta");
          svgText(
            g,
            13,
            60,
            item.internalEdges ? `${plural(item.internalEdges, "internal edge")} · + expand` : "Package · + expand / double-click",
            "g-node-doc"
          );
        } else {
          const n = item.node;
          const active = n.current || n.base || {};
          const symCount = Object.keys(asRecord(active.symbols)).length;
          appendRings(g, item.width, item.height, 7, true);
          g.appendChild(svgElement("rect", { class: "file-card-rect", x: "0", y: "0", width: item.width, height: item.height, rx: "7" }));
          appendStatus(13);
          svgText(g, 23, 22, truncate(item.label, 21), "g-node-title");
          const changeText = (item.status === "modified" && symbolChangeSummary(n.symbolCounts)) || statusLabel(item.status);
          svgText(g, 13, 41, `${n.parseError ? "—" : symCount} symbols${state.model.compare ? ` · ${changeText}` : ""}`, "g-node-meta");
          svgText(g, 13, 56, truncate(asText(active.doc, "No docstring"), 27), "g-node-doc");
          if (n.parseError) {
            g.appendChild(svgElement("rect", { class: "g-parse-badge", x: item.width - 78, y: 31, width: "68", height: "15", rx: "7.5" }));
            svgText(g, item.width - 44, 41.5, "Parse error", "g-parse-badge-text", { "text-anchor": "middle" });
          }
        }
        let tagRight = item.width - 8;
        if (gs.focusOnly && gs.focusAnchor?.type === "node" && gs.focusAnchor.key === item.id) {
          tagRight -= appendTag(g, tagRight, -8, MARKS.focus.glyph, MARKS.focus.tag, "end") + 4;
        }
        if (isCycle) appendTag(g, tagRight, -8, MARKS.cycle.glyph, MARKS.cycle.tag, "end");
        const title = svgElement("title");
        title.textContent = item.kind === "package" ? item.pkgPath : item.path;
        g.appendChild(title);
        nodeLayer.appendChild(g);
        nodeEls.set(item.id, g);
        cullItems.push({ el: g, minX: pos.x - 4, minY: pos.y - 4, maxX: pos.x + item.width + 4, maxY: pos.y + item.height + 4, hidden: false });
      }
    }
    drawLeaves(sceneData.rootItems);

    scene.append(groupLayer, edgeLayer, nodeLayer);
    svg.appendChild(scene);
    viewports.graph.setScene(scene, laidOut.width || 900, laidOut.height || 600, forceFit, sceneBounds);
    if (centerNodeKey) {
      const pos = nodePositions.get(centerNodeKey);
      if (pos) viewports.graph.centerOn(pos.x, pos.y, pos.width, pos.height);
      else viewports.graph.fit();
    } else if (preserveAnchor) {
      const newPos = nodePositions.get(preserveAnchor.key);
      const stageW = viewports.graph.stageW || 0;
      const stageH = viewports.graph.stageH || 0;
      if (newPos && stageW > 0 && stageH > 0) {
        const cx = newPos.x + newPos.width / 2;
        const cy = newPos.y + newPos.height / 2;
        viewports.graph.x = preserveAnchor.screenX - cx * viewports.graph.scale;
        viewports.graph.y = preserveAnchor.screenY - cy * viewports.graph.scale;
        viewports.graph.fitted = true;
        viewports.graph.apply();

        if (gs.focusOnly) {
          const left = viewports.graph.x + sceneBounds.x * viewports.graph.scale;
          const top = viewports.graph.y + sceneBounds.y * viewports.graph.scale;
          const right = left + sceneBounds.width * viewports.graph.scale;
          const bottom = top + sceneBounds.height * viewports.graph.scale;
          if (left < 8 || top < 8 || right > stageW - 8 || bottom > stageH - 8) {
            viewports.graph.fit();
          }
        } else {
          const left = viewports.graph.x + newPos.x * viewports.graph.scale;
          const top = viewports.graph.y + newPos.y * viewports.graph.scale;
          const right = left + newPos.width * viewports.graph.scale;
          const bottom = top + newPos.height * viewports.graph.scale;
          if (left < 16 || top < 16 || right > stageW - 16 || bottom > stageH - 16) {
            viewports.graph.centerOn(newPos.x, newPos.y, newPos.width, newPos.height);
          }
        }
      } else {
        viewports.graph.fit();
      }
    } else if (forceFit && !viewports.graph.fitted) {
      requestAnimationFrame(() => {
        if (gen === gs.renderGen) viewports.graph.fit();
      });
    }
    updateGraphSelectionClasses();
    renderGraphInspector();
    renderGraphMinimap();
    updateGraphSemanticZoom();
    updateGraphViewportCulling(true);
  }

  function updateGraphSemanticZoom() {
    const svg = $("graph-svg");
    if (!svg) return;
    const scale = viewports.graph.scale;
    svg.classList.toggle("is-zoom-far", scale < 0.38);
    svg.classList.toggle("is-zoom-overview", scale < 0.2);
  }

  function updateGraphViewportCulling(force = false) {
    const layout = state.graph.layout;
    if (!layout || !layout.cullItems || layout.cullItems.length <= 80) return;
    const vp = viewports.graph;
    const stageW = vp.stageW;
    const stageH = vp.stageH;
    if (!stageW || !stageH || vp.scale <= 0) return;
    const vx1 = -vp.x / vp.scale;
    const vy1 = -vp.y / vp.scale;
    const vx2 = vx1 + stageW / vp.scale;
    const vy2 = vy1 + stageH / vp.scale;
    const win = layout.cullWindow;
    if (!force && win && vx1 >= win.x1 && vy1 >= win.y1 && vx2 <= win.x2 && vy2 <= win.y2) {
      return;
    }
    const vw = vx2 - vx1;
    const vh = vy2 - vy1;
    const marginX = Math.max(240, vw * 0.5);
    const marginY = Math.max(180, vh * 0.5);
    const wx1 = vx1 - marginX;
    const wy1 = vy1 - marginY;
    const wx2 = vx2 + marginX;
    const wy2 = vy2 + marginY;
    layout.cullWindow = { x1: wx1, y1: wy1, x2: wx2, y2: wy2 };
    const activeEl = document.activeElement;
    const items = layout.cullItems;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const visible =
        (item.maxX >= wx1 && item.minX <= wx2 && item.maxY >= wy1 && item.minY <= wy2) ||
        item.el === activeEl;
      const nextHidden = !visible;
      if (nextHidden !== item.hidden) {
        item.hidden = nextHidden;
        item.el.classList.toggle("g-culled", nextHidden);
      }
    }
  }

  function renderGraphMinimap() {
    const gs = state.graph;
    const box = $("graph-minimap");
    const svg = $("graph-minimap-svg");
    if (!box || !svg) return;
    const layout = gs.layout;
    if (!layout || !layout.nodePositions.size) {
      box.hidden = true;
      gs.minimapBounds = null;
      svg.replaceChildren();
      return;
    }
    const b = layout.bounds;
    const pad = 24;
    const bounds = {
      minX: b.x - pad,
      minY: b.y - pad,
      width: Math.max(100, b.width + pad * 2),
      height: Math.max(80, b.height + pad * 2),
    };
    gs.minimapBounds = bounds;
    svg.setAttribute("viewBox", `${bounds.minX} ${bounds.minY} ${bounds.width} ${bounds.height}`);

    const frag = document.createDocumentFragment();
    const minimapNodeEls = new Map();
    for (const grpId of layout.sceneData.groupById.keys()) {
      const pos = layout.nodePositions.get(grpId);
      if (!pos) continue;
      frag.appendChild(
        svgElement("rect", {
          class: "minimap-group",
          x: pos.x,
          y: pos.y,
          width: pos.width,
          height: pos.height,
          rx: 6,
        })
      );
    }
    for (const leafId of layout.sceneData.leafById.keys()) {
      const pos = layout.nodePositions.get(leafId);
      if (!pos) continue;
      const isSelected = gs.selected?.type === "node" && gs.selected.key === leafId;
      const isAnchor = gs.focusOnly && gs.focusAnchor?.type === "node" && gs.focusAnchor.key === leafId;
      const rectEl = svgElement("rect", {
        class: `minimap-node${isSelected ? " is-selected" : ""}${isAnchor ? " is-anchor" : ""}`,
        x: pos.x,
        y: pos.y,
        width: pos.width,
        height: pos.height,
        rx: 4,
      });
      minimapNodeEls.set(leafId, rectEl);
      frag.appendChild(rectEl);
    }
    gs.minimapNodeEls = minimapNodeEls;
    frag.appendChild(svgElement("rect", { id: "graph-minimap-vp", class: "minimap-viewport", x: 0, y: 0, width: 0, height: 0 }));
    svg.replaceChildren(frag);
    updateGraphMinimapViewport();
  }

  function updateGraphMinimapSelection() {
    const gs = state.graph;
    const map = gs.minimapNodeEls;
    if (!map) return;
    const selKey = gs.selected?.type === "node" ? gs.selected.key : null;
    const anchorKey = gs.focusOnly && gs.focusAnchor?.type === "node" ? gs.focusAnchor.key : null;
    for (const [leafId, el] of map.entries()) {
      el.classList.toggle("is-selected", leafId === selKey);
      el.classList.toggle("is-anchor", leafId === anchorKey);
    }
  }

  function updateGraphMinimapViewport() {
    const gs = state.graph;
    const box = $("graph-minimap");
    const vpRect = $("graph-minimap-vp");
    const bounds = gs.minimapBounds;
    if (!box || !vpRect || !bounds || !gs.layout) {
      if (box) box.hidden = true;
      return;
    }
    const stageW = viewports.graph.stageW || 0;
    const stageH = viewports.graph.stageH || 0;
    if (!stageW || !stageH) return;
    const worldW = bounds.width * viewports.graph.scale;
    const worldH = bounds.height * viewports.graph.scale;
    const overflows = worldW > stageW + 36 || worldH > stageH + 36;
    const shouldShow = gs.layout.sceneData.visibleLeafCount >= 18 || overflows;
    if (box.hidden !== !shouldShow) box.hidden = !shouldShow;
    if (!shouldShow) return;

    const rawX = -viewports.graph.x / viewports.graph.scale;
    const rawY = -viewports.graph.y / viewports.graph.scale;
    const rawW = stageW / viewports.graph.scale;
    const rawH = stageH / viewports.graph.scale;
    const x1 = clamp(rawX, bounds.minX, bounds.minX + bounds.width);
    const y1 = clamp(rawY, bounds.minY, bounds.minY + bounds.height);
    const x2 = clamp(rawX + rawW, bounds.minX, bounds.minX + bounds.width);
    const y2 = clamp(rawY + rawH, bounds.minY, bounds.minY + bounds.height);
    vpRect.setAttribute("x", x1.toFixed(1));
    vpRect.setAttribute("y", y1.toFixed(1));
    vpRect.setAttribute("width", Math.max(12, x2 - x1).toFixed(1));
    vpRect.setAttribute("height", Math.max(12, y2 - y1).toFixed(1));
  }

  function containsLeaf(item, leafId) {
    if (item.id === leafId) return true;
    return item.kind === "group" ? item.children.some((c) => containsLeaf(c, leafId)) : false;
  }

  function isGraphSelected(type, key) {
    const g = state.graph;
    return Boolean(g.selected?.type === type && g.selected.key === key);
  }

  function isGraphHovered(type, key) {
    const g = state.graph;
    return Boolean(g.hover?.type === type && g.hover.key === key);
  }

  // Diff rows are [tag, oldLine, newLine, text]; tag is " ", "-" or "+".
  const DIFF_CONTEXT_LINES = 3;

  function diffHunkAt(rows, start, end) {
    const slice = rows.slice(start, end);
    const side = (column) => {
      const count = slice.filter((row) => row[column] !== null && row[column] !== undefined).length;
      const first = slice.find((row) => row[column] !== null && row[column] !== undefined);
      if (first) return { start: first[column], count };
      // A side with no lines in the hunk is named by the line before it, as git does.
      for (let i = start - 1; i >= 0; i -= 1) {
        if (rows[i][column] !== null && rows[i][column] !== undefined) return { start: rows[i][column], count };
      }
      return { start: 0, count };
    };
    const before = side(1);
    const after = side(2);
    return { header: `@@ -${before.start},${before.count} +${after.start},${after.count} @@`, rows: slice };
  }

  function diffHunks(rows, context = DIFF_CONTEXT_LINES) {
    const keep = new Array(rows.length).fill(false);
    rows.forEach((row, index) => {
      if (row[0] === " ") return;
      const last = Math.min(rows.length - 1, index + context);
      for (let i = Math.max(0, index - context); i <= last; i += 1) keep[i] = true;
    });
    const hunks = [];
    let index = 0;
    while (index < rows.length) {
      if (!keep[index]) {
        index += 1;
        continue;
      }
      let end = index;
      while (end < rows.length && keep[end]) end += 1;
      hunks.push(diffHunkAt(rows, index, end));
      index = end;
    }
    return hunks;
  }

  const PY_KEYWORDS = new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else",
    "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not",
    "or", "pass", "raise", "return", "try", "while", "with", "yield",
  ]);
  const PY_CONSTANTS = new Set(["True", "False", "None"]);
  const PY_SELF = new Set(["self", "cls"]);
  const PY_BUILTINS = new Set([
    "abs", "all", "any", "bool", "bytes", "callable", "classmethod", "dict", "enumerate", "filter", "float",
    "frozenset", "getattr", "hasattr", "isinstance", "issubclass", "iter", "len", "list", "map", "max", "min",
    "next", "object", "open", "print", "property", "range", "repr", "reversed", "round", "set", "setattr",
    "sorted", "staticmethod", "str", "sum", "super", "tuple", "zip",
    "Exception", "KeyError", "RuntimeError", "TypeError", "ValueError",
  ]);
  const PY_NAME = String.raw`[\p{L}_][\p{L}\p{N}_]*`;
  // Order matters: a quote or "#" is claimed by the first rule that matches at that offset, so a "#"
  // inside a string never starts a comment. Triple-quoted strings may span lines and run to the end
  // of the text when unterminated; single-line strings stop at the newline.
  const PY_RULES = [
    ["com", /#[^\n]*/y],
    [
      "str",
      /[rRbBuUfF]{0,2}(?:"""(?:[^"\\]|\\[\s\S]|"(?!""))*(?:"""|$)|'''(?:[^'\\]|\\[\s\S]|'(?!''))*(?:'''|$)|"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?)/y,
    ],
    ["num", /0[xX][\da-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?[jJ]?/y],
    ["name", new RegExp(PY_NAME, "uy")],
    ["deco", new RegExp(String.raw`@[ \t]*${PY_NAME}(?:[ \t]*\.[ \t]*${PY_NAME})*`, "uy")],
    [null, /\s+|[^a-zA-Z0-9_#@"'\\\s\u0080-\uffff]+|[\s\S]/y],
  ];

  function nameClass(word, previous) {
    if (previous === "def") return "def";
    if (previous === "class") return "class";
    if (previous === ".") return null;
    if (PY_KEYWORDS.has(word)) return "kw";
    if (PY_CONSTANTS.has(word)) return "const";
    if (PY_SELF.has(word)) return "self";
    if (PY_BUILTINS.has(word)) return "builtin";
    return null;
  }

  // Returns [className|null, text] tokens whose texts concatenate back to `source`; tokens may span lines.
  function tokenizePython(source) {
    const tokens = [];
    let previous = "";
    let pos = 0;
    while (pos < source.length) {
      for (const [kind, pattern] of PY_RULES) {
        pattern.lastIndex = pos;
        const match = pattern.exec(source);
        if (!match || !match[0]) continue;
        const text = match[0];
        // "@" starts a decorator only as the first thing on its line; elsewhere it is matrix multiplication.
        if (kind === "deco" && !/^[ \t]*$/.test(source.slice(source.lastIndexOf("\n", pos - 1) + 1, pos))) continue;
        const cls = kind === "name" ? nameClass(text, previous) : kind;
        const last = tokens[tokens.length - 1];
        if (!cls && last && !last[0]) last[1] += text;
        else tokens.push([cls, text]);
        if (!/^\s+$/.test(text)) previous = text;
        pos += text.length;
        break;
      }
    }
    return tokens;
  }

  function splitTokenLines(tokens) {
    const lines = [[]];
    for (const [cls, text] of tokens) {
      text.split("\n").forEach((part, index) => {
        if (index) lines.push([]);
        if (part) lines[lines.length - 1].push([cls, part]);
      });
    }
    return lines;
  }

  // A triple-quoted string can open on a context line and close on a changed one, so each side is
  // tokenized as one text and its lines are handed back to rows. Each row maps to
  // [baseTokens, currentTokens], null on a side the row is not on, so a context row keeps the
  // base side's tokens for the base column. Keyed by row object so hunk slices and split pairs
  // find their tokens.
  const syntaxTokenCache = new WeakMap();

  function syntaxTokens(rows) {
    const cached = syntaxTokenCache.get(rows);
    if (cached) return cached;
    const sideLines = (column) =>
      splitTokenLines(tokenizePython(rows.filter((row) => typeof row[column] === "number").map((row) => row[3]).join("\n")));
    const base = sideLines(1);
    const current = sideLines(2);
    const byRow = new Map();
    let baseIndex = 0;
    let currentIndex = 0;
    for (const row of rows) {
      const baseLine = typeof row[1] === "number" ? base[baseIndex++] : null;
      const currentLine = typeof row[2] === "number" ? current[currentIndex++] : null;
      byRow.set(row, [baseLine, currentLine]);
    }
    syntaxTokenCache.set(rows, byRow);
    return byRow;
  }

  // The Row each rendered line text shows, so a selection over the text can be read back as rows.
  const diffTextRows = new WeakMap();

  function diffTextElement(row, tokens) {
    const node = element("span", "diff-text", tokens ? undefined : row[3]);
    for (const [cls, part] of tokens || []) {
      node.appendChild(cls ? element("span", `tok-${cls}`, part) : document.createTextNode(part));
    }
    diffTextRows.set(node, row);
    return node;
  }

  const DIFF_ROW_KIND = { " ": "ctx", "-": "del", "+": "add" };

  function diffRowElement(row, gutter, tokens) {
    const tag = row[0];
    const line = element("div", `diff-row ${DIFF_ROW_KIND[tag]}`);
    if (gutter) {
      line.append(element("span", "diff-no", row[1] ?? ""), element("span", "diff-no", row[2] ?? ""));
    }
    const sideTokens = tokens?.get(row)?.[tag === "-" ? 0 : 1];
    line.append(element("span", "diff-sign", tag === " " ? "" : tag), diffTextElement(row, sideTokens));
    return line;
  }

  // One side of a split row: `column` is the Row index of this side's line number, 1 for base and
  // 2 for current. `row` is null where the other side has a line this side lacks.
  function diffHalfElement(row, column, gutter, tokens) {
    const half = element("div", `diff-half ${row ? DIFF_ROW_KIND[row[0]] : "empty"}`);
    if (!row) return half;
    if (gutter) half.appendChild(element("span", "diff-no", row[column]));
    half.append(
      element("span", "diff-sign", row[0] === " " ? "" : row[0]),
      diffTextElement(row, tokens?.get(row)?.[column - 1])
    );
    return half;
  }

  // Pairs rows into [base, current] lines. A context row sits on both sides; within a run of "-"
  // rows followed by a run of "+" rows the two runs pair in order and leftovers face an empty cell.
  function splitPairs(rows) {
    const pairs = [];
    let index = 0;
    while (index < rows.length) {
      if (rows[index][0] === " ") {
        pairs.push([rows[index], rows[index]]);
        index += 1;
        continue;
      }
      const removed = [];
      const added = [];
      while (index < rows.length && rows[index][0] === "-") removed.push(rows[index++]);
      while (index < rows.length && rows[index][0] === "+") added.push(rows[index++]);
      for (let i = 0; i < Math.max(removed.length, added.length); i += 1) {
        pairs.push([removed[i] ?? null, added[i] ?? null]);
      }
    }
    return pairs;
  }

  function appendDiffRows(body, rows, layout, gutter, tokens) {
    if (layout !== "split") {
      for (const row of rows) body.appendChild(diffRowElement(row, gutter, tokens));
      return;
    }
    for (const [base, current] of splitPairs(rows)) {
      const pair = element("div", "diff-pair");
      pair.append(diffHalfElement(base, 1, gutter, tokens), diffHalfElement(current, 2, gutter, tokens));
      body.appendChild(pair);
    }
  }

  // `kind` "source" shows file line numbers and Python colors. "prose" rows such as docstring
  // diffs show neither: their numbers count from the docstring's first line and would mislead.
  function renderDiffRows(rows, { view = "full", layout = "inline", kind = "source" } = {}) {
    const gutter = kind === "source";
    const box = element("div", `diff-view${layout === "split" ? " diff-split" : ""}${gutter ? "" : " diff-prose"}`);
    const body = element("div", "diff-body");
    const widest = rows.reduce((max, row) => Math.max(max, Number(row[1]) || 0, Number(row[2]) || 0), 0);
    box.style.setProperty("--diff-gutter", `${String(widest).length + 1}ch`);
    const tokens = gutter ? syntaxTokens(rows) : null;
    if (view === "hunks") {
      const hunks = diffHunks(rows);
      if (!hunks.length) body.appendChild(element("div", "diff-empty", "No changed lines."));
      for (const hunk of hunks) {
        body.appendChild(element("div", "diff-hunk-head", hunk.header));
        appendDiffRows(body, hunk.rows, layout, gutter, tokens);
      }
    } else {
      appendDiffRows(body, rows, layout, gutter, tokens);
    }
    box.appendChild(body);
    return box;
  }

  function symbolChangeSummary(counts) {
    return [
      ["+", counts.added],
      ["~", counts.modified],
      ["−", counts.removed],
    ]
      .filter(([, count]) => count)
      .map(([sign, count]) => `${sign}${count}`)
      .join(" ");
  }

  // Appends one labelled description. `change` is null for an unchanged description; otherwise the
  // description is a button titled `change.hint` that opens `change.dialog` in the diff popup.
  function appendDescription(box, label, text, change = null) {
    const doc = formatDocText(text);
    box.appendChild(element("div", "detail-label", label));
    if (!change) {
      box.appendChild(element("div", `doc-block${doc ? "" : " empty"}`, doc || "No description"));
      return;
    }
    const button = element("button", `doc-block doc-change${doc ? "" : " empty"}`);
    button.type = "button";
    button.title = change.hint;
    button.append(element("span", "symbol-badge modified", "Changed"), element("span", "doc-change-text", doc || "No description"));
    button.addEventListener("click", () => openDiffDialog(change.dialog));
    box.appendChild(button);
  }

  // Shows the module's description as the compared side has it: the current one, or the base one
  // for a removed module.
  function appendModuleDoc(box, node, label = "Module docstring") {
    const rows = state.model.compare ? node?.diff?.doc : null;
    const change = Array.isArray(rows)
      ? {
          hint: `Show the docstring diff against ${state.payload.baseLabel}`,
          dialog: {
            title: "Module docstring",
            path: node.path,
            status: node.status,
            subjects: [{ key: "doc", label: "Docstring", kind: "prose", rows }],
            active: "doc",
          },
        }
      : null;
    appendDescription(box, label, (node?.current || node?.base)?.doc, change);
  }

  function isPrivateSymbol(name) {
    return name.split(".").some((seg) => seg.startsWith("_"));
  }

  const SYMBOL_STATUS_LABEL = { added: "Added", modified: "Modified", removed: "Removed" };

  // A small coloured line naming the symbol kind; async kinds share the colour of their sync kind.
  function symbolKindLabel(kind) {
    return element("span", `symbol-kind kind-${kind.replace(/^async /, "")}`, kind);
  }

  // What clicking symbol `name` of module `node` shows in the popup: its change when the compared
  // module changed it, otherwise its current source, which only a served viewer can fetch. Null when
  // there is nothing to show, such as an unchanged symbol in an export.
  function symbolPopup(node, name) {
    const changes = state.model.compare ? asRecord(node.diff?.symbols) : {};
    const changed = (asRecord(changes[name]).status || "same") !== "same";
    if (!changed && (state.isStatic || !Object.hasOwn(asRecord(node.current?.symbols), name))) return null;
    const hint = changed ? "Show the change in a popup" : "Show the source in a popup";
    if (EMBED) return { hint, open: () => postToParent("diff", { request: { kind: "symbol", path: node.path, name } }) };
    return { hint, open: () => (changed ? openSymbolDiff(node, name) : openSymbolSource(node, name)) };
  }

  // The module that defines `name` as a class or function, looked up from module `path` and then
  // through that module's imports of the name, explicit or `*`, so a name a package re-exports leads
  // to its definition. Null when no scanned module defines it, as for a constant or a name from
  // outside the project.
  function definingModule(path, name, seen = new Set()) {
    const node = state.model.nodeByPath.get(path);
    if (!node || seen.has(path)) return null;
    seen.add(path);
    if (Object.hasOwn(asRecord(node.current?.symbols), name) || Object.hasOwn(asRecord(node.base?.symbols), name)) {
      return node;
    }
    for (const edge of state.model.outgoingByPath.get(path) || []) {
      if (!edge.imports.includes(name) && !edge.imports.includes("*")) continue;
      const found = definingModule(edge.target, name, seen);
      if (found) return found;
    }
    return null;
  }

  // The names an import edge takes, as tags. A name that resolves to a class or function opens it in
  // the popup; other names, such as constants or names from outside the project, stay plain. Past
  // `limit` names, a button shows the rest.
  function renderImportNames(edge, limit = Infinity) {
    const tags = element("div", "import-tags");
    const tagFor = (name) => {
      const node = definingModule(edge.target, name);
      const popup = node && symbolPopup(node, name);
      const chain = edge.reexports[name] || [];
      const through = chain.length ? `re-exported through ${chain.join(" → ")}` : "";
      if (!popup) {
        const tag = element("span", "import-tag", name);
        if (through) tag.title = through;
        return tag;
      }
      const tag = element("button", "import-tag", name);
      tag.type = "button";
      const hint = node.path === edge.target ? popup.hint : `${popup.hint} (defined in ${node.path})`;
      tag.title = through ? `${hint} · ${through}` : hint;
      tag.addEventListener("click", popup.open);
      return tag;
    };
    const draw = (count) => {
      tags.replaceChildren(...edge.imports.slice(0, count).map(tagFor));
      if (edge.imports.length > count) {
        const more = element("button", "import-tag import-more", `+${edge.imports.length - count} more`);
        more.type = "button";
        more.addEventListener("click", () => draw(edge.imports.length));
        tags.appendChild(more);
      }
    };
    draw(limit);
    return tags;
  }

  // The two modules of an import edge, each a button that selects its module in the graph.
  function renderEdgeEnds(edge, className) {
    const wrap = element("div", className);
    wrap.append(moduleSelectButton(edge.source), element("span", "arrow", "→"), moduleSelectButton(edge.target));
    return wrap;
  }

  function moduleSelectButton(path) {
    const btn = element("button", "edge-end", path);
    btn.type = "button";
    btn.title = `Select ${path} in the graph`;
    btn.addEventListener("click", () => selectGraphModule(path));
    return btn;
  }

  function renderReexportRoutes(edge) {
    const routes = new Map();
    for (const name of edge.imports) {
      const chain = edge.reexports[name] || [];
      if (!chain.length) continue;
      const key = chain.join("\n");
      if (!routes.has(key)) routes.set(key, { chain, names: [] });
      routes.get(key).names.push(name);
    }
    if (!routes.size) return null;
    const wrap = element("div");
    wrap.appendChild(element("div", "detail-label", "Re-exported through"));
    const list = element("div", "bundle-list");
    for (const { chain, names } of routes.values()) {
      const path = element("div", "bundle-path");
      chain.forEach((initPath, index) => {
        if (index) path.appendChild(element("span", "arrow", "→"));
        path.appendChild(moduleSelectButton(initPath));
      });
      const left = element("div");
      left.append(path, element("span", "symbol-doc", names.join(", ")));
      const row = element("div", "bundle-row");
      row.append(left, element("span", "symbol-line", plural(names.length, "name")));
      list.appendChild(row);
    }
    wrap.appendChild(list);
    return wrap;
  }

  // Lists the symbols of `node`. When the module has change data, the list holds both sides' symbols,
  // and changed ones float above unchanged ones. A row opens what `symbolPopup` finds for it and stays
  // plain when that is nothing.
  function renderSymbolList(title, node, highlightQuery = "") {
    const wrap = element("div", "compare-side");
    const diff = state.model.compare ? node.diff : null;
    const current = asRecord(node.current?.symbols);
    const syms = diff ? { ...asRecord(node.base?.symbols), ...current } : asRecord((node.current || node.base)?.symbols);
    const changes = asRecord(diff?.symbols);
    const statusOf = (name) => (diff ? asRecord(changes[name]).status || "same" : "same");
    const hq = highlightQuery.trim().toLocaleLowerCase();
    const isMatch = (name) => Boolean(hq && name.toLocaleLowerCase().includes(hq));
    const names = (node.parseError ? [] : Object.keys(syms)).sort((a, b) => {
      const am = isMatch(a) ? 0 : 1;
      const bm = isMatch(b) ? 0 : 1;
      if (am !== bm) return am - bm;
      const ac = statusOf(a) === "same" ? 1 : 0;
      const bc = statusOf(b) === "same" ? 1 : 0;
      if (ac !== bc) return ac - bc;
      const ap = isPrivateSymbol(a) ? 1 : 0;
      const bp = isPrivateSymbol(b) ? 1 : 0;
      if (ap !== bp) return ap - bp;
      const al = Number(syms[a]?.line) || 0;
      const bl = Number(syms[b]?.line) || 0;
      if (al !== bl) return al - bl;
      return a.localeCompare(b, "en");
    });
    wrap.appendChild(element("span", "detail-label", names.length ? `${title} (${names.length})` : title));
    if (diff && !node.parseError) {
      const counts = countSymbolChanges({ symbols: changes });
      const total = counts.added + counts.modified + counts.removed;
      wrap.appendChild(
        element(
          "span",
          `change-pill ${node.symbolsUnknown ? "unknown" : packageCardStatus(counts)}`,
          node.symbolsUnknown
            ? "Symbol changes unknown: the base does not parse"
            : total
              ? `+${counts.added} added · ~${counts.modified} modified · −${counts.removed} removed`
              : "No symbol changes"
        )
      );
    }
    const list = element("div", "symbol-list");
    const drawRows = (limit) => {
      list.replaceChildren();
      if (!names.length) {
        list.appendChild(element("div", "doc-block empty", node.parseError ? "Symbols unknown: the file does not parse" : "No symbols"));
        return;
      }
      for (const name of names.slice(0, limit)) {
        const info = asRecord(syms[name]);
        const status = statusOf(name);
        const changed = status !== "same";
        const popup = symbolPopup(node, name);
        const clickable = Boolean(popup);
        const row = element(
          clickable ? "button" : "div",
          `symbol-row${changed ? ` is-${status}` : ""}${isMatch(name) ? " is-match" : ""}`
        );
        if (clickable) {
          row.type = "button";
          row.title = popup.hint;
          row.addEventListener("click", popup.open);
        }
        // A <button> may hold phrasing content only, so clickable rows nest spans.
        const left = element(clickable ? "span" : "div", clickable ? "symbol-main" : "");
        const kind = asText(info.kind);
        if (kind) left.appendChild(symbolKindLabel(kind));
        const nameEl = element("span", "symbol-name", name);
        if (changed) {
          const head = element("span", "symbol-title");
          head.append(nameEl, element("span", `symbol-badge ${status}`, SYMBOL_STATUS_LABEL[status]));
          if (Array.isArray(asRecord(changes[name]).docRows)) {
            head.appendChild(element("span", "symbol-badge modified", "Docstring changed"));
          }
          left.appendChild(head);
        } else {
          left.appendChild(nameEl);
        }
        const symDoc = formatDocText(info.doc);
        if (symDoc) left.appendChild(element("span", "symbol-doc", symDoc));
        row.append(left, element("span", "symbol-line", info.line ? `L${info.line}` : ""));
        list.appendChild(row);
      }
      if (names.length > limit) {
        const moreBtn = element("button", "list-more-btn", `Show all ${names.length - limit} remaining symbols`);
        moreBtn.type = "button";
        moreBtn.addEventListener("click", () => drawRows(names.length));
        list.appendChild(moreBtn);
      }
    };
    drawRows(Math.max(40, names.filter((name) => statusOf(name) !== "same").length));
    wrap.appendChild(list);
    return wrap;
  }

  function renderFileDepSection(label, edges, direction) {
    const wrap = element("div", "compare-side");
    wrap.appendChild(element("span", "detail-label", `${label} (${edges.length})`));
    const list = element("div", "dep-list");
    const drawRows = (limit) => {
      list.replaceChildren();
      if (!edges.length) {
        list.appendChild(element("div", "doc-block empty", "None"));
        return;
      }
      for (const edge of edges.slice(0, limit)) {
        const otherPath = direction === "downstream" ? edge.target : edge.source;
        const parts = otherPath.split("/");
        const shortPath = parts.length > 2 ? parts.slice(-2).join("/") : otherPath;
        const isReexport =
          direction === "downstream" ? Object.keys(edge.reexports).length > 0 : parts.at(-1) === "__init__.py";
        const row = element("div", "dep-row");
        const mainBtn = element("button", "dep-main");
        mainBtn.type = "button";
        mainBtn.title = otherPath;
        const head = element("div", "dep-head");
        head.appendChild(element("span", "dep-path", shortPath));
        const meta = element("span", "dep-meta");
        if (isReexport) meta.appendChild(element("span", "dep-reexport-tag", "re-export"));
        if (edge.typeOnly) meta.appendChild(element("span", "dep-reexport-tag dep-typeonly-tag", "TC"));
        if (edge.line) meta.appendChild(element("span", "", `L${edge.line}`));
        head.appendChild(meta);
        mainBtn.appendChild(head);
        if (edge.imports?.length) {
          const shown = edge.imports.slice(0, 4).join(", ");
          const suffix = edge.imports.length > 4 ? ` +${edge.imports.length - 4} more` : "";
          mainBtn.appendChild(element("span", "dep-imports", `import ${shown}${suffix}`));
        }
        mainBtn.addEventListener("click", () => selectGraphModule(otherPath));

        const focusBtn = element("button", "dep-focus-btn", "◎");
        focusBtn.type = "button";
        focusBtn.title = `Focus on ${shortPath}`;
        focusBtn.setAttribute("aria-label", `Focus on ${shortPath}`);
        focusBtn.addEventListener("click", () => revealGraphModule(otherPath, { focus: true }));
        row.append(mainBtn, focusBtn);
        list.appendChild(row);
      }
      if (edges.length > limit) {
        const moreBtn = element("button", "list-more-btn", `Show all ${edges.length - limit} remaining`);
        moreBtn.type = "button";
        moreBtn.addEventListener("click", () => drawRows(edges.length));
        list.appendChild(moreBtn);
      }
    };
    drawRows(12);
    wrap.appendChild(list);
    return wrap;
  }

  function makeKicker(label, isPreview) {
    const kicker = element("div", "inspector-kicker", label);
    if (isPreview) kicker.appendChild(element("span", "preview-tag", "Preview"));
    return kicker;
  }

  function renderGraphInspector() {
    const root = $("inspector");
    const gs = state.graph;
    const item = gs.selected || gs.hover;
    const isPreview = !gs.selected && Boolean(gs.hover);
    const sd = gs.layout?.sceneData;
    if (!item || !sd) {
      root.replaceChildren(
        element("div", "empty-copy", "Select a package, module, or edge\nto see details and code evidence.")
      );
      return;
    }

    if (item.type === "node") {
      const leaf = sd.leafById.get(item.key);
      const group = sd.groupById.get(item.key);
      if (leaf?.kind === "package" || group) {
        const pkg = leaf || group;
        const box = element("div");
        box.appendChild(makeKicker("PACKAGE", isPreview));
        box.appendChild(element("h3", "inspector-title", pkg.pkgPath));
        box.appendChild(
          element(
            "div",
            "inspector-path",
            `${plural(pkg.fileCount, "file")}${pkg.internalEdges ? ` · ${plural(pkg.internalEdges, "internal edge")}` : ""}`
          )
        );
        if (state.model.compare) {
          const s = pkg.stats;
          box.appendChild(
            element(
              "span",
              `change-pill ${packageCardStatus(s)}`,
              `+${s.added} added · ~${s.modified} modified · -${s.removed} removed`
            )
          );
        }
        const actions = element("div", "inspector-actions");
        const toggleBtn = element("button", "action-btn", leaf ? "Expand in place (+)" : "Collapse package (−)");
        toggleBtn.type = "button";
        toggleBtn.addEventListener("click", () => togglePackage(pkg.pkgPath, leaf ? "expand" : "collapse"));
        const drillBtn = element("button", "action-btn", "Show only inside (drill down)");
        drillBtn.type = "button";
        drillBtn.addEventListener("click", () => {
          gs.drillPath = pkg.pkgPath;
          gs.selected = null;
          gs.hover = null;
          viewports.graph.fitted = false;
          renderGraph(true);
        });
        actions.append(toggleBtn, drillBtn);
        box.appendChild(actions);
        root.replaceChildren(box);
        return;
      }
      if (leaf?.kind === "file") {
        const node = leaf.node;
        const box = element("div");
        box.appendChild(makeKicker(node.isTest ? "TEST MODULE" : "PYTHON MODULE", isPreview));
        box.appendChild(element("h3", "inspector-title", node.path));
        if (state.model.compare) {
          box.appendChild(element("span", `change-pill ${node.status}`, statusLabel(node.status)));
        }
        if (node.parseError) {
          box.appendChild(element("span", "parse-badge", "Parse error"));
          box.appendChild(element("div", "parse-error-text", node.parseError));
        }
        const actions = element("div", "inspector-actions");
        const isCurrentAnchor =
          gs.focusOnly && gs.focusAnchor?.type === "node" && gs.focusAnchor.key === leaf.id;
        const focusBtn = element(
          "button",
          "action-btn",
          isCurrentAnchor ? "Clear focus (Esc)" : "Focus on this module (F)"
        );
        focusBtn.type = "button";
        focusBtn.addEventListener("click", () => {
          if (isCurrentAnchor) exitFocusMode();
          else setFocusAnchor({ type: "node", key: leaf.id });
        });
        actions.appendChild(focusBtn);
        box.appendChild(actions);

        box.appendChild(element("div", "inspector-rule"));
        appendModuleDoc(box, node);

        const visibleEdge = (e, otherPath) => {
          if (gs.hideTypeOnly && e.typeOnly) return false;
          const otherNode = state.model.nodeByPath.get(otherPath);
          if (gs.hideTests && otherNode?.isTest) return false;
          return true;
        };
        const downstream = (state.model.outgoingByPath?.get(node.path) || []).filter((e) =>
          visibleEdge(e, e.target)
        );
        const upstream = (state.model.incomingByPath?.get(node.path) || []).filter((e) =>
          visibleEdge(e, e.source)
        );
        box.appendChild(element("div", "inspector-rule"));
        const depWrap = element("div", "compare-grid");
        depWrap.append(
          renderFileDepSection("Dependencies", downstream, "downstream"),
          renderFileDepSection("Dependents", upstream, "upstream")
        );
        box.appendChild(depWrap);

        box.appendChild(element("div", "inspector-rule"));
        const symWrap = element("div", "compare-grid");
        const hq = isGraphSelected("node", leaf.id) ? gs.highlightQuery : "";
        symWrap.appendChild(renderSymbolList("Symbols", node, hq));
        box.appendChild(symWrap);
        root.replaceChildren(box);
        return;
      }
    }

    if (item.type === "edge") {
      const bundle = sd.bundleByKey.get(item.key);
      if (!bundle) return;
      const box = element("div");
      box.appendChild(
        makeKicker(
          bundle.weight > 1 ? `BUNDLE EDGE (${bundle.weight})` : "DEPENDENCY EDGE",
          isPreview
        )
      );
      box.appendChild(element("h3", "inspector-title", `${bundle.source.replace(/^(pkg|file):/, "")} → ${bundle.target.replace(/^(pkg|file):/, "")}`));
      if (state.model.compare) {
        box.appendChild(element("span", `change-pill ${bundle.status}`, statusLabel(bundle.status)));
      }
      if (bundle.typeOnly) {
        box.appendChild(element("span", "typeonly-badge", "TYPE_CHECKING only"));
      }

      if (bundle.weight === 1) {
        const edge = bundle.items[0];
        box.appendChild(renderEdgeEnds(edge, "edge-summary"));
        box.appendChild(element("div", "inspector-path", edge.line ? `source line ${edge.line}` : "line unknown"));
        if (edge.imports.length) {
          box.appendChild(element("div", "inspector-rule"));
          box.appendChild(element("div", "detail-label", `Imported symbols (${edge.imports.length})`));
          box.appendChild(renderImportNames(edge));
        }
        const routes = renderReexportRoutes(edge);
        if (routes) {
          box.appendChild(element("div", "inspector-rule"));
          box.appendChild(routes);
        }

        box.appendChild(element("div", "inspector-rule"));
        appendModuleDoc(box, state.model.nodeByPath.get(edge.target), "Target module docstring");
      } else {
        box.appendChild(element("div", "inspector-rule"));
        box.appendChild(element("div", "detail-label", `Included imports (${bundle.items.length})`));
        const list = element("div", "bundle-list");
        for (const e of bundle.items.slice(0, 60)) {
          const row = element("div", "bundle-row");
          const leftWrap = element("div");
          leftWrap.appendChild(renderEdgeEnds(e, "bundle-path"));
          if (e.imports.length) leftWrap.appendChild(renderImportNames(e, 6));
          const rightText = `${e.line ? `L${e.line}` : ""}${e.typeOnly ? " · TC" : ""}${state.model.compare && e.status !== "same" ? ` · ${statusLabel(e.status)}` : ""}`;
          row.append(leftWrap, element("span", "symbol-line", rightText));
          list.appendChild(row);
        }
        if (bundle.items.length > 60) {
          list.appendChild(element("div", "doc-block empty", `+${bundle.items.length - 60} more imports`));
        }
        box.appendChild(list);
      }
      root.replaceChildren(box);
    }
  }

  // View and layout are remembered for the session so reopening the popup keeps the reader's choice.
  let diffDialogView = "full";
  let diffDialogLayout = "inline";
  let diffDialog = null;
  const DEFAULT_DIFF_SIDES = { base: "Base", current: "Current" };

  function rowLineRange(rows, column) {
    let first = Infinity;
    let last = -Infinity;
    for (let i = 0; i < rows.length; i += 1) {
      const value = rows[i][column];
      if (typeof value === "number") {
        if (value < first) first = value;
        if (value > last) last = value;
      }
    }
    if (first === Infinity) return null;
    return first === last ? `L${first}` : `L${first}–${last}`;
  }

  // A drag over source lines reads the lines of one side. The point where the drag starts decides
  // the side: the split half it starts in, or in inline the base side only on a removed line.
  const DIFF_SIDE_COLUMN = { base: 1, current: 2 };

  function diffSideAt(el) {
    const half = el.closest(".diff-half");
    if (half) return half.previousElementSibling ? "current" : "base";
    return el.closest(".diff-row.del") ? "base" : "current";
  }

  // True when `range` takes at least one character of the line text `el`, or `el` is a blank line
  // strictly inside it. A drag that stops at the start of a line does not take that line.
  function rangeTakesLine(range, el) {
    const line = document.createRange();
    line.selectNodeContents(el);
    if (range.compareBoundaryPoints(Range.START_TO_END, line) <= 0) return false;
    if (range.compareBoundaryPoints(Range.END_TO_START, line) >= 0) return false;
    if (!el.textContent) return true;
    if (range.compareBoundaryPoints(Range.START_TO_START, line) > 0) line.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, line) < 0) line.setEnd(range.endContainer, range.endOffset);
    return line.toString() !== "";
  }

  // The popup's selection as lines of one side: { side, taken, lines, forward }. `taken` counts the
  // line texts the selection takes on that side; `lines` keeps those whose Row has a line number
  // there, in display order. Null unless the selection starts in a source diff and takes a line.
  function readDiffSelection() {
    const selection = window.getSelection();
    const view = $("diff-dialog-body").querySelector(".diff-view");
    if (!view || view.classList.contains("diff-prose") || selection.isCollapsed) return null;
    if (!view.contains(selection.anchorNode)) return null;
    const anchor = selection.anchorNode.nodeType === Node.ELEMENT_NODE ? selection.anchorNode : selection.anchorNode.parentElement;
    const side = view.dataset.side || diffSideAt(anchor);
    const split = view.classList.contains("diff-split");
    const range = selection.getRangeAt(0);
    const taken = [];
    for (const el of view.querySelectorAll(".diff-text")) {
      if (split && diffSideAt(el) !== side) continue;
      if (range.intersectsNode(el) && rangeTakesLine(range, el)) taken.push(el);
    }
    const lines = taken.filter((el) => typeof diffTextRows.get(el)[DIFF_SIDE_COLUMN[side]] === "number");
    if (!lines.length) return null;
    const forward = range.endContainer === selection.focusNode && range.endOffset === selection.focusOffset;
    return { side, taken: taken.length, lines, forward };
  }

  function diffSelectionCode(picked) {
    return picked.lines.map((el) => diffTextRows.get(el)[3]).join("\n");
  }

  // Claude Code reads `@path#L5-10` as lines 5-10 of a file under its working directory
  // (https://code.claude.com/docs/en/jetbrains.md). A base line is not in the working tree, so it is
  // named in git's `<commit>:<path>` form, and has no name when the base is not a commit.
  function diffSelectionReference(picked) {
    const col = DIFF_SIDE_COLUMN[picked.side];
    let first = Infinity;
    let last = -Infinity;
    for (const el of picked.lines) {
      const n = diffTextRows.get(el)[col];
      if (n < first) first = n;
      if (n > last) last = n;
    }
    const lines = first === last ? `L${first}` : `L${first}-${last}`;
    if (picked.side === "current") return `@${diffDialog.path}#${lines}`;
    return state.payload.baseCommit ? `${state.payload.baseCommit}:${diffDialog.path}#${lines}` : "";
  }

  // Writes text to the clipboard. The async API can be missing or refused on file:// pages; then a
  // selected textarea and execCommand stand in. The textarea goes inside `host` because a modal
  // dialog makes the rest of the page inert, and the reader's selection is put back afterwards.
  async function copyText(text, host) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const selection = window.getSelection();
      const ranges = Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index));
      const area = element("textarea", "clipboard-proxy");
      area.value = text;
      host.appendChild(area);
      area.select();
      const copied = document.execCommand("copy");
      area.remove();
      selection.removeAllRanges();
      ranges.forEach((range) => selection.addRange(range));
      return copied;
    }
  }

  // Floating toolbar that copies the selected lines; built by bindDiffDialog.
  let diffCopyBar = null;

  function buildDiffCopyBar() {
    const bar = element("div", "diff-copy-bar");
    bar.hidden = true;
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Copy selected lines");
    const reference = element("button", "diff-copy-btn");
    reference.append(element("span", "diff-copy-label", "Copy ref"), element("code", "diff-copy-ref"));
    const code = element("button", "diff-copy-btn");
    code.append(element("span", "diff-copy-label", "Copy code"));
    // Pressing a button must not move the reader's selection.
    bar.addEventListener("mousedown", (event) => event.preventDefault());
    for (const button of [reference, code]) {
      button.type = "button";
      const label = button.querySelector(".diff-copy-label");
      button.dataset.label = label.textContent;
      let timer = 0;
      button.addEventListener("click", async () => {
        label.textContent = (await copyText(button.dataset.text, bar)) ? "Copied" : "Copy failed";
        clearTimeout(timer);
        timer = setTimeout(() => {
          label.textContent = button.dataset.label;
        }, 1200);
      });
    }
    bar.append(reference, code);
    return bar;
  }

  function hideDiffCopyBar() {
    if (diffCopyBar) diffCopyBar.hidden = true;
  }

  // Shows the toolbar beside the end of the selection, at `pointerX` when the drag ended there.
  function showDiffCopyBar(pointerX) {
    const picked = readDiffSelection();
    if (!picked) {
      hideDiffCopyBar();
      return;
    }
    const [reference, code] = diffCopyBar.children;
    for (const button of diffCopyBar.children) button.querySelector(".diff-copy-label").textContent = button.dataset.label;
    reference.dataset.text = diffSelectionReference(picked);
    reference.hidden = !reference.dataset.text;
    reference.querySelector(".diff-copy-ref").textContent = reference.dataset.text;
    code.dataset.text = diffSelectionCode(picked);
    diffCopyBar.hidden = false;

    const box = diffCopyBar.parentElement.getBoundingClientRect();
    const end = (picked.forward ? picked.lines[picked.lines.length - 1] : picked.lines[0]).getBoundingClientRect();
    const top = picked.forward ? end.bottom + 6 : end.top - diffCopyBar.offsetHeight - 6;
    const left = pointerX ?? end.left;
    diffCopyBar.style.top = `${clamp(top - box.top, 8, box.height - diffCopyBar.offsetHeight - 8)}px`;
    diffCopyBar.style.left = `${clamp(left - box.left, 8, box.width - diffCopyBar.offsetWidth - 8)}px`;
  }

  function drawDiffDialog() {
    hideDiffCopyBar();
    const subject = diffDialog.subjects.find((item) => item.key === diffDialog.active) || diffDialog.subjects[0];
    const tabs = $("diff-dialog-tabs");
    tabs.hidden = diffDialog.subjects.length < 2;
    tabs.replaceChildren(
      ...diffDialog.subjects.map((item) => {
        const tab = element("button", "seg-btn", item.label);
        tab.type = "button";
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-selected", String(item === subject));
        tab.addEventListener("click", () => {
          diffDialog.active = item.key;
          drawDiffDialog();
        });
        return tab;
      })
    );

    const rows = subject.rows;
    const sides = diffDialog.sides || DEFAULT_DIFF_SIDES;
    // Rows with no added or removed line are one side's text, such as an unchanged symbol's source:
    // the view and layout choices change nothing there, so they are hidden and the text shown whole.
    const compared = rows.some((row) => row[0] !== " ");
    const view = compared ? diffDialogView : "full";
    const layout = compared ? diffDialogLayout : "inline";
    document.querySelector(".diff-dialog-controls").hidden = !compared;
    const meta = diffDialog.status ? [element("span", `change-pill ${diffDialog.status}`, statusLabel(diffDialog.status))] : [];
    const body = $("diff-dialog-body");
    const bar = document.querySelector(".diff-dialog-bar");
    if (diffDialog.message) {
      $("diff-dialog-meta").replaceChildren(...meta);
      // Without a status pill the bar would be an empty strip above the message.
      bar.hidden = !meta.length;
      body.replaceChildren(element("div", "diff-empty", diffDialog.message));
      return;
    }
    bar.hidden = false;
    if (!compared) {
      const range = rowLineRange(rows, 2);
      if (range) meta.push(element("span", "diff-dialog-lines", `${sides.current} ${range}`));
    } else if (subject.kind === "source") {
      const before = rowLineRange(rows, 1);
      const after = rowLineRange(rows, 2);
      const lines = [before && `${sides.base} ${before}`, after && `${sides.current} ${after}`].filter(Boolean).join(" → ");
      meta.push(element("span", "diff-dialog-lines", lines));
    } else {
      // Prose line numbers count within the description, so only the side names are shown.
      meta.push(element("span", "diff-dialog-lines", `${sides.base} → ${sides.current}`));
    }
    if (compared) {
      meta.push(
        element("span", "diff-count add", `+${rows.filter((row) => row[0] === "+").length}`),
        element("span", "diff-count del", `−${rows.filter((row) => row[0] === "-").length}`)
      );
    }
    $("diff-dialog-meta").replaceChildren(...meta);

    const rendered = renderDiffRows(rows, { view, layout, kind: subject.kind });
    rendered.classList.toggle("diff-plain", !compared);
    body.replaceChildren(rendered);
    body.scrollTop = 0;
    body.scrollLeft = 0;
    if (diffDialog.kind === "module" && view === "full" && compared) {
      rendered.querySelector(".diff-row.add, .diff-row.del, .diff-half.add, .diff-half.del")?.scrollIntoView({ block: "center" });
    }
    document.querySelectorAll("[data-dialog-view]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.dialogView === diffDialogView));
    });
    document.querySelectorAll("[data-dialog-layout]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.dialogLayout === diffDialogLayout));
    });
  }

  function openDiffDialog(description) {
    if (EMBED) {
      postToParent("diff", { request: { kind: "dialog", description } });
      return;
    }
    diffDialog = description;
    const title = $("diff-dialog-title");
    title.replaceChildren(description.title);
    if (description.kind) title.prepend(symbolKindLabel(description.kind));
    $("diff-dialog-path").textContent = description.path === description.title ? "" : description.path;
    const nav = description.nav;
    $("diff-dialog-nav").hidden = !nav;
    if (nav) {
      $("diff-dialog-nav-pos").textContent = `${nav.index + 1} / ${nav.total}`;
      document.querySelectorAll("[data-diff-nav]").forEach((btn) => {
        const target = nav.index + Number(btn.dataset.diffNav);
        btn.disabled = target < 0 || target >= nav.total;
      });
    }
    const dialog = $("diff-dialog");
    if (!dialog.open) dialog.showModal();
    drawDiffDialog();
  }

  function openModuleDiff(path, nav = null) {
    if (EMBED) {
      postToParent("diff", { request: { kind: "module", path } });
      return;
    }
    const rows = asRecord(state.payload.moduleDiffs[path]).rows;
    openDiffDialog({
      title: path,
      kind: "module",
      path,
      status: state.model.nodeByPath.get(path)?.status || "modified",
      subjects: [{ key: "source", label: "Source", kind: "source", rows: Array.isArray(rows) ? rows : [] }],
      active: "source",
      message: Array.isArray(rows) ? "" : "Source could not be read",
      nav,
    });
  }

  function openSymbolDiff(node, name) {
    const entry = asRecord(asRecord(node.diff?.symbols)[name]);
    const subjects = [{ key: "source", label: "Source", kind: "source", rows: Array.isArray(entry.rows) ? entry.rows : [] }];
    if (Array.isArray(entry.docRows)) subjects.push({ key: "doc", label: "Docstring", kind: "prose", rows: entry.docRows });
    const kind = asText(asRecord(asRecord(node.current?.symbols)[name] || asRecord(node.base?.symbols)[name]).kind);
    openDiffDialog({ title: name, kind, path: node.path, status: asText(entry.status, "modified"), subjects, active: "source" });
  }

  // Current source rows of unchanged symbols, keyed by path, symbol and the module hash the server read
  // them at. The viewer looks rows up by the hash its own scan holds, so an edited module fetches again.
  const SYMBOL_SOURCE_CACHE_MAX = 100;
  const symbolSourceCache = new Map();
  const SYMBOL_SOURCE_ERRORS = {
    404: "This symbol is not in the current scan. Open it again after the view refreshes.",
    409: "The file changed after the scan. Open it again in a moment.",
  };

  async function openSymbolSource(node, name) {
    const symbol = asRecord(asRecord(node.current?.symbols)[name]);
    const sourceDialog = (rows, message) => ({
      title: name,
      kind: asText(symbol.kind),
      path: node.path,
      status: state.model.compare ? "same" : null,
      subjects: [{ key: "source", label: "Source", kind: "source", rows }],
      active: "source",
      message,
    });
    const cacheKey = JSON.stringify([node.path, name, asText(node.current?.hash)]);
    const cached = symbolSourceCache.get(cacheKey);
    if (cached) {
      symbolSourceCache.delete(cacheKey);
      symbolSourceCache.set(cacheKey, cached);
      openDiffDialog(sourceDialog(cached));
      return;
    }
    const loading = sourceDialog([], "Loading source…");
    openDiffDialog(loading);
    // The reader may close the popup or open another symbol before the answer arrives.
    const stillWaiting = () => diffDialog === loading && $("diff-dialog").open;
    try {
      const query = new URLSearchParams({ path: node.path, symbol: name });
      const response = await fetch(`./symbol.json?${query}`, { cache: "no-store" });
      if (!response.ok) {
        loading.message = SYMBOL_SOURCE_ERRORS[response.status] || `Could not load the source (HTTP ${response.status}).`;
      } else {
        const data = await response.json();
        const key = JSON.stringify([node.path, name, asText(data.hash)]);
        if (symbolSourceCache.has(key)) symbolSourceCache.delete(key);
        symbolSourceCache.set(key, data.rows);
        if (symbolSourceCache.size > SYMBOL_SOURCE_CACHE_MAX) {
          symbolSourceCache.delete(symbolSourceCache.keys().next().value);
        }
        if (stillWaiting()) openDiffDialog(sourceDialog(data.rows));
        return;
      }
    } catch (error) {
      loading.message = `Could not load the source. ${asText(error?.message)}`;
    }
    if (stillWaiting()) drawDiffDialog();
  }

  function bindDiffDialog() {
    const dialog = $("diff-dialog");
    $("diff-dialog-close").addEventListener("click", () => dialog.close());
    document.querySelectorAll("[data-diff-nav]").forEach((btn) => {
      btn.addEventListener("click", () => diffDialog.nav?.go(Number(btn.dataset.diffNav)));
    });
    // The dialog fills its own box, so a click whose target is the dialog itself hit the backdrop.
    // The press must start there too: a text drag that ends outside the box also clicks the dialog.
    let pressedBackdrop = false;
    dialog.addEventListener("mousedown", (event) => {
      pressedBackdrop = event.target === dialog;
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog && pressedBackdrop) dialog.close();
    });
    document.querySelectorAll("[data-dialog-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        diffDialogView = btn.dataset.dialogView;
        drawDiffDialog();
      });
    });
    document.querySelectorAll("[data-dialog-layout]").forEach((btn) => {
      btn.addEventListener("click", () => {
        diffDialogLayout = btn.dataset.dialogLayout;
        drawDiffDialog();
      });
    });

    diffCopyBar = buildDiffCopyBar();
    dialog.appendChild(diffCopyBar);
    const body = $("diff-dialog-body");
    body.addEventListener("mousedown", (event) => {
      hideDiffCopyBar();
      const view = body.querySelector(".diff-view");
      if (view && !view.classList.contains("diff-prose")) view.dataset.side = diffSideAt(event.target);
    });
    // The toolbar stays where it was placed, so it leaves once the lines scroll away from it.
    body.addEventListener("scroll", hideDiffCopyBar);
    dialog.addEventListener("close", hideDiffCopyBar);
    document.addEventListener("mouseup", (event) => {
      if (dialog.open && !diffCopyBar.contains(event.target)) showDiffCopyBar(event.clientX);
    });
    document.addEventListener("keyup", (event) => {
      if (dialog.open && (event.shiftKey || event.key === "Shift")) showDiffCopyBar();
    });
    document.addEventListener("selectionchange", () => {
      if (dialog.open && window.getSelection().isCollapsed) hideDiffCopyBar();
    });
    // Copying a drag over several lines gives that side's lines whole, instead of the browser's
    // text, which mixes base and current lines.
    document.addEventListener("copy", (event) => {
      const picked = readDiffSelection();
      if (!picked || picked.taken < 2) return;
      event.clipboardData.setData("text/plain", diffSelectionCode(picked));
      event.preventDefault();
    });
  }

  function setFocusAnchor(item) {
    const gs = state.graph;
    gs.focusAnchor = item;
    gs.selected = item;
    gs.focusOnly = true;
    renderGraph(true);
  }

  function exitFocusMode() {
    const gs = state.graph;
    const formerKey =
      gs.selected?.type === "node"
        ? gs.selected.key
        : gs.focusAnchor?.type === "node"
          ? gs.focusAnchor.key
          : null;
    gs.focusOnly = false;
    gs.focusAnchor = null;
    if (formerKey) renderGraph(false, formerKey);
    else renderGraph(true);
  }

  function migrateNodeRefAfterToggle(item, pkgPath, action) {
    if (!item || item.type !== "node") return item;
    if (action === "expand" && item.key === `pkg:${pkgPath}`) {
      return { type: "node", key: `grp:${pkgPath}` };
    }
    if (action === "collapse") {
      if (
        item.key === `grp:${pkgPath}` ||
        item.key.startsWith(`file:${pkgPath}/`) ||
        item.key.startsWith(`pkg:${pkgPath}/`) ||
        item.key.startsWith(`grp:${pkgPath}/`)
      ) {
        return { type: "node", key: `pkg:${pkgPath}` };
      }
    }
    return item;
  }

  function togglePackage(pkgPath, action) {
    const gs = state.graph;
    const beforeAnchorKey =
      gs.focusOnly && gs.focusAnchor?.type === "node"
        ? gs.focusAnchor.key
        : action === "expand"
          ? `pkg:${pkgPath}`
          : `grp:${pkgPath}`;

    let preserveAnchor = null;
    const oldPos = gs.layout?.nodePositions.get(beforeAnchorKey);
    if (oldPos) {
      const afterAnchor = migrateNodeRefAfterToggle({ type: "node", key: beforeAnchorKey }, pkgPath, action);
      preserveAnchor = {
        key: afterAnchor.key,
        screenX: viewports.graph.x + (oldPos.x + oldPos.width / 2) * viewports.graph.scale,
        screenY: viewports.graph.y + (oldPos.y + oldPos.height / 2) * viewports.graph.scale,
      };
    }

    if (action === "expand") {
      gs.expanded.add(pkgPath);
      gs.collapsed.delete(pkgPath);
    } else {
      gs.collapsed.add(pkgPath);
      gs.expanded.delete(pkgPath);
    }

    gs.selected = migrateNodeRefAfterToggle(gs.selected, pkgPath, action);
    gs.focusAnchor = migrateNodeRefAfterToggle(gs.focusAnchor, pkgPath, action);
    gs.hover = null;
    renderGraph(false, null, preserveAnchor);
  }

  function revealGraphModule(modulePath, opts = {}) {
    if (!state.model?.nodeByPath.has(modulePath)) return Promise.resolve();
    const gs = state.graph;
    if (opts.clearFilters) {
      gs.drillPath = "";
      gs.cyclesOnly = false;
    }
    if (state.model.nodeByPath.get(modulePath)?.isTest) gs.hideTests = false;
    // Expand all ancestor directory prefixes so file leaf is visible
    const parts = modulePath.split("/");
    for (let i = 1; i < parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      gs.expanded.add(prefix);
      gs.collapsed.delete(prefix);
    }
    gs.highlightQuery = opts.highlightQuery || "";
    const item = { type: "node", key: `file:${modulePath}` };
    gs.selected = item;
    gs.hover = null;

    if (opts.focus === true || (opts.keepFocusMoveAnchor && gs.focusOnly)) {
      gs.focusAnchor = item;
      gs.focusOnly = true;
      return renderGraph(true);
    }
    if (opts.preserveFocusAnchor && gs.focusOnly) {
      return renderGraph(false, item.key).then(() => {
        if (gs.focusOnly && !gs.layout?.nodePositions.has(item.key)) {
          gs.focusOnly = false;
          gs.focusAnchor = null;
          return renderGraph(false, item.key);
        }
      });
    }
    if (gs.focusOnly) {
      gs.focusOnly = false;
      gs.focusAnchor = null;
    }
    return renderGraph(false, item.key);
  }

  // Selects module `modulePath` in the graph. In focus mode a module already on screen is selected in
  // place; any other module is revealed, and focus mode ends only when the module still stays hidden.
  function selectGraphModule(modulePath) {
    const gs = state.graph;
    const leafKey = `file:${modulePath}`;
    if (gs.focusOnly && gs.layout?.sceneData?.leafById.has(leafKey)) {
      gs.selected = { type: "node", key: leafKey };
      updateGraphSelectionClasses();
      renderGraphInspector();
      return;
    }
    revealGraphModule(modulePath, { preserveFocusAnchor: gs.focusOnly });
  }

  function jumpToGraphModule(modulePath) {
    if (!state.model?.nodeByPath.has(modulePath)) return;
    const gs = state.graph;
    const cleared = [];
    if (gs.focusOnly) cleared.push("focus mode (F)");
    if (gs.drillPath) cleared.push("drill-down");
    if (gs.cyclesOnly) cleared.push("cycles only");
    const prev = cleared.length
      ? {
          drillPath: gs.drillPath,
          cyclesOnly: gs.cyclesOnly,
          focusOnly: gs.focusOnly,
          focusAnchor: gs.focusAnchor,
          focusDirection: gs.focusDirection,
          focusHops: gs.focusHops,
          selected: gs.selected,
          expanded: new Set(gs.expanded),
          collapsed: new Set(gs.collapsed),
          scale: viewports.graph.scale,
          x: viewports.graph.x,
          y: viewports.graph.y,
        }
      : null;

    gs.query = "";
    $("search").value = "";
    closeSearchDropdown();
    state.mode = "graph";
    renderTabCounts();
    revealGraphModule(modulePath, { clearFilters: true }).then(() => {
      if (prev) {
        showToast(
          `Cleared ${cleared.join(", ")} to show the module`,
          "Undo",
          () => {
            gs.drillPath = prev.drillPath;
            gs.cyclesOnly = prev.cyclesOnly;
            gs.focusOnly = prev.focusOnly;
            gs.focusAnchor = prev.focusAnchor;
            gs.focusDirection = prev.focusDirection;
            gs.focusHops = prev.focusHops;
            gs.selected = prev.selected;
            gs.expanded = prev.expanded;
            gs.collapsed = prev.collapsed;
            renderGraph(true);
          }
        );
      }
    });
  }

  function computeSearchResults(rawQuery) {
    const q = asText(rawQuery).trim().toLocaleLowerCase();
    const gs = state.graph;
    if (!q || !state.model) return [];
    const results = [];
    const indexMap = state.model.searchIndex;
    for (const node of state.model.nodes) {
      if (gs.drillPath && !(node.path === `${gs.drillPath}.py` || node.path.startsWith(`${gs.drillPath}/`))) {
        continue;
      }
      const entry = indexMap?.get(node.path);
      if (!entry) continue;
      let rank = 99;
      let reason = "";
      if (entry.stem === q || entry.fileName === q) {
        rank = 0;
        reason = "Exact file name";
      } else if (entry.fileName.startsWith(q)) {
        rank = 1;
        reason = "File name";
      } else if (entry.fileName.includes(q)) {
        rank = 2;
        reason = "File name";
      } else if (entry.lowerPath.includes(q)) {
        rank = 3;
        reason = "Path";
      } else {
        let matchedSym = "";
        let symRank = 99;
        for (const s of entry.syms) {
          if (s.lower === q) {
            matchedSym = s.name;
            symRank = 4;
            break;
          }
          if (s.lower.startsWith(q) && symRank > 4.5) {
            matchedSym = s.name;
            symRank = 4.5;
          } else if (s.lower.includes(q) && symRank > 5) {
            matchedSym = s.name;
            symRank = 5;
          }
        }
        if (matchedSym) {
          rank = symRank;
          reason = `Symbol: ${matchedSym}`;
        } else if (entry.docLower.includes(q)) {
          rank = 6;
          reason = "Docstring";
        }
      }
      if (rank >= 99) continue;
      const isHiddenTest = Boolean(gs.hideTests && node.isTest);
      if (isHiddenTest) rank += 10;
      results.push({ path: node.path, rank, reason, isHiddenTest });
    }
    results.sort((a, b) => a.rank - b.rank || a.path.localeCompare(b.path, "en"));
    return results;
  }

  function closeSearchDropdown() {
    const box = $("search-results");
    if (!box) return;
    box.hidden = true;
    box.replaceChildren();
    $("search").setAttribute("aria-expanded", "false");
    state.graph.searchMatches = [];
    state.graph.searchIndex = -1;
  }

  function updateSearchSelection() {
    const box = $("search-results");
    const gs = state.graph;
    if (!box || box.hidden) return;
    const head = box.querySelector(".search-dropdown-head");
    const total = gs.searchMatches.length;
    if (head && total) {
      head.textContent = `${plural(total, "result")} · ${gs.searchIndex + 1}/${total} · Enter to jump`;
    }
    const items = box.querySelectorAll(".search-result-item");
    for (let idx = 0; idx < items.length; idx += 1) {
      items[idx].setAttribute("aria-selected", String(idx === gs.searchIndex));
    }
  }

  function renderSearchDropdown() {
    const box = $("search-results");
    const gs = state.graph;
    const raw = $("search").value;
    const results = computeSearchResults(raw);
    gs.searchMatches = results.map((r) => r.path);
    if (!raw.trim()) {
      closeSearchDropdown();
      return;
    }
    const visible = results.slice(0, 12);
    if (gs.searchIndex < 0 || gs.searchIndex >= visible.length) {
      gs.searchIndex = visible.length ? 0 : -1;
    }
    box.replaceChildren();
    const headText = visible.length
      ? `${plural(results.length, "result")} · ${gs.searchIndex + 1}/${results.length} · Enter to jump`
      : `No matches for "${raw.trim()}"`;
    box.appendChild(element("div", "search-dropdown-head", headText));

    visible.forEach((res, idx) => {
      const btn = element("button", "search-result-item");
      btn.type = "button";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(idx === gs.searchIndex));
      const main = element("div", "search-result-main");
      const parts = res.path.split("/");
      main.appendChild(element("span", "search-result-title", parts.pop() || res.path));
      main.appendChild(element("span", "search-result-path", res.path));
      const badges = element("div", "search-result-badges");
      if (res.isHiddenTest) badges.appendChild(element("span", "search-reason test-pill", "Test"));
      badges.appendChild(element("span", "search-reason", res.reason));
      btn.append(main, badges);
      btn.addEventListener("mousedown", (event) => event.preventDefault());
      btn.addEventListener("click", () => {
        const q = gs.query.trim();
        gs.query = "";
        $("search").value = "";
        closeSearchDropdown();
        revealGraphModule(res.path, { highlightQuery: q, keepFocusMoveAnchor: true });
      });
      box.appendChild(btn);
    });
    box.hidden = false;
    $("search").setAttribute("aria-expanded", "true");
  }

  function makeJumpToGraphButton(evidencePath) {
    if (!evidencePath || !state.model?.nodeByPath.has(evidencePath)) return null;
    const btn = element("button", "action-btn", "Show module in graph");
    btn.type = "button";
    btn.addEventListener("click", () => jumpToGraphModule(evidencePath));
    return btn;
  }

  function bindGraphEvents() {
    const svg = $("graph-svg");
    const gs = state.graph;

    svg.addEventListener("pointermove", () => {
      gs.suppressHoverUntilMove = false;
    });

    svg.addEventListener("click", (event) => {
      if (viewports.graph.dragged) return;
      const toggle = event.target.closest?.("[data-pkg-toggle]");
      if (toggle) {
        event.stopPropagation();
        togglePackage(toggle.dataset.pkgToggle, toggle.dataset.pkgAction);
        return;
      }
      const drill = event.target.closest?.("[data-pkg-drill]");
      if (drill) {
        event.stopPropagation();
        gs.drillPath = drill.dataset.pkgDrill;
        gs.selected = null;
        gs.focusAnchor = null;
        viewports.graph.fitted = false;
        renderGraph(true);
        return;
      }
      const owner = event.target.closest?.("[data-graph-type]");
      if (!owner) {
        if (gs.selected) {
          gs.selected = null;
          updateGraphSelectionClasses();
          renderGraphInspector();
        }
        return;
      }
      const item = { type: owner.dataset.graphType, key: owner.dataset.graphKey };
      if (event.metaKey || event.ctrlKey) {
        event.preventDefault();
        setFocusAnchor(item);
        return;
      }
      const same = gs.selected?.type === item.type && gs.selected.key === item.key;
      if (same && event.detail >= 2) return;
      gs.selected = same ? null : item;
      updateGraphSelectionClasses();
      renderGraphInspector();
    });

    svg.addEventListener("dblclick", (event) => {
      const owner = event.target.closest?.("[data-graph-type='node']");
      if (!owner) return;
      const key = owner.dataset.graphKey;
      if (key.startsWith("pkg:")) {
        event.stopPropagation();
        togglePackage(key.slice(4), "expand");
      } else if (key.startsWith("grp:")) {
        event.stopPropagation();
        togglePackage(key.slice(4), "collapse");
      } else if (key.startsWith("file:")) {
        event.stopPropagation();
        setFocusAnchor({ type: "node", key });
      }
    });

    svg.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const owner = event.target.closest?.("[data-graph-type]");
      if (!owner) return;
      event.preventDefault();
      const item = { type: owner.dataset.graphType, key: owner.dataset.graphKey };
      if (event.metaKey || event.ctrlKey) {
        setFocusAnchor(item);
        return;
      }
      const same = gs.selected?.type === item.type && gs.selected.key === item.key;
      gs.selected = same ? null : item;
      updateGraphSelectionClasses();
      renderGraphInspector();
    });

    let hoverRaf = 0;
    const flushHover = () => {
      hoverRaf = 0;
      updateGraphSelectionClasses({ syncUrl: false });
      if (!gs.selected) renderGraphInspector();
    };
    const scheduleHover = () => {
      if (!hoverRaf) hoverRaf = requestAnimationFrame(flushHover);
    };

    svg.addEventListener("pointerover", (event) => {
      if (gs.suppressHoverUntilMove) return;
      const owner = event.target.closest?.("[data-graph-type]");
      if (!owner) return;
      const next = { type: owner.dataset.graphType, key: owner.dataset.graphKey };
      if (gs.hover?.type === next.type && gs.hover?.key === next.key) return;
      gs.hover = next;
      scheduleHover();
    });
    svg.addEventListener("pointerout", (event) => {
      const owner = event.target.closest?.("[data-graph-type]");
      if (owner && !owner.contains(event.relatedTarget)) {
        gs.hover = null;
        scheduleHover();
      }
    });

    viewports.graph.onTransform = () => {
      updateGraphSemanticZoom();
      updateGraphMinimapViewport();
      updateGraphViewportCulling(false);
    };

    const minimapSvg = $("graph-minimap-svg");
    if (minimapSvg) {
      let minimapDragging = false;
      let minimapRect = null;
      const panFromMinimapEvent = (clientX, clientY) => {
        const bounds = gs.minimapBounds;
        const rect = minimapRect;
        if (!bounds || !rect || !rect.width || !rect.height) return;
        const vbScale = Math.min(rect.width / bounds.width, rect.height / bounds.height);
        const offsetX = (rect.width - bounds.width * vbScale) / 2;
        const offsetY = (rect.height - bounds.height * vbScale) / 2;
        const wx = bounds.minX + (clientX - rect.left - offsetX) / vbScale;
        const wy = bounds.minY + (clientY - rect.top - offsetY) / vbScale;
        const stageW = viewports.graph.stageW || 0;
        const stageH = viewports.graph.stageH || 0;
        if (!stageW || !stageH) return;
        viewports.graph.x = stageW / 2 - wx * viewports.graph.scale;
        viewports.graph.y = stageH / 2 - wy * viewports.graph.scale;
        viewports.graph.fitted = true;
        viewports.graph.scheduleApply();
      };
      minimapSvg.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        minimapDragging = true;
        minimapRect = minimapSvg.getBoundingClientRect();
        minimapSvg.setPointerCapture(event.pointerId);
        panFromMinimapEvent(event.clientX, event.clientY);
      });
      minimapSvg.addEventListener("pointermove", (event) => {
        if (minimapDragging) panFromMinimapEvent(event.clientX, event.clientY);
      });
      const stopMini = () => {
        minimapDragging = false;
        minimapRect = null;
      };
      minimapSvg.addEventListener("pointerup", stopMini);
      minimapSvg.addEventListener("pointercancel", stopMini);
    }
  }

  function collectDescendantLeafIds(item, out) {
    if (item.kind !== "group") {
      out.add(item.id);
      return;
    }
    for (const child of item.children) collectDescendantLeafIds(child, out);
  }

  function computeGraphHighlight(layout, anchor) {
    const empty = {
      active: false,
      connectedNodes: new Set(),
      incomingNodes: new Set(),
      outgoingNodes: new Set(),
      connectedEdges: new Set(),
      incomingEdges: new Set(),
      outgoingEdges: new Set(),
      connectedGroups: new Set(),
    };
    if (!layout || !layout.sceneData || !anchor) return empty;
    const sceneData = layout.sceneData;

    const connectedNodes = new Set();
    const incomingNodes = new Set();
    const outgoingNodes = new Set();
    const connectedEdges = new Set();
    const incomingEdges = new Set();
    const outgoingEdges = new Set();

    if (anchor.type === "node") {
      const seeds = sceneData.leafById.has(anchor.key)
        ? [anchor.key]
        : layout.groupLeaves?.get(anchor.key) || [];
      if (!seeds.length) return empty;
      for (const s of seeds) {
        connectedNodes.add(s);
        for (const b of layout.outBundles?.get(s) || []) {
          connectedEdges.add(b.key);
          outgoingEdges.add(b.key);
          connectedNodes.add(b.target);
          outgoingNodes.add(b.target);
        }
        for (const b of layout.inBundles?.get(s) || []) {
          connectedEdges.add(b.key);
          incomingEdges.add(b.key);
          connectedNodes.add(b.source);
          incomingNodes.add(b.source);
        }
      }
    } else if (anchor.type === "edge") {
      const b = sceneData.bundleByKey.get(anchor.key);
      if (!b) return empty;
      connectedEdges.add(b.key);
      connectedNodes.add(b.source);
      connectedNodes.add(b.target);
      incomingNodes.add(b.source);
      outgoingNodes.add(b.target);
    }

    const connectedGroups = new Set();
    if (anchor.type === "node" && layout.groupLeaves?.has(anchor.key)) {
      connectedGroups.add(anchor.key);
    }
    if (layout.leafAncestors) {
      for (const lid of connectedNodes) {
        for (const gid of layout.leafAncestors.get(lid) || []) {
          connectedGroups.add(gid);
        }
      }
    }

    return {
      active: true,
      connectedNodes,
      incomingNodes,
      outgoingNodes,
      connectedEdges,
      incomingEdges,
      outgoingEdges,
      connectedGroups,
    };
  }

  function updateGraphSelectionClasses(options = {}) {
    const syncUrl = options.syncUrl !== false;
    const gs = state.graph;
    const layout = gs.layout;
    if (!layout || !layout.sceneEl) return;
    const anchor = gs.focusOnly && gs.focusAnchor ? gs.selected : (gs.selected || gs.hover);
    const anchorSig = anchor ? `${anchor.type}:${anchor.key}` : "";
    const hl = computeGraphHighlight(layout, anchor);
    const prev = layout.litState;

    if (prev.active !== hl.active) {
      layout.sceneEl.classList.toggle("has-highlight", hl.active);
    }

    const focusKey = gs.focusOnly && gs.focusAnchor?.type === "node" ? gs.focusAnchor.key : null;
    const selectedNode = gs.selected?.type === "node" ? gs.selected.key : null;
    const hoverNode = gs.hover?.type === "node" ? gs.hover.key : null;
    const selectedEdge = gs.selected?.type === "edge" ? gs.selected.key : null;
    const hoverEdge = gs.hover?.type === "edge" ? gs.hover.key : null;

    const dirtyNodes = new Set(prev.nodes);
    for (const k of hl.connectedNodes) dirtyNodes.add(k);
    if (prev.focusKey) dirtyNodes.add(prev.focusKey);
    if (focusKey) dirtyNodes.add(focusKey);
    if (prev.selectedNode) dirtyNodes.add(prev.selectedNode);
    if (selectedNode) dirtyNodes.add(selectedNode);
    if (prev.hoverNode) dirtyNodes.add(prev.hoverNode);
    if (hoverNode) dirtyNodes.add(hoverNode);

    for (const k of dirtyNodes) {
      const el = layout.nodeEls.get(k);
      if (!el) continue;
      el.classList.toggle("is-selected", selectedNode === k);
      el.classList.toggle("is-hover", hoverNode === k);
      el.classList.toggle("is-focus-anchor", focusKey === k);
      el.classList.toggle("is-connected", hl.active && hl.connectedNodes.has(k));
      el.classList.toggle("is-incoming", hl.active && hl.incomingNodes.has(k));
      el.classList.toggle("is-outgoing", hl.active && hl.outgoingNodes.has(k));
    }

    const dirtyGroups = new Set(prev.groups);
    for (const k of hl.connectedGroups) dirtyGroups.add(k);
    if (prev.focusKey) dirtyGroups.add(prev.focusKey);
    if (focusKey) dirtyGroups.add(focusKey);
    if (prev.selectedNode) dirtyGroups.add(prev.selectedNode);
    if (selectedNode) dirtyGroups.add(selectedNode);

    for (const k of dirtyGroups) {
      const el = layout.groupEls.get(k);
      if (!el) continue;
      el.classList.toggle("is-selected", selectedNode === k);
      el.classList.toggle("is-focus-anchor", focusKey === k);
      el.classList.toggle("is-connected", hl.active && hl.connectedGroups.has(k));
    }

    const dirtyEdges = new Set(prev.edges);
    for (const k of hl.connectedEdges) dirtyEdges.add(k);
    if (prev.selectedEdge) dirtyEdges.add(prev.selectedEdge);
    if (selectedEdge) dirtyEdges.add(selectedEdge);
    if (prev.hoverEdge) dirtyEdges.add(prev.hoverEdge);
    if (hoverEdge) dirtyEdges.add(hoverEdge);

    const raiseEdges = anchorSig !== prev.anchorSig || selectedEdge !== prev.selectedEdge;
    const litEdges = raiseEdges ? [] : null;
    for (const k of dirtyEdges) {
      const entry = layout.edgeEls.get(k);
      if (!entry) continue;
      const selected = selectedEdge === k;
      const hovered = hoverEdge === k;
      const connected = hl.active && hl.connectedEdges.has(k);
      const incoming = hl.active && hl.incomingEdges.has(k) && !hl.outgoingEdges.has(k);
      const outgoing = hl.active && hl.outgoingEdges.has(k);
      entry.g.classList.toggle("is-selected", selected);
      entry.g.classList.toggle("is-hover", hovered);
      entry.g.classList.toggle("is-connected", connected);
      entry.g.classList.toggle("is-incoming", incoming);
      entry.g.classList.toggle("is-outgoing", outgoing);
      const marker = entry.changed
        ? entry.baseMarker
        : selected || hovered
          ? "select"
          : outgoing
            ? state.model.compare ? "out" : "active"
            : incoming
              ? "incoming"
              : entry.baseMarker;
      if (marker !== entry.marker) {
        entry.marker = marker;
        entry.line.setAttribute("marker-end", `url(#graph-arrow-${marker})`);
      }
      if (raiseEdges && (selected || connected)) litEdges.push(entry.g);
    }
    if (raiseEdges && layout.edgeLayerEl && litEdges.length) {
      for (const el of litEdges) layout.edgeLayerEl.appendChild(el);
    }

    layout.litState = {
      active: hl.active,
      anchorSig,
      focusKey,
      selectedNode,
      hoverNode,
      selectedEdge,
      hoverEdge,
      nodes: hl.connectedNodes,
      groups: hl.connectedGroups,
      edges: hl.connectedEdges,
    };

    if (syncUrl) syncUrlHash();
  }

  // ---------- Unified ELK Interpreted Renderer (context, dataflow, domain, state) ----------

  function computeInterpretedNodeSize(mode, node) {
    if (mode === "state" && (node.kind === "initial" || node.kind === "final")) {
      return { width: 146, height: oldLabel(node) ? 57 : 42 };
    }
    if (mode === "domain" && node.kind === "entity") {
      const titleCount = wrapLines(oldLabel(node), 24, 2).length + wrapLines(node.label, 24, 2).length;
      const attrs = node.attributes || [];
      const shownCount = Math.min(8, attrs.length) + (attrs.length > 8 ? 1 : 0);
      const height = Math.max(106, 46 + titleCount * 16 + 14 + shownCount * 15 + 14);
      return { width: 256, height };
    }
    const titleCount = wrapLines(oldLabel(node), 25, 2).length + wrapLines(node.label, 25, 2).length;
    const descLines = wrapLines(node.description || node.doc || "No description", 32, 3);
    const height = Math.max(98, 42 + titleCount * 16 + descLines.length * 14 + 20);
    return { width: 248, height };
  }

  function moduleDiffButton(path) {
    const readable = Array.isArray(asRecord(state.payload.moduleDiffs[path]).rows);
    const btn = element("button", "action-btn", "Show module diff");
    btn.type = "button";
    btn.disabled = !readable;
    btn.title = readable ? "Show the module diff" : "Source could not be read";
    btn.addEventListener("click", () => openModuleDiff(path));
    return btn;
  }

  function appendChangeBlock(box, rec) {
    const mark = changeMark(rec);
    if (!mark) return;
    box.appendChild(element("div", "inspector-rule"));
    box.appendChild(element("div", "detail-label", "This change"));
    if (!rec.change) {
      box.appendChild(element("span", "change-pill indirect", "Reached through imports"));
      const list = element("div", "impact-list");
      for (const impact of rec.impacts) {
        const names = Array.isArray(impact.names) ? impact.names : [];
        const through = Array.isArray(impact.through) ? impact.through : [];
        const row = element("div", "impact-row");
        row.append(
          element("div", "impact-via", asText(impact.via)),
          element("div", "impact-names", names.length ? names.join(", ") : "whole module")
        );
        if (through.length) row.appendChild(element("div", "impact-through", `through ${through.join(" → ")}`));
        row.appendChild(moduleDiffButton(asText(impact.via)));
        list.appendChild(row);
      }
      box.appendChild(list);
      return;
    }
    const isModule = mark.module;
    box.appendChild(element("span", `change-pill ${mark.key}`, `${statusLabel(mark.key)} · ${isModule ? "whole module" : "symbol"}`));
    const actions = element("div", "inspector-actions");
    const node = state.model.nodeByPath.get(rec.path);
    const symbolChanged = node && rec.symbol && (asRecord(asRecord(node.diff?.symbols)[rec.symbol]).status || "same") !== "same";
    const popup = symbolChanged ? symbolPopup(node, rec.symbol) : null;
    if (popup) {
      const btn = element("button", "action-btn", "Show diff");
      btn.type = "button";
      btn.title = popup.hint;
      btn.addEventListener("click", popup.open);
      actions.appendChild(btn);
    }
    if (isModule) actions.appendChild(moduleDiffButton(rec.path));
    if (actions.childElementCount) box.appendChild(actions);
  }

  const DIAGRAM_STATUS_LABEL = {
    added: "Added to diagram",
    modified: "Changed in diagram",
    removed: "Removed from diagram",
    same: "Unchanged in diagram",
  };
  const DIAGRAM_FIELD_LABEL = {
    label: "Label",
    kind: "Kind",
    description: "Description",
    icon: "Icon",
    sourceCardinality: "Source cardinality",
    targetCardinality: "Target cardinality",
  };

  function appendFieldChange(list, label, oldText, newText) {
    const row = element("div", "diagram-field");
    row.append(
      element("div", "detail-label", label),
      element("span", "diagram-old", oldText || "none"),
      element("span", "diagram-arrow", "→"),
      element("span", "diagram-new", newText || "none")
    );
    list.appendChild(row);
  }

  function appendDiagramBlock(box, rec, focal) {
    const change = rec.diagram;
    if (!change) return;
    box.appendChild(element("div", "inspector-rule"));
    box.appendChild(element("div", "detail-label", "Diagram change"));
    if (!change.moved || change.status !== "same") {
      box.appendChild(element("span", `change-pill ${change.status}`, DIAGRAM_STATUS_LABEL[change.status] || change.status));
    }
    if (change.moved) box.appendChild(element("span", "change-pill moved", `${MARKS.moved.glyph} Moved in the step order`));
    const before = change.before;
    if (!before || !change.fields.length) return;
    const list = element("div", "diagram-fields");
    for (const field of change.fields) {
      if (field === "attributes") {
        const row = element("div", "diagram-field");
        row.appendChild(element("div", "detail-label", "Attributes"));
        for (const attr of before.attributes.filter((a) => !rec.attributes.includes(a))) {
          row.appendChild(element("div", "diagram-attr is-removed", `− ${attr}`));
        }
        for (const attr of rec.attributes.filter((a) => !before.attributes.includes(a))) {
          row.appendChild(element("div", "diagram-attr is-added", `+ ${attr}`));
        }
        list.appendChild(row);
      } else if (field === "focal") {
        appendFieldChange(list, "Focal system", focal ? "no" : "yes", focal ? "yes" : "no");
      } else {
        appendFieldChange(list, DIAGRAM_FIELD_LABEL[field] || field, asText(before[field]), asText(rec[field]));
      }
    }
    box.appendChild(list);
  }

  function drawEvidencePanel(root, itemRecord, viewNodes, isPreview = false) {
    const box = element("div");
    const isNode = itemRecord.isNode;
    const rec = itemRecord.record;
    box.appendChild(makeKicker(isNode ? itemRecord.kindLabel : "RELATIONSHIP", isPreview));
    box.appendChild(element("h3", "inspector-title", rec.label));
    if (isNode && rec.description) {
      box.appendChild(element("div", "inspector-path", rec.description));
    }
    if (!isNode && viewNodes) {
      const byId = new Map(viewNodes.map((n) => [n.id, n]));
      const summary = element("div", "edge-summary");
      summary.append(
        element("span", "", byId.get(rec.source)?.label || rec.source),
        element("span", "arrow", "→"),
        element("span", "", byId.get(rec.target)?.label || rec.target)
      );
      box.appendChild(summary);
      if (rec.sourceCardinality || rec.targetCardinality) {
        box.appendChild(
          element("div", "inspector-path", `${rec.sourceCardinality || "?"} → ${rec.targetCardinality || "?"}`)
        );
      }
    }
    if (isNode && rec.attributes?.length) {
      box.appendChild(element("div", "inspector-rule"));
      box.appendChild(element("div", "detail-label", "Attributes"));
      box.appendChild(element("div", "doc-block", rec.attributes.join("\n")));
    }
    appendDiagramBlock(box, rec, Boolean(itemRecord.focal));
    if (rec.stale) {
      const reason =
        { missing: "Evidence removed (missing)", unparsed: "Evidence unknown (file does not parse)" }[rec.staleReason] ||
        "Evidence changed (stale)";
      box.appendChild(element("span", "stale-badge", `${MARKS.stale.short} ${reason}`));
    }
    appendChangeBlock(box, rec);
    box.appendChild(element("div", "inspector-rule"));
    box.appendChild(element("div", "detail-label", "Evidence location"));
    const savedLine = itemRecord.saved || rec.diagram?.status === "removed" ? "saved " : "";
    const loc = [rec.path, rec.symbol, rec.line ? `${savedLine}L${rec.line}` : ""].filter(Boolean).join(" · ");
    box.appendChild(element("div", `doc-block${loc ? "" : " empty"}`, loc || "No source location"));

    const jumpBtn = makeJumpToGraphButton(rec.path);
    if (jumpBtn) {
      const actions = element("div", "inspector-actions");
      actions.appendChild(jumpBtn);
      box.appendChild(actions);
    }

    box.appendChild(element("div", "inspector-rule"));
    // Evidence is compared with the snapshot saved with the view. Missing evidence has no current
    // description, so the saved one is shown in its place.
    const missing = rec.staleReason === "missing";
    const change = rec.docRows
      ? {
          hint: "Show the description diff against the saved view",
          dialog: {
            title: "Evidence description",
            path: [rec.path, rec.symbol].filter(Boolean).join(" · "),
            status: missing ? "removed" : "modified",
            sides: { base: "Saved", current: "Current" },
            subjects: [{ key: "doc", label: "Description", kind: "prose", rows: rec.docRows }],
            active: "doc",
          },
        }
      : null;
    appendDescription(box, "Description", missing ? rec.savedDoc : rec.doc, change);
    root.replaceChildren(box);
  }

  function savedLines(view) {
    return Boolean(view.baseMode) && view.sides?.a !== "current";
  }

  function renderInterpretedInspector(mode) {
    const cfg = INTERPRETED_CONFIG[mode];
    const st = state.interpreted[mode];
    const view = shownView(mode, st.name);
    const root = $(`${mode}-inspector`);
    const item = st.selected || st.hover;
    const isPreview = !st.selected && Boolean(st.hover);
    if (!view || !item) {
      root.replaceChildren(element("div", "empty-copy", "Select a node or relationship\nto see its evidence and description."));
      return;
    }
    const isNode = item.type === "node";
    const record = isNode
      ? view.nodes.find((n) => n.id === item.key)
      : view.relationships.find((r) => r.id === item.key);
    if (!record) {
      root.replaceChildren(element("div", "empty-copy", "Item not found."));
      return;
    }
    const focal = mode === "context" && record.id === view.system;
    const kindLabel = focal ? cfg.kinds.focal : cfg.kinds[record.kind] || asText(record.kind).toUpperCase();
    drawEvidencePanel(root, { isNode, record, kindLabel, focal, saved: savedLines(view) }, view.nodes, isPreview);
  }

  function syncViewSelector(mode, views, emptyText) {
    const labelEl = $(`${mode}-select-label`);
    const select = $(`${mode}-select`);
    const singleEl = $(`${mode}-single-title`);
    if (views.length === 1) {
      if (labelEl) labelEl.hidden = true;
      if (select) select.hidden = true;
      if (singleEl) {
        singleEl.textContent = viewLabel(views[0]);
        singleEl.hidden = false;
      }
      return;
    }
    if (labelEl) labelEl.hidden = false;
    if (select) select.hidden = false;
    if (singleEl) singleEl.hidden = true;
    if (!views.length && select && !select.options.length) {
      const opt = element("option", "", emptyText);
      opt.value = "";
      select.appendChild(opt);
    }
  }

  function renderInterpretedSelect(mode) {
    const cfg = INTERPRETED_CONFIG[mode];
    const st = state.interpreted[mode];
    const select = $(`${mode}-select`);
    const views = viewList(mode);
    select.replaceChildren();
    if (!views.length) {
      const opt = element("option", "", cfg.emptyText);
      opt.value = "";
      select.appendChild(opt);
      select.disabled = true;
      st.name = "";
      syncViewSelector(mode, views, cfg.emptyText);
      return null;
    }
    select.disabled = false;
    for (const view of views) {
      const opt = element("option", "", viewLabel(view));
      opt.value = view.name;
      select.appendChild(opt);
    }
    if (!views.some((v) => v.name === st.name)) st.name = views[0].name;
    select.value = st.name;
    syncViewSelector(mode, views, cfg.emptyText);
    if (state.mode === mode) syncUrlHash();
    return shownView(mode, st.name);
  }

  const DIAGRAM_BANNERS = {
    removed: "Removed since the base: this diagram existed at the base and is gone now.",
    new: "New since the base: every item in this diagram was added after the base.",
    "no-snapshot": "No saved diagram matches the base, so this is the current diagram with no diagram changes marked.",
    "no-base-commit": "The base is before the first commit, so there is no earlier diagram to compare.",
  };

  function renderViewBanner(mode, view) {
    const banner = $(`${mode}-banner`);
    let kind = "";
    let text = "";
    if (view?.diagramMode) {
      const history = view.history;
      if (view.removed) kind = "removed";
      else if (view.picked) kind = "";
      else if (history?.status === "new") kind = "new";
      else if (history?.status !== "matched") kind = history?.reason === "no-base-commit" ? "no-base-commit" : "no-snapshot";
      text = DIAGRAM_BANNERS[kind] || "";
      if (!kind && view.titleBefore !== null) {
        kind = "title";
        text = `Title changed: ${view.titleBefore} → ${view.title}`;
      }
    } else if (view?.baseMode && view.removed) {
      kind = "removed";
      text = DIAGRAM_BANNERS.removed;
    }
    banner.hidden = !text;
    banner.dataset.kind = kind;
    banner.textContent = text;
  }

  function renderBaseMissing(mode, view) {
    const box = $(`${mode}-base-missing`);
    box.hidden = !view?.missing;
    box.querySelector("strong").textContent = view?.missing || "";
  }

  const ICON_SHAPE_ATTRS = {
    path: ["d"],
    circle: ["cx", "cy", "r"],
    ellipse: ["cx", "cy", "rx", "ry"],
    line: ["x1", "y1", "x2", "y2"],
    polyline: ["points"],
    polygon: ["points"],
    rect: ["x", "y", "width", "height", "rx", "ry"],
  };
  const ICON_PAINT = {
    stroke: { fill: "none", stroke: "currentColor", "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round" },
    fill: { fill: "currentColor" },
  };
  const ICON_HREF_RE = /^data:image\/(?:svg\+xml|png);base64,/;

  function appendNodeIcon(g, name) {
    const icon = asRecord(state.payload.icons[name] || comparedIcons[name]);
    const slot = { class: "i-node-icon", x: "12", y: "8", width: "18", height: "18" };
    if (typeof icon.href === "string" && ICON_HREF_RE.test(icon.href)) {
      g.appendChild(svgElement("image", { ...slot, href: icon.href }));
      return true;
    }
    if (!Object.hasOwn(ICON_PAINT, icon.paint) || !Array.isArray(icon.shapes)) return false;
    const box = svgElement("svg", { ...slot, viewBox: "0 0 24 24", ...ICON_PAINT[icon.paint] });
    for (const shape of icon.shapes) {
      const [tag, rawAttrs] = Array.isArray(shape) ? shape : [];
      if (!Object.hasOwn(ICON_SHAPE_ATTRS, tag)) continue;
      const attrs = asRecord(rawAttrs);
      const kept = ICON_SHAPE_ATTRS[tag].filter((key) => Object.hasOwn(attrs, key));
      box.appendChild(svgElement(tag, Object.fromEntries(kept.map((key) => [key, attrs[key]]))));
    }
    g.appendChild(box);
    return true;
  }

  async function renderInterpretedMode(mode, forceFit = false) {
    const cfg = INTERPRETED_CONFIG[mode];
    const st = state.interpreted[mode];
    const view = renderInterpretedSelect(mode);
    const svg = $(`${mode}-svg`);
    const empty = $(`${mode}-empty`);
    const summary = $(`${mode}-summary`);
    const gen = ++st.renderGen;
    renderVersionPicks(mode);
    renderViewBanner(mode, view);
    renderBaseMissing(mode, view);

    if (!view) {
      svg.replaceChildren();
      empty.hidden = false;
      summary.textContent = cfg.emptyText;
      renderInterpretedInspector(mode);
      return;
    }
    empty.hidden = true;
    if (view.missing) {
      svg.replaceChildren();
      summary.textContent = view.title;
      renderInterpretedInspector(mode);
      return;
    }

    const sizes = new Map();
    const elkNodes = view.nodes.map((n) => {
      const sz = computeInterpretedNodeSize(mode, n);
      sizes.set(n.id, sz);
      return { id: n.id, width: sz.width, height: sz.height };
    });

    const elkEdges = view.relationships.map((r) => {
      const oldLines = wrapLines(oldLabel(r), 22, 3);
      const lines = wrapLines(r.label, 22, 3);
      const widest = Math.max(56, ...[...oldLines, ...lines].map((l) => estimateTextWidth(l, 6.4)));
      const labelW = Math.min(260, Math.max(76, widest + 18));
      const labelH = (oldLines.length + lines.length) * 14 + 10;
      const glyph = markTag(view, r);
      const markW = glyph ? tagWidth(glyph) : 0;
      const staleW = r.stale ? tagWidth(MARKS.stale.short) : 0;
      const tagsW = markW + staleW + (markW && staleW ? 4 : 0);
      return {
        id: r.id,
        sources: [r.source],
        targets: [r.target],
        labels: [{ text: r.label, width: labelW, height: labelH }],
        _oldLines: oldLines,
        _lines: lines,
        _labelW: labelW,
        _labelH: labelH,
        _tagsW: tagsW,
      };
    });

    const hasEdgeTags = elkEdges.some((e) => e._tagsW > 0);
    const layoutDirection =
      mode === "state" && view.nodes.length >= 3 && view.relationships.length <= view.nodes.length * 2
        ? "RIGHT"
        : cfg.direction;

    const layoutCacheKey = `i|${state.modelVersion}|${mode}|${view.name}|${layoutDirection}|${view.diagramMode ? "b" : view.baseMode ? "base" : "a"}${view.picked ? `|${view.sides.a}|${view.sides.b}` : ""}`;
    let laidOut = elkCacheGet(layoutCacheKey);
    if (!laidOut) {
      laidOut = await runElkLayout({
        id: "root",
        layoutOptions: {
          "elk.algorithm": "layered",
          "elk.direction": layoutDirection,
          "elk.edgeRouting": "ORTHOGONAL",
          "elk.layered.spacing.nodeNodeBetweenLayers": hasEdgeTags ? "104" : "88",
          "elk.spacing.nodeNode": "42",
          "elk.layered.spacing.edgeNodeBetweenLayers": "36",
          ...(hasEdgeTags ? { "elk.spacing.edgeLabel": "12", "elk.spacing.edgeEdge": "20" } : {}),
          "elk.edgeLabels.placement": "CENTER",
          "elk.separateConnectedComponents": "true",
        },
        children: elkNodes,
        edges: elkEdges,
      });
      if (gen !== st.renderGen || !laidOut) return;
      elkCacheSet(layoutCacheKey, laidOut);
    }

    const nodeById = new Map(view.nodes.map((n) => [n.id, n]));
    const posById = new Map();
    let minX = 0,
      minY = 0,
      maxX = laidOut.width || 600,
      maxY = laidOut.height || 400;
    for (const child of laidOut.children || []) {
      posById.set(child.id, { x: child.x, y: child.y, width: child.width, height: child.height });
      const node = nodeById.get(child.id);
      const hasCapsuleTag =
        mode === "state" &&
        node &&
        (node.kind === "initial" || node.kind === "final") &&
        (markTag(view, node) || node.stale);
      minX = Math.min(minX, child.x);
      minY = Math.min(minY, child.y - (hasCapsuleTag ? TAG_HEIGHT + 5 : 0));
      maxX = Math.max(maxX, child.x + child.width);
      maxY = Math.max(maxY, child.y + child.height);
    }
    for (const edge of laidOut.edges || []) {
      for (const sec of edge.sections || []) {
        for (const p of [sec.startPoint, ...(sec.bendPoints || []), sec.endPoint]) {
          minX = Math.min(minX, p.x - 20);
          minY = Math.min(minY, p.y - 20);
          maxX = Math.max(maxX, p.x + 20);
          maxY = Math.max(maxY, p.y + 20);
        }
      }
      for (const lbl of edge.labels || []) {
        minX = Math.min(minX, lbl.x - 10);
        minY = Math.min(minY, lbl.y - 10);
        maxX = Math.max(maxX, lbl.x + lbl.width + 10);
        maxY = Math.max(maxY, lbl.y + lbl.height + 10);
      }
    }

    const offsetX = -minX + 24;
    const offsetY = -minY + 24;
    const totalW = maxX - minX + 48;
    const totalH = maxY - minY + 48;

    svg.replaceChildren(makeMarkerDefs(mode));
    const scene = svgElement("g", { class: "canvas-scene" });
    const edgeLayer = svgElement("g");
    const nodeLayer = svgElement("g");

    const relById = new Map(view.relationships.map((r) => [r.id, r]));
    const specById = new Map(elkEdges.map((e) => [e.id, e]));

    for (const edge of laidOut.edges || []) {
      const rel = relById.get(edge.id);
      const spec = specById.get(edge.id);
      if (!rel || !spec) continue;
      const { d } = buildSectionPath(edge.sections, offsetX, offsetY);
      if (!d) continue;

      const isSelected =
        (st.selected?.type === "relationship" && st.selected.key === rel.id) ||
        (st.hover?.type === "relationship" && st.hover.key === rel.id);
      const mark = markOf(view, rel);

      const g = svgElement("g", {
        class: `i-edge ${markClass(mark)}${isSelected ? " is-selected" : ""}`,
        "data-i-mode": mode,
        "data-i-type": "relationship",
        "data-i-key": rel.id,
        "data-interactive": "true",
      });
      g.appendChild(
        svgElement("path", {
          d,
          class: "i-edge-hit",
          tabindex: "0",
          role: "button",
          "aria-label": `${rel.label}${rel.stale ? ", evidence changed" : ""}`,
        })
      );
      const line = svgElement("path", { d, class: "i-edge-line", "data-arrow": arrowFor(mark?.key) });
      setLineArrow(line, mode, isSelected);
      g.appendChild(line);

      const lbl = (edge.labels || [])[0];
      let lblRect = null;
      if (lbl) {
        const lx = lbl.x + offsetX;
        const ly = lbl.y + offsetY;
        lblRect = { x: lx, y: ly, width: lbl.width, height: lbl.height };
        g.appendChild(
          svgElement("rect", {
            class: "i-edge-label-box",
            x: lx,
            y: ly,
            width: lbl.width,
            height: lbl.height,
            rx: "5",
          })
        );
        [...spec._oldLines, ...spec._lines].forEach((line, idx) => {
          const cls = idx < spec._oldLines.length ? "i-edge-label diagram-old-label" : "i-edge-label";
          svgText(g, lx + lbl.width / 2, ly + 15 + idx * 14, line, cls, {
            "text-anchor": "middle",
          });
        });
      }
      const glyph = mark ? markGlyph(mark, rel) : "";
      if (glyph || rel.stale) {
        const anchor = findEdgeTagAnchor(edge.sections, offsetX, offsetY, lblRect, spec._tagsW);
        if (anchor) {
          let tagX = anchor.left;
          if (glyph) tagX += appendTag(g, tagX, anchor.y, glyph) + 4;
          if (rel.stale) appendTag(g, tagX, anchor.y, MARKS.stale.short, MARKS.stale.tag);
        }
      }

      const sec = (edge.sections || [])[0];
      if (sec) {
        if (rel.sourceCardinality) {
          svgText(
            g,
            sec.startPoint.x + offsetX + 12,
            sec.startPoint.y + offsetY - 8,
            rel.sourceCardinality,
            "i-cardinality"
          );
        }
        if (rel.targetCardinality) {
          svgText(
            g,
            sec.endPoint.x + offsetX - 18,
            sec.endPoint.y + offsetY - 8,
            rel.targetCardinality,
            "i-cardinality"
          );
        }
      }
      edgeLayer.appendChild(g);
    }

    for (const node of view.nodes) {
      const pos = posById.get(node.id);
      if (!pos) continue;
      const isFocal = mode === "context" && node.id === view.system;
      const isSelected =
        (st.selected?.type === "node" && st.selected.key === node.id) ||
        (st.hover?.type === "node" && st.hover.key === node.id);

      const mark = markOf(view, node);
      const glyph = mark ? markGlyph(mark, node) : "";
      const g = svgElement("g", {
        class: `i-node kind-${node.kind}${isFocal ? " is-focal" : ""} ${markClass(mark)}${isSelected ? " is-selected" : ""}`,
        transform: `translate(${pos.x + offsetX}, ${pos.y + offsetY})`,
        tabindex: "0",
        role: "button",
        "data-i-mode": mode,
        "data-i-type": "node",
        "data-i-key": node.id,
        "data-interactive": "true",
      });

      const isCapsule = mode === "state" && (node.kind === "initial" || node.kind === "final");
      const radius = isCapsule ? 21 : mode === "state" ? 16 : 8;
      appendRings(g, pos.width, pos.height, radius);
      if (isCapsule) {
        g.appendChild(
          svgElement("rect", {
            class: "i-node-card",
            x: "0",
            y: "0",
            width: pos.width,
            height: pos.height,
            rx: radius,
          })
        );
        g.appendChild(svgElement("circle", { class: "i-kind-icon", cx: "20", cy: "21", r: "7", "stroke-width": "2.2" }));
        if (node.kind === "final") {
          g.appendChild(svgElement("circle", { class: "i-kind-icon-dot", cx: "20", cy: "21", r: "3.5" }));
        }
        svgText(g, 36, 17, cfg.kinds[node.kind], "i-node-kind");
        const old = oldLabel(node);
        if (old) svgText(g, 36, 32, truncate(old, 14), "i-node-title diagram-old-label");
        svgText(g, 36, old ? 47 : 32, truncate(node.label, 14), "i-node-title");
        const tagY = -(TAG_HEIGHT + 5);
        if (glyph && node.stale) {
          appendTag(g, 10, tagY, glyph);
          appendTag(g, pos.width - 10, tagY, MARKS.stale.glyph, MARKS.stale.tag, "end");
        } else if (glyph) {
          appendTag(g, pos.width / 2, tagY, glyph, "", "middle");
        } else if (node.stale) {
          appendTag(g, pos.width / 2, tagY, MARKS.stale.glyph, MARKS.stale.tag, "middle");
        }
      } else {
        g.appendChild(
          svgElement("rect", {
            class: "i-node-card",
            x: "0",
            y: "0",
            width: pos.width,
            height: pos.height,
            rx: radius,
          })
        );
        let textX = 14;
        if (node.icon && appendNodeIcon(g, node.icon)) {
          textX = 36;
        } else if (mode === "context" && node.kind === "person") {
          g.appendChild(svgElement("circle", { cx: "20", cy: "17", r: "4.5", fill: "#aa9cff" }));
          g.appendChild(svgElement("path", { d: "M 12 28 C 12 22, 28 22, 28 28 Z", fill: "#aa9cff" }));
          textX = 36;
        } else if (mode === "dataflow" && node.kind === "store") {
          g.appendChild(svgElement("ellipse", { cx: "21", cy: "14", rx: "8", ry: "3", fill: "none", stroke: "#8fe1bd", "stroke-width": "1.2" }));
          g.appendChild(svgElement("path", { d: "M 13 14 L 13 24 C 13 26.5, 29 26.5, 29 24 L 29 14", fill: "none", stroke: "#8fe1bd", "stroke-width": "1.2" }));
          textX = 36;
        }
        const kindLabel = isFocal
          ? cfg.kinds.focal
          : mode === "domain" && node.kind === "value"
            ? "«VALUE»"
            : cfg.kinds[node.kind] || node.kind;
        svgText(g, textX, 20, kindLabel, "i-node-kind");

        let tagRight = pos.width - 10;
        if (node.stale) tagRight -= appendTag(g, tagRight, 8, MARKS.stale.glyph, MARKS.stale.tag, "end") + 4;
        if (glyph) appendTag(g, tagRight, 8, glyph, "", "end");

        const oldLines = wrapLines(oldLabel(node), 25, 2);
        const titleLines = [...oldLines, ...wrapLines(node.label, 25, 2)];
        titleLines.forEach((line, idx) => {
          svgText(g, 14, 42 + idx * 16, line, idx < oldLines.length ? "i-node-title diagram-old-label" : "i-node-title");
        });
        const bodyTop = 42 + titleLines.length * 16 + 4;

        if (mode === "domain" && node.kind === "entity") {
          g.appendChild(
            svgElement("line", { class: "i-divider", x1: "12", y1: bodyTop - 6, x2: pos.width - 12, y2: bodyTop - 6 })
          );
          const attrs = node.attributes || [];
          attrs.slice(0, 8).forEach((attr, idx) => {
            svgText(g, 14, bodyTop + 10 + idx * 15, truncate(attr, 33), "i-node-attr");
          });
          if (attrs.length > 8) {
            svgText(g, 14, bodyTop + 10 + 8 * 15, `+ ${attrs.length - 8} more`, "i-node-attr");
          }
        } else {
          const descLines = wrapLines(node.description || node.doc || "No description", 32, 3);
          descLines.forEach((line, idx) => svgText(g, 14, bodyTop + 10 + idx * 14, line, "i-node-desc"));
        }
      }
      nodeLayer.appendChild(g);
    }

    scene.append(edgeLayer, nodeLayer);
    svg.appendChild(scene);
    viewports[mode].setScene(scene, totalW, totalH, forceFit);
    const present = (item) => view.removed || item.diagram?.status !== "removed";
    summary.textContent = `${view.title} · ${plural(view.nodes.filter(present).length, "element")} · ${plural(view.relationships.filter(present).length, "relationship")}`;
    renderInterpretedInspector(mode);
  }

  function updateInterpretedSelectionClasses(mode, options = {}) {
    const syncUrl = options.syncUrl !== false;
    const svg = $(`${mode}-svg`);
    const st = state.interpreted[mode];
    for (const el of svg.querySelectorAll(`[data-i-mode="${mode}"]`)) {
      const t = el.dataset.iType;
      const k = el.dataset.iKey;
      const active =
        (st.selected?.type === t && st.selected.key === k) ||
        (st.hover?.type === t && st.hover.key === k);
      el.classList.toggle("is-selected", active);
      const line = el.querySelector(".i-edge-line");
      if (line) setLineArrow(line, mode, active);
    }
    if (syncUrl && state.mode === mode) syncUrlHash();
  }

  function bindInterpretedEvents(mode) {
    const svg = $(`${mode}-svg`);
    const st = state.interpreted[mode];
    $(`${mode}-select`).addEventListener("change", (event) => {
      st.name = event.target.value;
      st.selected = null;
      st.hover = null;
      renderInterpretedMode(mode, true);
    });
    svg.addEventListener("click", (event) => {
      if (viewports[mode].dragged) return;
      const owner = event.target.closest?.(`[data-i-mode="${mode}"]`);
      if (!owner) return;
      const item = { type: owner.dataset.iType, key: owner.dataset.iKey };
      st.selected = st.selected?.type === item.type && st.selected.key === item.key ? null : item;
      updateInterpretedSelectionClasses(mode);
      renderInterpretedInspector(mode);
    });
    svg.addEventListener("pointerover", (event) => {
      const owner = event.target.closest?.(`[data-i-mode="${mode}"]`);
      if (!owner) return;
      const next = { type: owner.dataset.iType, key: owner.dataset.iKey };
      if (st.hover?.type === next.type && st.hover?.key === next.key) return;
      st.hover = next;
      updateInterpretedSelectionClasses(mode, { syncUrl: false });
      if (!st.selected) renderInterpretedInspector(mode);
    });
    svg.addEventListener("pointerout", (event) => {
      const owner = event.target.closest?.(`[data-i-mode="${mode}"]`);
      if (owner && !owner.contains(event.relatedTarget)) {
        st.hover = null;
        updateInterpretedSelectionClasses(mode, { syncUrl: false });
        if (!st.selected) renderInterpretedInspector(mode);
      }
    });
    svg.addEventListener("keydown", (event) => {
      const owner = event.target.closest?.(`[data-i-mode="${mode}"]`);
      if (owner && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        const item = { type: owner.dataset.iType, key: owner.dataset.iKey };
        st.selected = st.selected?.type === item.type && st.selected.key === item.key ? null : item;
        updateInterpretedSelectionClasses(mode);
        renderInterpretedInspector(mode);
      }
    });
  }

  // ---------- Execution Sequence ----------

  function renderSequenceDetail(sequence) {
    const detail = $("sequence-detail");
    const step =
      sequence && state.sequence.step !== null ? sequence.steps[state.sequence.step] : null;
    if (!step) {
      detail.replaceChildren(
        element("div", "empty-copy", "Select a step to see call details and code evidence here.")
      );
      return;
    }
    drawEvidencePanel(
      detail,
      {
        isNode: false,
        record: { ...step, source: step.source, target: step.target },
        saved: savedLines(sequence),
      },
      null
    );
  }

  function stepNumber(step, idx) {
    if (!step.diagram) return String(idx + 1);
    return step.diagram.after === null ? "" : String(step.diagram.after + 1);
  }

  function actorClasses(sequence) {
    const classes = new Map();
    if (!sequence.steps.some((step) => step.diagram)) return classes;
    const now = new Set();
    const then = new Set();
    for (const step of sequence.steps) {
      if (step.diagram.status !== "removed") now.add(step.source).add(step.target);
      if (step.diagram.status !== "added") then.add(step.source).add(step.target);
    }
    for (const actor of then) if (!now.has(actor)) classes.set(actor, ` ${MARKS["diagram-removed"].cls}`);
    for (const actor of now) if (!then.has(actor)) classes.set(actor, ` ${MARKS["diagram-added"].cls}`);
    return classes;
  }

  function renderSequence(forceFit = false) {
    const select = $("sequence-select");
    const list = viewList("sequence");
    select.replaceChildren();
    if (!list.length) {
      const opt = element("option", "", "No sequences");
      opt.value = "";
      select.appendChild(opt);
      select.disabled = true;
      state.sequence.name = "";
    } else {
      select.disabled = false;
      for (const s of list) {
        const opt = element("option", "", viewLabel(s));
        opt.value = s.name;
        select.appendChild(opt);
      }
      if (!list.some((s) => s.name === state.sequence.name)) state.sequence.name = list[0].name;
      select.value = state.sequence.name;
    }
    syncViewSelector("sequence", list, "No sequences");
    renderVersionPicks("sequence");

    const sequence = shownView("sequence", state.sequence.name);
    const svg = $("sequence-svg");
    const stepList = $("step-list");
    svg.replaceChildren();
    stepList.replaceChildren();
    renderViewBanner("sequence", sequence);
    renderBaseMissing("sequence", sequence);

    if (!sequence) {
      $("sequence-empty").hidden = false;
      $("sequence-summary").textContent = "No sequences";
      renderSequenceDetail(null);
      return;
    }
    $("sequence-empty").hidden = true;
    if (sequence.missing) {
      $("sequence-summary").textContent = sequence.title;
      renderSequenceDetail(null);
      if (state.mode === "sequence") syncUrlHash();
      return;
    }

    const actors = [];
    for (const step of sequence.steps) {
      for (const actor of [step.source, step.target]) {
        if (!actors.includes(actor)) actors.push(actor);
      }
    }
    const actorIndex = new Map(actors.map((a, idx) => [a, idx]));
    const gapWidths = new Array(Math.max(0, actors.length - 1)).fill(220);
    sequence.steps.forEach((step, idx) => {
      const i = actorIndex.get(step.source);
      const j = actorIndex.get(step.target);
      if (i !== j) {
        const span = Math.abs(i - j);
        const glyph = markTag(sequence, step);
        const number = stepNumber(step, idx);
        const old = oldLabel(step);
        const text = [glyph, number && `${number}.`, old && truncate(old, 38), truncate(step.label, 38)]
          .filter(Boolean)
          .join(" ");
        const suffix = step.stale ? ` ${MARKS.stale.glyph}` : "";
        const needed = estimateTextWidth(`${text}${suffix}`, 6.8) + 48;
        const perGap = needed / span;
        for (let k = Math.min(i, j); k < Math.max(i, j); k++) {
          gapWidths[k] = Math.max(gapWidths[k], perGap);
        }
      }
    });

    const positions = new Map();
    let curX = 110;
    actors.forEach((actor, idx) => {
      positions.set(actor, curX);
      if (idx < gapWidths.length) curX += gapWidths[idx];
    });
    const totalW = Math.max(760, curX + 180);
    const rowH = 88;
    const totalH = Math.max(460, 130 + sequence.steps.length * rowH);

    svg.appendChild(makeMarkerDefs("seq"));
    const scene = svgElement("g", { class: "canvas-scene" });

    const actorClass = actorClasses(sequence);
    for (const actor of actors) {
      const x = positions.get(actor);
      const cls = actorClass.get(actor) || "";
      scene.appendChild(svgElement("line", { x1: x, y1: 72, x2: x, y2: totalH - 20, class: `lifeline${cls}` }));
      scene.appendChild(svgElement("rect", { x: x - 82, y: 24, width: 164, height: 42, rx: 6, class: `actor-box${cls}` }));
      svgText(scene, x, 49, truncate(actor, 22), `actor-label${cls}`, { "text-anchor": "middle" });
    }

    sequence.steps.forEach((step, idx) => {
      const x1 = positions.get(step.source) || 110;
      const x2 = positions.get(step.target) || 110;
      const y = 118 + idx * rowH;
      const isSelf = x1 === x2;
      const d = isSelf
        ? `M ${x1} ${y} C ${x1 + 78} ${y - 24}, ${x1 + 78} ${y + 24}, ${x1} ${y + 34}`
        : `M ${x1} ${y} L ${x2} ${y}`;
      const isSelected = state.sequence.step === idx;
      const mark = markOf(sequence, step);
      const number = stepNumber(step, idx);

      const g = svgElement("g", {
        class: `sequence-step ${markClass(mark)}${isSelected ? " is-selected" : ""}`,
        "data-step-index": String(idx),
        "data-interactive": "true",
      });
      g.appendChild(
        svgElement("path", {
          d,
          class: "sequence-hit",
          tabindex: "0",
          role: "button",
          "aria-label": `${number ? `Step ${number}` : "Removed step"}: ${step.label}`,
        })
      );
      const arrow = svgElement("path", { d, class: "sequence-arrow", "data-arrow": arrowFor(mark?.key) });
      setLineArrow(arrow, "seq", isSelected);
      g.appendChild(arrow);
      const labelX = isSelf ? x1 + 66 : (x1 + x2) / 2;
      const anchor = { "text-anchor": isSelf ? "start" : "middle" };
      const limit = isSelf ? 30 : 38;
      const old = oldLabel(step);
      if (old && isSelf) svgText(g, labelX, y - 10, truncate(old, limit), "sequence-label diagram-old-label", anchor);
      const label = svgText(g, labelX, isSelf ? y + 4 : y - 10, "", "sequence-label", anchor);
      const glyph = mark && markGlyph(mark, step);
      if (glyph) label.appendChild(svgElement("tspan", { class: "mk-glyph" })).textContent = `${glyph} `;
      label.append(number ? `${number}. ` : "");
      if (old && !isSelf) {
        label.appendChild(svgElement("tspan", { class: "diagram-old-label" })).textContent = truncate(old, limit);
        label.append(" ");
      }
      label.append(truncate(step.label, limit));
      if (step.stale) label.appendChild(svgElement("tspan", { class: "stale-glyph" })).textContent = ` ${MARKS.stale.glyph}`;
      svgText(g, labelX, isSelf ? y + 20 : y + 17, truncate(step.symbol || step.path, isSelf ? 30 : 36), "sequence-path", anchor);
      scene.appendChild(g);

      const btn = element("button", `step-button ${markClass(mark)}`);
      btn.type = "button";
      btn.dataset.stepIndex = String(idx);
      btn.setAttribute("aria-current", String(isSelected));
      const listNumber = number ? number.padStart(2, "0") : "––";
      btn.appendChild(element("span", "step-number", `${listNumber}  ${step.source} → ${step.target}`));
      const stepLabel = element("span", "step-label", `${step.label}${step.stale ? " · evidence changed" : ""}`);
      if (old) stepLabel.prepend(element("s", "diagram-old-label", old), " ");
      btn.appendChild(stepLabel);
      btn.appendChild(
        element(
          "span",
          `step-doc${step.stale ? " is-stale" : ""}`,
          firstDocSummary(step.doc) || step.path || "No evidence"
        )
      );
      stepList.appendChild(btn);
    });

    svg.appendChild(scene);
    viewports.sequence.setScene(scene, totalW, totalH, forceFit);
    const shownSteps = sequence.removed ? sequence.steps : sequence.steps.filter((step) => step.diagram?.status !== "removed");
    const shownActors = new Set(shownSteps.flatMap((step) => [step.source, step.target]));
    $("sequence-summary").textContent = `${sequence.title} · ${plural(shownSteps.length, "step")} · ${plural(shownActors.size, "participant")}`;
    renderSequenceDetail(sequence);
    if (state.mode === "sequence") syncUrlHash();
  }

  function updateSequenceSelection(scrollIntoView = false) {
    const sequence = shownView("sequence", state.sequence.name);
    const svg = $("sequence-svg");
    const stepList = $("step-list");
    for (const el of svg.querySelectorAll(".sequence-step")) {
      const selected = Number(el.dataset.stepIndex) === state.sequence.step;
      el.classList.toggle("is-selected", selected);
      setLineArrow(el.querySelector(".sequence-arrow"), "seq", selected);
    }
    let activeBtn = null;
    for (const btn of stepList.querySelectorAll(".step-button")) {
      const selected = Number(btn.dataset.stepIndex) === state.sequence.step;
      btn.setAttribute("aria-current", String(selected));
      if (selected) activeBtn = btn;
    }
    renderSequenceDetail(sequence);
    if (scrollIntoView && activeBtn) activeBtn.scrollIntoView({ block: "nearest" });
    if (state.mode === "sequence") syncUrlHash();
  }

  function bindSequenceEvents() {
    $("sequence-select").addEventListener("change", (event) => {
      state.sequence.name = event.target.value;
      state.sequence.step = null;
      renderSequence(true);
    });
    $("step-list").addEventListener("click", (event) => {
      const btn = event.target.closest?.("[data-step-index]");
      if (!btn) return;
      const idx = Number(btn.dataset.stepIndex);
      state.sequence.step = state.sequence.step === idx ? null : idx;
      updateSequenceSelection(false);
    });
    $("sequence-svg").addEventListener("click", (event) => {
      if (viewports.sequence.dragged) return;
      const step = event.target.closest?.("[data-step-index]");
      if (!step) return;
      const idx = Number(step.dataset.stepIndex);
      state.sequence.step = state.sequence.step === idx ? null : idx;
      updateSequenceSelection(false);
    });
    $("sequence-svg").addEventListener("keydown", (event) => {
      const step = event.target.closest?.("[data-step-index]");
      if (step && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        const idx = Number(step.dataset.stepIndex);
        state.sequence.step = state.sequence.step === idx ? null : idx;
        updateSequenceSelection(false);
      }
    });
  }

  // ---------- Squarified Size Treemap (including removed files in diff) ----------

  let treemapTreeCache = null;

  function buildTreemapTree() {
    const gs = state.graph;
    const modelNodes = state.model ? state.model.nodes : [];
    if (gs.hideTests === null) {
      const totalNonTest = modelNodes.filter((n) => (n.current || n.base) && !n.isTest).length;
      const totalTests = modelNodes.filter((n) => (n.current || n.base) && n.isTest).length;
      gs.hideTests = modelNodes.length > 25 && totalTests > 0 && totalNonTest > 0;
    }
    const cacheKey = `${state.modelVersion}|${Boolean(gs.hideTests)}`;
    if (treemapTreeCache && treemapTreeCache.key === cacheKey) {
      return treemapTreeCache.data;
    }

    const byPath = new Map();
    const root = {
      name: "All",
      path: "",
      type: "directory",
      children: new Map(),
      sizeBytes: 0,
      fileCount: 0,
      status: "same",
      parent: null,
    };
    byPath.set("", root);
    for (const mNode of modelNodes) {
      const data = mNode.current || mNode.base;
      if (!data) continue;
      if (gs.hideTests && mNode.isTest) continue;
      const parts = mNode.path.split("/").filter(Boolean);
      let parent = root;
      parts.forEach((part, idx) => {
        const path = parts.slice(0, idx + 1).join("/");
        const isLeaf = idx === parts.length - 1;
        let child = parent.children.get(part);
        if (!child) {
          child = {
            name: part,
            path,
            type: isLeaf ? "file" : "directory",
            children: new Map(),
            sizeBytes: 0,
            fileCount: 0,
            source: null,
            status: "same",
            parent,
          };
          parent.children.set(part, child);
        }
        if (isLeaf) {
          child.type = "file";
          child.source = data;
          child.sizeBytes = Math.max(0, Number(data.sizeBytes) || 0);
          child.fileCount = 1;
          child.status = mNode.status;
        }
        parent = child;
      });
    }
    const finalize = (node) => {
      if (node.type === "file") return node;
      node.sizeBytes = 0;
      node.fileCount = 0;
      for (const child of node.children.values()) {
        finalize(child);
        node.sizeBytes += child.sizeBytes;
        node.fileCount += child.fileCount;
      }
      return node;
    };
    const compressTreemapDirs = (node, parentNode) => {
      node.parent = parentNode;
      byPath.set(node.path, node);
      if (node.type === "file") return;
      for (const child of node.children.values()) {
        while (child.type === "directory" && child.children.size === 1) {
          const only = [...child.children.values()][0];
          if (only.type !== "directory") break;
          child.name = `${child.name}/${only.name}`;
          child.path = only.path;
          child.children = only.children;
        }
        compressTreemapDirs(child, node);
      }
    };
    finalize(root);
    compressTreemapDirs(root, null);
    const data = { root, byPath };
    treemapTreeCache = { key: cacheKey, data };
    return data;
  }

  function findTreemapNode(targetPath) {
    return state.treemap.byPath?.get(targetPath) || null;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KiB", "MiB", "GiB"];
    let v = bytes;
    let i = -1;
    do {
      v /= 1024;
      i += 1;
    } while (v >= 1024 && i < units.length - 1);
    return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
  }

  function squarifyTreemap(entries, x, y, w, h) {
    const positions = new Map();
    if (!entries.length || w <= 0 || h <= 0) return positions;
    const minVal = Math.max(1, Math.min(...entries.filter((e) => e.sizeBytes > 0).map((e) => e.sizeBytes), 1) * 0.04);
    const totalWeight = entries.reduce((s, e) => s + (e.sizeBytes > 0 ? e.sizeBytes : minVal), 0);
    const totalArea = w * h;
    const items = entries.map((e) => ({
      entry: e,
      area: ((e.sizeBytes > 0 ? e.sizeBytes : minVal) / totalWeight) * totalArea,
    }));

    function worstRatio(row, side) {
      if (!row.length) return Infinity;
      const sum = row.reduce((s, r) => s + r.area, 0);
      const maxA = Math.max(...row.map((r) => r.area));
      const minA = Math.min(...row.map((r) => r.area));
      const s2 = side * side;
      return Math.max((s2 * maxA) / (sum * sum), (sum * sum) / (s2 * minA));
    }

    function layoutRow(row, rx, ry, rw, rh) {
      const sum = row.reduce((s, r) => s + r.area, 0);
      if (rw >= rh) {
        const rowW = sum / rh;
        let cy = ry;
        for (const r of row) {
          const itemH = r.area / rowW;
          positions.set(r.entry.path, { x: rx, y: cy, width: rowW, height: itemH });
          cy += itemH;
        }
        return { x: rx + rowW, y: ry, w: rw - rowW, h: rh };
      }
      const rowH = sum / rw;
      let cx = rx;
      for (const r of row) {
        const itemW = r.area / rowH;
        positions.set(r.entry.path, { x: cx, y: ry, width: itemW, height: rowH });
        cx += itemW;
      }
      return { x: rx, y: ry + rowH, w: rw, h: rh - rowH };
    }

    let box = { x, y, w, h };
    let row = [];
    for (const item of items) {
      const side = Math.min(box.w, box.h) || 1;
      const nextRow = [...row, item];
      if (!row.length || worstRatio(nextRow, side) <= worstRatio(row, side)) {
        row = nextRow;
      } else {
        box = layoutRow(row, box.x, box.y, box.w, box.h);
        row = [item];
      }
    }
    if (row.length) layoutRow(row, box.x, box.y, box.w, box.h);
    return positions;
  }

  function renderTreemap() {
    const built = buildTreemapTree();
    const tree = built.root;
    state.treemap.tree = tree;
    state.treemap.byPath = built.byPath;
    const current = findTreemapNode(state.treemap.path) || tree;
    state.treemap.path = current.path;
    const entries = [...current.children.values()].sort(
      (a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name, "en")
    );

    const crumb = $("treemap-breadcrumb");
    crumb.replaceChildren();
    const chain = [];
    for (let cursor = current; cursor; cursor = cursor.parent) chain.push(cursor);
    chain.reverse();
    chain.forEach((node, idx) => {
      if (idx) crumb.appendChild(element("span", "crumb-sep", "/"));
      const btn = element("button", "crumb-btn", node.name || "All");
      btn.type = "button";
      btn.dataset.treemapCrumb = node.path;
      if (idx === chain.length - 1) btn.setAttribute("aria-current", "page");
      crumb.appendChild(btn);
    });
    $("treemap-up").disabled = !current.path;

    const totalTests = state.model ? state.model.nodes.filter((n) => (n.current || n.base) && n.isTest).length : 0;
    const testToggleBtn = $("treemap-toggle-tests");
    testToggleBtn.setAttribute("aria-pressed", String(Boolean(state.graph.hideTests)));
    testToggleBtn.textContent = totalTests ? `Hide tests (${totalTests})` : "Hide tests";
    testToggleBtn.disabled = totalTests === 0 && !state.graph.hideTests;

    const svg = $("treemap-svg");
    svg.replaceChildren();
    if (!entries.length) {
      $("treemap-empty").hidden = false;
      $("treemap-summary").textContent = "No files to show";
      renderTreemapInspector();
      return;
    }
    $("treemap-empty").hidden = true;

    const stage = $("treemap-stage");
    const w = Math.max(680, stage.clientWidth || 1000);
    const h = Math.max(480, stage.clientHeight || 600);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    const positions = squarifyTreemap(entries, 14, 14, w - 28, h - 28);
    for (const entry of entries) {
      const pos = positions.get(entry.path);
      if (!pos) continue;
      const isSelected =
        (state.treemap.selected?.key === entry.path) ||
        (state.treemap.hover?.key === entry.path);
      const g = svgElement("g", {
        class: `treemap-cell ${entry.type}${entry.type === "file" ? ` is-${entry.status}` : ""}${isSelected ? " is-selected" : ""}`,
        transform: `translate(${pos.x}, ${pos.y})`,
        tabindex: "0",
        role: "button",
        "data-treemap-type": entry.type,
        "data-treemap-path": entry.path,
      });
      g.appendChild(
        svgElement("rect", {
          class: "treemap-cell-rect",
          x: "1",
          y: "1",
          width: Math.max(0, pos.width - 2),
          height: Math.max(0, pos.height - 2),
          rx: "5",
        })
      );
      g.appendChild(
        svgElement("rect", {
          class: "mk-ring",
          x: "4",
          y: "4",
          width: Math.max(0, pos.width - 8),
          height: Math.max(0, pos.height - 8),
          rx: "3",
        })
      );
      if (pos.width >= 68 && pos.height >= 34) {
        svgText(g, 9, 20, truncate(entry.name, Math.max(6, Math.floor((pos.width - 14) / 7))), "treemap-cell-title");
      }
      if (pos.width >= 68 && pos.height >= 52) {
        const sub =
          entry.type === "directory"
            ? `${entry.fileCount} files · ${formatBytes(entry.sizeBytes)}`
            : `${formatBytes(entry.sizeBytes)}${entry.status === "removed" ? " · removed" : ""}`;
        svgText(g, 9, 38, truncate(sub, Math.max(6, Math.floor((pos.width - 14) / 6.5))), "treemap-cell-size");
      }
      const title = svgElement("title");
      title.textContent = `${entry.path}\n${formatBytes(entry.sizeBytes)}`;
      g.appendChild(title);
      svg.appendChild(g);
    }

    $("treemap-summary").textContent = `${current.path || "All"} · ${plural(entries.length, "item")} · ${formatBytes(current.sizeBytes)}`;
    renderTreemapInspector();
    if (state.mode === "treemap") syncUrlHash();
  }

  function renderTreemapInspector() {
    const root = $("treemap-inspector");
    const item = state.treemap.selected || state.treemap.hover;
    const isPreview = !state.treemap.selected && Boolean(state.treemap.hover);
    const record = item ? findTreemapNode(item.key) : null;
    if (!record) {
      const current = findTreemapNode(state.treemap.path);
      const box = element("div");
      box.appendChild(element("div", "detail-label", "Items in this folder"));
      const list = element("div", "treemap-entry-list");
      const entries = current
        ? [...current.children.values()].sort((a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name, "en"))
        : [];
      for (const e of entries) {
        const btn = element("button", "treemap-entry-button");
        btn.type = "button";
        btn.dataset.treemapListPath = e.path;
        btn.dataset.treemapListType = e.type;
        btn.append(element("span", "treemap-entry-name", e.name), element("span", "treemap-entry-size", formatBytes(e.sizeBytes)));
        list.appendChild(btn);
      }
      box.appendChild(list);
      root.replaceChildren(box);
      return;
    }

    const box = element("div");
    box.appendChild(makeKicker(record.type === "directory" ? "DIRECTORY" : "FILE", isPreview));
    box.appendChild(element("h3", "inspector-title", record.name));
    box.appendChild(element("div", "inspector-path", record.path));
    if (state.model?.compare && record.type === "file") {
      box.appendChild(element("span", `change-pill ${record.status}`, statusLabel(record.status)));
    }
    box.appendChild(element("div", "inspector-rule"));
    box.appendChild(element("div", "detail-label", "Size"));
    box.appendChild(element("div", "doc-block", formatBytes(record.sizeBytes)));
    if (record.type === "file") {
      const jumpBtn = makeJumpToGraphButton(record.path);
      if (jumpBtn) {
        const actions = element("div", "inspector-actions");
        actions.appendChild(jumpBtn);
        box.appendChild(actions);
      }
      box.appendChild(element("div", "inspector-rule"));
      box.appendChild(element("div", "detail-label", "Module docstring"));
      const treemapDoc = formatDocText(record.source?.doc);
      box.appendChild(
        element("div", `doc-block${treemapDoc ? "" : " empty"}`, treemapDoc || "No description")
      );
    } else {
      box.appendChild(element("div", "inspector-rule"));
      box.appendChild(element("div", "detail-label", "Contains"));
      box.appendChild(element("div", "doc-block", `${plural(record.fileCount, "file")}`));
    }
    root.replaceChildren(box);
  }

  function updateTreemapSelection() {
    const svg = $("treemap-svg");
    const selPath = state.treemap.selected?.key || null;
    const hoverPath = state.treemap.hover?.key || null;
    for (const el of svg.querySelectorAll(".treemap-cell")) {
      const p = el.dataset.treemapPath;
      el.classList.toggle("is-selected", p === selPath || p === hoverPath);
    }
    renderTreemapInspector();
    if (state.mode === "treemap") syncUrlHash();
  }

  function bindTreemapEvents() {
    const svg = $("treemap-svg");
    $("treemap-up").addEventListener("click", () => {
      const current = findTreemapNode(state.treemap.path);
      state.treemap.path = current?.parent ? current.parent.path : "";
      state.treemap.selected = null;
      state.treemap.hover = null;
      renderTreemap();
    });
    $("treemap-toggle-tests").addEventListener("click", () => {
      state.graph.hideTests = !state.graph.hideTests;
      viewports.graph.fitted = false;
      state.treemap.selected = null;
      state.treemap.hover = null;
      renderTreemap();
    });
    $("treemap-breadcrumb").addEventListener("click", (event) => {
      const btn = event.target.closest?.("[data-treemap-crumb]");
      if (!btn || btn.getAttribute("aria-current") === "page") return;
      state.treemap.path = btn.dataset.treemapCrumb;
      state.treemap.selected = null;
      state.treemap.hover = null;
      renderTreemap();
    });
    $("treemap-inspector").addEventListener("click", (event) => {
      const btn = event.target.closest?.("[data-treemap-list-path]");
      if (!btn) return;
      selectTreemapItem({ type: btn.dataset.treemapListType, key: btn.dataset.treemapListPath });
    });
    svg.addEventListener("click", (event) => {
      const cell = event.target.closest?.("[data-treemap-path]");
      if (cell) selectTreemapItem({ type: cell.dataset.treemapType, key: cell.dataset.treemapPath });
    });
    svg.addEventListener("pointerover", (event) => {
      const cell = event.target.closest?.("[data-treemap-path]");
      if (!cell) return;
      state.treemap.hover = { type: cell.dataset.treemapType, key: cell.dataset.treemapPath };
      if (!state.treemap.selected) renderTreemapInspector();
    });
    svg.addEventListener("pointerout", (event) => {
      const cell = event.target.closest?.("[data-treemap-path]");
      if (cell && !cell.contains(event.relatedTarget)) {
        state.treemap.hover = null;
        if (!state.treemap.selected) renderTreemapInspector();
      }
    });
    svg.addEventListener("keydown", (event) => {
      const cell = event.target.closest?.("[data-treemap-path]");
      if (cell && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        selectTreemapItem({ type: cell.dataset.treemapType, key: cell.dataset.treemapPath });
      }
    });
  }

  function selectTreemapItem(item) {
    if (item.type === "directory") {
      state.treemap.path = item.key;
      state.treemap.selected = null;
      state.treemap.hover = null;
      renderTreemap();
      return;
    }
    state.treemap.selected =
      state.treemap.selected?.key === item.key ? null : item;
    updateTreemapSelection();
  }

  // ---------- App Shell & Polling ----------

  function visibleChangeModules() {
    const cs = state.changes;
    const shown = (state.model?.changes?.modules || []).filter(
      (entry) =>
        (cs.status === "all" || entry.status === cs.status) &&
        (cs.nature === "all" || entry.interface === (cs.nature === "interface"))
    );
    if (cs.mergeTests) return { main: shown, tests: [] };
    return { main: shown.filter((entry) => !entry.isTest), tests: shown.filter((entry) => entry.isTest) };
  }

  function changesModuleQueue() {
    const { main, tests } = visibleChangeModules();
    return [...main, ...tests].map((entry) => ({
      key: entry.key,
      label: entry.name,
      sublabel: [entry.folder, entry.lines ? `+${entry.lines.added} −${entry.lines.removed}` : "—"].filter(Boolean).join(" · "),
      hash: entry.hash,
    }));
  }

  const DIAGRAM_VIEW_STATUS = { new: "New view", removed: "Removed view" };

  function changesViewQueue() {
    const version = shownVersion();
    const diagram = version !== "current";
    const cards = (diagram ? state.model.changes.diagram.cards : state.model?.changes?.cards) || [];
    return cards.map((card) => ({
      key: card.key,
      label: card.title,
      sublabel: [VIEW_MODE_LABELS[card.mode], diagram ? DIAGRAM_VIEW_STATUS[card.status] : ""].filter(Boolean).join(" · "),
      hash: version === "base" ? viewItemHash(card.mode, card.name, null, "base") : card.hash,
    }));
  }

  function openModuleDiffAt(entries, index) {
    openModuleDiff(entries[index].path, {
      index,
      total: entries.length,
      go: (delta) => openModuleDiffAt(entries, index + delta),
    });
  }

  function renderChangesSummary(model) {
    const counts = { added: 0, modified: 0, removed: 0 };
    for (const entry of model.modules) counts[entry.status] += 1;
    const directViews = model.cards.filter((card) => card.direct).length;
    const modules = element("span", "changes-summary-modules");
    modules.title = "Modules added, modified, removed";
    modules.append(
      element("span", "added", `+${counts.added}`),
      element("span", "modified", `~${counts.modified}`),
      element("span", "removed", `−${counts.removed}`)
    );
    const parts = [element("span", "changes-summary-base", state.payload.baseLabel), modules];
    if (showDiagramHistory()) {
      const listed = model.modules.filter((entry) => state.changes.mergeTests || !entry.isTest);
      parts.push(
        element("span", "", `${plural(model.diagram.cards.length, "diagram")} changed since the base`),
        element("span", "", `${listed.filter((entry) => entry.unreached).length} unreached`)
      );
    } else if (model.viewCount) {
      const listed = model.modules.filter((entry) => state.changes.mergeTests || !entry.isTest);
      parts.push(
        element("span", "", `${plural(directViews, "view")} directly affected`),
        element("span", "", `${model.cards.length - directViews} indirectly`),
        element("span", "", `${listed.filter((entry) => entry.unreached).length} unreached`)
      );
    }
    $("changes-summary").replaceChildren(...parts);
  }

  function cellTitle(cell) {
    if (!cell.mark) return cell.label;
    if (cell.mark.key === "moved") return `${cell.label} · Moved in the step order`;
    if (MARKS[cell.mark.key].diagram) {
      const status = DIAGRAM_STATUS_LABEL[cell.mark.key.slice("diagram-".length)];
      return `${cell.label} · ${status}${cell.mark.moved ? " · moved" : ""}`;
    }
    return `${cell.label} · ${cell.mark.key}${cell.mark.module ? " · whole module" : ""}`;
  }

  function diagramCardHead(card) {
    const head = element("span", "changes-card-head");
    const counts = element("span", "changes-card-counts");
    counts.title = "Diagram items added, changed, removed";
    counts.append(
      element("span", "added", `+${card.counts.added}`),
      element("span", "modified", `~${card.counts.modified}`),
      element("span", "removed", `−${card.counts.removed}`)
    );
    if (card.counts.moved) counts.appendChild(element("span", "moved", `${MARKS.moved.glyph}${card.counts.moved}`));
    head.append(element("span", "changes-card-kind", VIEW_MODE_LABELS[card.mode]), counts);
    return head;
  }

  function diagramCardSummary(card) {
    const notes = [DIAGRAM_VIEW_STATUS[card.status], card.titleBefore !== null ? `Title was ${card.titleBefore}` : ""];
    return element("span", "changes-card-summary", notes.filter(Boolean).join(" · ") || "Diagram changed");
  }

  function renderChangesViews(model) {
    const box = $("changes-views");
    box.replaceChildren();
    const diagram = showDiagramHistory();
    if (!model.viewCount && !diagram) {
      const empty = element("p", "changes-note", "No interpreted views. Create them with ");
      empty.append(element("code", "", "codeviz init"), ".");
      box.appendChild(empty);
      return;
    }
    const cards = diagram ? model.diagram.cards : model.cards;
    if (cards.length) {
      const grid = element("div", "changes-cards");
      for (const card of cards) {
        const button = element("button", "changes-card");
        button.type = "button";
        const strip = element("span", "changes-strip");
        for (const cell of card.cells) {
          const mark = element("span", `changes-cell ${markClass(cell.mark)}`);
          mark.title = cellTitle(cell);
          strip.appendChild(mark);
        }
        button.append(
          diagram ? diagramCardHead(card) : element("span", "changes-card-kind", VIEW_MODE_LABELS[card.mode]),
          element("span", "changes-card-title", card.title),
          strip,
          diagram
            ? diagramCardSummary(card)
            : element("span", "changes-card-summary", `${card.direct} direct · ${card.indirect} indirect`)
        );
        button.addEventListener("click", () => openReviewPopup(card.key));
        grid.appendChild(button);
      }
      box.appendChild(grid);
    }
    const notes = diagram
      ? [["No diagram change", model.diagram.quiet], ["No saved diagram at the base", model.diagram.unavailable]]
      : [["No impact", model.quiet]];
    for (const [label, list] of notes) {
      if (!list.length) continue;
      const counts = list.map(({ mode, count }) => `${VIEW_MODE_LABELS[mode]} ${count}`).join(" · ");
      box.appendChild(element("p", "changes-note", `${label}: ${counts}`));
    }
  }

  function renderChangedSymbols(entry) {
    const list = element("div", "changes-symbols-list");
    const changes = asRecord(entry.node.diff?.symbols);
    const symbols = { ...asRecord(entry.node.base?.symbols), ...asRecord(entry.node.current?.symbols) };
    for (const name of entry.symbols) {
      const status = asRecord(changes[name]).status;
      const popup = symbolPopup(entry.node, name);
      const row = element(popup ? "button" : "div", `symbol-row is-${status}`);
      const main = element("span", "symbol-main");
      const kind = asText(asRecord(symbols[name]).kind);
      if (kind) main.appendChild(symbolKindLabel(kind));
      const head = element("span", "symbol-title");
      head.append(element("span", "symbol-name", name), element("span", `symbol-badge ${status}`, SYMBOL_STATUS_LABEL[status]));
      main.appendChild(head);
      row.appendChild(main);
      if (popup) {
        row.type = "button";
        row.title = popup.hint;
        row.addEventListener("click", popup.open);
      }
      list.appendChild(row);
    }
    return list;
  }

  function renderChangesModuleRow(entry, entries, showReach) {
    const cs = state.changes;
    const counts = entry.node.symbolCounts;
    const expanded = cs.expanded.has(entry.path);
    const item = element("div", "changes-item");
    const row = element("div", "changes-row");
    const path = element("button", "changes-path", entry.name);
    path.type = "button";
    path.title = `Review ${entry.path} in the dependency graph`;
    const nature = entry.node.parseError
      ? element("span", "changes-nature is-parse-error", "Parse error")
      : entry.interface === null
        ? element("span", "changes-nature")
        : element("span", `changes-nature ${entry.interface ? "is-interface" : "is-internal"}`, entry.interface ? "Interface" : "Internal");
    if (entry.node.parseError) nature.title = entry.node.parseError;
    const views = element("span", "changes-links");
    for (const title of entry.views.direct) views.appendChild(element("span", "changes-link is-direct", title));
    for (const title of entry.views.indirect) views.appendChild(element("span", "changes-link is-indirect", `Indirect: ${title}`));
    for (const title of entry.views.referenced) views.appendChild(element("span", "changes-link is-referenced", `Referenced: ${title}`));
    if (showReach && entry.unreached) views.appendChild(element("span", "changes-link is-unreached", "Unreached"));
    const expand = element("button", "changes-expand", "▸");
    expand.type = "button";
    expand.disabled = !entry.symbols.length;
    expand.setAttribute("aria-expanded", String(expanded));
    expand.setAttribute("aria-label", `Changed symbols of ${entry.path}`);
    expand.addEventListener("click", () => {
      if (expanded) cs.expanded.delete(entry.path);
      else cs.expanded.add(entry.path);
      renderChangesModules(state.model.changes);
    });
    const symbolCount = element(
      "span",
      "changes-count",
      entry.node.symbolsUnknown ? "—" : `+${counts.added} ~${counts.modified} −${counts.removed}`
    );
    symbolCount.title = entry.node.symbolsUnknown ? "Symbols unknown: a side does not parse" : "Symbols added, modified, removed";
    const lineCount = element("span", "changes-count", entry.lines ? `+${entry.lines.added} −${entry.lines.removed}` : "—");
    lineCount.title = "Lines added, removed";
    const diff = element("button", "chip-btn changes-diff", "Diff");
    diff.type = "button";
    diff.disabled = !entry.readable;
    diff.title = entry.readable ? "Show the module diff" : "Source could not be read";
    diff.addEventListener("click", () => openModuleDiffAt(entries, entries.indexOf(entry)));
    row.append(
      element("span", `changes-dot ${entry.status}`),
      path,
      element("span", `changes-status ${entry.status}`, statusLabel(entry.status)),
      nature,
      symbolCount,
      lineCount,
      views,
      expand,
      diff
    );
    row.addEventListener("click", (event) => {
      if (!event.target.closest("button") || event.target.closest(".changes-path")) {
        openReviewPopup(entry.key);
      }
    });
    item.appendChild(row);
    if (expanded && entry.symbols.length) item.appendChild(renderChangedSymbols(entry));
    return item;
  }

  function renderChangesModules(model) {
    const cs = state.changes;
    document.querySelectorAll("[data-changes-status]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.changesStatus === cs.status));
    });
    document.querySelectorAll("[data-changes-nature]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.changesNature === cs.nature));
    });
    $("changes-merge-tests").setAttribute("aria-pressed", String(cs.mergeTests));
    const { main, tests } = visibleChangeModules();
    const entries = [...main, ...tests];
    const showReach = model.viewCount > 0;
    const renderList = (list) => {
      const wrap = element("div", "changes-list");
      let folder = null;
      for (const entry of list) {
        if (entry.folder !== folder) {
          folder = entry.folder;
          wrap.appendChild(element("div", "changes-folder", folder ? `${folder}/` : "./"));
        }
        wrap.appendChild(renderChangesModuleRow(entry, entries, showReach));
      }
      return wrap;
    };
    const box = $("changes-modules");
    box.replaceChildren();
    if (!entries.length) {
      box.appendChild(element("p", "changes-note", model.modules.length ? "No modules match the filters." : "No module changes."));
      return;
    }
    if (main.length) box.appendChild(renderList(main));
    if (tests.length) {
      const details = element("details", "changes-tests");
      details.open = cs.testsOpen;
      details.addEventListener("toggle", () => {
        cs.testsOpen = details.open;
      });
      details.append(element("summary", "", `Tests (${tests.length})`), renderList(tests));
      box.appendChild(details);
    }
  }

  function renderChanges() {
    const model = state.model.changes;
    renderChangesSummary(model);
    renderChangesViews(model);
    renderChangesModules(model);
    renderReviewPopup();
    syncUrlHash();
  }

  function bindChangesControls() {
    const cs = state.changes;
    const redraw = () => {
      if (state.model?.changes) renderChangesModules(state.model.changes);
    };
    document.querySelectorAll("[data-changes-status]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cs.status = btn.dataset.changesStatus;
        redraw();
      });
    });
    document.querySelectorAll("[data-changes-nature]").forEach((btn) => {
      btn.addEventListener("click", () => {
        cs.nature = btn.dataset.changesNature;
        redraw();
      });
    });
    $("changes-merge-tests").addEventListener("click", () => {
      cs.mergeTests = !cs.mergeTests;
      if (state.model?.changes) renderChangesSummary(state.model.changes);
      redraw();
    });
  }

  const review = {
    queue: [],
    index: 0,
    current: null,
    stale: false,
    visited: new Set(),
    frame: null,
    ready: false,
    hash: "",
    queueOpen: true,
    closing: false,
  };

  function postToReviewFrame(type, fields = {}) {
    review.frame.contentWindow.postMessage({ type: `codeviz:${type}`, ...fields }, "*");
  }

  function sendReviewPayload() {
    postToReviewFrame("payload", { payload: state.rawPayload, isStatic: state.isStatic, hash: review.hash });
  }

  function createReviewFrame() {
    const frame = element("iframe", "review-frame");
    frame.title = "Change review";
    if (state.isStatic) {
      frame.srcdoc = `<!doctype html>\n${pristineExportRoot.outerHTML}`;
    } else {
      frame.src = `${window.location.pathname}?embed=1${review.hash}`;
    }
    $("review-stage").appendChild(frame);
    return frame;
  }

  function openReviewPopup(key) {
    state.changes.review = key;
    state.changes.reviewAt = null;
    syncUrlHash();
    renderReviewPopup();
  }

  function handleReviewClose() {
    if (!state.changes.review) return;
    const depth = history.state?.reviewDepth || 0;
    state.changes.review = null;
    state.changes.reviewAt = null;
    if (depth) {
      review.closing = true;
      history.go(-depth);
    } else {
      syncUrlHash("replace");
    }
  }

  function renderReviewPopup() {
    const dialog = $("review-dialog");
    const key = state.changes.review;
    if (!key) {
      if (dialog.open) dialog.close();
      return;
    }
    const queue = (key.startsWith("module:") ? changesModuleQueue : changesViewQueue)();
    const index = queue.findIndex((item) => item.key === key);
    const shown = dialog.open && review.current?.key === key;
    if (index < 0 && !shown) {
      state.changes.review = null;
      replaceUrlHash(changesHash());
      state.lastSyncedHash = window.location.hash;
      if (dialog.open) dialog.close();
      return;
    }
    review.queue = queue;
    review.stale = index < 0;
    if (review.stale) {
      review.index = Math.min(review.index, queue.length);
    } else {
      review.index = index;
      review.current = queue[index];
      review.visited.add(key);
    }
    const hash = state.changes.reviewAt || review.current.hash;
    if (hash !== review.hash) {
      review.hash = hash;
      if (review.ready) postToReviewFrame("navigate", { hash });
    }
    renderReview();
    if (!review.frame) review.frame = createReviewFrame();
    if (!dialog.open) dialog.showModal();
  }

  function reviewStepTarget(delta) {
    return review.stale && delta > 0 ? review.index : review.index + delta;
  }

  function renderReview() {
    const { queue, index, current, stale } = review;
    $("review-dialog-title").textContent = current.label;
    $("review-dialog-sub").textContent = current.sublabel;
    $("review-stale").hidden = !stale;
    $("review-pos").textContent = `${stale ? "—" : index + 1} / ${queue.length}`;
    document.querySelectorAll("[data-review-nav]").forEach((btn) => {
      const target = reviewStepTarget(Number(btn.dataset.reviewNav));
      btn.disabled = target < 0 || target >= queue.length;
    });
    $("review-loading").hidden = review.ready;
    $("review-queue-toggle").setAttribute("aria-pressed", String(review.queueOpen));
    const list = $("review-queue");
    list.hidden = !review.queueOpen;
    list.replaceChildren(
      ...queue.map((item, i) => {
        const isCurrent = !stale && i === index;
        const button = element("button", "review-item");
        button.type = "button";
        button.classList.toggle("is-current", isCurrent);
        button.classList.toggle("is-visited", review.visited.has(item.key));
        if (isCurrent) button.setAttribute("aria-current", "true");
        button.append(element("span", "review-item-label", item.label), element("span", "review-item-sub", item.sublabel));
        button.addEventListener("click", () => openReviewPopup(item.key));
        const row = element("li");
        row.appendChild(button);
        return row;
      })
    );
    list.querySelector(".is-current")?.scrollIntoView({ block: "nearest" });
  }

  function openReviewDiff(request) {
    if (request.kind === "symbol") {
      const node = state.model.nodeByPath.get(asText(request.path));
      if (node) symbolPopup(node, asText(request.name))?.open();
    } else if (request.kind === "module") {
      openModuleDiff(asText(request.path));
    } else if (request.kind === "dialog") {
      openDiffDialog(asRecord(request.description));
    }
  }

  function followFrameDiagramDiff() {
    const [rawMode, query = ""] = review.hash.replace(/^#/, "").split("?");
    const version = diagramVersionOf(query);
    if (rawMode === "changes" || !DIAGRAM_MODES.includes(rawMode) || version === shownVersion()) return true;
    state.diagramVersion = version;
    renderDiagramDiffState();
    const queue = changesViewQueue();
    const index = queue.findIndex((item) => item.key === state.changes.review);
    if (index < 0) {
      $("review-dialog").close();
      return false;
    }
    review.queue = queue;
    review.index = index;
    review.current = queue[index];
    renderReview();
    return true;
  }

  function handleReviewMessage(event) {
    if (!review.frame || event.source !== review.frame.contentWindow) return;
    const message = asRecord(event.data);
    if (message.type === "codeviz:ready") {
      review.ready = true;
      $("review-loading").hidden = true;
      sendReviewPayload();
    } else if (message.type === "codeviz:hash") {
      review.hash = asText(message.hash);
      if (!state.changes.review) return;
      if (!followFrameDiagramDiff()) return;
      state.changes.reviewAt = review.hash === review.current.hash ? null : review.hash;
      syncUrlHash(message.mode === "replace" ? "replace" : "push");
    } else if (message.type === "codeviz:close") {
      $("review-dialog").close();
    } else if (message.type === "codeviz:diff") {
      openReviewDiff(asRecord(message.request));
    }
  }

  function bindReviewPopup() {
    window.addEventListener("message", handleReviewMessage);
    $("review-dialog").addEventListener("close", handleReviewClose);
    $("review-close").addEventListener("click", () => $("review-dialog").close());
    document.querySelectorAll("[data-review-nav]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openReviewPopup(review.queue[reviewStepTarget(Number(btn.dataset.reviewNav))].key);
      });
    });
    $("review-queue-toggle").addEventListener("click", () => {
      review.queueOpen = !review.queueOpen;
      renderReview();
    });
  }

  function postToParent(type, fields = {}) {
    window.parent.postMessage({ type: `codeviz:${type}`, ...fields }, "*");
  }

  function handleEmbedMessage(event) {
    if (event.source !== window.parent) return;
    const message = asRecord(event.data);
    if (message.type === "codeviz:payload") receiveEmbedPayload(message);
    else if (message.type === "codeviz:navigate") replaceEmbedHash(asText(message.hash));
  }

  // A fragment change inside an iframe adds an entry to the top page's history, so a pushed entry would
  // make the parent's Back button step the hidden iframe instead of the page.
  function replaceEmbedHash(hash) {
    window.location.replace(`${window.location.href.split("#")[0]}${hash}`);
  }

  function receiveEmbedPayload(message) {
    if (!state.booted && message.hash) replaceEmbedHash(message.hash);
    state.isStatic = Boolean(message.isStatic);
    state.rawPayload = message.payload;
    state.payload = normalizePayload(message.payload);
    if (state.booted) {
      state.restoringHistory = true;
      const gen = ++state.restoreGen;
      Promise.resolve(renderAll()).finally(() => {
        if (gen === state.restoreGen) state.restoringHistory = false;
      });
      return;
    }
    state.lastSyncedHash = window.location.hash;
    applyStateFromHash();
    Promise.resolve(renderAll()).finally(() => {
      state.booted = true;
    });
  }

  const DIAGRAM_NAMES = { graph: "Dependency graph", treemap: "Size treemap", ...VIEW_MODE_LABELS };
  const EXPORT_PAD = 24;
  const EXPORT_INHERITED_STYLES = {
    fill: "rgb(0, 0, 0)",
    stroke: "none",
    "stroke-width": "1px",
    "stroke-dasharray": "none",
    "stroke-linecap": "butt",
    "font-family": "",
    "font-size": "16px",
    "font-weight": "400",
    "letter-spacing": "normal",
    "text-anchor": "start",
    visibility: "visible",
  };
  const EXPORT_OWN_STYLES = { opacity: "1", filter: "none", "text-decoration-line": "none" };
  const EXPORT_DROPPED_ATTRS = /^(id|class|style|tabindex|role|aria-.*|data-.*)$/;
  const EXPORT_SKIPPED = ".g-edge-hit, .i-edge-hit, .sequence-hit";
  const PNG_MAX_SIDE = 16384;
  const PNG_MAX_AREA = 16777216;

  function styledCopy(live, inherited = EXPORT_INHERITED_STYLES) {
    const computed = getComputedStyle(live);
    if (computed.display === "none" || live.matches(EXPORT_SKIPPED)) return null;
    const copy = live.cloneNode(false);
    for (const { name } of [...copy.attributes]) {
      if (EXPORT_DROPPED_ATTRS.test(name)) copy.removeAttribute(name);
    }
    const own = {};
    for (const [prop, parentValue] of Object.entries(inherited)) {
      own[prop] = computed.getPropertyValue(prop);
      if (own[prop] !== parentValue || live.hasAttribute(prop)) copy.style.setProperty(prop, own[prop]);
    }
    for (const [prop, initial] of Object.entries(EXPORT_OWN_STYLES)) {
      const value = computed.getPropertyValue(prop);
      if (value !== initial) copy.style.setProperty(prop, value);
    }
    for (const child of live.childNodes) {
      const childCopy = child.nodeType === Node.ELEMENT_NODE ? styledCopy(child, own) : child.cloneNode(false);
      if (childCopy) copy.appendChild(childCopy);
    }
    return copy;
  }

  function revealFullDetail(svg) {
    const culled = [...svg.querySelectorAll(".g-culled")];
    const zoomed = ["is-zoom-far", "is-zoom-overview"].filter((cls) => svg.classList.contains(cls));
    for (const el of culled) el.classList.remove("g-culled");
    svg.classList.remove(...zoomed);
    return () => {
      for (const el of culled) el.classList.add("g-culled");
      svg.classList.add(...zoomed);
    };
  }

  function exportText(parent, text, attrs) {
    const node = svgElement("text", attrs);
    node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  function snapshotDiagram(mode) {
    const svg = $(`${mode}-svg`);
    const scene = svg.querySelector(".canvas-scene");
    const restore = revealFullDetail(svg);
    let diagram;
    let box;
    try {
      diagram = styledCopy(scene || svg);
      const bbox = scene?.getBBox();
      box = scene ? { x: bbox.x - 16, y: bbox.y - 16, width: bbox.width + 32, height: bbox.height + 32 } : svg.viewBox.baseVal;
    } finally {
      restore();
    }
    if (!scene) {
      diagram.setAttribute("width", box.width);
      diagram.setAttribute("height", box.height);
    }

    const host = document.body.appendChild(element("div"));
    const legend = legendRows(mode).map(([key, row, label]) => {
      const sample = host.appendChild(legendSample(mode, key, row));
      return { sample: styledCopy(sample), sampleWidth: parseFloat(sample.style.width), label };
    });
    host.remove();

    const view = mode in VIEW_MODE_LABELS ? rawShownView(mode) : null;
    const name = DIAGRAM_NAMES[mode];
    const scope = { graph: state.graph.drillPath, treemap: state.treemap.path }[mode];
    const modeLine = $(`${mode}-panel`).querySelector("[data-diagram-mode-line]");
    const project = state.payload.projectName;
    const title = view ? viewLabel(view) : scope ? `${name} · ${scope}` : name;
    const subtitles = [[project, name].filter(Boolean).join(" · "), modeLine && !modeLine.hidden ? modeLine.textContent : ""];

    const tokens = getComputedStyle(document.documentElement);
    const background = getComputedStyle($(`${mode}-stage`)).backgroundColor;
    const out = svgElement("svg", { "font-family": tokens.getPropertyValue("--mono").trim() });
    const backdrop = svgElement("rect", { width: "100%", height: "100%", fill: background });
    const titleText = exportText(out, title, { fill: tokens.getPropertyValue("--ink"), "font-size": "16", "font-weight": "650" });
    const subtitleTexts = subtitles
      .filter(Boolean)
      .map((text) => exportText(out, text, { fill: tokens.getPropertyValue("--muted"), "font-size": "11" }));
    const legendGroup = svgElement("g");
    for (const entry of legend) {
      entry.text = exportText(legendGroup, entry.label, {
        fill: tokens.getPropertyValue("--muted"),
        "font-size": "11",
        "dominant-baseline": "central",
      });
    }
    out.append(legendGroup);
    document.body.appendChild(out);
    const headerWidth = Math.max(...[titleText, ...subtitleTexts].map((node) => node.getComputedTextLength()));
    for (const entry of legend) entry.width = entry.sampleWidth + 6 + entry.text.getComputedTextLength();
    out.remove();

    let y = EXPORT_PAD + 16;
    titleText.setAttribute("x", EXPORT_PAD);
    titleText.setAttribute("y", y);
    for (const node of subtitleTexts) {
      y += 18;
      node.setAttribute("x", EXPORT_PAD);
      node.setAttribute("y", y);
    }
    y += 20;
    const placed = svgElement("g", { transform: `translate(${EXPORT_PAD - box.x}, ${y - box.y})` });
    placed.appendChild(diagram);
    y += box.height;

    const rowLimit = Math.max(box.width, headerWidth, 480);
    let legendWidth = 0;
    let x = 0;
    let rowTop = 0;
    for (const entry of legend) {
      if (x && x + entry.width > rowLimit) {
        x = 0;
        rowTop += 30;
      }
      for (const [attr, value] of Object.entries({ x, y: rowTop, width: entry.sampleWidth, height: 26, overflow: "visible" })) {
        entry.sample.setAttribute(attr, value);
      }
      entry.text.setAttribute("x", x + entry.sampleWidth + 6);
      entry.text.setAttribute("y", rowTop + 13);
      legendGroup.appendChild(entry.sample);
      x += entry.width;
      legendWidth = Math.max(legendWidth, x);
      x += 16;
    }
    if (legend.length) {
      legendGroup.setAttribute("transform", `translate(${EXPORT_PAD}, ${y + 16})`);
      y += 16 + rowTop + 26;
    }

    const width = Math.ceil(EXPORT_PAD * 2 + Math.max(box.width, headerWidth, legendWidth));
    const height = Math.ceil(y + EXPORT_PAD);
    out.setAttribute("width", width);
    out.setAttribute("height", height);
    out.setAttribute("viewBox", `0 0 ${width} ${height}`);
    out.prepend(backdrop);
    out.insertBefore(placed, legendGroup);

    const defs = svgElement("defs");
    const refs = new Set();
    for (const el of out.querySelectorAll("*")) {
      for (const attr of el.attributes) {
        for (const match of attr.value.matchAll(/url\("?#([^")]+)"?\)/g)) refs.add(match[1]);
      }
    }
    for (const id of refs) {
      const def = document.getElementById(id);
      if (def) defs.appendChild(def.cloneNode(true));
    }
    out.prepend(defs);

    const fileBase = [project, mode, view?.name]
      .filter(Boolean)
      .join("-")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}._]+/gu, "-")
      .replace(/^-+|-+$/g, "");
    return { fileBase: fileBase || mode, title, background, svg: out, width, height };
  }

  function svgBlob(snapshot) {
    return new Blob([new XMLSerializer().serializeToString(snapshot.svg)], { type: "image/svg+xml" });
  }

  async function pngBlob(snapshot) {
    const { width, height } = snapshot;
    const scale = Math.min(2, PNG_MAX_SIDE / width, PNG_MAX_SIDE / height, Math.sqrt(PNG_MAX_AREA / (width * height)));
    const canvas = element("canvas");
    canvas.width = Math.floor(width * scale);
    canvas.height = Math.floor(height * scale);
    const url = URL.createObjectURL(svgBlob(snapshot));
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    } finally {
      URL.revokeObjectURL(url);
    }
    if (scale < 1) {
      showToast(`The PNG is ${Math.round(scale * 100)}% of full size because of the browser canvas limit. Export SVG for full size.`);
    }
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("the browser could not encode the PNG"))), "image/png");
    });
  }

  function htmlBlob(snapshot) {
    const doc = document.implementation.createHTMLDocument(snapshot.title);
    doc.documentElement.lang = "en";
    const charset = doc.createElement("meta");
    charset.setAttribute("charset", "utf-8");
    const viewport = doc.createElement("meta");
    viewport.name = "viewport";
    viewport.content = "width=device-width, initial-scale=1";
    const style = doc.createElement("style");
    style.textContent = `html, body { margin: 0; background: ${snapshot.background}; } svg { display: block; width: 100%; height: auto; }`;
    doc.head.prepend(charset, viewport);
    doc.head.append(style);
    doc.body.appendChild(doc.importNode(snapshot.svg, true));
    return new Blob([`<!doctype html>\n${doc.documentElement.outerHTML}`], { type: "text/html" });
  }

  const EXPORT_FORMATS = {
    png: { ext: "png", blob: pngBlob },
    svg: { ext: "svg", blob: svgBlob },
    html: { ext: "html", blob: htmlBlob },
  };

  async function exportDiagram(mode, format) {
    const { ext, blob } = EXPORT_FORMATS[format];
    try {
      const snapshot = snapshotDiagram(mode);
      const url = URL.createObjectURL(await blob(snapshot));
      const link = element("a");
      link.href = url;
      link.download = `${snapshot.fileBase}.${ext}`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (error) {
      showToast(`Export failed: ${asText(error?.message, "unknown error")}`);
    }
  }

  function bindExportMenu() {
    const menu = $("export-menu");
    const items = [...menu.querySelectorAll("[data-export-format]")];
    let opener = null;
    const close = (refocus) => {
      if (!opener) return;
      menu.hidden = true;
      opener.setAttribute("aria-expanded", "false");
      if (refocus) opener.focus();
      opener = null;
    };
    for (const btn of document.querySelectorAll("[data-export-toggle]")) {
      const svg = $(`${btn.closest(".panel").id.replace(/-panel$/, "")}-svg`);
      new MutationObserver(() => {
        btn.disabled = !svg.querySelector(".canvas-scene, .treemap-cell");
        if (btn.disabled && opener === btn) close(false);
      }).observe(svg, { childList: true });
      btn.addEventListener("click", () => {
        if (opener === btn) {
          close(false);
          return;
        }
        close(false);
        opener = btn;
        const rect = btn.getBoundingClientRect();
        menu.style.left = `${rect.left}px`;
        menu.style.top = `${rect.bottom + 4}px`;
        menu.hidden = false;
        btn.setAttribute("aria-expanded", "true");
        items[0].focus();
      });
    }
    menu.addEventListener("click", (event) => {
      const item = event.target.closest("[data-export-format]");
      if (!item || !opener) return;
      const mode = opener.closest(".panel").id.replace(/-panel$/, "");
      close(true);
      exportDiagram(mode, item.dataset.exportFormat);
    });
    menu.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        items[(items.indexOf(document.activeElement) + step + items.length) % items.length].focus();
      }
    });
    menu.addEventListener("focusout", (event) => {
      if (!menu.contains(event.relatedTarget) && event.relatedTarget !== opener) close(false);
    });
    document.addEventListener("pointerdown", (event) => {
      if (!event.target.closest?.("#export-menu, [data-export-toggle]")) close(false);
    });
  }

  function renderActiveMode(forceFit = false) {
    if (!state.payload) return Promise.resolve();
    if (state.mode === "changes") {
      renderChanges();
      return Promise.resolve();
    }
    if (state.mode === "graph") return renderGraph(forceFit);
    if (state.mode === "treemap") {
      renderTreemap();
      return Promise.resolve();
    }
    if (state.mode === "sequence") {
      renderSequence(forceFit);
      return Promise.resolve();
    }
    if (INTERPRETED_MODES.includes(state.mode)) return renderInterpretedMode(state.mode, forceFit);
    return Promise.resolve();
  }

  function replaceUrlHash(hash) {
    if (!EMBED) history.replaceState(null, "", `${window.location.pathname}${window.location.search}${hash}`);
  }

  function settleModeForPayload() {
    const mode = availableMode(state.mode);
    if (mode !== state.mode) {
      state.mode = mode;
      replaceUrlHash("");
    } else if (!state.booted && !EMBED && !window.location.hash && state.payload.diff) {
      state.mode = "changes";
      replaceUrlHash(changesHash());
    }
  }

  function renderAll() {
    state.model = deriveModel(state.payload);
    document.documentElement.classList.toggle("is-diff", state.model.compare);
    renderDiagramToggles();
    renderLegends();
    settleModeForPayload();
    renderProjectIdentity();
    renderMetricsAndNotice();
    renderTabCounts();
    return renderActiveMode(false);
  }

  function setMode(mode, syncHash = false) {
    state.mode = MODES.includes(mode) ? mode : "graph";
    renderTabCounts();
    if (state.payload) {
      renderActiveMode(false);
    } else if (syncHash) {
      syncUrlHash();
    }
  }

  let lastLoadStatusText = "";
  let lastLoadStatusKind = "";
  function updateLoadStatus(text, kind = "") {
    if (text !== lastLoadStatusText) {
      $("load-status").textContent = text;
      lastLoadStatusText = text;
    }
    if (kind !== lastLoadStatusKind) {
      const dot = $("live-dot");
      dot.classList.remove("stale", "static");
      if (kind) dot.classList.add(kind);
      lastLoadStatusKind = kind;
    }
  }

  async function loadData() {
    if (state.loading) return;
    state.loading = true;
    try {
      const headers = state.etag ? { "If-None-Match": state.etag } : {};
      const response = await fetch("./data.json", { cache: "no-store", headers });
      if (response.status === 304) {
        updateLoadStatus(state.lastUpdatedLabel ? `Synced · ${state.lastUpdatedLabel}` : "Live");
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const respEtag = response.headers.get("ETag");
      if (respEtag && respEtag === state.etag) {
        updateLoadStatus(state.lastUpdatedLabel ? `Synced · ${state.lastUpdatedLabel}` : "Live");
        return;
      }
      const raw = await response.json();
      if (respEtag) state.etag = respEtag;
      else {
        const sig = stableStringify(raw);
        if (sig === state.signature) {
          updateLoadStatus(state.lastUpdatedLabel ? `Synced · ${state.lastUpdatedLabel}` : "Live");
          return;
        }
        state.signature = sig;
      }
      const now = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      state.rawPayload = raw;
      state.payload = normalizePayload(raw);
      state.lastUpdatedLabel = now;
      updateLoadStatus(`Updated · ${now}`);
      await Promise.resolve(renderAll());
      if (review.ready) sendReviewPayload();
      if (!state.booted) {
        state.booted = true;
        state.lastSyncedHash = window.location.hash;
      }
    } catch (error) {
      updateLoadStatus("Failed to read data.json", "stale");
      if (!state.payload) {
        const notice = $("notice");
        notice.hidden = false;
        notice.replaceChildren(
          element("div", "notice-item", `Could not load data.json. ${asText(error?.message)}`)
        );
      }
    } finally {
      state.loading = false;
    }
  }

  function bindGlobalControls() {
    const gs = state.graph;
    const searchInput = $("search");
    let searchTimer = 0;
    searchInput.addEventListener("input", (event) => {
      gs.query = event.target.value;
      gs.searchIndex = 0;
      if (searchTimer) clearTimeout(searchTimer);
      if (!gs.query.trim()) {
        searchTimer = 0;
        renderSearchDropdown();
      } else {
        searchTimer = window.setTimeout(() => {
          searchTimer = 0;
          renderSearchDropdown();
        }, 60);
      }
    });
    searchInput.addEventListener("focus", () => {
      if (searchInput.value.trim()) renderSearchDropdown();
    });
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (searchTimer) {
          clearTimeout(searchTimer);
          searchTimer = 0;
        }
        gs.query = "";
        searchInput.value = "";
        closeSearchDropdown();
        searchInput.blur();
        return;
      }
      if (!["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      if (searchTimer) {
        clearTimeout(searchTimer);
        searchTimer = 0;
      }
      if (!gs.searchMatches.length || $("search-results").hidden) renderSearchDropdown();
      const visibleCount = Math.min(12, gs.searchMatches.length);
      if (!visibleCount) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const dir = event.key === "ArrowUp" ? -1 : 1;
        const cur = gs.searchIndex < 0 ? 0 : gs.searchIndex;
        gs.searchIndex = (cur + dir + visibleCount) % visibleCount;
        updateSearchSelection();
        return;
      }
      const targetPath = gs.searchMatches[Math.max(0, Math.min(gs.searchIndex, visibleCount - 1))];
      if (!targetPath) return;
      const q = gs.query.trim();
      gs.query = "";
      searchInput.value = "";
      closeSearchDropdown();
      revealGraphModule(targetPath, { highlightQuery: q, keepFocusMoveAnchor: true });
    });
    document.addEventListener("pointerdown", (event) => {
      if (!event.target.closest?.(".search-wrap")) closeSearchDropdown();
    });

    document.querySelectorAll("[data-depth]").forEach((btn) => {
      btn.addEventListener("click", () => {
        gs.depth = btn.dataset.depth;
        gs.expanded.clear();
        gs.collapsed.clear();
        viewports.graph.fitted = false;
        renderGraph(true);
      });
    });

    $("toggle-tests").addEventListener("click", () => {
      gs.hideTests = !gs.hideTests;
      viewports.graph.fitted = false;
      renderGraph(true);
    });
    $("toggle-typeonly").addEventListener("click", () => {
      gs.hideTypeOnly = !gs.hideTypeOnly;
      renderGraph();
    });
    $("toggle-cycles").addEventListener("click", () => {
      gs.cyclesOnly = !gs.cyclesOnly;
      viewports.graph.fitted = false;
      renderGraph(true);
    });
    $("status-filter").addEventListener("change", (event) => {
      gs.status = event.target.value;
      viewports.graph.fitted = false;
      renderGraph(true);
    });
    const toggleFocusOnly = () => {
      if (!gs.focusOnly) {
        if (gs.selected) {
          setFocusAnchor(gs.selected);
        } else {
          gs.focusOnly = true;
          gs.focusAnchor = null;
          updateGraphToolbar(gs.layout?.sceneData);
          updateGraphSelectionClasses();
        }
      } else {
        exitFocusMode();
      }
    };

    $("focus-toggle").addEventListener("click", toggleFocusOnly);
    $("focus-anchor-clear").addEventListener("click", exitFocusMode);
    $("focus-direction").addEventListener("change", (event) => {
      gs.focusDirection = event.target.value;
      renderGraph(true);
    });
    $("focus-hops").addEventListener("change", (event) => {
      gs.focusHops = event.target.value;
      renderGraph(true);
    });
    $("graph-drill-exit").addEventListener("click", () => {
      if (!gs.drillPath) return;
      gs.drillPath = "";
      gs.selected = null;
      gs.focusAnchor = null;
      viewports.graph.fitted = false;
      renderGraph(true);
    });
    $("graph-scale-hint-close").addEventListener("click", () => {
      gs.scaleHintDismissed = true;
      $("graph-scale-hint").hidden = true;
    });

    document.querySelectorAll(".mode-tab").forEach((tab) => {
      tab.addEventListener("click", () => setMode(tab.dataset.mode, true));
    });
    for (const btn of document.querySelectorAll("[data-diagram-version]")) {
      btn.addEventListener("click", () => {
        if (btn.dataset.diagramVersion !== shownVersion()) setDiagramVersion(btn.dataset.diagramVersion);
      });
    }
    for (const select of document.querySelectorAll("[data-version-pick]")) {
      select.addEventListener("change", () => {
        setVersionPick(select.closest(".panel").id.replace(/-panel$/, ""), select.dataset.versionPick, select.value);
      });
    }

    document.addEventListener("keydown", (event) => {
      // A modal dialog owns the keyboard; Esc must close it without also clearing the selection behind it.
      if (document.querySelector("dialog[open]")) return;
      const t = event.target;
      const typing =
        t instanceof HTMLInputElement ||
        t instanceof HTMLSelectElement ||
        t instanceof HTMLTextAreaElement;
      if (typing && event.key !== "Escape") return;

      const hasMod = event.metaKey || event.ctrlKey || event.altKey;
      if (!hasMod && event.key === "0" && viewports[state.mode]) {
        viewports[state.mode].fit({ toggleOverview: true });
      } else if (!hasMod && event.key.toLowerCase() === "f" && state.mode === "graph") {
        toggleFocusOnly();
      } else if (!hasMod && state.mode === "sequence" && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        const seq = shownView("sequence", state.sequence.name);
        if (!seq?.steps.length) return;
        event.preventDefault();
        const total = seq.steps.length;
        if (state.sequence.step === null) {
          state.sequence.step = event.key === "ArrowDown" ? 0 : total - 1;
        } else {
          const delta = event.key === "ArrowDown" ? 1 : -1;
          state.sequence.step = (state.sequence.step + delta + total) % total;
        }
        updateSequenceSelection(true);
      } else if (event.key === "Escape") {
        if (EMBED) {
          postToParent("close");
        } else if (state.mode === "graph") {
          if (gs.focusOnly) {
            if (gs.selected) {
              gs.selected = null;
              updateGraphSelectionClasses();
              renderGraphInspector();
            } else {
              exitFocusMode();
            }
          } else {
            gs.selected = null;
            updateGraphSelectionClasses();
            renderGraphInspector();
          }
        } else if (state.mode === "sequence") {
          state.sequence.step = null;
          updateSequenceSelection(false);
        } else if (state.mode === "treemap") {
          state.treemap.selected = null;
          updateTreemapSelection();
        } else if (INTERPRETED_MODES.includes(state.mode)) {
          state.interpreted[state.mode].selected = null;
          updateInterpretedSelectionClasses(state.mode);
          renderInterpretedInspector(state.mode);
        }
      }
    });

    window.addEventListener("popstate", handleHistoryNavigation);
    window.addEventListener("hashchange", handleHistoryNavigation);
    let resizeTimer = 0;
    window.addEventListener("resize", () => {
      if (state.mode === "treemap" && state.payload) {
        if (resizeTimer) clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(() => {
          resizeTimer = 0;
          if (state.mode === "treemap" && state.payload) renderTreemap();
        }, 100);
      }
      if (state.mode === "graph" && state.payload) {
        viewports.graph.refreshSize();
        updateGraphMinimapViewport();
      }
    });
  }

  applyStateFromHash();
  bindGlobalControls();
  bindDiffDialog();
  bindChangesControls();
  if (!EMBED) bindReviewPopup();
  bindGraphEvents();
  bindSequenceEvents();
  for (const mode of INTERPRETED_MODES) bindInterpretedEvents(mode);
  bindTreemapEvents();
  bindExportMenu();
  $("mk-defs").appendChild(makeMarkerDefs("legend"));
  for (const btn of document.querySelectorAll("[data-legend-toggle]")) {
    btn.addEventListener("click", () => setLegendOpen(!state.legendOpen));
  }

  if (EMBED) {
    document.documentElement.classList.add("is-embed");
    window.addEventListener("message", handleEmbedMessage);
    postToParent("ready");
  } else if (state.isStatic) {
    state.rawPayload = window.__CODEVIZ_STATIC_PAYLOAD__;
    state.payload = normalizePayload(state.rawPayload);
    Promise.resolve(renderAll()).finally(() => {
      state.booted = true;
      state.lastSyncedHash = window.location.hash;
    });
    updateLoadStatus("Static export", "static");
  } else {
    loadData();
    window.setInterval(() => {
      if (!document.hidden) loadData();
    }, REFRESH_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) loadData();
    });
  }
})();
