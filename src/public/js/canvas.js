/* Рушій робочого поля Schematica: рендеринг, камера, вибір, перетягування, зв'язки. */
(function () {
  "use strict";

  const GRID = 24;
  const MIN_SCALE = 0.15;
  const MAX_SCALE = 3.5;

  const TYPE_META = {
    category: { w: 214, h: 100, radius: 14 },
    topic: { w: 184, h: 80, radius: 13 },
    description: { w: 204, h: 92, radius: 12 },
    attachment: { w: 216, h: 104, radius: 13 },
  };

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "id-" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

  function hexToRgba(hex, alpha) {
    const h = String(hex || "#7c9cff").replace("#", "");
    const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h.slice(0, 6);
    const num = parseInt(full, 16);
    if (Number.isNaN(num)) return `rgba(124,156,255,${alpha})`;
    return `rgba(${(num >> 16) & 255},${(num >> 8) & 255},${num & 255},${alpha})`;
  }

  class SchematicCanvas {
    constructor(canvas, container) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.container = container;
      this.dpr = window.devicePixelRatio || 1;

      this.scheme = { nodes: [], connections: [] };
      this.camera = { x: 0, y: 0, scale: 1 };
      this.selection = new Set();
      this.hovered = null;

      this.mode = "select"; // select | connect | add-category | add-topic | add-description
      this.connectFrom = null;

      this.drag = null;
      this.panning = null;
      this.mouse = { x: 0, y: 0 };
      this.gridVisible = true;
      this.gridStyle = "dots";
      this.snapToGrid = true;
      this.showMinimap = true;
      this.collapsedHidden = new Set();
      this.hiddenIds = new Set();
      this.selectedGroup = null;
      this.groupDrag = null;
      this.backgroundImage = null;   // { dataUrl } custom canvas background
      this.levelMode = "current";     // "current" | "all"
      this.reduceMotion = false;

      this.callbacks = {};
      this._bindEvents();
      this._resize();
      this._raf = null;
      this.requestRender();
    }

    on(name, fn) { this.callbacks[name] = fn; return this; }
    _emit(name, detail) { if (this.callbacks[name]) this.callbacks[name](detail); }

    _resize() {
      const rect = this.container.getBoundingClientRect();
      this.dpr = window.devicePixelRatio || 1;
      this.canvas.width = Math.max(1, Math.floor(rect.width * this.dpr));
      this.canvas.height = Math.max(1, Math.floor(rect.height * this.dpr));
      this.width = rect.width;
      this.height = rect.height;
      this.requestRender();
    }

    setScheme(scheme) {
      this.scheme = scheme || { nodes: [], connections: [] };
      this.selection.clear();
      this.requestRender();
    }

    setFlatView(realScheme, flatScheme) {
      this._realScheme = realScheme || null;
      this._flatView = !!flatScheme;
      this.scheme = flatScheme || realScheme || { nodes: [], connections: [] };
      this.selection.clear();
      this.requestRender();
    }

    _rebuildFlat() {
      if (!this._flatBuilder) return null;
      this.scheme = this._flatBuilder();
      return this.scheme;
    }

    setMode(mode) { this.mode = mode; this.connectFrom = null; this._emit("mode", mode); this.requestRender(); }

    setGridVisible(v) { this.gridVisible = !!v; this.requestRender(); }
    setGridStyle(style) { this.gridStyle = style || "dots"; this.requestRender(); }
    setMinimapVisible(v) { this.showMinimap = !!v; this.requestRender(); }
    setHidden(set) { this.hiddenIds = set instanceof Set ? set : new Set(set || []); this.requestRender(); }
    focusNode(id) {
      const n = this.getNode(id);
      if (!n) return;
      const r = this.nodeRect(n);
      this.camera.x = this.width / 2 - (r.x + r.w / 2) * this.camera.scale;
      this.camera.y = this.height / 2 - (r.y + r.h / 2) * this.camera.scale;
      this.requestRender();
    }
    setBackgroundImage(dataUrl) {
      if (!dataUrl) { this.backgroundImage = null; this._bgImg = null; this.requestRender(); return; }
      const img = new Image();
      img.onload = () => { this._bgImg = img; this.requestRender(); };
      img.src = dataUrl;
      this.backgroundImage = { dataUrl };
    }
    setLevelMode(mode) { this.levelMode = mode === "all" ? "all" : "current"; this.requestRender(); }
    setFlatBuilder(fn) { this._flatBuilder = fn; }
    setSnap(v) { this.snapToGrid = !!v; }

    /* ----------------- coordinate helpers ----------------- */
    screenToWorld(sx, sy) {
      return {
        x: (sx - this.camera.x) / this.camera.scale,
        y: (sy - this.camera.y) / this.camera.scale,
      };
    }

    nodeRect(node) {
      const meta = TYPE_META[node.type] || TYPE_META.topic;
      return { x: node.x, y: node.y, w: node.w || meta.w, h: node.h || meta.h };
    }

    nodeCenter(node) {
      const r = this.nodeRect(node);
      return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    }

    hitTest(wx, wy) {
      const nodes = this.scheme.nodes;
      for (let i = nodes.length - 1; i >= 0; i--) {
        const n = nodes[i];
        const r = this.nodeRect(n);
        if (wx >= r.x && wx <= r.x + r.w && wy >= r.y && wy <= r.y + r.h) return n;
      }
      return null;
    }

    hitTestGroup(wx, wy) {
      const groups = this.scheme.groups || [];
      for (let i = groups.length - 1; i >= 0; i--) {
        const g = groups[i];
        if (wx >= g.x && wx <= g.x + g.w && wy >= g.y && wy <= g.y + g.h) return g;
      }
      return null;
    }

    getNodesInGroup(g) {
      const nodes = this.scheme.nodes || [];
      return nodes.filter((n) => {
        const r = this.nodeRect(n);
        const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
        return cx >= g.x && cx <= g.x + g.w && cy >= g.y && cy <= g.y + g.h;
      });
    }

    // In flattened ("all levels") view positions are synthetic: write the
    // dragged delta back to the real nodes by id.
    _isFlatView() { return !!this._flatView; }

    _applyDeltaToReal(dx, dy) {
      if (!this._realScheme) return;
      const walk = (sch) => {
        if (!sch) return;
        for (const n of sch.nodes || []) {
          if (this.selection.has(n.id)) { n.x += dx; n.y += dy; }
          if (n.childScheme) walk(n.childScheme);
        }
      };
      walk(this._realScheme);
    }

    getNode(id) { return this.scheme.nodes.find((n) => n.id === id); }

    _ensureImages() {
      this._imageCache = this._imageCache || {};
      for (const n of this.scheme.nodes) {
        if (n.type === "attachment" && n.media && n.media.dataUrl && n.media.kind === "image" && !this._imageCache[n.id]) {
          const img = new Image();
          img.onload = () => this.requestRender();
          img.src = n.media.dataUrl;
          this._imageCache[n.id] = img;
        }
      }
    }

    /* ----------------- events ----------------- */
    _bindEvents() {
      const c = this.canvas;

      c.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        const p = this._localPoint(e);
        const w = this.screenToWorld(p.x, p.y);
        const node = this.hitTest(w.x, w.y);
        const group = node ? null : this.hitTestGroup(w.x, w.y);
        const connection = node ? null : this.hitConnection(w.x, w.y);
        this._emit("contextmenu", { node, group, connection, screenX: e.clientX, screenY: e.clientY, world: w });
      });

      c.addEventListener("click", (e) => {
        if (this.mode !== "select") return;
        const p = this._localPoint(e);
        const w = this.screenToWorld(p.x, p.y);
        if (this.hitTest(w.x, w.y)) return;
        const conn = this.hitConnection(w.x, w.y);
        if (conn) this._emit("editconnection", conn);
      });

      c.addEventListener("mousedown", (e) => {
        if (e.button === 1) { e.preventDefault(); return; }
        const p = this._localPoint(e);
        const w = this.screenToWorld(p.x, p.y);
        if (e.button === 0) this._onDown(w, p, e);
      });

      window.addEventListener("mousemove", (e) => {
        const p = this._localPoint(e);
        const w = this.screenToWorld(p.x, p.y);
        this.mouse = w;
        if (this.drag) this._onDragMove(w);
        else if (this.groupDrag) this._onGroupDragMove(w);
        else if (this.minimapDrag) { this._minimapNavigate(p); }
        else if (this.marquee) { this.marquee.curX = w.x; this.marquee.curY = w.y; this._updateMarquee(); this.requestRender(); }
        else if (this.panning) this._onPanMove(p);
        else {
          const node = this.hitTest(w.x, w.y);
          if (node !== this.hovered) { this.hovered = node; this.requestRender(); this._updateCursor(); }
        }
      });

      window.addEventListener("mouseup", (e) => {
        const p = this._localPoint(e);
        const w = this.screenToWorld(p.x, p.y);
        if (this.drag) {
          const wasMoved = this.drag.moved;
          this._onDragEnd();
          if (!wasMoved && e.button === 0) this._onClick(w, p, e);
        } else if (this.groupDrag) {
          const wasMoved = this.groupDrag.moved;
          this._onGroupDragEnd();
          if (!wasMoved && e.button === 0) this._onClick(w, p, e);
        } else if (this.minimapDrag) {
          this.minimapDrag = false;
        } else if (this.marquee) {
          this.marquee = null;
          this._emit("selectionchange", this.getSelectedNodes());
          this.requestRender();
        } else if (this.panning) {
          this._onPanEnd();
        } else if (e.button === 0) {
          this._onClick(w, p, e);
        }
      });

      c.addEventListener("dblclick", (e) => {
        const p = this._localPoint(e);
        const w = this.screenToWorld(p.x, p.y);
        const node = this.hitTest(w.x, w.y);
        if (node) this._emit("opennode", node);
      });

      c.addEventListener("wheel", (e) => {
        e.preventDefault();
        const p = this._localPoint(e);
        const dir = e.deltaY < 0 ? 1 : -1;
        this.zoomStep(p.x, p.y, dir);
      }, { passive: false });

      window.addEventListener("resize", () => this._resize());

      // Touch-ish trackpad: middle button pan
      c.addEventListener("mousedown", (e) => {
        if (e.button === 1) {
          const p = this._localPoint(e);
          this.panning = { startX: p.x, startY: p.y, camX: this.camera.x, camY: this.camera.y };
        }
      });
    }

    _localPoint(e) {
      const rect = this.canvas.getBoundingClientRect();
      return { x: e.clientX - rect.left, y: e.clientY - rect.top };
    }

    _onDown(w, p, e) {
      const node = this.hitTest(w.x, w.y);
      const group = node ? null : this.hitTestGroup(w.x, w.y);

      if (this.mode === "connect") {
        if (node) {
          if (!this.connectFrom) {
            this.connectFrom = node.id;
            this._emit("connecthint", "target");
          } else if (node.id !== this.connectFrom) {
            this._emit("connect", { from: this.connectFrom, to: node.id });
            this.connectFrom = null;
            this._emit("connecthint", "source");
          }
          this.requestRender();
        }
        return;
      }

      if (this.mode.startsWith("add-")) {
        const type = this.mode.replace("add-", "");
        this._emit("addnode", { type, x: this._snap(w.x), y: this._snap(w.y) });
        this.setMode("select");
        return;
      }

      if (node) {
        if (e.shiftKey) {
          if (this.selection.has(node.id)) this.selection.delete(node.id);
          else this.selection.add(node.id);
        } else if (!this.selection.has(node.id)) {
          this.selection.clear();
          this.selection.add(node.id);
        }
        const startPositions = {};
        for (const id of this.selection) {
          const n = this.getNode(id);
          if (n) startPositions[id] = { x: n.x, y: n.y };
        }
        this.drag = { startX: w.x, startY: w.y, startPositions, moved: false, nodeId: node.id };
        this._emit("beforechange");
        this._emit("selectionchange", this.getSelectedNodes());
        this.requestRender();
      } else if (group) {
        // select group
        this.selectedGroup = group;
        this.selection.clear();
        const ids = this.getNodesInGroup(group).map((n) => n.id);
        for (const id of ids) this.selection.add(id);
        const startPositions = {};
        for (const id of this.selection) {
          const n = this.getNode(id);
          if (n) startPositions[id] = { x: n.x, y: n.y };
        }
        this.groupDrag = { startX: w.x, startY: w.y, startGroup: { x: group.x, y: group.y, w: group.w, h: group.h }, startPositions, moved: false, group };
        this._emit("beforechange");
        this._emit("selectionchange", this.getSelectedNodes());
        this.requestRender();
      } else {
        this.selectedGroup = null;
        if (!e.shiftKey) this.selection.clear();
        if (this._minimapHit(p)) { this._minimapNavigate(p); this.minimapDrag = true; this._emit("selectionchange", this.getSelectedNodes()); this.requestRender(); return; }
        // Left drag on empty space: marquee select. Middle-drag pans the camera.
        this.marquee = { startX: w.x, startY: w.y, curX: w.x, curY: w.y, additive: e.shiftKey };
        this._emit("selectionchange", this.getSelectedNodes());
        this.requestRender();
      }
    }

    _onDragMove(w) {
      const d = this.drag;
      const dx = w.x - d.startX;
      const dy = w.y - d.startY;
      if (!d.moved && Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
      if (!d.moved) return;
      if (this._flatView && this._realScheme) {
        const prevDx = d.lastDx || 0, prevDy = d.lastDy || 0;
        this._applyDeltaToReal(dx - prevDx, dy - prevDy);
        d.lastDx = dx; d.lastDy = dy;
        // refresh display positions from real nodes
        const flat = this._rebuildFlat();
        for (const id of Object.keys(d.startPositions)) {
          const n = this.getNode(id);
          const s = d.startPositions[id];
          if (n) n.x = s.x + dx, n.y = s.y + dy;
        }
      } else {
        for (const id of Object.keys(d.startPositions)) {
          const n = this.getNode(id);
          const s = d.startPositions[id];
          if (n) {
            n.x = s.x + dx; n.y = s.y + dy;
            if (this.snapToGrid) {
              this._lastSnap = { x: this._snap(s.x + dx), y: this._snap(s.y + dy) };
            }
          }
        }
      }
      this.requestRender();
    }

    _onGroupDragMove(w) {
      const g = this.groupDrag;
      if (!g) return;
      const dx = w.x - g.startX;
      const dy = w.y - g.startY;
      if (!g.moved && Math.abs(dx) + Math.abs(dy) > 2) g.moved = true;
      if (!g.moved) return;
      g.group.x = g.startGroup.x + dx;
      g.group.y = g.startGroup.y + dy;
      for (const id of Object.keys(g.startPositions)) {
        const n = this.getNode(id);
        const s = g.startPositions[id];
        if (n) { n.x = s.x + dx; n.y = s.y + dy; }
      }
      this.requestRender();
    }

    _onDragEnd() {
      const d = this.drag;
      this.drag = null;
      if (d.moved) {
        if (this.snapToGrid) {
          for (const id of Object.keys(d.startPositions)) {
            const n = this.getNode(id);
            if (n) { n.x = this._snap(n.x); n.y = this._snap(n.y); }
          }
        }
        this._emit("nodemoved", { ids: Object.keys(d.startPositions) });
      }
      this.requestRender();
    }

    _onGroupDragEnd() {
      const g = this.groupDrag;
      if (!g) return;
      if (g.moved) {
        g.group.x = this._snap(g.group.x);
        g.group.y = this._snap(g.group.y);
        for (const id of Object.keys(g.startPositions)) {
          const n = this.getNode(id);
          if (n) { n.x = this._snap(n.x); n.y = this._snap(n.y); }
        }
        this._emit("groupmoved", { group: g.group });
        this._emit("nodemoved", { ids: Object.keys(g.startPositions) });
      }
      this.groupDrag = null;
      this.requestRender();
    }

    _onPanMove(p) {
      this.camera.x = this.panning.camX + (p.x - this.panning.startX);
      this.camera.y = this.panning.camY + (p.y - this.panning.startY);
      this.requestRender();
    }

    _onPanEnd() {
      this.panning = null;
      this.canvas.classList.remove("dragging");
    }

    _updateMarquee() {
      const m = this.marquee;
      if (!m) return;
      const x1 = Math.min(m.startX, m.curX), y1 = Math.min(m.startY, m.curY);
      const x2 = Math.max(m.startX, m.curX), y2 = Math.max(m.startY, m.curY);
      if (!m.additive) this.selection.clear();
      for (const n of this.scheme.nodes) {
        if (n.collapsed) continue;
        const r = this.nodeRect(n);
        const overlaps = r.x < x2 && r.x + r.w > x1 && r.y < y2 && r.y + r.h > y1;
        if (overlaps) this.selection.add(n.id);
      }
    }

    _onClick(w, p, e) {
      if (this.mode === "connect" || this.mode.startsWith("add-")) return;
      const node = this.hitTest(w.x, w.y);
      if (node && node.type === "category") {
        const r = this.nodeRect(node);
        const bx = r.x + r.w - 18, by = r.y + r.h - 18;
        if (Math.hypot(w.x - bx, w.y - by) <= 11) { this.toggleCollapsed(node.id); this._emit("collapsed", node); return; }
      }
      if (node) {
        this.selection.clear();
        this.selection.add(node.id);
        this._emit("selectionchange", this.getSelectedNodes());
        this.requestRender();
        // Single click only selects. Categories open via double-click,
        // the ↗ badge, or the "Open category" action.
      }
    }

    _snap(v) {
      if (!this.snapToGrid) return v;
      return Math.round(v / GRID) * GRID;
    }

    _updateCursor() {
      if (this.mode === "connect") { this.canvas.style.cursor = "crosshair"; return; }
      if (this.mode.startsWith("add-")) { this.canvas.style.cursor = "copy"; return; }
      this.canvas.style.cursor = this.hovered ? "pointer" : "grab";
    }

    /* ----------------- camera ----------------- */
    zoomStep(sx, sy, dir) {
      if (this.camera.scale >= 1.99) {
        // beyond 200%: smooth, then snap to 300%
        const factor = Math.pow(1.08, dir);
        this.zoomAt(sx, sy, factor);
        if (Math.abs(this.camera.scale - 3) < 0.12) this.setZoom(3, { x: sx, y: sy });
        return;
      }
      const STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2];
      const current = this.camera.scale;
      let target;
      if (dir > 0) target = STEPS.find((v) => v > current + 0.001) || 2;
      else target = [...STEPS].reverse().find((v) => v < current - 0.001) || 0.25;
      this.setZoom(target, { x: sx, y: sy });
    }

    zoomAt(sx, sy, factor) {
      const before = this.screenToWorld(sx, sy);
      const next = clamp(this.camera.scale * factor, MIN_SCALE, MAX_SCALE);
      if (next === this.camera.scale) return;
      this.camera.scale = next;
      const after = this.screenToWorld(sx, sy);
      this.camera.x += (after.x - before.x) * next;
      this.camera.y += (after.y - before.y) * next;
      this._emit("zoom", next);
      this.requestRender();
    }

    setZoom(scale, center) {
      const cx = center ? center.x : this.width / 2;
      const cy = center ? center.y : this.height / 2;
      const factor = scale / this.camera.scale;
      this.zoomAt(cx, cy, factor);
    }

    distanceToSegment(px, py, x1, y1, x2, y2) {
      const dx = x2 - x1, dy = y2 - y1;
      const len2 = dx * dx + dy * dy;
      let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const cx = x1 + t * dx, cy = y1 + t * dy;
      return Math.hypot(px - cx, py - cy);
    }

    hitConnection(wx, wy) {
      const tol = 9 / this.camera.scale;
      for (let i = this.scheme.connections.length - 1; i >= 0; i--) {
        const conn = this.scheme.connections[i];
        const a = this.getNode(conn.from), b = this.getNode(conn.to);
        if (!a || !b) continue;
        const ra = this.nodeRect(a), rb = this.nodeRect(b);
        const ca = { x: ra.x + ra.w / 2, y: ra.y + ra.h / 2 };
        const cb = { x: rb.x + rb.w / 2, y: rb.y + rb.h / 2 };
        const start = this._edgePoint(ra, cb.x, cb.y);
        const end = this._edgePoint(rb, ca.x, ca.y);
        const bend = this._connectionBend(conn);
        const mx = (start.x + end.x) / 2 + (end.y - start.y) * (0.14 + bend);
        const my = (start.y + end.y) / 2 - (end.x - start.x) * (0.14 + bend);
        // sample the quadratic curve
        let prev = start;
        for (let t = 0.1; t <= 1.0001; t += 0.1) {
          const x = (1 - t) * (1 - t) * start.x + 2 * (1 - t) * t * mx + t * t * end.x;
          const y = (1 - t) * (1 - t) * start.y + 2 * (1 - t) * t * my + t * t * end.y;
          if (this.distanceToSegment(wx, wy, prev.x, prev.y, x, y) <= tol) return conn;
          prev = { x, y };
        }
      }
      return null;
    }

    zoomToFit() {
      const nodes = this.scheme.nodes;
      if (!nodes.length) {
        this.camera = { x: this.width / 2, y: this.height / 2, scale: 1 };
        this.requestRender();
        return;
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of nodes) {
        const r = this.nodeRect(n);
        minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
        maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
      }
      const pad = 80;
      const scale = clamp(Math.min((this.width - pad * 2) / (maxX - minX), (this.height - pad * 2) / (maxY - minY)), MIN_SCALE, 1.6);
      this.camera.scale = scale;
      this.camera.x = this.width / 2 - ((minX + maxX) / 2) * scale;
      this.camera.y = this.height / 2 - ((minY + maxY) / 2) * scale;
      this._emit("zoom", scale);
      this.requestRender();
    }

    centerOn(node) {
      if (!node) return;
      const c = this.nodeCenter(node);
      this.camera.x = this.width / 2 - c.x * this.camera.scale;
      this.camera.y = this.height / 2 - c.y * this.camera.scale;
      this.selection = new Set([node.id]);
      this._emit("selectionchange", this.getSelectedNodes());
      this.requestRender();
    }

    /* ----------------- selection ----------------- */
    getSelectedNodes() { return [...this.selection].map((id) => this.getNode(id)).filter(Boolean); }
    getSelectionIds() { return [...this.selection]; }
    clearSelection() { this.selection.clear(); this._emit("selectionchange", []); this.requestRender(); }
    select(ids) { this.selection = new Set(ids); this._emit("selectionchange", this.getSelectedNodes()); this.requestRender(); }

    toggleCollapsed(id) {
      const n = this.getNode(id);
      if (!n) return;
      n.collapsed = !n.collapsed;
      this.requestRender();
    }

    // Elements hidden because an ancestor category is collapsed.
    _isHiddenByCollapse(node) {
      // nodes are flat on the canvas; collapse hides the node's outgoing links
      // and dims connected nodes. We keep it simple: collapsed node draws a badge
      // and its connections are not drawn.
      return false;
    }

    /* ----------------- render ----------------- */
    requestRender() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => { this._raf = null; this.render(); this._maybeAnimate(); });
    }

    _maybeAnimate() {
      // Keep animating while there is motion to show (dashed custom links,
      // connect preview, or active dragging), otherwise idle to save CPU.
      const hasAnimated = this.scheme.connections.some((c) => c.type === "custom");
      if (hasAnimated || this.connectFrom || this.drag || this.panning) {
        if (!this._animTimer) {
          this._animTimer = setTimeout(() => { this._animTimer = null; this.requestRender(); }, 60);
        }
      }
    }

    render() {
      this._ensureImages();
      const ctx = this.ctx;
      const dpr = this.dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, this.width, this.height);

      const style = getComputedStyle(document.documentElement);
      const bg = style.getPropertyValue("--bg").trim() || "#0d1117";
      const border = style.getPropertyValue("--border").trim() || "#30363d";
      const fg = style.getPropertyValue("--fg").trim() || "#e6edf3";
      const muted = style.getPropertyValue("--fg-muted").trim() || "#8b949e";

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, this.width, this.height);

      if (this.backgroundImage) this._drawBackgroundImage(ctx);

      if (this.gridVisible) this._drawGrid(border);

      ctx.save();
      ctx.translate(this.camera.x, this.camera.y);
      ctx.scale(this.camera.scale, this.camera.scale);

      this._drawGroups(ctx, fg, muted);
      this._drawConnections(ctx, border, muted);
      this._drawNodes(ctx, fg, muted);
      if (this.drag && this.drag.moved && this.snapToGrid && this._lastSnap) this._drawSnapTarget(ctx);
      if (this.connectFrom) this._drawConnectPreview(ctx);
      if (this.marquee || (this.drag && this.drag.moved)) this._drawMarquee(ctx);

      ctx.restore();
      this._drawMinimap();
    }

    _drawBackgroundImage(ctx) {
      const img = this._bgImg;
      if (!img) return;
      ctx.save();
      // cover the viewport, anchored to world origin under the camera
      const w = img.naturalWidth * this.camera.scale;
      const h = img.naturalHeight * this.camera.scale;
      ctx.globalAlpha = 0.9;
      ctx.drawImage(img, this.camera.x, this.camera.y, w, h);
      ctx.restore();
    }

    _drawGrid(border) {
      const ctx = this.ctx;
      const step = GRID * this.camera.scale;
      if (step < 10) return;
      const startX = this.camera.x % step;
      const startY = this.camera.y % step;
      const light = document.documentElement.getAttribute("data-theme") === "light";
      ctx.save();

      if (this.gridStyle === "lines") {
        ctx.strokeStyle = hexToRgba(border, light ? 0.5 : 0.4);
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = startX; x < this.width; x += step) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, this.height); }
        for (let y = startY; y < this.height; y += step) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(this.width, Math.round(y) + 0.5); }
        ctx.stroke();
      } else if (this.gridStyle === "paper") {
        // fine paper grid + stronger major lines every 5 cells
        ctx.strokeStyle = hexToRgba(border, light ? 0.35 : 0.28);
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let x = startX; x < this.width; x += step) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, this.height); }
        for (let y = startY; y < this.height; y += step) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(this.width, Math.round(y) + 0.5); }
        ctx.stroke();
        const major = step * 5;
        ctx.strokeStyle = hexToRgba(border, light ? 0.6 : 0.5);
        ctx.beginPath();
        for (let x = this.camera.x % major; x < this.width; x += major) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, this.height); }
        for (let y = this.camera.y % major; y < this.height; y += major) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(this.width, Math.round(y) + 0.5); }
        ctx.stroke();
      } else if (this.gridStyle === "board") {
        // soft dot board with a vignette
        const r = Math.min(1.4, step * 0.035);
        ctx.fillStyle = hexToRgba(border, light ? 0.5 : 0.6);
        for (let x = startX; x < this.width; x += step) {
          for (let y = startY; y < this.height; y += step) {
            ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
          }
        }
      } else {
        const r = Math.min(1.2, step * 0.03);
        ctx.fillStyle = hexToRgba(border, 0.55);
        for (let x = startX; x < this.width; x += step) {
          for (let y = startY; y < this.height; y += step) {
            ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
          }
        }
      }
      ctx.restore();
    }

    _edgePoint(rect, tx, ty) {
      const cx = rect.x + rect.w / 2;
      const cy = rect.y + rect.h / 2;
      const dx = tx - cx;
      const dy = ty - cy;
      if (dx === 0 && dy === 0) return { x: cx, y: cy };
      const hw = rect.w / 2 + 3;
      const hh = rect.h / 2 + 3;
      const scale = Math.min(
        dx !== 0 ? Math.abs(hw / dx) : Infinity,
        dy !== 0 ? Math.abs(hh / dy) : Infinity
      );
      return { x: cx + dx * scale, y: cy + dy * scale };
    }

    _connectionBend(conn) {
      // spread parallel connections between the same pair so they don't overlap
      const key = [conn.from, conn.to].sort().join("|");
      const siblings = this.scheme.connections.filter((c) => [c.from, c.to].sort().join("|") === key);
      if (siblings.length <= 1) return 0;
      const idx = siblings.indexOf(conn);
      const center = (siblings.length - 1) / 2;
      return (idx - center) * 0.16;
    }

    _connColor(conn, selected) {
      if (conn.color) return conn.color;
      switch (conn.type) {
        case "depends": return "#f5a623";
        case "subordinate": return "#b083ff";
        case "custom": return "#3ddc97";
        default: return selected ? "#6d8cff" : "#6f7a90";
      }
    }

    _drawGroups(ctx, fg, muted) {
      const groups = this.scheme.groups || [];
      for (const g of groups) {
        ctx.save();
        this._roundRect(ctx, g.x, g.y, g.w, g.h, 14);
        if (this.selectedGroup && this.selectedGroup === g) {
          ctx.lineWidth = 2.5;
          ctx.strokeStyle = "rgba(109,140,255,0.9)";
          ctx.setLineDash([]);
          ctx.stroke();
        }
        ctx.fillStyle = hexToRgba(g.color || "#7c9cff", 0.06);
        ctx.fill();
        ctx.setLineDash([8, 6]);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = hexToRgba(g.color || "#7c9cff", 0.5);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = hexToRgba(g.color || "#7c9cff", 0.95);
        ctx.font = "700 12px 'Segoe UI', system-ui, sans-serif";
        ctx.textAlign = "left"; ctx.textBaseline = "bottom";
        ctx.fillText(g.title || "", g.x + 12, g.y + 18);
        ctx.restore();
      }
    }

    _drawConnections(ctx, border, muted) {
      const light = document.documentElement.getAttribute("data-theme") === "light";
      const time = Date.now();
      for (const conn of this.scheme.connections) {
        const a = this.getNode(conn.from);
        const b = this.getNode(conn.to);
        if (!a || !b) continue;
        if (a.collapsed || b.collapsed) continue;
        const ra = this.nodeRect(a);
        const rb = this.nodeRect(b);
        const ca = { x: ra.x + ra.w / 2, y: ra.y + ra.h / 2 };
        const cb = { x: rb.x + rb.w / 2, y: rb.y + rb.h / 2 };
        const start = this._edgePoint(ra, cb.x, cb.y);
        const end = this._edgePoint(rb, ca.x, ca.y);
        const selected = this.selection.has(a.id) || this.selection.has(b.id);
        const color = this._connColor(conn, selected);

        // control point for a gentle curve
        const bend = this._connectionBend(conn);
        const mx = (start.x + end.x) / 2 + (end.y - start.y) * (0.14 + bend);
        const my = (start.y + end.y) / 2 - (end.x - start.x) * (0.14 + bend);

        ctx.save();
        ctx.lineCap = "round";

        // glow underlay
        if (selected || conn.type === "custom") {
          ctx.strokeStyle = hexToRgba(color, selected ? 0.22 : 0.14);
          ctx.lineWidth = selected ? 9 : 6;
          ctx.beginPath();
          ctx.moveTo(start.x, start.y);
          ctx.quadraticCurveTo(mx, my, end.x, end.y);
          ctx.stroke();
        }

        // main line
        ctx.strokeStyle = color;
        ctx.lineWidth = selected ? 2.8 : 2;
        if (conn.type === "depends") ctx.setLineDash([7, 5]);
        else if (conn.type === "subordinate") ctx.setLineDash([2, 4]);
        else if (conn.type === "custom") {
          ctx.setLineDash([10, 6]);
          ctx.lineDashOffset = -((time / 40) % 16);
        }
        ctx.beginPath();
        ctx.moveTo(start.x, start.y);
        ctx.quadraticCurveTo(mx, my, end.x, end.y);
        ctx.stroke();
        ctx.setLineDash([]);

        // arrow head
        const angle = Math.atan2(end.y - my, end.x - mx);
        const ah = 11;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(end.x, end.y);
        ctx.lineTo(end.x - ah * Math.cos(angle - 0.42), end.y - ah * Math.sin(angle - 0.42));
        ctx.quadraticCurveTo(
          end.x - ah * 0.55 * Math.cos(angle),
          end.y - ah * 0.55 * Math.sin(angle),
          end.x - ah * Math.cos(angle + 0.42),
          end.y - ah * Math.sin(angle + 0.42)
        );
        ctx.closePath();
        ctx.fill();

        // source dot
        ctx.beginPath();
        ctx.arc(start.x, start.y, selected ? 4 : 3, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(start.x, start.y, selected ? 6 : 4.5, 0, Math.PI * 2);
        ctx.strokeStyle = hexToRgba(color, 0.5);
        ctx.lineWidth = 1.5;
        ctx.stroke();

        // label pill
        if (conn.label) {
          const lx = (start.x + end.x) / 2 + (mx - (start.x + end.x) / 2) * 0.5;
          const ly = (start.y + end.y) / 2 + (my - (start.y + end.y) / 2) * 0.5;
          const fs = Math.max(9, Math.min(12, 11 / this.camera.scale));
          ctx.font = `600 ${fs}px 'Segoe UI', system-ui, sans-serif`;
          ctx.textAlign = "center"; ctx.textBaseline = "middle";
          const metrics = ctx.measureText(conn.label);
          const padX = 8, h = fs + 10;
          this._roundRect(ctx, lx - metrics.width / 2 - padX, ly - h / 2, metrics.width + padX * 2, h, h / 2);
          ctx.fillStyle = light ? "rgba(255,255,255,0.95)" : "rgba(17,22,31,0.92)";
          ctx.fill();
          ctx.strokeStyle = hexToRgba(color, 0.5);
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = color;
          ctx.fillText(conn.label, lx, ly + 0.5);
        }
        ctx.restore();
      }
    }

    _drawNodes(ctx, fg, muted) {
      const light = document.documentElement.getAttribute("data-theme") === "light";
      const vTL = this.screenToWorld(-40, -40);
      const vBR = this.screenToWorld(this.width + 40, this.height + 40);
      for (const node of this.scheme.nodes) {
        if (this.hiddenIds && this.hiddenIds.has(node.id)) continue;
        const r = this.nodeRect(node);
        // viewport culling: skip off-screen nodes
        if (r.x + r.w < vTL.x || r.x > vBR.x || r.y + r.h < vTL.y || r.y > vBR.y) continue;
        const selected = this.selection.has(node.id);
        const hovered = this.hovered && this.hovered.id === node.id;
        const color = node.color || "#7c9cff";
        const radius = TYPE_META[node.type].radius;

        // soft drop shadow
        ctx.save();
        ctx.shadowColor = light ? "rgba(30,40,60,0.14)" : "rgba(0,0,0,0.45)";
        ctx.shadowBlur = selected ? 26 : 16;
        ctx.shadowOffsetY = selected ? 6 : 4;
        this._roundRect(ctx, r.x, r.y, r.w, r.h, radius);
        ctx.fillStyle = this._nodeFill(color);
        ctx.fill();
        ctx.restore();

        // gradient tint
        ctx.save();
        this._roundRect(ctx, r.x, r.y, r.w, r.h, radius);
        ctx.clip();
        let g = null;
        try { g = ctx.createLinearGradient(r.x, r.y, r.x + r.w, r.y + r.h); } catch (_) { g = null; }
        if (g && typeof g.addColorStop === "function") {
          g.addColorStop(0, hexToRgba(color, light ? 0.16 : 0.22));
          g.addColorStop(1, hexToRgba(color, light ? 0.02 : 0.04));
          ctx.fillStyle = g;
        } else {
          ctx.fillStyle = hexToRgba(color, light ? 0.1 : 0.16);
        }
        ctx.fillRect(r.x, r.y, r.w, r.h);
        // top accent strip
        ctx.fillStyle = hexToRgba(color, 0.95);
        ctx.fillRect(r.x, r.y, r.w, 3);
        ctx.restore();

        // border
        ctx.save();
        this._roundRect(ctx, r.x + 0.75, r.y + 0.75, r.w - 1.5, r.h - 1.5, radius);
        ctx.lineWidth = selected ? 2.2 : (hovered ? 1.8 : 1.2);
        ctx.strokeStyle = selected ? color : hexToRgba(color, hovered ? 0.85 : 0.45);
        ctx.stroke();
        ctx.restore();

        // icon chip
        const chip = 22;
        const cx = r.x + 12, cy = r.y + 13;
        ctx.save();
        this._roundRect(ctx, cx, cy, chip, chip, 7);
        ctx.fillStyle = hexToRgba(color, light ? 0.18 : 0.25);
        ctx.fill();
        ctx.fillStyle = color;
        ctx.font = "600 12px 'Segoe UI', system-ui, sans-serif";
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        const icon = node.type === "category" ? "▣" : node.type === "topic" ? "◆" : node.type === "attachment" ? "▦" : "≡";
        ctx.fillText(icon, cx + chip / 2, cy + chip / 2 + 0.5);
        ctx.restore();

        // status + priority indicator
        const statusColors = { idea: "#f5b544", progress: "#6d8cff", done: "#3ddc97" };
        if (node.status) {
          ctx.save();
          ctx.beginPath(); ctx.arc(r.x + r.w - 14, r.y + 14, 4.5, 0, Math.PI * 2);
          ctx.fillStyle = statusColors[node.status] || "#8a93a6"; ctx.fill();
          ctx.restore();
        }
        if (node.priority) {
          ctx.save();
          ctx.fillStyle = node.priority === "high" ? "#ff6b6b" : node.priority === "low" ? "#8a93a6" : "#f5b544";
          ctx.font = "700 9px 'Segoe UI', sans-serif";
          ctx.textAlign = "right"; ctx.textBaseline = "top";
          ctx.fillText(node.priority === "high" ? "!!" : node.priority === "low" ? "·" : "!", r.x + r.w - (node.status ? 25 : 10), r.y + 9);
          ctx.restore();
        }

        // title
        ctx.save();
        // media thumbnail for attachments
        if (node.type === "attachment" && node.media && node.media.dataUrl && node.media.kind === "image") {
          const img = this._imageCache && this._imageCache[node.id];
          if (img && img.complete && img.naturalWidth) {
            ctx.save();
            this._roundRect(ctx, r.x + r.w - 58, r.y + 13, 46, 34, 7);
            ctx.clip();
            ctx.drawImage(img, r.x + r.w - 58, r.y + 13, 46, 34);
            ctx.restore();
            ctx.strokeStyle = hexToRgba(color, 0.5);
            ctx.lineWidth = 1;
            this._roundRect(ctx, r.x + r.w - 58, r.y + 13, 46, 34, 7);
            ctx.stroke();
          }
        }

        ctx.fillStyle = fg;
        ctx.font = "650 13px 'Segoe UI', system-ui, sans-serif";
        ctx.textAlign = "left"; ctx.textBaseline = "top";
        const title = this._truncate(ctx, node.title || "", r.w - 46);
        ctx.fillText(title, r.x + 41, r.y + 16);
        ctx.restore();

        // collapse toggle badge for categories
        if (node.type === "category") {
          const bx = r.x + r.w - 18, by = r.y + r.h - 18;
          ctx.save();
          ctx.beginPath(); ctx.arc(bx, by, 9, 0, Math.PI * 2);
          ctx.fillStyle = hexToRgba(color, 0.9); ctx.fill();
          ctx.fillStyle = "#fff"; ctx.font = "700 11px 'Segoe UI', sans-serif";
          ctx.textAlign = "center"; ctx.textBaseline = "middle";
          ctx.fillText(node.collapsed ? "+" : "−", bx, by + 0.5);
          ctx.restore();
        }

        // meta / description preview
        ctx.save();
        ctx.fillStyle = muted;
        ctx.font = "11px 'Segoe UI', system-ui, sans-serif";
        ctx.textAlign = "left"; ctx.textBaseline = "top";
        const preview = node.description ? node.description : (node.type === "category" ? "↗" : "");
        if (preview) {
          const lines = this._wrap(ctx, preview, r.w - 24, 2);
          lines.forEach((line, i) => ctx.fillText(line, r.x + 12, r.y + 44 + i * 14));
        }
        ctx.restore();
      }
    }

    _drawSnapTarget(ctx) {
      const s = this._lastSnap;
      if (!s) return;
      ctx.save();
      ctx.strokeStyle = "rgba(109,140,255,0.7)";
      ctx.lineWidth = 1.5 / this.camera.scale;
      ctx.setLineDash([4 / this.camera.scale, 4 / this.camera.scale]);
      ctx.beginPath();
      ctx.arc(s.x, s.y, 7 / this.camera.scale, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "rgba(109,140,255,0.9)";
      ctx.beginPath();
      ctx.arc(s.x, s.y, 2.6 / this.camera.scale, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    _drawConnectPreview(ctx) {
      const from = this.getNode(this.connectFrom);
      if (!from) return;
      const r = this.nodeRect(from);
      const start = this._edgePoint(r, this.mouse.x, this.mouse.y);
      ctx.save();
      ctx.strokeStyle = "#6d8cff";
      ctx.setLineDash([6, 5]);
      ctx.lineDashOffset = -((Date.now() / 40) % 11);
      ctx.lineWidth = 2.2;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(start.x, start.y);
      ctx.lineTo(this.mouse.x, this.mouse.y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.beginPath();
      ctx.arc(this.mouse.x, this.mouse.y, 5, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(109,140,255,0.9)";
      ctx.fill();
      ctx.restore();
    }

    _drawMarquee(ctx) {
      if (this.marquee) {
        const m = this.marquee;
        const x = Math.min(m.startX, m.curX), y = Math.min(m.startY, m.curY);
        const w = Math.abs(m.curX - m.startX), h = Math.abs(m.curY - m.startY);
        ctx.save();
        ctx.fillStyle = "rgba(109,140,255,0.10)";
        ctx.strokeStyle = "rgba(109,140,255,0.75)";
        ctx.lineWidth = 1.4 / this.camera.scale;
        ctx.setLineDash([6 / this.camera.scale, 4 / this.camera.scale]);
        ctx.fillRect(x, y, w, h);
        ctx.strokeRect(x, y, w, h);
        ctx.restore();
        return;
      }
      if (!this.drag) return;
      // subtle highlight of dragged selection
      for (const id of Object.keys(this.drag.startPositions)) {
        const n = this.getNode(id);
        if (!n) continue;
        const r = this.nodeRect(n);
        ctx.save();
        ctx.strokeStyle = "rgba(124,156,255,0.5)";
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        ctx.strokeRect(r.x - 4, r.y - 4, r.w + 8, r.h + 8);
        ctx.restore();
      }
    }

    exportImage(mime) {
      // Render the whole scheme into an offscreen canvas sized to content.
      const nodes = this.scheme.nodes.filter((n) => !n.collapsed);
      if (!nodes.length) return this.canvas.toDataURL(mime || "image/png");
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of nodes) {
        const r = this.nodeRect(n);
        minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
        maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
      }
      const pad = 48;
      const w = Math.ceil(maxX - minX + pad * 2);
      const h = Math.ceil(maxY - minY + pad * 2);
      const off = document.createElement("canvas");
      off.width = w * this.dpr;
      off.height = h * this.dpr;
      const octx = off.getContext("2d");
      octx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      const style = getComputedStyle(document.documentElement);
      octx.fillStyle = style.getPropertyValue("--bg").trim() || "#0d1117";
      octx.fillRect(0, 0, w, h);
      // temporarily swap context/camera to draw the scheme into the offscreen canvas
      const savedCtx = this.ctx, savedCam = { ...this.camera };
      this.ctx = octx;
      this.camera = { x: -minX + pad, y: -minY + pad, scale: 1 };
      try {
        this._drawGroups(octx, "#000", "#666");
        this._drawConnections(octx, "#666", "#999");
        this._drawNodes(octx, style.getPropertyValue("--fg").trim() || "#fff", style.getPropertyValue("--fg-muted").trim() || "#888");
      } finally {
        this.ctx = savedCtx;
        this.camera = savedCam;
      }
      return off.toDataURL(mime || "image/png");
    }

    exportSvg() {
      const nodes = this.scheme.nodes.filter((n) => !n.collapsed);
      let minX = 0, minY = 0, maxX = 800, maxY = 600;
      if (nodes.length) {
        minX = Infinity; minY = Infinity; maxX = -Infinity; maxY = -Infinity;
        for (const n of nodes) {
          const r = this.nodeRect(n);
          minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
          maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
        }
      }
      const pad = 48;
      const w = maxX - minX + pad * 2, h = maxY - minY + pad * 2;
      const ox = -minX + pad, oy = -minY + pad;
      const esc = (v) => String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
      const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`];
      parts.push(`<rect width="${w}" height="${h}" fill="#0d1117"/>`);
      for (const conn of this.scheme.connections) {
        const a = this.getNode(conn.from), b = this.getNode(conn.to);
        if (!a || !b) continue;
        const ra = this.nodeRect(a), rb = this.nodeRect(b);
        const ca = { x: ra.x + ra.w / 2, y: ra.y + ra.h / 2 };
        const cb = { x: rb.x + rb.w / 2, y: rb.y + rb.h / 2 };
        const st = this._edgePoint(ra, cb.x, cb.y);
        const en = this._edgePoint(rb, ca.x, ca.y);
        const color = this._connColor(conn, false);
        parts.push(`<line x1="${st.x + ox}" y1="${st.y + oy}" x2="${en.x + ox}" y2="${en.y + oy}" stroke="${esc(color)}" stroke-width="2" marker-end="url(#arrow)"/>`);
        if (conn.label) parts.push(`<text x="${(st.x + en.x) / 2 + ox}" y="${(st.y + en.y) / 2 + oy - 6}" fill="${esc(color)}" font-size="11" text-anchor="middle">${esc(conn.label)}</text>`);
      }
      for (const n of nodes) {
        const r = this.nodeRect(n);
        parts.push(`<rect x="${r.x + ox}" y="${r.y + oy}" width="${r.w}" height="${r.h}" rx="12" fill="#161b22" stroke="${esc(n.color || "#7c9cff")}" stroke-width="1.5"/>`);
        parts.push(`<rect x="${r.x + ox}" y="${r.y + oy}" width="4" height="${r.h}" rx="2" fill="${esc(n.color || "#7c9cff")}"/>`);
        parts.push(`<text x="${r.x + ox + 14}" y="${r.y + oy + 22}" fill="#e8edf5" font-size="13" font-weight="600">${esc(n.title || "")}</text>`);
        if (n.description) parts.push(`<text x="${r.x + ox + 14}" y="${r.y + oy + 42}" fill="#8a93a6" font-size="11">${esc(String(n.description).slice(0, 42))}</text>`);
      }
      parts.push(`<defs><marker id="arrow" markerWidth="10" markerHeight="8" refX="9" refY="4" orient="auto"><path d="M0,0 L10,4 L0,8 z" fill="#6f7a90"/></marker></defs>`);
      parts.push("</svg>");
      return parts.join("\n");
    }

    _drawMinimap() {
      if (!this.showMinimap) return;
      const nodes = this.scheme.nodes.filter((n) => !n.collapsed);
      const mmW = 176, mmH = 120, pad = 20;
      const ox = this.width - mmW - 18;
      const oy = this.height - mmH - 18;
      if (this.width < 560 || this.height < 360) return;
      const ctx = this.ctx;
      const light = document.documentElement.getAttribute("data-theme") === "light";

      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const n of nodes) {
        const r = this.nodeRect(n);
        minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
        maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
      }
      // include viewport
      const vTL = this.screenToWorld(0, 0);
      const vBR = this.screenToWorld(this.width, this.height);
      if (nodes.length) {
        minX = Math.min(minX, vTL.x); minY = Math.min(minY, vTL.y);
        maxX = Math.max(maxX, vBR.x); maxY = Math.max(maxY, vBR.y);
      } else { minX = vTL.x; minY = vTL.y; maxX = vBR.x; maxY = vBR.y; }
      const worldW = Math.max(1, maxX - minX), worldH = Math.max(1, maxY - minY);
      const scale = Math.min((mmW - pad) / worldW, (mmH - pad) / worldH);
      const offX = ox + (mmW - worldW * scale) / 2 - minX * scale;
      const offY = oy + (mmH - worldH * scale) / 2 - minY * scale;

      ctx.save();
      this._roundRect(ctx, ox, oy, mmW, mmH, 12);
      ctx.fillStyle = light ? "rgba(255,255,255,0.82)" : "rgba(17,22,31,0.82)";
      ctx.fill();
      ctx.strokeStyle = light ? "rgba(30,40,60,0.14)" : "rgba(255,255,255,0.10)";
      ctx.lineWidth = 1;
      ctx.stroke();

      this._roundRect(ctx, ox, oy, mmW, mmH, 12);
      ctx.clip();

      for (const n of nodes) {
        const r = this.nodeRect(n);
        ctx.fillStyle = hexToRgba(n.color || "#7c9cff", 0.85);
        ctx.fillRect(offX + r.x * scale, offY + r.y * scale, Math.max(2, r.w * scale), Math.max(2, r.h * scale));
      }

      // viewport rectangle
      ctx.strokeStyle = light ? "rgba(67,97,238,0.9)" : "rgba(124,156,255,0.95)";
      ctx.lineWidth = 1.4;
      ctx.strokeRect(offX + vTL.x * scale, offY + vTL.y * scale, (vBR.x - vTL.x) * scale, (vBR.y - vTL.y) * scale);

      ctx.restore();

      // store geometry for click handling
      this._minimap = { x: ox, y: oy, w: mmW, h: mmH, scale, offX, offY };
    }

    _minimapHit(p) {
      const m = this._minimap;
      if (!m) return false;
      return p.x >= m.x && p.x <= m.x + m.w && p.y >= m.y && p.y <= m.y + m.h;
    }

    _minimapNavigate(p) {
      const m = this._minimap;
      if (!m) return;
      const wx = (p.x - m.offX) / m.scale;
      const wy = (p.y - m.offY) / m.scale;
      this.camera.x = this.width / 2 - wx * this.camera.scale;
      this.camera.y = this.height / 2 - wy * this.camera.scale;
      this.requestRender();
    }

    _nodeFill(color) {
      const light = document.documentElement.getAttribute("data-theme") === "light";
      return light ? hexToRgba(color, 0.10) : hexToRgba(color, 0.14);
    }

    _roundRect(ctx, x, y, w, h, r) {
      const radius = Math.min(r, w / 2, h / 2);
      ctx.beginPath();
      ctx.moveTo(x + radius, y);
      ctx.arcTo(x + w, y, x + w, y + h, radius);
      ctx.arcTo(x + w, y + h, x, y + h, radius);
      ctx.arcTo(x, y + h, x, y, radius);
      ctx.arcTo(x, y, x + w, y, radius);
      ctx.closePath();
    }

    _truncate(ctx, text, maxWidth) {
      if (ctx.measureText(text).width <= maxWidth) return text;
      let out = text;
      while (out.length > 1 && ctx.measureText(out + "…").width > maxWidth) out = out.slice(0, -1);
      return out + "…";
    }

    _wrap(ctx, text, maxWidth, maxLines) {
      const words = String(text).split(/\s+/);
      const lines = [];
      let line = "";
      for (const word of words) {
        const test = line ? line + " " + word : word;
        if (ctx.measureText(test).width > maxWidth && line) {
          lines.push(line);
          line = word;
          if (lines.length >= maxLines) break;
        } else line = test;
      }
      if (lines.length < maxLines && line) lines.push(line);
      return lines;
    }
  }

  SchematicCanvas.TYPE_META = TYPE_META;
  SchematicCanvas.uid = uid;
  window.SchematicCanvas = SchematicCanvas;
})();
