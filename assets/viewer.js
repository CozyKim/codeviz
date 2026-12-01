(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const REFRESH_MS = 2000;
  const MODES = ["graph", "treemap", "sequence", "context", "dataflow", "domain", "state"];
  const INTERPRETED_MODES = ["context", "dataflow", "domain", "state"];
  const elk = typeof ELK === "function" ? new ELK() : null;

  const state = {
    payload: null,
    model: null,
    etag: "",
    signature: "",
    lastUpdatedLabel: "",
    loading: false,
    booted: false,
    restoringHistory: false,
    restoreGen: 0,
    lastSyncedHash: "",
    isStatic: Boolean(window.__CODEVIZ_STATIC_PAYLOAD__),
    noticeCollapsed: false,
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

  function applyStateFromHash() {
    const raw = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : window.location.hash;
    const qIdx = raw.indexOf("?");
    const rawMode = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
    const rawQuery = qIdx >= 0 ? raw.slice(qIdx + 1) : "";
    state.mode = MODES.includes(rawMode) ? rawMode : "graph";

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
    if (!rawQuery) return;

    const params = new URLSearchParams(rawQuery);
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
    if (fh && ["1", "reexport", "2"].includes(fh)) gs.focusHops = fh;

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
      state.interpreted[state.mode].selected = parseHashRef(params.get("isel"));
    }
  }

  function syncUrlHash(historyMode = "push") {
    if (!state.booted || state.restoringHistory) return;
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
      if (st.selected) params.set("isel", `${st.selected.type}:${st.selected.key}`);
    }
    const qs = params.toString();
    const nextHash =
      state.mode === "graph"
        ? (qs ? `#graph?${qs}` : "")
        : `#${state.mode}${qs ? `?${qs}` : ""}`;
    if (window.location.hash === nextHash) {
      state.lastSyncedHash = nextHash;
      return;
    }
    const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
    if (historyMode === "replace") history.replaceState(null, "", nextUrl);
    else history.pushState(null, "", nextUrl);
    state.lastSyncedHash = nextHash;
  }

  function handleHistoryNavigation() {
    if (window.location.hash === state.lastSyncedHash) return;
    const prevMode = state.mode;
    const prevGraphSig = graphLayoutSignature();
    state.restoringHistory = true;
    const gen = ++state.restoreGen;
    state.lastSyncedHash = window.location.hash;
    applyStateFromHash();

    if (
      prevMode === "graph" &&
      state.mode === "graph" &&
      graphLayoutSignature() === prevGraphSig &&
      state.graph.layout
    ) {
      updateGraphSelectionClasses();
      renderGraphInspector();
      renderGraphMinimap();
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
      this.fitted = false;
      this.pointer = null;
      this.dragged = false;
      this.onTransform = null;
      this.bind();
    }

    setScene(sceneGroup, contentWidth, contentHeight, autoFit = false) {
      this.scene = sceneGroup;
      this.contentWidth = Math.max(100, contentWidth);
      this.contentHeight = Math.max(100, contentHeight);
      if (autoFit || !this.fitted) {
        this.fit();
      } else {
        this.apply();
      }
    }

    apply() {
      if (this.scene) {
        this.scene.setAttribute(
          "transform",
          `translate(${this.x.toFixed(2)} ${this.y.toFixed(2)}) scale(${this.scale.toFixed(4)})`
        );
      }
      this.onTransform?.();
    }

    fit(options = {}) {
      if (!this.stage) return;
      const w = this.stage.clientWidth;
      const h = this.stage.clientHeight;
      if (!w || !h) {
        this.fitted = false;
        return;
      }
      let box = { x: 0, y: 0, width: this.contentWidth, height: this.contentHeight };
      if (this.scene && this.scene.isConnected) {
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

    zoomAt(factor, clientX, clientY) {
      const rect = this.svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const px = clientX === undefined ? rect.width / 2 : clientX - rect.left;
      const py = clientY === undefined ? rect.height / 2 : clientY - rect.top;
      const nextScale = clamp(this.scale * factor, 0.02, 4.0);
      const ratio = nextScale / this.scale;
      this.x = px - (px - this.x) * ratio;
      this.y = py - (py - this.y) * ratio;
      this.scale = nextScale;
      this.fitted = true;
      this.apply();
    }

    centerOn(boxX, boxY, boxW, boxH) {
      const w = this.stage.clientWidth;
      const h = this.stage.clientHeight;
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
          this.zoomAt(factor, event.clientX, event.clientY);
        },
        { passive: false }
      );
      this.svg.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        this.dragged = false;
        if (event.target.closest?.("[data-interactive='true']")) return;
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
        this.apply();
      });
      const stopPan = () => {
        this.pointer = null;
        this.svg.classList.remove("is-panning");
        if (this.dragged) {
          window.setTimeout(() => {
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
          if (!this.fitted && this.stage.clientWidth > 0 && this.scene) {
            this.fit();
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
      line: Number.isFinite(Number(value.line)) ? Number(value.line) : null,
    };
  }

  function normalizeNetworkViews(source, key, allowedKinds, fallbackTitle) {
    return Array.isArray(source[key])
      ? source[key].map((rawView, viewIndex) => {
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
              attributes,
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
        })
      : [];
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
    const sequences = Array.isArray(source.sequences)
      ? source.sequences.map((rawSeq, idx) => {
          const item = asRecord(rawSeq);
          const steps = Array.isArray(item.steps)
            ? item.steps.map((rawStep) => {
                const s = asRecord(rawStep);
                return {
                  source: asText(s.source, "?"),
                  target: asText(s.target, "?"),
                  label: asText(s.label, "Call"),
                  ...normalizeEvidence(s),
                };
              })
            : [];
          return {
            name: asText(item.name, `sequence-${idx + 1}`),
            title: asText(item.title, asText(item.name, "Execution sequence")),
            steps,
          };
        })
      : [];

    return {
      current,
      base,
      diff: Boolean(source.diff),
      baseLabel: asText(source.baseLabel, "Baseline snapshot"),
      viewErrors: Array.isArray(source.viewErrors) ? source.viewErrors.map((v) => asText(v)) : [],
      sequences,
      contexts: normalizeNetworkViews(source, "contexts", ["person", "system"], "System context"),
      dataflows: normalizeNetworkViews(source, "dataflows", ["external", "process", "store"], "Data flow"),
      domains: normalizeNetworkViews(source, "domains", ["entity", "value"], "Domain model"),
      states: normalizeNetworkViews(source, "states", ["initial", "state", "final"], "State machine"),
    };
  }

  function statusFor(current, base, compare) {
    if (!compare) return "same";
    if (!current && base) return "removed";
    if (current && !base) return "added";
    if (stableStringify(current) !== stableStringify(base)) return "modified";
    return "same";
  }

  function statusLabel(status) {
    return { added: "Added", modified: "Modified", removed: "Removed", same: "Unchanged" }[status] || status;
  }

  function nodeSearchText(path, current, base) {
    const syms = Object.keys(asRecord(current?.symbols)).concat(Object.keys(asRecord(base?.symbols)));
    return [path, current?.doc, base?.doc, ...syms].join(" ").toLocaleLowerCase();
  }

  function deriveModel(payload) {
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

    const nodes = [...nodePaths].sort((a, b) => a.localeCompare(b, "en")).map((path) => {
      const current = cNodes[path] || null;
      const base = bNodes[path] || null;
      return {
        path,
        current,
        base,
        status: statusFor(current, base, compare),
        isTest: Boolean((current || base)?.isTest),
        searchText: nodeSearchText(path, current, base),
      };
    });

    const edgeKeys = new Set([...Object.keys(cEdges), ...Object.keys(bEdges)]);
    const edges = [...edgeKeys].sort((a, b) => a.localeCompare(b, "en")).map((key) => {
      const current = cEdges[key] || null;
      const base = bEdges[key] || null;
      const ref = current || base || {};
      return {
        key,
        current,
        base,
        status: statusFor(current, base, compare),
        source: asText(ref.source, "?"),
        target: asText(ref.target, "?"),
        line: ref.line || null,
        typeOnly: Boolean(ref.typeOnly),
        imports: Array.isArray(ref.imports) ? ref.imports.map((v) => asText(v)).filter(Boolean) : [],
      };
    });

    return {
      nodes,
      edges,
      nodeByPath: new Map(nodes.map((n) => [n.path, n])),
      edgeByKey: new Map(edges.map((e) => [e.key, e])),
      compare,
    };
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
      graph: activeCount,
      treemap: activeCount,
      sequence: state.payload?.sequences.length || 0,
      context: state.payload?.contexts.length || 0,
      dataflow: state.payload?.dataflows.length || 0,
      domain: state.payload?.domains.length || 0,
      state: state.payload?.states.length || 0,
    };
    document.querySelectorAll(".mode-tab").forEach((tab) => {
      const mode = tab.dataset.mode;
      const count = counts[mode] || 0;
      $(`${mode}-tab-count`).textContent = count.toLocaleString();
      tab.classList.toggle("is-empty", mode !== "graph" && mode !== "treemap" && count === 0);
      tab.setAttribute("aria-selected", String(mode === state.mode));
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

    let hop2Seeds = new Set();
    if (hops === "reexport") {
      hop2Seeds = new Set(
        [...frontier].filter((id) => id.startsWith("file:") && id.endsWith("/__init__.py"))
      );
    } else if (hops === "2") {
      hop2Seeds = frontier;
    }
    if (hop2Seeds.size) {
      expandHop(hop2Seeds);
    }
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
    if (!sections || !sections.length) return { d: "", mid: { x: 0, y: 0 } };
    const pts = [];
    for (const s of sections) {
      pts.push({ x: s.startPoint.x + offsetX, y: s.startPoint.y + offsetY });
      for (const b of s.bendPoints || []) {
        pts.push({ x: b.x + offsetX, y: b.y + offsetY });
      }
      pts.push({ x: s.endPoint.x + offsetX, y: s.endPoint.y + offsetY });
    }
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 1; i < pts.length; i++) {
      d += ` L ${pts[i].x.toFixed(1)} ${pts[i].y.toFixed(1)}`;
    }
    const midIdx = Math.floor(pts.length / 2);
    const a = pts[Math.max(0, midIdx - 1)];
    const b = pts[midIdx];
    return { d, mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }

  function makeMarkerDefs(prefix) {
    const defs = svgElement("defs");
    const palette = {
      normal: "#6b899c",
      added: "#63d8d3",
      modified: "#f5c86b",
      removed: "#ff8f82",
      stale: "#f5c86b",
      cycle: "#ff8f82",
      active: "#63d8d3",
      incoming: "#aa9cff",
    };
    for (const [name, color] of Object.entries(palette)) {
      const marker = svgElement("marker", {
        id: `${prefix}-arrow-${name}`,
        viewBox: "0 0 10 10",
        refX: "8.5",
        refY: "5",
        markerWidth: "6",
        markerHeight: "6",
        orient: "auto",
      });
      marker.appendChild(svgElement("path", { d: "M 0 1 L 9 5 L 0 9 z", fill: color }));
      defs.appendChild(marker);
    }
    return defs;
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

    const elkInput = {
      id: "root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "RIGHT",
        "elk.hierarchyHandling": "INCLUDE_CHILDREN",
        "elk.edgeRouting": "ORTHOGONAL",
        "elk.layered.spacing.nodeNodeBetweenLayers": "60",
        "elk.spacing.nodeNode": "26",
        "elk.layered.spacing.edgeNodeBetweenLayers": "24",
        "elk.separateConnectedComponents": "true",
      },
      children: sceneData.rootItems.map(toElkGraphNode),
      edges: sceneData.bundles.map((b) => ({
        id: b.key,
        sources: [b.source],
        targets: [b.target],
      })),
    };

    let laidOut;
    try {
      laidOut = elk ? await elk.layout(elkInput) : null;
    } catch (_err) {
      // Fallback without hierarchy if ELK rejects edge configuration
      const flatChildren = [...sceneData.leafById.values()]
        .filter((l) => sceneData.rootItems.some((r) => containsLeaf(r, l.id)))
        .map((l) => ({ id: l.id, width: l.width, height: l.height }));
      laidOut = await elk.layout({
        id: "root",
        layoutOptions: { "elk.algorithm": "layered", "elk.direction": "RIGHT" },
        children: flatChildren,
        edges: elkInput.edges,
      });
    }
    if (gen !== gs.renderGen || !laidOut) return;

    const nodePositions = new Map();
    collectElkPositions(laidOut, 0, 0, nodePositions);
    gs.layout = { sceneData, nodePositions };

    svg.replaceChildren(makeMarkerDefs("graph"));
    const scene = svgElement("g", { class: "canvas-scene" });
    const groupLayer = svgElement("g", { class: "group-layer" });
    const edgeLayer = svgElement("g", { class: "edge-layer" });
    const nodeLayer = svgElement("g", { class: "node-layer" });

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
      const { d, mid } = buildSectionPath(edge.sections, ox, oy);
      if (!d) continue;

      const isCycle = sceneData.cycleEdgeKeys.has(bundle.key);
      const isSelected = isGraphSelected("edge", bundle.key);
      const baseMarker = isCycle ? "cycle" : bundle.status === "same" ? "normal" : bundle.status;
      const markerKind = isSelected ? "active" : baseMarker;
      const strokeWidth = (1.4 + Math.min(4.2, Math.log2(bundle.weight) * 1.1)).toFixed(2);

      const g = svgElement("g", {
        class: `g-edge${isSelected ? " is-selected" : ""}`,
        "data-graph-type": "edge",
        "data-graph-key": bundle.key,
        "data-interactive": "true",
      });
      g.appendChild(svgElement("path", { d, class: "g-edge-hit", tabindex: "0", role: "button", "aria-label": `${plural(bundle.weight, "import")} from ${bundle.source} to ${bundle.target}` }));
      const classes = ["g-edge-line"];
      if (bundle.typeOnly) classes.push("is-type-only");
      if (bundle.status !== "same") classes.push(`is-${bundle.status}`);
      if (isCycle) classes.push("is-cycle");
      g.appendChild(
        svgElement("path", {
          d,
          class: classes.join(" "),
          style: `stroke-width:${strokeWidth}px`,
          "data-base-marker": baseMarker,
          "marker-end": `url(#graph-arrow-${markerKind})`,
        })
      );
      if (bundle.weight > 1) {
        const label = String(bundle.weight);
        const bw = Math.max(20, label.length * 8 + 10);
        g.appendChild(svgElement("rect", { class: "g-weight-box", x: mid.x - bw / 2, y: mid.y - 9, width: bw, height: 18, rx: "9" }));
        svgText(g, mid.x, mid.y + 3.5, label, "g-weight-text", { "text-anchor": "middle" });
      }
      edgeLayer.appendChild(g);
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
          class: `g-node is-${item.status}${isCycle ? " is-cycle" : ""}${isSelected ? " is-selected" : ""}`,
          transform: `translate(${pos.x}, ${pos.y})`,
          tabindex: "0",
          role: "button",
          "data-graph-type": "node",
          "data-graph-key": item.id,
          "data-interactive": "true",
          "aria-label": `${item.label}`,
        });

        if (item.kind === "package") {
          g.appendChild(svgElement("rect", { class: "pkg-card-rect", x: "0", y: "0", width: item.width, height: item.height, rx: "8" }));
          g.appendChild(svgElement("circle", { class: "g-status-dot", cx: "14", cy: "18", r: "4" }));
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
          g.appendChild(svgElement("rect", { class: "file-card-rect", x: "0", y: "0", width: item.width, height: item.height, rx: "7" }));
          g.appendChild(svgElement("circle", { class: "g-status-dot", cx: "13", cy: "18", r: "4" }));
          svgText(g, 23, 22, truncate(item.label, 21), "g-node-title");
          svgText(g, 13, 41, `${symCount} symbols${state.model.compare ? ` · ${statusLabel(item.status)}` : ""}`, "g-node-meta");
          svgText(g, 13, 56, truncate(asText(active.doc, "No docstring"), 27), "g-node-doc");
        }
        if (gs.focusOnly && gs.focusAnchor?.type === "node" && gs.focusAnchor.key === item.id) {
          const badgeX = item.kind === "package" ? item.width - 68 : item.width - 42;
          g.appendChild(svgElement("rect", { class: "g-anchor-badge", x: badgeX, y: 10, width: "32", height: "16", rx: "8" }));
          svgText(g, badgeX + 16, 21, "Focus", "g-anchor-badge-text", { "text-anchor": "middle" });
        }
        const title = svgElement("title");
        title.textContent = item.kind === "package" ? item.pkgPath : item.path;
        g.appendChild(title);
        nodeLayer.appendChild(g);
      }
    }
    drawLeaves(sceneData.rootItems);

    scene.append(groupLayer, edgeLayer, nodeLayer);
    svg.appendChild(scene);
    viewports.graph.setScene(scene, laidOut.width || 900, laidOut.height || 600, forceFit);
    if (centerNodeKey) {
      const pos = nodePositions.get(centerNodeKey);
      if (pos) viewports.graph.centerOn(pos.x, pos.y, pos.width, pos.height);
      else viewports.graph.fit();
    } else if (preserveAnchor) {
      const newPos = nodePositions.get(preserveAnchor.key);
      const stageEl = viewports.graph.stage;
      const stageW = stageEl?.clientWidth || 0;
      const stageH = stageEl?.clientHeight || 0;
      if (newPos && stageW > 0 && stageH > 0) {
        const cx = newPos.x + newPos.width / 2;
        const cy = newPos.y + newPos.height / 2;
        viewports.graph.x = preserveAnchor.screenX - cx * viewports.graph.scale;
        viewports.graph.y = preserveAnchor.screenY - cy * viewports.graph.scale;
        viewports.graph.fitted = true;
        viewports.graph.apply();

        if (gs.focusOnly) {
          try {
            const box = scene.getBBox();
            const left = viewports.graph.x + box.x * viewports.graph.scale;
            const top = viewports.graph.y + box.y * viewports.graph.scale;
            const right = left + box.width * viewports.graph.scale;
            const bottom = top + box.height * viewports.graph.scale;
            if (left < 8 || top < 8 || right > stageW - 8 || bottom > stageH - 8) {
              viewports.graph.fit();
            }
          } catch (_err) {
            // Keep anchor-preserved transform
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
    } else if (forceFit) {
      requestAnimationFrame(() => {
        if (gen === gs.renderGen) viewports.graph.fit();
      });
    }
    updateGraphSelectionClasses();
    renderGraphInspector();
    renderGraphMinimap();
    updateGraphSemanticZoom();
  }

  function updateGraphSemanticZoom() {
    const svg = $("graph-svg");
    if (!svg) return;
    const scale = viewports.graph.scale;
    svg.classList.toggle("is-zoom-far", scale < 0.38);
    svg.classList.toggle("is-zoom-overview", scale < 0.2);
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
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pos of layout.nodePositions.values()) {
      minX = Math.min(minX, pos.x);
      minY = Math.min(minY, pos.y);
      maxX = Math.max(maxX, pos.x + pos.width);
      maxY = Math.max(maxY, pos.y + pos.height);
    }
    const pad = 24;
    const bounds = {
      minX: minX - pad,
      minY: minY - pad,
      width: Math.max(100, maxX - minX + pad * 2),
      height: Math.max(80, maxY - minY + pad * 2),
    };
    gs.minimapBounds = bounds;
    svg.setAttribute("viewBox", `${bounds.minX} ${bounds.minY} ${bounds.width} ${bounds.height}`);

    const frag = document.createDocumentFragment();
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
      frag.appendChild(
        svgElement("rect", {
          class: `minimap-node${isSelected ? " is-selected" : ""}${isAnchor ? " is-anchor" : ""}`,
          x: pos.x,
          y: pos.y,
          width: pos.width,
          height: pos.height,
          rx: 4,
        })
      );
    }
    frag.appendChild(svgElement("rect", { id: "graph-minimap-vp", class: "minimap-viewport", x: 0, y: 0, width: 0, height: 0 }));
    svg.replaceChildren(frag);
    updateGraphMinimapViewport();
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
    const stageW = viewports.graph.stage?.clientWidth || 0;
    const stageH = viewports.graph.stage?.clientHeight || 0;
    if (!stageW || !stageH) return;
    const worldW = bounds.width * viewports.graph.scale;
    const worldH = bounds.height * viewports.graph.scale;
    const overflows = worldW > stageW + 36 || worldH > stageH + 36;
    const shouldShow = gs.layout.sceneData.visibleLeafCount >= 18 || overflows;
    box.hidden = !shouldShow;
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

  function buildDocBlock(label, value, emptyText = "No description", kind = "") {
    const cleaned = formatDocText(value);
    const box = element("div", `compare-side${kind ? ` ${kind}` : ""}`);
    box.appendChild(element("span", "detail-label", label));
    box.appendChild(element("div", `doc-block${cleaned ? "" : " empty"}`, cleaned || emptyText));
    return box;
  }

  function isPrivateSymbol(name) {
    return name.split(".").some((seg) => seg.startsWith("_"));
  }

  function renderSymbolList(title, nodeData, highlightQuery = "") {
    const wrap = element("div", "compare-side");
    const syms = asRecord(nodeData?.symbols);
    const hq = highlightQuery.trim().toLocaleLowerCase();
    const isMatch = (name) => Boolean(hq && name.toLocaleLowerCase().includes(hq));
    const names = Object.keys(syms).sort((a, b) => {
      const am = isMatch(a) ? 0 : 1;
      const bm = isMatch(b) ? 0 : 1;
      if (am !== bm) return am - bm;
      const ap = isPrivateSymbol(a) ? 1 : 0;
      const bp = isPrivateSymbol(b) ? 1 : 0;
      if (ap !== bp) return ap - bp;
      const al = Number(syms[a]?.line) || 0;
      const bl = Number(syms[b]?.line) || 0;
      if (al !== bl) return al - bl;
      return a.localeCompare(b, "en");
    });
    wrap.appendChild(element("span", "detail-label", names.length ? `${title} (${names.length})` : title));
    const list = element("div", "symbol-list");
    const drawRows = (limit) => {
      list.replaceChildren();
      if (!names.length) {
        list.appendChild(element("div", "doc-block empty", "No symbols"));
        return;
      }
      for (const name of names.slice(0, limit)) {
        const info = asRecord(syms[name]);
        const row = element("div", `symbol-row${isMatch(name) ? " is-match" : ""}`);
        const left = element("div");
        left.appendChild(element("span", "symbol-name", name));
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
    drawRows(40);
    wrap.appendChild(list);
    return wrap;
  }

  function renderFileDepSection(label, edges, direction, sceneData) {
    const wrap = element("div", "compare-side");
    wrap.appendChild(element("span", "detail-label", `${label} (${edges.length})`));
    const list = element("div", "dep-list");
    const gs = state.graph;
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
        const isReexport = parts.at(-1) === "__init__.py";
        const row = element("div", "dep-row");
        const mainBtn = element("button", "dep-main");
        mainBtn.type = "button";
        mainBtn.title = otherPath;
        const head = element("div", "dep-head");
        head.appendChild(element("span", "dep-path", shortPath));
        const meta = element("span", "dep-meta");
        if (isReexport) meta.appendChild(element("span", "dep-reexport-tag", "re-export"));
        if (edge.typeOnly) meta.appendChild(element("span", "dep-reexport-tag", "TC"));
        if (edge.line) meta.appendChild(element("span", "", `L${edge.line}`));
        head.appendChild(meta);
        mainBtn.appendChild(head);
        if (edge.imports?.length) {
          const shown = edge.imports.slice(0, 4).join(", ");
          const suffix = edge.imports.length > 4 ? ` +${edge.imports.length - 4} more` : "";
          mainBtn.appendChild(element("span", "dep-imports", `import ${shown}${suffix}`));
        }
        mainBtn.addEventListener("click", () => {
          const leafKey = `file:${otherPath}`;
          if (gs.focusOnly && sceneData?.leafById.has(leafKey)) {
            gs.selected = { type: "node", key: leafKey };
            updateGraphSelectionClasses();
            renderGraphInspector();
            return;
          }
          revealGraphModule(otherPath, { preserveFocusAnchor: gs.focusOnly });
        });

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
        const current = node.current;
        const before = node.base;
        const box = element("div");
        box.appendChild(makeKicker(node.isTest ? "TEST MODULE" : "PYTHON MODULE", isPreview));
        box.appendChild(element("h3", "inspector-title", node.path));
        if (state.model.compare) {
          box.appendChild(element("span", `change-pill ${node.status}`, statusLabel(node.status)));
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
        if (state.model.compare && current && before && stableStringify(current.doc) !== stableStringify(before.doc)) {
          const grid = element("div", "compare-grid");
          grid.append(
            buildDocBlock("Current description", asText(current.doc), "No description", "current"),
            buildDocBlock(`${state.payload.baseLabel} description`, asText(before.doc), "No baseline description", "before")
          );
          box.appendChild(grid);
        } else {
          const fileDoc = formatDocText((current || before)?.doc);
          box.appendChild(element("div", "detail-label", "Module docstring"));
          box.appendChild(
            element(
              "div",
              `doc-block${fileDoc ? "" : " empty"}`,
              fileDoc || "No description"
            )
          );
        }

        const visibleEdge = (e, otherPath) => {
          if (gs.hideTypeOnly && e.typeOnly) return false;
          const otherNode = state.model.nodeByPath.get(otherPath);
          if (gs.hideTests && otherNode?.isTest) return false;
          return true;
        };
        const downstream = state.model.edges.filter(
          (e) => e.source === node.path && visibleEdge(e, e.target)
        );
        const upstream = state.model.edges.filter(
          (e) => e.target === node.path && visibleEdge(e, e.source)
        );
        box.appendChild(element("div", "inspector-rule"));
        const depWrap = element("div", "compare-grid");
        depWrap.append(
          renderFileDepSection("Dependencies", downstream, "downstream", sd),
          renderFileDepSection("Dependents", upstream, "upstream", sd)
        );
        box.appendChild(depWrap);

        box.appendChild(element("div", "inspector-rule"));
        const symWrap = element("div", "compare-grid");
        const hq = isGraphSelected("node", leaf.id) ? gs.highlightQuery : "";
        if (
          state.model.compare &&
          current &&
          before &&
          stableStringify(current.symbols) !== stableStringify(before.symbols)
        ) {
          symWrap.append(
            renderSymbolList("Current symbols", current, hq),
            renderSymbolList(`${state.payload.baseLabel} symbols`, before, hq)
          );
        } else {
          symWrap.appendChild(renderSymbolList("Symbols", current || before, hq));
        }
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
        box.appendChild(element("span", "stale-badge", "TYPE_CHECKING only"));
      }

      if (bundle.weight === 1) {
        const edge = bundle.items[0];
        const summary = element("div", "edge-summary");
        summary.append(element("span", "", edge.source), element("span", "arrow", "→"), element("span", "", edge.target));
        box.appendChild(summary);
        box.appendChild(element("div", "inspector-path", edge.line ? `source line ${edge.line}` : "line unknown"));
        if (edge.imports?.length) {
          box.appendChild(element("div", "inspector-rule"));
          box.appendChild(element("div", "detail-label", `Imported symbols (${edge.imports.length})`));
          const tags = element("div", "import-tags");
          for (const symName of edge.imports) {
            tags.appendChild(element("span", "import-tag", symName));
          }
          box.appendChild(tags);
        }

        const targetRec = state.model.nodeByPath.get(edge.target);
        const tCur = targetRec?.current;
        const tBase = targetRec?.base;
        box.appendChild(element("div", "inspector-rule"));
        if (state.model.compare && (tCur || tBase) && asText(tCur?.doc) !== asText(tBase?.doc)) {
          const grid = element("div", "compare-grid");
          grid.append(
            buildDocBlock("Target module · current", asText(tCur?.doc), "No description", "current"),
            buildDocBlock(`Target module · ${state.payload.baseLabel}`, asText(tBase?.doc), "No baseline description", "before")
          );
          box.appendChild(grid);
        } else {
          const targetDoc = formatDocText(tCur?.doc || tBase?.doc);
          box.appendChild(element("div", "detail-label", "Target module docstring"));
          box.appendChild(
            element("div", `doc-block${targetDoc ? "" : " empty"}`, targetDoc || "No description")
          );
        }
      } else {
        box.appendChild(element("div", "inspector-rule"));
        box.appendChild(element("div", "detail-label", `Included imports (${bundle.items.length})`));
        const list = element("div", "bundle-list");
        for (const e of bundle.items.slice(0, 60)) {
          const row = element("div", "bundle-row");
          const leftWrap = element("div");
          leftWrap.appendChild(element("div", "bundle-path", `${e.source} → ${e.target}`));
          if (e.imports?.length) {
            const shown = e.imports.slice(0, 6).join(", ");
            const suffix = e.imports.length > 6 ? ` +${e.imports.length - 6} more` : "";
            leftWrap.appendChild(element("div", "bundle-imports", `from … import ${shown}${suffix}`));
          }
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
    for (const node of state.model.nodes) {
      if (gs.drillPath && !(node.path === `${gs.drillPath}.py` || node.path.startsWith(`${gs.drillPath}/`))) {
        continue;
      }
      const lowerPath = node.path.toLocaleLowerCase();
      const fileName = lowerPath.split("/").pop() || lowerPath;
      const stem = fileName.endsWith(".py") ? fileName.slice(0, -3) : fileName;
      const syms = Object.keys(asRecord((node.current || node.base)?.symbols));
      let matchedSym = "";
      let symRank = 99;
      for (const s of syms) {
        const sl = s.toLocaleLowerCase();
        if (sl === q) {
          matchedSym = s;
          symRank = 4;
          break;
        }
        if (sl.startsWith(q) && symRank > 4.5) {
          matchedSym = s;
          symRank = 4.5;
        } else if (sl.includes(q) && symRank > 5) {
          matchedSym = s;
          symRank = 5;
        }
      }
      const docLower = asText((node.current || node.base)?.doc).toLocaleLowerCase();
      let rank = 99;
      let reason = "";
      if (stem === q || fileName === q) {
        rank = 0;
        reason = "Exact file name";
      } else if (fileName.startsWith(q)) {
        rank = 1;
        reason = "File name";
      } else if (fileName.includes(q)) {
        rank = 2;
        reason = "File name";
      } else if (lowerPath.includes(q)) {
        rank = 3;
        reason = "Path";
      } else if (matchedSym) {
        rank = symRank;
        reason = `Symbol: ${matchedSym}`;
      } else if (docLower.includes(q)) {
        rank = 6;
        reason = "Docstring";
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

    svg.addEventListener("pointerover", (event) => {
      if (gs.suppressHoverUntilMove) return;
      const owner = event.target.closest?.("[data-graph-type]");
      if (!owner) return;
      const next = { type: owner.dataset.graphType, key: owner.dataset.graphKey };
      if (gs.hover?.type === next.type && gs.hover?.key === next.key) return;
      gs.hover = next;
      updateGraphSelectionClasses();
      renderGraphInspector();
    });
    svg.addEventListener("pointerout", (event) => {
      const owner = event.target.closest?.("[data-graph-type]");
      if (owner && !owner.contains(event.relatedTarget)) {
        gs.hover = null;
        updateGraphSelectionClasses();
        renderGraphInspector();
      }
    });

    viewports.graph.onTransform = () => {
      updateGraphSemanticZoom();
      updateGraphMinimapViewport();
    };

    const minimapSvg = $("graph-minimap-svg");
    if (minimapSvg) {
      let minimapDragging = false;
      const panFromMinimapEvent = (event) => {
        const bounds = gs.minimapBounds;
        if (!bounds) return;
        const rect = minimapSvg.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const vbScale = Math.min(rect.width / bounds.width, rect.height / bounds.height);
        const offsetX = (rect.width - bounds.width * vbScale) / 2;
        const offsetY = (rect.height - bounds.height * vbScale) / 2;
        const wx = bounds.minX + (event.clientX - rect.left - offsetX) / vbScale;
        const wy = bounds.minY + (event.clientY - rect.top - offsetY) / vbScale;
        const stageW = viewports.graph.stage?.clientWidth || 0;
        const stageH = viewports.graph.stage?.clientHeight || 0;
        if (!stageW || !stageH) return;
        viewports.graph.x = stageW / 2 - wx * viewports.graph.scale;
        viewports.graph.y = stageH / 2 - wy * viewports.graph.scale;
        viewports.graph.fitted = true;
        viewports.graph.apply();
      };
      minimapSvg.addEventListener("pointerdown", (event) => {
        if (event.button !== 0) return;
        minimapDragging = true;
        minimapSvg.setPointerCapture(event.pointerId);
        panFromMinimapEvent(event);
      });
      minimapSvg.addEventListener("pointermove", (event) => {
        if (minimapDragging) panFromMinimapEvent(event);
      });
      const stopMini = () => {
        minimapDragging = false;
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

  function computeGraphHighlight(sceneData, anchor) {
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
    if (!sceneData || !anchor) return empty;

    const connectedNodes = new Set();
    const incomingNodes = new Set();
    const outgoingNodes = new Set();
    const connectedEdges = new Set();
    const incomingEdges = new Set();
    const outgoingEdges = new Set();

    if (anchor.type === "node") {
      const seeds = new Set();
      if (sceneData.leafById.has(anchor.key)) {
        seeds.add(anchor.key);
      } else if (sceneData.groupById.has(anchor.key)) {
        collectDescendantLeafIds(sceneData.groupById.get(anchor.key), seeds);
      }
      if (!seeds.size) return empty;
      for (const s of seeds) connectedNodes.add(s);
      for (const b of sceneData.bundles) {
        if (seeds.has(b.source)) {
          connectedEdges.add(b.key);
          outgoingEdges.add(b.key);
          connectedNodes.add(b.target);
          outgoingNodes.add(b.target);
        }
        if (seeds.has(b.target)) {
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
    for (const [gid, group] of sceneData.groupById.entries()) {
      if (anchor.type === "node" && anchor.key === gid) {
        connectedGroups.add(gid);
        continue;
      }
      const leaves = new Set();
      collectDescendantLeafIds(group, leaves);
      for (const lid of leaves) {
        if (connectedNodes.has(lid)) {
          connectedGroups.add(gid);
          break;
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

  function updateGraphSelectionClasses() {
    const svg = $("graph-svg");
    const gs = state.graph;
    const scene = svg.querySelector(".canvas-scene");
    if (!scene) return;
    const anchor = gs.focusOnly && gs.focusAnchor ? gs.selected : (gs.selected || gs.hover);
    const hl = computeGraphHighlight(gs.layout?.sceneData, anchor);
    scene.classList.toggle("has-highlight", hl.active);
    const focusKey = gs.focusOnly && gs.focusAnchor?.type === "node" ? gs.focusAnchor.key : null;

    for (const el of svg.querySelectorAll(".g-node")) {
      const k = el.dataset.graphKey;
      el.classList.toggle("is-selected", isGraphSelected("node", k));
      el.classList.toggle("is-hover", isGraphHovered("node", k));
      el.classList.toggle("is-focus-anchor", focusKey === k);
      el.classList.toggle("is-connected", hl.active && hl.connectedNodes.has(k));
      el.classList.toggle("is-incoming", hl.active && hl.incomingNodes.has(k));
      el.classList.toggle("is-outgoing", hl.active && hl.outgoingNodes.has(k));
    }
    for (const el of svg.querySelectorAll(".pkg-group")) {
      const k = el.dataset.graphKey;
      el.classList.toggle("is-selected", isGraphSelected("node", k));
      el.classList.toggle("is-focus-anchor", focusKey === k);
      el.classList.toggle("is-connected", hl.active && hl.connectedGroups.has(k));
    }
    const edgeLayer = svg.querySelector(".edge-layer");
    const litEdges = [];
    for (const el of svg.querySelectorAll(".g-edge")) {
      const k = el.dataset.graphKey;
      const selected = isGraphSelected("edge", k);
      const hovered = isGraphHovered("edge", k);
      const connected = hl.active && hl.connectedEdges.has(k);
      const incoming = hl.active && hl.incomingEdges.has(k) && !hl.outgoingEdges.has(k);
      const outgoing = hl.active && hl.outgoingEdges.has(k);
      el.classList.toggle("is-selected", selected);
      el.classList.toggle("is-hover", hovered);
      el.classList.toggle("is-connected", connected);
      el.classList.toggle("is-incoming", incoming);
      el.classList.toggle("is-outgoing", outgoing);
      const line = el.querySelector(".g-edge-line");
      if (line) {
        const marker = selected || outgoing ? "active" : incoming ? "incoming" : (line.dataset.baseMarker || "normal");
        line.setAttribute("marker-end", `url(#graph-arrow-${marker})`);
      }
      if (selected || connected) litEdges.push(el);
    }
    if (edgeLayer) {
      for (const el of litEdges) edgeLayer.appendChild(el);
    }
    syncUrlHash();
  }

  // ---------- Unified ELK Interpreted Renderer (context, dataflow, domain, state) ----------

  function computeInterpretedNodeSize(mode, node) {
    if (mode === "state" && (node.kind === "initial" || node.kind === "final")) {
      return { width: 146, height: 42 };
    }
    if (mode === "domain" && node.kind === "entity") {
      const titleLines = wrapLines(node.label, 24, 2);
      const attrs = node.attributes || [];
      const shownCount = Math.min(8, attrs.length) + (attrs.length > 8 ? 1 : 0);
      const height = Math.max(106, 46 + titleLines.length * 16 + 14 + shownCount * 15 + 14);
      return { width: 256, height };
    }
    const titleLines = wrapLines(node.label, 25, 2);
    const descLines = wrapLines(node.description || node.doc || "No description", 32, 3);
    const height = Math.max(98, 42 + titleLines.length * 16 + descLines.length * 14 + 20);
    return { width: 248, height };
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
    if (rec.stale) {
      const reason = rec.staleReason === "missing" ? "Evidence removed (missing)" : "Evidence changed (stale)";
      box.appendChild(element("span", "stale-badge", reason));
    }
    box.appendChild(element("div", "inspector-rule"));
    box.appendChild(element("div", "detail-label", "Evidence location"));
    const loc = [rec.path, rec.symbol, rec.line ? `L${rec.line}` : ""].filter(Boolean).join(" · ");
    box.appendChild(element("div", `doc-block${loc ? "" : " empty"}`, loc || "No source location"));

    const jumpBtn = makeJumpToGraphButton(rec.path);
    if (jumpBtn) {
      const actions = element("div", "inspector-actions");
      actions.appendChild(jumpBtn);
      box.appendChild(actions);
    }

    box.appendChild(element("div", "inspector-rule"));
    if (rec.stale) {
      const grid = element("div", "compare-grid");
      grid.append(
        buildDocBlock("Current description", rec.doc, "No current description", "current"),
        buildDocBlock("Saved description", rec.savedDoc, "No saved description", "before")
      );
      box.appendChild(grid);
    } else {
      const cleanedDoc = formatDocText(rec.doc);
      box.appendChild(element("div", "detail-label", "Description"));
      box.appendChild(element("div", `doc-block${cleanedDoc ? "" : " empty"}`, cleanedDoc || "No description"));
    }
    root.replaceChildren(box);
  }

  function renderInterpretedInspector(mode) {
    const cfg = INTERPRETED_CONFIG[mode];
    const st = state.interpreted[mode];
    const views = state.payload?.[cfg.payloadKey] || [];
    const view = views.find((v) => v.name === st.name) || null;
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
    const kindLabel =
      mode === "context" && record.id === view.system
        ? cfg.kinds.focal
        : cfg.kinds[record.kind] || asText(record.kind).toUpperCase();
    drawEvidencePanel(root, { isNode, record, kindLabel }, view.nodes, isPreview);
  }

  function syncViewSelector(mode, views, emptyText) {
    const labelEl = $(`${mode}-select-label`);
    const select = $(`${mode}-select`);
    const singleEl = $(`${mode}-single-title`);
    if (views.length === 1) {
      if (labelEl) labelEl.hidden = true;
      if (select) select.hidden = true;
      if (singleEl) {
        singleEl.textContent = views[0].title;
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
    const views = state.payload?.[cfg.payloadKey] || [];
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
      const opt = element("option", "", view.title);
      opt.value = view.name;
      select.appendChild(opt);
    }
    if (!views.some((v) => v.name === st.name)) st.name = views[0].name;
    select.value = st.name;
    syncViewSelector(mode, views, cfg.emptyText);
    if (state.mode === mode) syncUrlHash();
    return views.find((v) => v.name === st.name) || null;
  }

  async function renderInterpretedMode(mode, forceFit = false) {
    const cfg = INTERPRETED_CONFIG[mode];
    const st = state.interpreted[mode];
    const view = renderInterpretedSelect(mode);
    const svg = $(`${mode}-svg`);
    const empty = $(`${mode}-empty`);
    const summary = $(`${mode}-summary`);
    const gen = ++st.renderGen;

    if (!view) {
      svg.replaceChildren();
      empty.hidden = false;
      summary.textContent = cfg.emptyText;
      renderInterpretedInspector(mode);
      return;
    }
    empty.hidden = true;

    const sizes = new Map();
    const elkNodes = view.nodes.map((n) => {
      const sz = computeInterpretedNodeSize(mode, n);
      sizes.set(n.id, sz);
      return { id: n.id, width: sz.width, height: sz.height };
    });

    const elkEdges = view.relationships.map((r) => {
      const lines = wrapLines(r.label, 22, 3);
      const widest = Math.max(56, ...lines.map((l) => estimateTextWidth(l, 6.4)));
      const labelW = Math.min(260, Math.max(76, widest + 18));
      const labelH = lines.length * 14 + 10;
      return {
        id: r.id,
        sources: [r.source],
        targets: [r.target],
        labels: [{ text: r.label, width: labelW, height: labelH }],
        _lines: lines,
        _labelW: labelW,
        _labelH: labelH,
      };
    });

    const layoutDirection =
      mode === "state" && view.nodes.length >= 3 && view.relationships.length <= view.nodes.length * 2
        ? "RIGHT"
        : cfg.direction;

    const laidOut = await elk.layout({
      id: "root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": layoutDirection,
        "elk.edgeRouting": "ORTHOGONAL",
        "elk.layered.spacing.nodeNodeBetweenLayers": "88",
        "elk.spacing.nodeNode": "42",
        "elk.layered.spacing.edgeNodeBetweenLayers": "36",
        "elk.edgeLabels.placement": "CENTER",
        "elk.separateConnectedComponents": "true",
      },
      children: elkNodes,
      edges: elkEdges,
    });
    if (gen !== st.renderGen) return;

    const posById = new Map();
    let minX = 0,
      minY = 0,
      maxX = laidOut.width || 600,
      maxY = laidOut.height || 400;
    for (const child of laidOut.children || []) {
      posById.set(child.id, { x: child.x, y: child.y, width: child.width, height: child.height });
      minX = Math.min(minX, child.x);
      minY = Math.min(minY, child.y);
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
      const markerKind = isSelected ? "active" : rel.stale ? "stale" : "normal";

      const g = svgElement("g", {
        class: `i-edge${isSelected ? " is-selected" : ""}`,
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
      g.appendChild(
        svgElement("path", {
          d,
          class: `i-edge-line${rel.stale ? " is-stale" : ""}`,
          "marker-end": `url(#${mode}-arrow-${markerKind})`,
        })
      );

      const lbl = (edge.labels || [])[0];
      if (lbl) {
        const lx = lbl.x + offsetX;
        const ly = lbl.y + offsetY;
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
        spec._lines.forEach((line, idx) => {
          svgText(g, lx + lbl.width / 2, ly + 15 + idx * 14, line, "i-edge-label", {
            "text-anchor": "middle",
          });
        });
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

      const g = svgElement("g", {
        class: `i-node kind-${node.kind}${isFocal ? " is-focal" : ""}${node.stale ? " is-stale" : ""}${isSelected ? " is-selected" : ""}`,
        transform: `translate(${pos.x + offsetX}, ${pos.y + offsetY})`,
        tabindex: "0",
        role: "button",
        "data-i-mode": mode,
        "data-i-type": "node",
        "data-i-key": node.id,
        "data-interactive": "true",
      });

      if (mode === "state" && (node.kind === "initial" || node.kind === "final")) {
        g.appendChild(
          svgElement("rect", {
            class: "i-node-card",
            x: "0",
            y: "0",
            width: pos.width,
            height: pos.height,
            rx: "21",
          })
        );
        g.appendChild(
          svgElement("circle", {
            cx: "20",
            cy: "21",
            r: "7",
            fill: node.kind === "initial" ? "#63d8d3" : "none",
            stroke: node.kind === "initial" ? "#63d8d3" : "#ff8f82",
            "stroke-width": "2.2",
          })
        );
        if (node.kind === "final") {
          g.appendChild(svgElement("circle", { cx: "20", cy: "21", r: "3.5", fill: "#ff8f82" }));
        }
        svgText(g, 36, 17, cfg.kinds[node.kind], "i-node-kind");
        svgText(g, 36, 32, truncate(node.label, 14), "i-node-title");
      } else {
        g.appendChild(
          svgElement("rect", {
            class: "i-node-card",
            x: "0",
            y: "0",
            width: pos.width,
            height: pos.height,
            rx: mode === "state" ? "16" : "8",
          })
        );
        let textX = 14;
        if (mode === "context" && node.kind === "person") {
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

        if (node.stale) {
          g.appendChild(
            svgElement("rect", { class: "i-stale-pill", x: pos.width - 54, y: 9, width: "42", height: "14", rx: "7" })
          );
          svgText(g, pos.width - 33, 19, "STALE", "i-stale-text", { "text-anchor": "middle" });
        }

        const titleLines = wrapLines(node.label, 25, 2);
        titleLines.forEach((line, idx) => svgText(g, 14, 42 + idx * 16, line, "i-node-title"));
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
    summary.textContent = `${view.title} · ${plural(view.nodes.length, "element")} · ${plural(view.relationships.length, "relationship")}`;
    renderInterpretedInspector(mode);
  }

  function updateInterpretedSelectionClasses(mode) {
    const svg = $(`${mode}-svg`);
    const st = state.interpreted[mode];
    for (const el of svg.querySelectorAll(`[data-i-mode="${mode}"]`)) {
      const t = el.dataset.iType;
      const k = el.dataset.iKey;
      const active =
        (st.selected?.type === t && st.selected.key === k) ||
        (st.hover?.type === t && st.hover.key === k);
      el.classList.toggle("is-selected", active);
    }
    if (state.mode === mode) syncUrlHash();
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
      updateInterpretedSelectionClasses(mode);
      renderInterpretedInspector(mode);
    });
    svg.addEventListener("pointerout", (event) => {
      const owner = event.target.closest?.(`[data-i-mode="${mode}"]`);
      if (owner && !owner.contains(event.relatedTarget)) {
        st.hover = null;
        updateInterpretedSelectionClasses(mode);
        renderInterpretedInspector(mode);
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
      },
      null
    );
  }

  function renderSequence(forceFit = false) {
    const select = $("sequence-select");
    const list = state.payload?.sequences || [];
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
        const opt = element("option", "", s.title);
        opt.value = s.name;
        select.appendChild(opt);
      }
      if (!list.some((s) => s.name === state.sequence.name)) state.sequence.name = list[0].name;
      select.value = state.sequence.name;
    }
    syncViewSelector("sequence", list, "No sequences");

    const sequence = list.find((s) => s.name === state.sequence.name) || null;
    const svg = $("sequence-svg");
    const stepList = $("step-list");
    svg.replaceChildren();
    stepList.replaceChildren();

    if (!sequence) {
      $("sequence-empty").hidden = false;
      $("sequence-summary").textContent = "No sequences";
      renderSequenceDetail(null);
      return;
    }
    $("sequence-empty").hidden = true;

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
        const needed = estimateTextWidth(`${idx + 1}. ${step.label}`, 6.8) + 48;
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

    for (const actor of actors) {
      const x = positions.get(actor);
      scene.appendChild(svgElement("line", { x1: x, y1: 72, x2: x, y2: totalH - 20, class: "lifeline" }));
      scene.appendChild(svgElement("rect", { x: x - 82, y: 24, width: 164, height: 42, rx: 6, class: "actor-box" }));
      svgText(scene, x, 49, truncate(actor, 22), "actor-label", { "text-anchor": "middle" });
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

      const g = svgElement("g", {
        class: `sequence-step${isSelected ? " is-selected" : ""}`,
        "data-step-index": String(idx),
        "data-interactive": "true",
      });
      g.appendChild(
        svgElement("path", {
          d,
          class: "sequence-hit",
          tabindex: "0",
          role: "button",
          "aria-label": `Step ${idx + 1}: ${step.label}`,
        })
      );
      g.appendChild(
        svgElement("path", {
          d,
          class: `sequence-arrow${step.stale ? " stale" : ""}`,
          "marker-end": `url(#seq-arrow-${step.stale ? "stale" : "normal"})`,
        })
      );
      if (isSelf) {
        svgText(g, x1 + 66, y + 4, `${idx + 1}. ${truncate(step.label, 30)}`, "sequence-label", {
          "text-anchor": "start",
        });
        svgText(g, x1 + 66, y + 20, truncate(step.symbol || step.path, 30), "sequence-path", {
          "text-anchor": "start",
        });
      } else {
        const midX = (x1 + x2) / 2;
        svgText(g, midX, y - 10, `${idx + 1}. ${truncate(step.label, 38)}`, "sequence-label", {
          "text-anchor": "middle",
        });
        svgText(g, midX, y + 17, truncate(step.symbol || step.path, 36), "sequence-path", {
          "text-anchor": "middle",
        });
      }
      scene.appendChild(g);

      const btn = element("button", "step-button");
      btn.type = "button";
      btn.dataset.stepIndex = String(idx);
      btn.setAttribute("aria-current", String(isSelected));
      btn.appendChild(
        element("span", "step-number", `${String(idx + 1).padStart(2, "0")}  ${step.source} → ${step.target}`)
      );
      btn.appendChild(element("span", "step-label", `${step.label}${step.stale ? " · evidence changed" : ""}`));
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
    $("sequence-summary").textContent = `${sequence.title} · ${plural(sequence.steps.length, "step")} · ${plural(actors.length, "participant")}`;
    renderSequenceDetail(sequence);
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
      renderSequence(false);
    });
    $("sequence-svg").addEventListener("click", (event) => {
      if (viewports.sequence.dragged) return;
      const step = event.target.closest?.("[data-step-index]");
      if (!step) return;
      const idx = Number(step.dataset.stepIndex);
      state.sequence.step = state.sequence.step === idx ? null : idx;
      renderSequence(false);
    });
    $("sequence-svg").addEventListener("keydown", (event) => {
      const step = event.target.closest?.("[data-step-index]");
      if (step && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        const idx = Number(step.dataset.stepIndex);
        state.sequence.step = state.sequence.step === idx ? null : idx;
        renderSequence(false);
      }
    });
  }

  // ---------- Squarified Size Treemap (including removed files in diff) ----------

  function buildTreemapTree() {
    const gs = state.graph;
    const modelNodes = state.model ? state.model.nodes : [];
    const totalNonTest = modelNodes.filter((n) => (n.current || n.base) && !n.isTest).length;
    const totalTests = modelNodes.filter((n) => (n.current || n.base) && n.isTest).length;
    if (gs.hideTests === null) {
      gs.hideTests = modelNodes.length > 25 && totalTests > 0 && totalNonTest > 0;
    }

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
    return root;
  }

  function findTreemapNode(root, targetPath) {
    if (!root) return null;
    if (root.path === targetPath) return root;
    for (const child of root.children.values()) {
      const hit = findTreemapNode(child, targetPath);
      if (hit) return hit;
    }
    return null;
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
    const tree = buildTreemapTree();
    state.treemap.tree = tree;
    const current = findTreemapNode(tree, state.treemap.path) || tree;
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
    const record = state.treemap.tree && item ? findTreemapNode(state.treemap.tree, item.key) : null;
    if (!record) {
      const current = state.treemap.tree && findTreemapNode(state.treemap.tree, state.treemap.path);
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

  function bindTreemapEvents() {
    const svg = $("treemap-svg");
    $("treemap-up").addEventListener("click", () => {
      const current = state.treemap.tree && findTreemapNode(state.treemap.tree, state.treemap.path);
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
      renderTreemapInspector();
    });
    svg.addEventListener("pointerout", (event) => {
      const cell = event.target.closest?.("[data-treemap-path]");
      if (cell && !cell.contains(event.relatedTarget)) {
        state.treemap.hover = null;
        renderTreemapInspector();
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
    renderTreemap();
  }

  // ---------- App Shell & Polling ----------

  function renderActiveMode(forceFit = false) {
    if (!state.payload) return Promise.resolve();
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

  function renderAll() {
    state.model = deriveModel(state.payload);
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

  function updateLoadStatus(text, kind = "") {
    $("load-status").textContent = text;
    const dot = $("live-dot");
    dot.classList.remove("stale", "static");
    if (kind) dot.classList.add(kind);
  }

  async function loadData() {
    if (state.loading) return;
    state.loading = true;
    try {
      const headers = state.etag ? { "If-None-Match": state.etag } : {};
      const response = await fetch("./data.json", { cache: "no-store", headers });
      const now = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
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
      state.payload = normalizePayload(raw);
      state.lastUpdatedLabel = now;
      updateLoadStatus(`Updated · ${now}`);
      Promise.resolve(renderAll()).finally(() => {
        if (!state.booted) {
          state.booted = true;
          state.lastSyncedHash = window.location.hash;
        }
      });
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
    searchInput.addEventListener("input", (event) => {
      gs.query = event.target.value;
      gs.searchIndex = 0;
      renderSearchDropdown();
    });
    searchInput.addEventListener("focus", () => {
      if (searchInput.value.trim()) renderSearchDropdown();
    });
    searchInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        gs.query = "";
        searchInput.value = "";
        closeSearchDropdown();
        searchInput.blur();
        return;
      }
      if (!["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      if (!gs.searchMatches.length) renderSearchDropdown();
      const visibleCount = Math.min(12, gs.searchMatches.length);
      if (!visibleCount) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const dir = event.key === "ArrowUp" ? -1 : 1;
        const cur = gs.searchIndex < 0 ? 0 : gs.searchIndex;
        gs.searchIndex = (cur + dir + visibleCount) % visibleCount;
        renderSearchDropdown();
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

    document.addEventListener("keydown", (event) => {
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
        const list = state.payload?.sequences || [];
        const seq = list.find((s) => s.name === state.sequence.name) || null;
        if (!seq?.steps.length) return;
        event.preventDefault();
        const total = seq.steps.length;
        if (state.sequence.step === null) {
          state.sequence.step = event.key === "ArrowDown" ? 0 : total - 1;
        } else {
          const delta = event.key === "ArrowDown" ? 1 : -1;
          state.sequence.step = (state.sequence.step + delta + total) % total;
        }
        renderSequence(false);
        $("step-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
      } else if (event.key === "Escape") {
        if (state.mode === "graph") {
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
          renderSequence(false);
        } else if (state.mode === "treemap") {
          state.treemap.selected = null;
          renderTreemap();
        } else if (INTERPRETED_MODES.includes(state.mode)) {
          state.interpreted[state.mode].selected = null;
          updateInterpretedSelectionClasses(state.mode);
          renderInterpretedInspector(state.mode);
        }
      }
    });

    window.addEventListener("popstate", handleHistoryNavigation);
    window.addEventListener("hashchange", handleHistoryNavigation);
    window.addEventListener("resize", () => {
      if (state.mode === "treemap" && state.payload) renderTreemap();
      if (state.mode === "graph" && state.payload) updateGraphMinimapViewport();
    });
  }

  applyStateFromHash();
  bindGlobalControls();
  bindGraphEvents();
  bindSequenceEvents();
  for (const mode of INTERPRETED_MODES) bindInterpretedEvents(mode);
  bindTreemapEvents();

  if (state.isStatic) {
    state.payload = normalizePayload(window.__CODEVIZ_STATIC_PAYLOAD__);
    Promise.resolve(renderAll()).finally(() => {
      state.booted = true;
      state.lastSyncedHash = window.location.hash;
    });
    updateLoadStatus("Static export", "static");
  } else {
    loadData();
    window.setInterval(loadData, REFRESH_MS);
  }
})();
