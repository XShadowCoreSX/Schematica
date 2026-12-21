/* Головна логіка додатку Schematica. */
(function () {
  "use strict";

  const I18n = window.I18n;
  const Storage = window.Storage;
  const SchematicCanvas = window.SchematicCanvas;
  const t = (k, fb) => I18n.t(k, fb);
  const GRID = 24;

  /* ----------------- state ----------------- */
  const state = {
    settings: null,
    projects: [],
    currentProject: null,
    currentPath: [], // array of node ids representing nested levels, empty = root
    canvas: null,
    tool: "select",
    undoStack: [],
    redoStack: [],
    dirty: false,
    autosaveTimer: null,
    selectedIds: [],
    connecting: false,
    searchQuery: "",
    searchFilter: null,
    clipboard: [],
  };

  /* ----------------- helpers ----------------- */
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };

  function currentScheme() {
    if (!state.currentProject) return null;
    const schemes = state.currentProject.schemes || (state.currentProject.schemes = {});
    let s = schemes.root || (schemes.root = { nodes: [], connections: [] });
    // navigate path
    for (const id of state.currentPath) {
      const node = (s.nodes || []).find((n) => n.id === id);
      if (!node) return s;
      if (!node.childScheme) node.childScheme = { nodes: [], connections: [] };
      s = node.childScheme;
    }
    return s;
  }

  // In "all levels" mode, flatten nested schemes into one view (read-only-ish,
  // edits are mirrored back by id lookup).
  function flatScheme() {
    const base = currentScheme();
    if (!base) return null;
    const nodes = [], connections = [], groups = [];
    const seen = new Set();
    const walk = (sch, offsetX, offsetY) => {
      if (!sch) return;
      for (const n of sch.nodes || []) {
        if (seen.has(n.id)) continue;
        seen.add(n.id);
        nodes.push({ ...n, x: n.x + offsetX, y: n.y + offsetY });
      }
      for (const c of sch.connections || []) {
        if (seen.has(c.from) && seen.has(c.to)) connections.push(c);
        else if (nodes.some((n) => n.id === c.from) && nodes.some((n) => n.id === c.to)) connections.push(c);
      }
      for (const g of sch.groups || []) groups.push({ ...g, x: g.x + offsetX, y: g.y + offsetY });
      for (const n of sch.nodes || []) {
        if (n.childScheme) walk(n.childScheme, offsetX, offsetY);
      }
    };
    walk(base, 0, 0);
    return { nodes, connections, groups };
  }

  function displayScheme() {
    return state.canvas && state.canvas.levelMode === "all" ? flatScheme() : currentScheme();
  }

  function refreshCanvasScheme() {
    if (!state.canvas) return;
    const flat = state.canvas.levelMode === "all";
    state.canvas.setFlatBuilder(flat ? flatScheme : null);
    state.canvas.setFlatView(currentScheme(), flat ? flatScheme() : null);
  }

  function setLevelMode(mode) {
    state.canvas.setLevelMode(mode);
    refreshCanvasScheme();
    updateLevelButtons();
    state.canvas.zoomToFit();
  }

  function updateLevelButtons() {
    const cur = $("levelCurrent"), all = $("levelAll");
    if (!cur || !all) return;
    const flat = state.canvas.levelMode === "all";
    cur.classList.toggle("active", !flat);
    all.classList.toggle("active", flat);
  }

  function deepClone(v) { return JSON.parse(JSON.stringify(v)); }

  function snapshot() {
    if (!state.currentProject) return;
    state.undoStack.push({ path: [...state.currentPath], data: deepClone(currentScheme()) });
    if (state.undoStack.length > 80) state.undoStack.shift();
    state.redoStack = [];
  }

  function markDirty() {
    state.dirty = true;
    scheduleAutosave();
    if (state._sessionTimer) clearTimeout(state._sessionTimer);
    state._sessionTimer = setTimeout(persistSession, 400);
    updateWindowTitle();
  }

  function updateWindowTitle() {
    const base = state.currentProject ? state.currentProject.name : "Schematica";
    document.title = (state.dirty ? "● " : "") + base + " — Schematica";
  }

  function scheduleAutosave() {
    if (state.autosaveTimer) clearTimeout(state.autosaveTimer);
    state.autosaveTimer = setTimeout(() => { autosave(); }, 900);
  }

  async function autosave() {
    if (!state.currentProject || !state.dirty) return;
    state.dirty = false;
    updateWindowTitle();
    try {
      await Storage.saveProject(state.currentProject);
      updateStatus(t("autoSaved"));
      try { localStorage.removeItem(sessionFileKey()); } catch (_) {}
    } catch (e) { state.dirty = true; }
    await refreshProjectList();
  }

  function updateStatus(text) {
    const h = $("hint");
    if (h) { h.textContent = text; h.style.opacity = "1"; setTimeout(() => { h.style.opacity = ""; }, 1800); }
  }

  /* ----------------- init ----------------- */
  async function init() {
    state.settings = await Storage.init();
    I18n.translateDom();
    applyTheme(state.settings.theme || "dark");
    document.documentElement.setAttribute("data-theme", state.settings.theme || "dark");

    state.canvas = new SchematicCanvas($("canvas"), $("canvasContainer"));
    state.canvas.setGridVisible(!!state.settings.gridVisible);
    state.canvas.setSnap(!!state.settings.snapToGrid);
    state.canvas.setGridStyle(state.settings.gridStyle || "dots");
    state.canvas.setMinimapVisible(state.settings.minimap !== false);
    state.canvas.on("selectionchange", (nodes) => { state.selectedIds = (nodes || []).map((n) => n.id); renderProperties(); });
    state.canvas.on("beforechange", () => snapshot());
    state.canvas.on("nodemoved", () => { markDirty(); renderProperties(); });
    state.canvas.on("groupmoved", () => { markDirty(); renderProperties(); });
    state.canvas.on("addnode", (info) => addNode(info.type, info.x, info.y));
    state.canvas.on("connect", (info) => openConnectionModal(info.from, info.to));
    state.canvas.on("opennode", (node) => { if (node.type === "category") openCategory(node.id); });
    state.canvas.on("contextmenu", (info) => showContextMenu(info));
    state.canvas.on("editconnection", (conn) => openEditConnectionModal(conn));
    state.canvas.on("connecthint", (stage) => {
      const cont = $("canvasContainer");
      cont.classList.toggle("connect-mode", stage === "source" || stage === "target");
      cont.setAttribute("data-connect-hint", stage === "target" ? t("connectSelectTarget") : t("connectSelectSource"));
    });
    state.canvas.on("mode", (mode) => {
      if (mode !== "connect") {
        $("canvasContainer").classList.remove("connect-mode");
      } else if (!state.canvas.connectFrom) {
        $("canvasContainer").classList.add("connect-mode");
        $("canvasContainer").setAttribute("data-connect-hint", t("connectSelectSource"));
      }
    });
    state.canvas.on("zoom", (s) => {
      const pct = Math.round(s * 100) + "%";
      $("zoomLabel").textContent = pct;
      $("zoomBadge").textContent = pct;
    });

    bindUI();
    renderLegend();
    renderStatusLegend();
    renderLegendFilters();
    await refreshProjectList();
    await recoverSession();

    if (state.settings.compactMode) document.body.classList.add("compact");
    const lastId = state.settings.lastProjectId;
    if (lastId) {
      const p = await Storage.loadProject(lastId);
      if (p) openProject(p);
    }
    if (!state.currentProject) renderEmptyState();
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    if (state.settings) state.settings.theme = theme;
  }

  /* ----------------- projects ----------------- */
  async function refreshProjectList() {
    state.projects = await Storage.listProjects();
    const list = $("projectList");
    list.innerHTML = "";
    if (!state.projects.length) {
      list.innerHTML = `<div class="empty-state">${t("noProjects")}<br>${t("createFirstProject")}</div>`;
      return;
    }
    const byParent = {};
    for (const p of state.projects) (byParent[p.parentId || ""] = byParent[p.parentId || ""] || []).push(p);
    const renderProjects = (parentId, depth) => {
      for (const p of byParent[parentId || ""] || []) {
        const item = el("div", "project-item" + (state.currentProject && state.currentProject.id === p.id ? " active" : ""));
        item.style.paddingLeft = (10 + depth * 14) + "px";
        item.innerHTML = `<span class="project-dot" style="background:${p.color || "#7c9cff"}"></span><span>${escapeHtml(p.name)}</span>`;
      item.title = p.description || p.name;
      item.addEventListener("click", async () => {
        const proj = await Storage.loadProject(p.id);
        if (proj) openProject(proj);
      });
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        showProjectContextMenu(p, e.clientX, e.clientY);
      });
      list.appendChild(item);
      renderProjects(p.id, depth + 1);
    }
    };
    renderProjects("", 0);
  }

  function openProject(project) {
    state.currentProject = project;
    state.currentPath = [];
    state.undoStack = []; state.redoStack = [];
    state.dirty = false;
    state.filters = { status: new Set(), priority: new Set() };
    if (!project.schemes) project.schemes = { root: { nodes: [], connections: [] } };
    if (!project.schemes.root) project.schemes.root = { nodes: [], connections: [] };
    state.canvas.setScheme(displayScheme());
    $("projectCrumb").textContent = project.name;
    updateWindowTitle();
    Storage.saveSettings({ lastProjectId: project.id });
    state.settings.lastProjectId = project.id;
    renderBreadcrumb();
    renderNavList();
    renderProperties();
    renderStatusLegend();
    renderLegendFilters();
    applyFilters();
    refreshProjectList();
    updateCanvasEmpty();
  }

  function renderEmptyState() {
    $("projectCrumb").textContent = "—";
    state.canvas.setScheme({ nodes: [], connections: [] });
    updateCanvasEmpty();
  }

  function updateCanvasEmpty() {
    const box = $("canvasEmpty");
    if (!box) return;
    const scheme = currentScheme();
    if (scheme && (scheme.nodes || []).length) { box.innerHTML = ""; box.style.display = "none"; return; }
    box.style.display = "flex";
    const hasProject = !!state.currentProject;
    box.innerHTML = `
      <div class="ce-icon"><svg><use href="#i-logo"/></svg></div>
      <div class="ce-title">${hasProject ? escapeHtml(t("canvasEmptyTitle")) : escapeHtml(t("noProject"))}</div>
      <div class="ce-sub">${hasProject ? escapeHtml(t("canvasEmptySub")) : escapeHtml(t("createFirstProject"))}</div>`;
  }

  /* ----------------- node creation ----------------- */
  function addNode(type, x, y) {
    const scheme = currentScheme();
    if (!scheme) { updateStatus(t("selectProjectFirst")); return; }
    snapshot();
    const meta = SchematicCanvas.TYPE_META[type];
    const defaults = {
      category: { title: t("newCategory"), color: "#7c9cff" },
      topic: { title: t("newTopic"), color: "#a78bfa" },
      description: { title: t("newDescription"), color: "#3fb950", description: t("emptyDescription") },
      attachment: { title: t("newAttachment"), color: "#f5a623", description: "" },
    }[type] || { title: t("untitled") };
    const node = {
      id: SchematicCanvas.uid(),
      type,
      title: defaults.title,
      description: defaults.description || "",
      color: defaults.color,
      x: x - (meta.w / 2),
      y: y - (meta.h / 2),
      w: meta.w, h: meta.h,
      notes: [],
      createdAt: Date.now(),
    };
    if (type === "category") node.childScheme = { nodes: [], connections: [] };
    if (type === "attachment") { node.media = null; node.mediaList = []; }
    if (type === "description") node.description = t("emptyDescription");
    scheme.nodes.push(node);
    state.canvas.setScheme(scheme);
    state.canvas.select([node.id]);
    markDirty();
    renderProperties();
    renderNavList();
    return node;
  }

  /* ----------------- navigation ----------------- */
  function openCategory(id) {
    // only open if not dragging
    const scheme = currentScheme();
    const node = scheme.nodes.find((n) => n.id === id);
    if (!node || node.type !== "category") return;
    state.currentPath.push(id);
    if (!node.childScheme) node.childScheme = { nodes: [], connections: [] };
    state.canvas.setScheme(displayScheme());
    renderBreadcrumb();
    renderNavList();
    renderProperties();
    markDirty();
  }

  function goUp() {
    if (!state.currentPath.length) return;
    state.currentPath.pop();
    state.canvas.setScheme(displayScheme());
    renderBreadcrumb();
    renderNavList();
    renderProperties();
  }

  function renderBreadcrumb() {
    const bc = $("breadcrumb");
    if (!state.currentProject) { bc.textContent = ""; return; }
    const parts = [state.currentProject.name];
    let scheme = state.currentProject.schemes.root;
    for (const id of state.currentPath) {
      const node = (scheme.nodes || []).find((n) => n.id === id);
      parts.push(node ? node.title : id);
      if (node && node.childScheme) scheme = node.childScheme;
    }
    bc.innerHTML = parts.map((p, i) =>
      i === parts.length - 1
        ? `<span class="crumb-last">${escapeHtml(p)}</span>`
        : `<span>${escapeHtml(p)}</span><span class="crumb-sep">›</span>`
    ).join("");
    if (state.currentPath.length) {
      const back = el("button", "prop-btn", "← " + t("back"));
      back.style.marginTop = "8px";
      back.addEventListener("click", goUp);
      bc.appendChild(back);
    }
  }

  function renderNavList() {
    const list = $("navList");
    list.innerHTML = "";
    const scheme = currentScheme();
    if (!scheme) return;
    for (const n of scheme.nodes) {
      const item = el("div", "nav-item");
      item.innerHTML = `<span style="color:${n.color}">${n.type === "category" ? "▣" : n.type === "topic" ? "◆" : "≡"}</span><span>${escapeHtml(n.title)}</span>`;
      item.addEventListener("click", () => state.canvas.centerOn(n));
      if (n.type === "category") {
        const open = el("button", "prop-btn", t("openInNewLevel"));
        open.style.marginLeft = "auto";
        open.addEventListener("click", (e) => { e.stopPropagation(); openCategory(n.id); });
        item.appendChild(open);
      }
      list.appendChild(item);
    }
    if (!scheme.nodes.length) list.innerHTML = `<div class="empty-state" style="padding:8px">${escapeHtml(t("noProject"))}</div>`;
    updateCanvasEmpty();
  }

  /* ----------------- properties panel ----------------- */
  function renderProperties() {
    const panel = $("propertiesPanel");
    panel.innerHTML = "";
    const nodes = state.canvas.getSelectedNodes();
    if (!nodes.length) {
      panel.innerHTML = `<div class="empty-state">${t("noSelection")}<br><small>${t("selectElementHint")}</small></div>`;
      renderRelated([]);
      return;
    }
    const node = nodes[0];
    const multi = nodes.length > 1;
    if (multi) {
      panel.innerHTML = `<div class="empty-state">${nodes.length} ${t("element")}s</div>`;
      const actions = el("div", "prop-actions");
      const del = el("button", "prop-btn danger", t("delete"));
      del.addEventListener("click", () => deleteSelected());
      actions.appendChild(del);
      panel.appendChild(actions);
      renderRelated([]);
      return;
    }

    const typeLabel = { category: t("category"), topic: t("topic"), description: t("description"), attachment: t("attachment") }[node.type];

    const titleRow = el("div", "prop-row");
    titleRow.innerHTML = `<label>${t("name")}</label>`;
    const titleInput = document.createElement("input");
    titleInput.value = node.title || "";
    titleInput.addEventListener("change", () => { node.title = titleInput.value.trim() || t("untitled"); markDirty(); renderNavList(); renderBreadcrumb(); state.canvas.requestRender(); });
    titleRow.appendChild(titleInput);
    panel.appendChild(titleRow);

    // type + color
    const metaRow = el("div", "prop-row");
    metaRow.innerHTML = `<label>${t("category")}</label>`;
    const typeBadge = el("div", "", `<span style="color:${node.color}">${typeLabel}</span>`);
    typeBadge.style.fontSize = "13px";
    metaRow.appendChild(typeBadge);
    panel.appendChild(metaRow);

    // color
    const colorRow = el("div", "prop-row");
    colorRow.innerHTML = `<label>${t("color")}</label>`;
    const colorWrap = el("div", "color-row");
    const palette = ["#7c9cff","#a78bfa","#3fb950","#f0a35c","#f85149","#d29922","#58a6ff","#ff7b72","#79c0ff","#56d364","#e3b341","#bc8cff"];
    for (const c of palette) {
      const sw = el("span", "color-swatch");
      sw.style.background = c;
      sw.title = c;
      if (node.color === c) sw.classList.add("selected");
      sw.addEventListener("click", () => { node.color = c; markDirty(); state.canvas.requestRender(); renderProperties(); });
      colorWrap.appendChild(sw);
    }
    const custom = document.createElement("input");
    custom.type = "color";
    custom.value = node.color || "#7c9cff";
    custom.style.width = "32px"; custom.style.height = "24px"; custom.style.padding = "0"; custom.style.border = "none"; custom.style.background = "transparent";
    custom.addEventListener("change", () => { node.color = custom.value; markDirty(); state.canvas.requestRender(); renderProperties(); });
    colorWrap.appendChild(custom);
    colorRow.appendChild(colorWrap);
    panel.appendChild(colorRow);

    // description text
    const richRow = el("div", "prop-row");
    richRow.innerHTML = `<label>${t("description")}</label>`;
    richRow.appendChild(buildRichTextEditor(node, "description"));
    panel.appendChild(richRow);

    // status + priority
    const statusRow = el("div", "prop-row");
    statusRow.innerHTML = `<label>${t("status")}</label>`;
    const statusSeg = el("div", "seg seg-wrap");
    for (const [v, label, col] of [["idea", t("statusIdea"), "#f5b544"], ["progress", t("statusProgress"), "#6d8cff"], ["done", t("statusDone"), "#3ddc97"]]) {
      const b = el("button", "seg-btn" + ((node.status || "idea") === v ? " active" : ""), `<span class="status-dot" style="background:${col}"></span>${label}`);
      b.addEventListener("click", () => {
        node.status = v; markDirty(); state.canvas.requestRender();
        statusSeg.querySelectorAll(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
      });
      statusSeg.appendChild(b);
    }
    statusRow.appendChild(statusSeg);
    panel.appendChild(statusRow);

    const prioRow = el("div", "prop-row");
    prioRow.innerHTML = `<label>${t("priority")}</label>`;
    const prioSeg = el("div", "seg seg-wrap");
    for (const [v, label] of [["low", t("prioLow")], ["medium", t("prioMedium")], ["high", t("prioHigh")]]) {
      const b = el("button", "seg-btn" + ((node.priority || "medium") === v ? " active" : ""), label);
      b.addEventListener("click", () => {
        node.priority = v; markDirty(); state.canvas.requestRender();
        prioSeg.querySelectorAll(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
      });
      prioSeg.appendChild(b);
    }
    prioRow.appendChild(prioSeg);
    panel.appendChild(prioRow);

    // deadline / reminder
    const dueRow = el("div", "prop-row");
    dueRow.innerHTML = `<label>${t("deadline")}</label>`;
    const dueInput = document.createElement("input");
    dueInput.type = "datetime-local";
    dueInput.value = node.due ? toLocalInput(node.due) : "";
    dueInput.addEventListener("change", () => { node.due = dueInput.value ? new Date(dueInput.value).getTime() : null; markDirty(); renderProperties(); });
    dueRow.appendChild(dueInput);
    if (node.due) {
      const dueInfo = el("div", "due-info", formatDue(node.due));
      dueInfo.classList.toggle("overdue", node.due < Date.now() && node.status !== "done");
      dueRow.appendChild(dueInfo);
    }
    panel.appendChild(dueRow);

    // tags
    const tagsRow = el("div", "prop-row");
    tagsRow.innerHTML = `<label>${t("tags")}</label>`;
    const tagWrap = el("div", "tag-wrap");
    const projectTags = collectProjectTags();
    for (const tag of (node.tags || [])) {
      const chip = el("span", "tag-chip", escapeHtml(tag));
      const x = el("button", "tag-x", "×");
      x.addEventListener("click", () => { node.tags = node.tags.filter((x2) => x2 !== tag); markDirty(); renderProperties(); });
      chip.appendChild(x);
      tagWrap.appendChild(chip);
    }
    const tagInput = document.createElement("input");
    tagInput.className = "tag-input";
    tagInput.placeholder = t("addTag");
    tagInput.setAttribute("list", "tag-suggestions");
    tagInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && tagInput.value.trim()) {
        node.tags = node.tags || [];
        const v = tagInput.value.trim();
        if (!node.tags.includes(v)) node.tags.push(v);
        tagInput.value = "";
        markDirty(); renderProperties();
      }
    });
    tagWrap.appendChild(tagInput);
    const datalist = document.createElement("datalist");
    datalist.id = "tag-suggestions";
    for (const tg of projectTags) { const o = document.createElement("option"); o.value = tg; datalist.appendChild(o); }
    tagWrap.appendChild(datalist);
    tagsRow.appendChild(tagWrap);
    panel.appendChild(tagsRow);

    // checklist
    const checkRow = el("div", "prop-row");
    const items = node.checklist || [];
    const doneCount = items.filter((i) => i.done).length;
    const pct = items.length ? Math.round((doneCount / items.length) * 100) : 0;
    checkRow.innerHTML = `<label>${t("checklist")} ${items.length ? `· ${doneCount}/${items.length}` : ""}</label>`;
    const progress = el("div", "progress-bar");
    progress.innerHTML = `<span style="width:${pct}%"></span>`;
    checkRow.appendChild(progress);
    const checkList = el("div", "checklist");
    const renderItems = (items, indent) => {
      (items || []).forEach((item, idx) => {
        const row = el("div", "check-item", "");
        row.style.paddingLeft = indent + "px";
        const cb = document.createElement("input");
        cb.type = "checkbox"; cb.checked = !!item.done;
        cb.addEventListener("change", () => { item.done = cb.checked; markDirty(); renderProperties(); });
        const txt = document.createElement("input");
        txt.type = "text"; txt.value = item.text || "";
        txt.addEventListener("change", () => { item.text = txt.value; markDirty(); });
        const addSub = el("button", "tag-x", "+");
        addSub.title = t("addSubItem");
        addSub.addEventListener("click", () => { item.items = item.items || []; item.items.push({ text: "", done: false }); markDirty(); renderProperties(); });
        const rm = el("button", "tag-x", "×");
        rm.addEventListener("click", () => { items.splice(idx, 1); markDirty(); renderProperties(); });
        row.appendChild(cb); row.appendChild(txt); row.appendChild(addSub); row.appendChild(rm);
        checkList.appendChild(row);
        if (item.items && item.items.length) renderItems(item.items, indent + 18);
      });
    };
    renderItems(node.checklist || [], 0);
    checkRow.appendChild(checkList);
    const addCheck = el("button", "prop-btn", "+ " + t("addCheckItem"));
    addCheck.addEventListener("click", () => { node.checklist = node.checklist || []; node.checklist.push({ text: "", done: false }); markDirty(); renderProperties(); });
    checkRow.appendChild(addCheck);
    panel.appendChild(checkRow);

    // media (attachments)
    if (node.type === "attachment") {
      panel.appendChild(buildMediaEditor(node));
    }

    // notes
    if (node.type === "topic" || node.type === "category") {
      const notesRow = el("div", "prop-row");
      notesRow.innerHTML = `<label>${t("notes")}</label>`;
      const notesList = el("div", "", "");
      (node.notes || []).forEach((note, idx) => {
        const n = el("div", "prop-row");
        const ta = document.createElement("textarea");
        ta.value = note;
        ta.addEventListener("change", () => { node.notes[idx] = ta.value; markDirty(); });
        const rm = el("button", "prop-btn danger", "✕");
        rm.addEventListener("click", () => { node.notes.splice(idx, 1); markDirty(); renderProperties(); });
        n.appendChild(ta); n.appendChild(rm);
        notesList.appendChild(n);
      });
      const add = el("button", "prop-btn", "+ " + t("addNote"));
      add.addEventListener("click", () => { node.notes = node.notes || []; node.notes.push(""); markDirty(); renderProperties(); });
      notesRow.appendChild(notesList);
      notesRow.appendChild(add);
      panel.appendChild(notesRow);
    }

    // category-specific: move to category, open
    if (node.type === "category") {
      const actions = el("div", "prop-actions");
      const openBtn = el("button", "prop-btn primary", t("openCategory"));
      openBtn.addEventListener("click", () => openCategory(node.id));
      actions.appendChild(openBtn);
      panel.appendChild(actions);
    }

    // connection actions
    const connRow = el("div", "prop-row");
    connRow.innerHTML = `<label>${t("connections")}</label>`;
    const scheme = currentScheme();
    const conns = (scheme.connections || []).filter((c) => c.from === node.id || c.to === node.id);
    if (!conns.length) {
      connRow.appendChild(el("div", "empty-state", t("noConnections")));
    } else {
      const list = el("div", "", "");
      for (const c of conns) {
        const otherId = c.from === node.id ? c.to : c.from;
        const other = scheme.nodes.find((n) => n.id === otherId);
        const row = el("div", "", "");
        row.style.display = "flex"; row.style.alignItems = "center"; row.style.gap = "6px"; row.style.marginBottom = "4px";
        row.innerHTML = `<span style="flex:1;font-size:12px">${escapeHtml(other ? other.title : otherId)} <span style="color:var(--fg-muted)">(${t("type" + cap(c.type))})</span></span>`;
        const rm = el("button", "prop-btn danger", "✕");
        rm.addEventListener("click", () => { scheme.connections = scheme.connections.filter((x) => x !== c); markDirty(); state.canvas.setScheme(scheme); renderProperties(); });
        row.appendChild(rm);
        list.appendChild(row);
      }
      connRow.appendChild(list);
    }
    panel.appendChild(connRow);

    // actions
    const actions = el("div", "prop-actions");
    const dup = el("button", "prop-btn", t("duplicate"));
    dup.addEventListener("click", () => duplicateNode(node.id));
    const del = el("button", "prop-btn danger", t("delete"));
    del.addEventListener("click", () => deleteNode(node.id));
    const connBtn = el("button", "prop-btn", t("connectFromHere"));
    connBtn.addEventListener("click", () => { state.canvas.setMode("connect"); state.tool = "connect"; updateToolButtons(); state.canvas.connectFrom = node.id; state.canvas._emit("connecthint", "target"); state.canvas.requestRender(); });
    actions.appendChild(connBtn);
    actions.appendChild(dup);
    actions.appendChild(del);
    panel.appendChild(actions);

    renderRelated(nodes);
  }

  function cap(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  function toLocalInput(ts) {
    const d = new Date(ts - new Date(ts).getTimezoneOffset() * 60000);
    return d.toISOString().slice(0, 16);
  }

  function formatDue(ts) {
    const d = new Date(ts);
    return d.toLocaleString();
  }

  function collectProjectTags() {
    const tags = new Set();
    const walk = (scheme) => {
      if (!scheme) return;
      for (const n of scheme.nodes || []) {
        (n.tags || []).forEach((tg) => tags.add(tg));
        if (n.childScheme) walk(n.childScheme);
      }
    };
    if (state.currentProject && state.currentProject.schemes) {
      for (const k of Object.keys(state.currentProject.schemes)) walk(state.currentProject.schemes[k]);
    }
    return [...tags].sort();
  }

  function mediaList(node) {
    if (Array.isArray(node.mediaList) && node.mediaList.length) return node.mediaList;
    if (node.media) return [node.media];
    return [];
  }

  // Simple rich-text editor: stores HTML in node.description (falls back to plain text).
  function buildRichTextEditor(node, field) {
    const wrap = el("div", "rich-editor");
    const toolbar = el("div", "rich-toolbar");
    const cmds = [
      ["bold", t("bold"), "B", "b"],
      ["italic", t("italic"), "I", "i"],
      ["underline", t("underline"), "U", "u"],
      ["insertUnorderedList", "•", "•", null],
      ["insertOrderedList", "1.", "1.", null],
    ];
    const box = el("div", "rich-content");
    box.contentEditable = "true";
    box.innerHTML = node[field] || "";
    const sync = () => { node[field] = box.innerHTML; markDirty(); };
    box.addEventListener("input", sync);
    box.addEventListener("blur", sync);
    for (const [cmd, title, label] of cmds) {
      const b = el("button", "rich-btn", label);
      b.type = "button"; b.title = title;
      b.addEventListener("mousedown", (e) => {
        e.preventDefault();
        document.execCommand(cmd, false, null);
        box.focus();
        sync();
      });
      toolbar.appendChild(b);
    }
    wrap.appendChild(toolbar);
    wrap.appendChild(box);
    return wrap;
  }

  function buildMediaEditor(node) {
    const wrap = el("div", "prop-row");
    wrap.innerHTML = `<label>${t("media")}</label>`;

    const list = mediaList(node);
    const preview = el("div", "media-gallery");
    if (list.length) {
      list.forEach((m, idx) => {
        const item = el("div", "media-item");
        if (m.kind === "image") {
          const img = document.createElement("img");
          img.src = m.dataUrl;
          img.alt = m.name || "";
          item.appendChild(img);
        } else if (m.kind === "video") {
          const vid = document.createElement("video");
          vid.src = m.dataUrl;
          vid.controls = true;
          item.appendChild(vid);
        }
        const bar = el("div", "media-item-bar");
        const meta = el("span", "media-meta", escapeHtml(m.name || ""));
        meta.title = (m.name || "") + " · " + formatBytes(m.size || 0);
        const rm = el("button", "tag-x", "×");
        rm.addEventListener("click", () => {
          const arr = mediaList(node).slice();
          arr.splice(idx, 1);
          node.mediaList = arr;
          node.media = arr[0] || null;
          markDirty(); renderProperties(); state.canvas.requestRender();
        });
        bar.appendChild(meta); bar.appendChild(rm);
        item.appendChild(bar);
        preview.appendChild(item);
      });
    } else {
      preview.innerHTML = `<div class="media-empty">${escapeHtml(t("noMedia"))}</div>`;
    }
    wrap.appendChild(preview);

    const actions = el("div", "prop-actions");
    const pick = el("button", "prop-btn", t("attachMedia"));
    pick.addEventListener("click", () => pickMedia(node, true));
    actions.appendChild(pick);
    if (list.length) {
      const rm = el("button", "prop-btn danger", t("removeMedia"));
      rm.addEventListener("click", () => { node.media = null; node.mediaList = []; markDirty(); renderProperties(); state.canvas.requestRender(); });
      actions.appendChild(rm);
    }
    wrap.appendChild(actions);
    return wrap;
  }

  function pickMedia(node, multiple) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*,video/*";
    if (multiple) input.multiple = true;
    input.addEventListener("change", () => {
      const files = [...(input.files || [])];
      if (!files.length) return;
      const arr = mediaList(node).slice();
      let pending = files.length;
      for (const file of files) {
        if (file.size > 40 * 1024 * 1024) { updateStatus(t("mediaTooLarge")); pending--; continue; }
        const reader = new FileReader();
        reader.onload = () => {
          arr.push({
            kind: file.type.startsWith("video") ? "video" : "image",
            name: file.name,
            type: file.type,
            size: file.size,
            dataUrl: String(reader.result),
          });
          if (--pending === 0) {
            node.mediaList = arr;
            node.media = arr[0] || null;
            markDirty();
            renderProperties();
            state.canvas.requestRender();
          }
        };
        reader.readAsDataURL(file);
      }
    });
    input.click();
  }

  function formatBytes(n) {
    if (!n) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0; let v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function renderRelated(nodes) {
    const panel = $("relatedPanel");
    panel.innerHTML = "";
    if (!nodes || !nodes.length) {
      panel.innerHTML = `<div class="empty-state">—</div>`;
      return;
    }
    const node = nodes[0];
    const scheme = currentScheme();
    const conns = (scheme.connections || []).filter((c) => c.from === node.id || c.to === node.id);
    if (!conns.length) { panel.innerHTML = `<div class="empty-state">${t("noConnections")}</div>`; return; }
    for (const c of conns) {
      const otherId = c.from === node.id ? c.to : c.from;
      const other = scheme.nodes.find((n) => n.id === otherId);
      if (!other) continue;
      const item = el("div", "nav-item");
      item.innerHTML = `<span style="color:${other.color}">${other.type === "category" ? "▣" : other.type === "topic" ? "◆" : "≡"}</span><span>${escapeHtml(other.title)}</span>`;
      item.addEventListener("click", () => state.canvas.centerOn(other));
      panel.appendChild(item);
    }
  }

  /* ----------------- node operations ----------------- */
  async function deleteNode(id) {
    if (!(await confirmDialog(t("deleteElementConfirm")))) return;
    const scheme = currentScheme();
    snapshot();
    scheme.nodes = scheme.nodes.filter((n) => n.id !== id);
    scheme.connections = scheme.connections.filter((c) => c.from !== id && c.to !== id);
    state.canvas.setScheme(scheme);
    state.canvas.clearSelection();
    markDirty();
    renderNavList();
    renderProperties();
  }

  async function deleteSelected() {
    const ids = state.canvas.getSelectionIds();
    if (!ids.length) return;
    if (!(await confirmDialog(t("deleteElementConfirm")))) return;
    const scheme = currentScheme();
    snapshot();
    const set = new Set(ids);
    scheme.nodes = scheme.nodes.filter((n) => !set.has(n.id));
    scheme.connections = scheme.connections.filter((c) => !set.has(c.from) && !set.has(c.to));
    state.canvas.setScheme(scheme);
    state.canvas.clearSelection();
    markDirty();
    renderNavList();
    renderProperties();
  }

  function duplicateNode(id) {
    const scheme = currentScheme();
    const node = scheme.nodes.find((n) => n.id === id);
    if (!node) return;
    snapshot();
    const copy = deepClone(node);
    copy.id = SchematicCanvas.uid();
    copy.title = node.title + " (copy)";
    copy.x += 40; copy.y += 40;
    if (copy.childScheme) copy.childScheme = deepClone(node.childScheme);
    scheme.nodes.push(copy);
    state.canvas.setScheme(scheme);
    state.canvas.select([copy.id]);
    markDirty();
    renderNavList();
    renderProperties();
    updateStatus(t("elementDuplicated"));
  }

  /* ----------------- connections ----------------- */
  function openConnectionModal(fromId, toId) {
    openModal(t("connection"), (body, footer) => {
      const fromNode = currentScheme().nodes.find((n) => n.id === fromId);
      const toNode = currentScheme().nodes.find((n) => n.id === toId);
      body.innerHTML = `
        <div class="prop-row"><label>${t("connectionType")}</label>
          <select id="connType">
            <option value="plain">${t("typePlain")}</option>
            <option value="depends">${t("typeDepends")}</option>
            <option value="subordinate">${t("typeSubordinate")}</option>
            <option value="custom">${t("typeCustom")}</option>
          </select></div>
        <div class="prop-row"><label>${t("connectionLabel")}</label>
          <input id="connLabel" type="text" placeholder=""></div>
        <div style="font-size:12px;color:var(--fg-muted)">${escapeHtml(fromNode ? fromNode.title : fromId)} → ${escapeHtml(toNode ? toNode.title : toId)}</div>
      `;
      const ok = el("button", "prop-btn primary", t("ok"));
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      ok.addEventListener("click", () => {
        const type = $("connType").value;
        const label = $("connLabel").value.trim();
        const scheme = currentScheme();
        snapshot();
        scheme.connections = scheme.connections || [];
        // avoid duplicate
        if (!scheme.connections.some((c) => (c.from === fromId && c.to === toId) || (c.from === toId && c.to === fromId))) {
          scheme.connections.push({ id: SchematicCanvas.uid(), from: fromId, to: toId, type, label });
        }
        state.canvas.setScheme(scheme);
        markDirty();
        closeModal();
      });
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  function openEditConnectionModal(conn) {
    openModal(t("editConnection"), (body, footer) => {
      body.innerHTML = `
        <div class="prop-row"><label>${t("connectionType")}</label>
          <select id="connType">
            <option value="plain"${conn.type === "plain" ? " selected" : ""}>${t("typePlain")}</option>
            <option value="depends"${conn.type === "depends" ? " selected" : ""}>${t("typeDepends")}</option>
            <option value="subordinate"${conn.type === "subordinate" ? " selected" : ""}>${t("typeSubordinate")}</option>
            <option value="custom"${conn.type === "custom" ? " selected" : ""}>${t("typeCustom")}</option>
          </select></div>
        <div class="prop-row"><label>${t("connectionLabel")}</label>
          <input id="connLabel" type="text" value="${escapeAttr(conn.label || "")}"></div>
        <div class="prop-row"><label>${t("connectionColor")}</label>
          <input id="connColor" type="color" value="${conn.color || "#6d8cff"}"></div>`;
      const del = el("button", "prop-btn danger", t("delete"));
      del.addEventListener("click", () => {
        const scheme = currentScheme();
        snapshot();
        scheme.connections = scheme.connections.filter((c) => c !== conn);
        state.canvas.setScheme(scheme);
        markDirty(); closeModal();
      });
      const ok = el("button", "prop-btn primary", t("ok"));
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      ok.addEventListener("click", () => {
        snapshot();
        conn.type = $("connType").value;
        conn.label = $("connLabel").value.trim();
        conn.color = $("connColor").value;
        markDirty();
        state.canvas.setScheme(currentScheme());
        closeModal();
      });
      footer.appendChild(del); footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  /* ----------------- modal ----------------- */
  function openModal(title, builder) {
    $("modalHeader").textContent = title;
    $("modal").classList.toggle("modal-wide", false);
    $("modalBody").innerHTML = "";
    $("modalFooter").innerHTML = "";
    builder($("modalBody"), $("modalFooter"));
    $("modalBackdrop").hidden = false;
  }
  function closeModal() { $("modalBackdrop").hidden = true; }

  // Themed confirmation dialog (replaces the native OS confirm).
  function confirmDialog(message, detail) {
    return new Promise((resolve) => {
      openModal(t("confirm"), (body, footer) => {
        body.innerHTML = `<div class="confirm-text">${escapeHtml(message)}</div>` +
          (detail ? `<div class="confirm-detail">${escapeHtml(detail)}</div>` : "");
        const cancel = el("button", "prop-btn", t("cancel"));
        const ok = el("button", "prop-btn primary danger-fill", t("confirm"));
        cancel.addEventListener("click", () => { closeModal(); resolve(false); });
        ok.addEventListener("click", () => { closeModal(); resolve(true); });
        footer.appendChild(cancel);
        footer.appendChild(ok);
      });
    });
  }

  /* ----------------- context menu ----------------- */
  function showContextMenu(info) {
    const menu = $("contextMenu");
    menu.innerHTML = "";
    const items = [];
    if (info.node) {
      const n = info.node;
      items.push({ label: t("edit"), action: () => state.canvas.select([n.id]) });
      items.push({ label: t("rename"), action: () => promptRename(n) });
      items.push({ label: t("changeColor"), action: () => state.canvas.select([n.id]) });
      if (n.type === "category") {
        items.push({ label: t("openCategory"), action: () => openCategory(n.id) });
      }
      items.push({ label: t("duplicate"), action: () => duplicateNode(n.id) });
      items.push({ label: t("connectFromHere"), action: () => { state.canvas.setMode("connect"); state.tool = "connect"; updateToolButtons(); state.canvas.connectFrom = n.id; state.canvas._emit("connecthint", "target"); state.canvas.requestRender(); } });
      items.push({ label: t("deleteElement"), action: () => deleteNode(n.id), danger: true });
    } else if (info.group) {
      const g = info.group;
      items.push({ label: t("rename"), action: () => renameGroup(g) });
      items.push({ label: t("changeColor"), action: () => promptGroupColor(g) });
      items.push({ label: t("ungroup"), action: () => ungroupGroup(g) });
      items.push({ label: t("delete"), action: () => deleteGroup(g), danger: true });
    } else {
      items.push({ label: t("addCategoryHere"), action: () => addNode("category", info.world.x, info.world.y) });
      items.push({ label: t("addTopicHere"), action: () => addNode("topic", info.world.x, info.world.y) });
      items.push({ label: t("addDescriptionHere"), action: () => addNode("description", info.world.x, info.world.y) });
      if (state.currentPath.length) items.push({ label: t("back"), action: goUp });
    }
    for (const it of items) {
      const btn = el("button", "", it.label);
      if (it.danger) btn.style.color = "var(--danger)";
      btn.addEventListener("click", () => { hideContextMenu(); it.action(); });
      menu.appendChild(btn);
    }
    // position
    let x = info.screenX, y = info.screenY;
    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 8;
    if (y + rect.height > window.innerHeight) y = window.innerHeight - rect.height - 8;
    menu.style.left = x + "px";
    menu.style.top = y + "px";
    setTimeout(() => document.addEventListener("click", hideContextMenu, { once: true }), 0);
  }
  function hideContextMenu() { $("contextMenu").hidden = true; }

  function showProjectContextMenu(p, x, y) {
    const menu = $("contextMenu");
    menu.innerHTML = "";
    const items = [
      { label: t("open"), action: async () => { const proj = await Storage.loadProject(p.id); if (proj) openProject(proj); } },
      { label: t("renameProject"), action: () => promptRenameProject(p) },
      { label: t("duplicateProject"), action: async () => { const r = await Storage.duplicateProject(p.id); if (r.ok) { await refreshProjectList(); updateStatus(t("projectImported")); } } },
      { label: "New sub-project", action: () => newProjectModal(p.id) },
      { label: t("backups"), action: () => showBackups(p.id) },
      { label: t("deleteProjectAction"), danger: true, action: () => deleteProject(p.id) },
      { label: "Encrypt & export", action: encryptCurrentProject },
    ];
    for (const it of items) {
      const btn = el("button", "", it.label);
      if (it.danger) btn.style.color = "var(--danger)";
      btn.addEventListener("click", () => { hideContextMenu(); it.action(); });
      menu.appendChild(btn);
    }
    menu.hidden = false;
    const rect = menu.getBoundingClientRect();
    if (x + rect.width > window.innerWidth) x = window.innerWidth - rect.width - 8;
    if (y + rect.height > window.innerHeight) y = window.innerHeight - rect.height - 8;
    menu.style.left = x + "px";
    menu.style.top = y + "px";
    setTimeout(() => document.addEventListener("click", hideContextMenu, { once: true }), 0);
  }

  function promptRename(node) {
    openModal(t("rename"), (body, footer) => {
      body.innerHTML = `<div class="prop-row"><label>${t("name")}</label><input id="rn" type="text" value="${escapeAttr(node.title)}"></div>`;
      const ok = el("button", "prop-btn primary", t("ok"));
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      ok.addEventListener("click", () => {
        node.title = $("rn").value.trim() || node.title;
        markDirty(); renderNavList(); renderBreadcrumb(); state.canvas.requestRender(); renderProperties();
        closeModal();
      });
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  function promptRenameProject(p) {
    openModal(t("renameProject"), (body, footer) => {
      body.innerHTML = `<div class="prop-row"><label>${t("name")}</label><input id="rn" type="text" value="${escapeAttr(p.name)}"></div>`;
      const ok = el("button", "prop-btn primary", t("ok"));
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      ok.addEventListener("click", async () => {
        await Storage.renameProject(p.id, $("rn").value.trim() || p.name);
        await refreshProjectList();
        if (state.currentProject && state.currentProject.id === p.id) {
          state.currentProject.name = $("rn").value.trim() || p.name;
          $("projectCrumb").textContent = state.currentProject.name;
          renderBreadcrumb();
        }
        closeModal();
      });
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  async function deleteProject(id) {
    if (!(await confirmDialog(t("deleteProjectConfirm"), t("deleteProjectDetail")))) return;
    await Storage.deleteProject(id);
    if (state.currentProject && state.currentProject.id === id) {
      state.currentProject = null;
      state.currentPath = [];
      state.canvas.setScheme({ nodes: [], connections: [] });
      $("projectCrumb").textContent = "—";
    }
    await refreshProjectList();
  }

  async function showBackups(id) {
    const backups = await Storage.listBackups(id);
    openModal(t("backups"), (body, footer) => {
      if (!backups.length) { body.innerHTML = `<div class="empty-state">${t("noBackups")}</div>`; }
      else {
        const list = el("div", "", "");
        for (const b of backups) {
          const row = el("div", "prop-row");
          row.style.flexDirection = "row";
          row.style.alignItems = "center";
          row.innerHTML = `<span style="flex:1;font-size:12px">${new Date(b.time).toLocaleString()}</span>`;
          const rb = el("button", "prop-btn", t("restore"));
          rb.addEventListener("click", async () => {
            const r = await Storage.restoreBackup(id, b.file);
            if (r.ok) {
              if (state.currentProject && state.currentProject.id === id) openProject(r.project);
              updateStatus(t("saved"));
            }
            closeModal();
          });
          row.appendChild(rb);
          list.appendChild(row);
        }
        body.appendChild(list);
      }
      const close = el("button", "prop-btn", t("close"));
      close.addEventListener("click", closeModal);
      footer.appendChild(close);
    });
  }

  /* ----------------- new project modal ----------------- */
  async function saveProjectAsTemplate() {
    if (!state.currentProject) { updateStatus(t("selectProjectFirst")); return; }
    const name = prompt(t("templateName") || "Template name", state.currentProject.name + " template");
    if (!name) return;
    const templates = state.settings.projectTemplates || [];
    templates.push({ name, data: deepClone(state.currentProject) });
    state.settings.projectTemplates = templates;
    await Storage.saveSettings({ projectTemplates: templates });
    updateStatus(t("templateSaved") || "Template saved");
  }

  async function newProjectFromTemplate(tpl) {
    const project = deepClone(tpl.data);
    project.id = SchematicCanvas.uid();
    project.name = tpl.name + " copy";
    project.createdAt = Date.now();
    project.updatedAt = Date.now();
    await Storage.saveProject(project);
    openProject(project);
    await refreshProjectList();
  }

  function openProjectTemplatesModal() {
    const templates = state.settings.projectTemplates || [];
    openModal(t("projectTemplates") || "Project templates", (body, footer) => {
      if (!templates.length) body.innerHTML = `<div class="empty-state">${t("noTemplates") || "No templates yet"}</div>`;
      else {
        templates.forEach((tpl, idx) => {
          const row = el("div", "prop-row");
          const btn = el("button", "prop-btn", tpl.name);
          btn.addEventListener("click", () => { newProjectFromTemplate(tpl); closeModal(); });
          const rm = el("button", "tag-x", "×");
          rm.addEventListener("click", async () => { templates.splice(idx, 1); state.settings.projectTemplates = templates; await Storage.saveSettings({ projectTemplates: templates }); openProjectTemplatesModal(); });
          row.appendChild(btn); row.appendChild(rm);
          body.appendChild(row);
        });
      }
      const save = el("button", "prop-btn primary", t("saveAsTemplate") || "Save current as template");
      save.addEventListener("click", async () => { await saveProjectAsTemplate(); closeModal(); });
      footer.appendChild(save);
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      footer.appendChild(cancel);
    });
  }

  function newProjectModal(parentId) {
    openModal(t("newProject"), (body, footer) => {
      body.innerHTML = `
        <div class="prop-row"><label>${t("projectName")}</label><input id="pn" type="text" value=""></div>
        <div class="prop-row"><label>${t("projectDescription")}</label><textarea id="pd"></textarea></div>
        <div class="prop-row"><label>${t("color")}</label><input id="pc" type="color" value="#7c9cff"></div>
        <div class="prop-row"><label>Parent collection</label><select id="pp"><option value="">(root)</option></select></div>
      `;
      const sel = $("pp");
      const projects = state.projects || [];
      for (const p of projects) {
        const opt = document.createElement("option");
        opt.value = p.id; opt.textContent = p.name;
        if (parentId && parentId === p.id) opt.selected = true;
        sel.appendChild(opt);
      }
      const ok = el("button", "prop-btn primary", t("create"));
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      ok.addEventListener("click", async () => {
        const name = $("pn").value.trim();
        if (!name) { alert(t("invalidName")); return; }
        const project = {
          id: SchematicCanvas.uid(),
          name,
          description: $("pd").value.trim(),
          color: $("pc").value,
          parentId: $("pp").value || null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          schemes: { root: { nodes: [], connections: [] } },
          settings: { gridVisible: true, snapToGrid: true },
        };
        await Storage.saveProject(project);
        openProject(project);
        closeModal();
        await refreshProjectList();
      });
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  /* ----------------- undo/redo ----------------- */
  function undo() {
    if (!state.currentProject || !state.undoStack.length) { updateStatus(t("nothingToUndo")); return; }
    const cur = { path: [...state.currentPath], data: deepClone(currentScheme()) };
    const prev = state.undoStack.pop();
    state.redoStack.push(cur);
    // restore
    state.currentPath = [...prev.path];
    const scheme = currentScheme();
    // replace contents
    scheme.nodes = deepClone(prev.data.nodes);
    scheme.connections = deepClone(prev.data.connections);
    state.canvas.setScheme(scheme);
    markDirty();
    renderNavList(); renderBreadcrumb(); renderProperties();
  }
  function redo() {
    if (!state.currentProject || !state.redoStack.length) return;
    const cur = { path: [...state.currentPath], data: deepClone(currentScheme()) };
    const next = state.redoStack.pop();
    state.undoStack.push(cur);
    state.currentPath = [...next.path];
    const scheme = currentScheme();
    scheme.nodes = deepClone(next.data.nodes);
    scheme.connections = deepClone(next.data.connections);
    state.canvas.setScheme(scheme);
    markDirty();
    renderNavList(); renderBreadcrumb(); renderProperties();
  }

  /* ----------------- search ----------------- */
  function runSearch(q) {
    state.searchQuery = q.trim().toLowerCase();
    if (!state.searchQuery) { renderNavList(); return; }
    const scheme = currentScheme();
    const results = scheme.nodes.filter((n) => {
      const hay = (n.title + " " + (n.description || "") + " " + (n.notes || []).join(" ")).toLowerCase();
      return hay.includes(state.searchQuery);
    });
    const list = $("navList");
    list.innerHTML = `<div class="panel-title">${t("searchResults")}</div>`;
    if (!results.length) { list.innerHTML += `<div class="empty-state">${t("noResults")}</div>`; return; }
    for (const n of results) {
      const item = el("div", "nav-item");
      item.innerHTML = `<span style="color:${n.color}">${n.type === "category" ? "▣" : n.type === "topic" ? "◆" : "≡"}</span><span>${escapeHtml(n.title)}</span>`;
      item.addEventListener("click", () => state.canvas.centerOn(n));
      list.appendChild(item);
    }
  }

  /* ----------------- settings drawer ----------------- */
  function openSettings() {
    const body = $("settingsBody");
    body.innerHTML = "";
    const settings = state.settings;
    // language
    const langRow = el("div", "prop-row");
    langRow.innerHTML = `<label>${t("language")}</label>`;
    const langSel = document.createElement("select");
    for (const L of I18n.LANGUAGES) {
      const opt = document.createElement("option");
      opt.value = L.code; opt.textContent = L.native + " (" + L.short + ")";
      if (settings.language === L.code) opt.selected = true;
      langSel.appendChild(opt);
    }
    langSel.addEventListener("change", async () => {
      settings.language = langSel.value;
      I18n.setLanguage(settings.language);
      await Storage.saveSettings({ language: settings.language });
      I18n.translateDom();
      renderProperties(); renderNavList(); renderBreadcrumb();
    });
    langRow.appendChild(langSel);
    body.appendChild(langRow);

    // theme segmented
    const themeRow = el("div", "prop-row");
    themeRow.innerHTML = `<label>${t("theme")}</label>`;
    const themeSeg = el("div", "seg");
    for (const [v, label] of [["dark", t("themeDark")], ["light", t("themeLight")]]) {
      const b = el("button", "seg-btn" + (settings.theme === v ? " active" : ""), label);
      b.addEventListener("click", async () => {
        settings.theme = v;
        applyTheme(v);
        await Storage.saveSettings({ theme: v });
        themeSeg.querySelectorAll(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
        state.canvas.requestRender();
      });
      themeSeg.appendChild(b);
    }
    themeRow.appendChild(themeSeg);
    body.appendChild(themeRow);

    // toggles
    const makeToggle = (key, labelKey, onChange) => {
      const row = el("div", "toggle-row");
      row.innerHTML = `<span>${t(labelKey)}</span>`;
      const sw = el("button", "switch" + (settings[key] ? " on" : ""));
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-checked", String(!!settings[key]));
      sw.addEventListener("click", async () => {
        settings[key] = !settings[key];
        sw.classList.toggle("on", settings[key]);
        sw.setAttribute("aria-checked", String(!!settings[key]));
        if (onChange) onChange(settings[key]);
        await Storage.saveSettings({ [key]: settings[key] });
      });
      row.appendChild(sw);
      body.appendChild(row);
    };
    makeToggle("gridVisible", "grid", (v) => state.canvas.setGridVisible(v));
    makeToggle("snapToGrid", "snap", (v) => state.canvas.setSnap(v));
    makeToggle("minimap", "minimap", (v) => state.canvas.setMinimapVisible(v));
    makeToggle("compactMode", "compactMode", (v) => { document.body.classList.toggle("compact", v); });

    const gridRow = el("div", "prop-row");
    gridRow.innerHTML = `<label>${t("gridStyle")}</label>`;
    const gridSeg = el("div", "seg seg-wrap");
    const gridStyles = [["dots", t("gridDots")], ["lines", t("gridLines")], ["paper", t("gridPaper")], ["board", t("gridBoard")]];
    for (const [v, label] of gridStyles) {
      const b = el("button", "seg-btn" + ((settings.gridStyle || "dots") === v ? " active" : ""), label);
      b.addEventListener("click", async () => {
        settings.gridStyle = v;
        state.canvas.setGridStyle(v);
        await Storage.saveSettings({ gridStyle: v });
        gridSeg.querySelectorAll(".seg-btn").forEach((x) => x.classList.toggle("active", x === b));
      });
      gridSeg.appendChild(b);
    }
    gridRow.appendChild(gridSeg);
    body.appendChild(gridRow);

    // data folder
    const dataRow = el("div", "prop-row");
    dataRow.innerHTML = `<label>${t("dataFolder")}</label>`;
    const dataInfo = el("div", "", Storage.info && Storage.info.dataDir ? Storage.info.dataDir : "");
    dataInfo.style.fontSize = "11px"; dataInfo.style.color = "var(--fg-muted)"; dataInfo.style.wordBreak = "break-all";
    const choose = el("button", "prop-btn", t("chooseFolder"));
    choose.addEventListener("click", async () => {
      const r = await Storage.chooseDataDir();
      if (r.ok) { updateStatus(t("dataMoved")); await refreshProjectList(); }
    });
    const open = el("button", "prop-btn", t("openFolder"));
    open.addEventListener("click", () => Storage.openDataDir());
    dataRow.appendChild(dataInfo);
    const dataActions = el("div", "prop-actions");
    dataActions.appendChild(choose);
    dataActions.appendChild(open);
    dataRow.appendChild(dataActions);
    body.appendChild(dataRow);

    // about
    const about = el("div", "prop-row");
    about.innerHTML = `<label>${t("about")}</label><div style="font-size:13px">Schematica v1.0.0<br>${escapeHtml(t("autoSaveNote"))}</div>`;
    body.appendChild(about);

    $("settingsDrawer").hidden = false;
  }

  /* ----------------- UI binding ----------------- */
  function bindUI() {
    $("btnNewProject").addEventListener("click", newProjectModal);

    $("btnUndo").addEventListener("click", undo);
    $("btnRedo").addEventListener("click", redo);
    $("btnSave").addEventListener("click", async () => { if (state.currentProject) { state.dirty = true; await autosave(); updateStatus(t("saved")); } });
    $("btnExport").addEventListener("click", exportProject);
    $("btnImport").addEventListener("click", importProject);

    $("btnZoomIn").addEventListener("click", () => state.canvas.setZoom(Math.min(3.5, state.canvas.camera.scale * 1.2)));
    $("btnZoomOut").addEventListener("click", () => state.canvas.setZoom(Math.max(0.15, state.canvas.camera.scale / 1.2)));
    $("btnZoomFit").addEventListener("click", () => state.canvas.zoomToFit());

    $("btnTheme").addEventListener("click", async () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      state.settings.theme = next;
      applyTheme(next);
      await Storage.saveSettings({ theme: next });
      state.canvas.requestRender();
    });

    $("btnSettings").addEventListener("click", openSettings);
    $("btnCloseSettings").addEventListener("click", () => $("settingsDrawer").hidden = true);

    $("searchBox").addEventListener("input", (e) => runSearch(e.target.value));
    $("searchBox").placeholder = t("searchPlaceholder");

    // tools
    const toolMap = {
      toolSelect: "select", toolCategory: "add-category", toolTopic: "add-topic",
      toolDescription: "add-description", toolAttachment: "add-attachment", toolConnect: "connect",
    };
    for (const [id, mode] of Object.entries(toolMap)) {
      $(id).addEventListener("click", () => { state.tool = mode; state.canvas.setMode(mode); updateToolButtons(); });
    }
    $("toolAlign").addEventListener("click", alignSelected);
    $("toolLayout").addEventListener("click", () => openLayoutMenu());
    $("levelCurrent").addEventListener("click", () => setLevelMode("current"));
    $("levelAll").addEventListener("click", () => setLevelMode("all"));

    // FAB quick actions
    $("fabMain").addEventListener("click", () => { const m = $("fabMenu"); m.hidden = !m.hidden; $("fab").classList.toggle("open", !m.hidden); });
    document.querySelectorAll(".fab-item").forEach((btn) => {
      btn.addEventListener("click", () => {
        const type = btn.getAttribute("data-type");
        const center = state.canvas.screenToWorld(state.canvas.width / 2, state.canvas.height / 2);
        addNode(type, center.x, center.y);
        $("fabMenu").hidden = true;
        $("fab").classList.remove("open");
      });
    });

    // resizable sidebars
    setupResizers();

    // legend filters + table view
    $("lfClear") && $("lfClear").addEventListener("click", () => {
      const f = activeFilters(); f.status.clear(); f.priority.clear();
      renderLegendFilters(); applyFilters();
    });
    $("tableClose") && $("tableClose").addEventListener("click", closeTableView);
    document.querySelectorAll("#tableView th[data-sort]").forEach((th) => {
      th.addEventListener("click", () => {
        const key = th.getAttribute("data-sort");
        if (tableSort.key === key) tableSort.dir *= -1;
        else tableSort = { key, dir: 1 };
        renderTable();
      });
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !$("tableView").hidden) closeTableView();
    });
    $("toolGroup").addEventListener("click", () => groupSelection());
    $("toolDelete").addEventListener("click", deleteSelected);

    $("modalBackdrop").addEventListener("click", (e) => { if (e.target === $("modalBackdrop")) closeModal(); });
    $("modalClose").addEventListener("click", closeModal);

    // command palette
    $("paletteBackdrop").addEventListener("click", (e) => { if (e.target === $("paletteBackdrop")) closePalette(); });
    $("paletteInput").addEventListener("input", (e) => renderPalette(e.target.value));
    $("paletteInput").addEventListener("keydown", (e) => {
      const items = [...$("paletteList").querySelectorAll(".palette-item")];
      if (!items.length) return;
      const active = $("paletteList").querySelector(".palette-item.active") || items[0];
      if (e.key === "ArrowDown") { e.preventDefault(); const i = items.indexOf(active); items[(i + 1) % items.length].classList.add("active"); active.classList.remove("active"); items[(i + 1) % items.length].scrollIntoView({ block: "nearest" }); }
      else if (e.key === "ArrowUp") { e.preventDefault(); const i = items.indexOf(active); items[(i - 1 + items.length) % items.length].classList.add("active"); active.classList.remove("active"); items[(i - 1 + items.length) % items.length].scrollIntoView({ block: "nearest" }); }
      else if (e.key === "Enter") { e.preventDefault(); active.click(); }
    });
    $("btnHistory").addEventListener("click", () => state.currentProject && showHistory(state.currentProject.id));
    $("btnTemplates").addEventListener("click", openTemplates);
    $("btnAI").addEventListener("click", openAssistant);
    $("btnFocus").addEventListener("click", toggleFocus);

    // keyboard
    // paste an image straight from the clipboard onto the canvas
    window.addEventListener("paste", (e) => {
      const items = [...((e.clipboardData && e.clipboardData.items) || [])];
      const imgItem = items.find((it) => it.type && it.type.startsWith("image/"));
      if (!imgItem) return;
      const file = imgItem.getAsFile();
      if (!file) return;
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = () => {
        const center = state.canvas.screenToWorld(state.canvas.width / 2, state.canvas.height / 2);
        const node = addNode("attachment", center.x, center.y, true);
        const target = node || currentScheme().nodes[currentScheme().nodes.length - 1];
        if (target) {
          target.mediaList = [{ kind: "image", name: "pasted.png", type: file.type, size: file.size, dataUrl: String(reader.result) }];
          target.media = target.mediaList[0];
          markDirty();
          renderProperties();
          state.canvas.requestRender();
        }
      };
      reader.readAsDataURL(file);
    });

    window.addEventListener("keydown", (e) => {
      if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); undo(); return; }
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "y" || (e.shiftKey && e.key.toLowerCase() === "z"))) { e.preventDefault(); redo(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); $("btnSave").click(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") { e.preventDefault(); $("searchBox").focus(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") { copySelection(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") { pasteClipboard(); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") { e.preventDefault(); state.canvas.select(currentScheme().nodes.map((n) => n.id)); return; }
      if (e.key === "Delete" || e.key === "Backspace") {
        if (state.canvas.selectedGroup) {
          const g = state.canvas.selectedGroup;
          const scheme = currentScheme();
          scheme.groups = (scheme.groups || []).filter((x) => x !== g);
          state.canvas.selectedGroup = null;
          markDirty();
          state.canvas.requestRender();
          return;
        }
        deleteSelected(); return;
      }
      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const k = e.key.toLowerCase();
        const map = { v: "select", c: "add-category", t: "add-topic", d: "add-description", a: "add-attachment", l: "connect" };
        if (map[k]) { state.tool = map[k]; state.canvas.setMode(map[k]); updateToolButtons(); return; }
        if (k === "f") { toggleFocus(); return; }
        if (k === "g") { groupSelection(); return; }
      }
      if (e.key === "Escape") { state.canvas.setMode("select"); state.tool = "select"; updateToolButtons(); hideContextMenu(); closeModal(); $("settingsDrawer").hidden = true; }
    });

    window.addEventListener("resize", () => state.canvas._resize());
  }

  function updateToolButtons() {
    document.querySelectorAll(".ct-btn").forEach((b) => b.classList.remove("active"));
    const idMap = { select: "toolSelect", "add-category": "toolCategory", "add-topic": "toolTopic", "add-description": "toolDescription", connect: "toolConnect" };
    const id = idMap[state.tool];
    if (id) $(id).classList.add("active");
  }

  function applyLayout(kind) {
    const scheme = currentScheme();
    if (!scheme) return;
    const nodes = scheme.nodes;
    if (!nodes.length) return;
    snapshot();
    const pad = 90;
    if (kind === "tree") {
      const incoming = new Map();
      for (const c of scheme.connections || []) incoming.set(c.to, (incoming.get(c.to) || 0) + 1);
      const roots = nodes.filter((n) => !incoming.get(n.id));
      const level = new Map();
      const queue = [];
      (roots.length ? roots : [nodes[0]]).forEach((n) => { level.set(n.id, 0); queue.push(n.id); });
      while (queue.length) {
        const id = queue.shift();
        for (const c of scheme.connections || []) {
          if (c.from === id && !level.has(c.to)) { level.set(c.to, (level.get(id) || 0) + 1); queue.push(c.to); }
        }
      }
      let maxL = 0;
      for (const v of level.values()) maxL = Math.max(maxL, v);
      for (const n of nodes) if (!level.has(n.id)) level.set(n.id, maxL + 1);
      const byLevel = {};
      for (const n of nodes) { const l = level.get(n.id); (byLevel[l] = byLevel[l] || []).push(n); }
      Object.keys(byLevel).forEach((l) => {
        byLevel[l].forEach((n, i) => { n.x = pad + i * 260; n.y = pad + Number(l) * 170; });
      });
    } else if (kind === "radial") {
      const n = nodes.length;
      nodes.forEach((node, i) => {
        const ang = (i / n) * Math.PI * 2;
        const radius = 280 + (i % 3) * 70;
        node.x = Math.cos(ang) * radius;
        node.y = Math.sin(ang) * radius;
      });
    } else {
      const n = nodes.length;
      nodes.forEach((node, i) => {
        const ang = (i / n) * Math.PI * 2 + (i % 2) * 0.6;
        const radius = 190 + (i % 5) * 95;
        node.x = Math.cos(ang) * radius + (i % 3) * 40;
        node.y = Math.sin(ang) * radius * 0.8 + (i % 4) * 50;
      });
    }
    markDirty();
    state.canvas.setScheme(scheme);
    state.canvas.zoomToFit();
    renderNavList();
  }

  function openLayoutMenu() {
    openModal(t("layout"), (body, footer) => {
      body.innerHTML = `<div class="layout-choices">
        <button class="layout-card" data-k="tree"><span class="lc-icon">⬡</span><span>${t("layoutTree")}</span></button>
        <button class="layout-card" data-k="radial"><span class="lc-icon">◎</span><span>${t("layoutRadial")}</span></button>
        <button class="layout-card" data-k="cloud"><span class="lc-icon">☁</span><span>${t("layoutCloud")}</span></button>
      </div>`;
      body.querySelectorAll(".layout-card").forEach((b) => {
        b.addEventListener("click", () => { applyLayout(b.getAttribute("data-k")); closeModal(); });
      });
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      footer.appendChild(cancel);
    });
  }

  function renameGroup(g) {
    openModal(t("rename"), (body, footer) => {
      body.innerHTML = `<div class="prop-row"><label>${t("name")}</label><input id="rn" type="text" value="${escapeAttr(g.title || "")}"></div>`;
      const ok = el("button", "prop-btn primary", t("ok"));
      const cancel = el("button", "prop-btn", t("cancel"));
      ok.addEventListener("click", () => { g.title = $("rn").value.trim() || g.title; markDirty(); state.canvas.requestRender(); closeModal(); });
      cancel.addEventListener("click", closeModal);
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  function promptGroupColor(g) {
    openModal(t("changeColor"), (body, footer) => {
      body.innerHTML = `<div class="prop-row"><label>${t("color")}</label><input id="gc" type="color" value="${g.color || "#7c9cff"}"></div>`;
      const colorWrap = el("div", "color-row");
      const palette = ["#7c9cff","#a78bfa","#3fb950","#f0a35c","#f85149","#d29922","#58a6ff","#ff7b72","#79c0ff","#56d364","#e3b341","#bc8cff"];
      for (const c of palette) {
        const sw = el("span", "color-swatch");
        sw.style.background = c;
        sw.title = c;
        if (g.color === c) sw.classList.add("selected");
        sw.addEventListener("click", () => { body.querySelector("#gc").value = c; });
        colorWrap.appendChild(sw);
      }
      body.appendChild(colorWrap);
      const ok = el("button", "prop-btn primary", t("ok"));
      const cancel = el("button", "prop-btn", t("cancel"));
      ok.addEventListener("click", () => { g.color = body.querySelector("#gc").value; markDirty(); state.canvas.requestRender(); closeModal(); });
      cancel.addEventListener("click", closeModal);
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  function ungroupGroup(g) {
    const scheme = currentScheme();
    if (!scheme) return;
    snapshot();
    scheme.groups = (scheme.groups || []).filter((x) => x !== g);
    state.canvas.selectedGroup = null;
    markDirty();
    state.canvas.setScheme(scheme);
  }

  function deleteGroup(g) {
    const scheme = currentScheme();
    if (!scheme) return;
    snapshot();
    scheme.groups = (scheme.groups || []).filter((x) => x !== g);
    state.canvas.selectedGroup = null;
    markDirty();
    state.canvas.setScheme(scheme);
  }

  function groupSelection() {
    const nodes = state.canvas.getSelectedNodes();
    if (!nodes.length) return;
    const scheme = currentScheme();
    snapshot();
    const pad = 26;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const n of nodes) {
      const r = state.canvas.nodeRect(n);
      minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
    }
    scheme.groups = scheme.groups || [];
    scheme.groups.push({
      id: SchematicCanvas.uid(),
      title: t("newGroup"),
      color: nodes[0].color || "#7c9cff",
      x: minX - pad, y: minY - pad,
      w: maxX - minX + pad * 2, h: maxY - minY + pad * 2 + 22,
      members: nodes.map((n) => n.id),
    });
    markDirty();
    state.canvas.setScheme(scheme);
    renderProperties();
  }

  function alignSelected() {
    const ids = state.canvas.getSelectionIds();
    if (ids.length < 2) return;
    const nodes = ids.map((id) => state.canvas.getNode(id)).filter(Boolean);
    const avgX = nodes.reduce((a, n) => a + n.x, 0) / nodes.length;
    snapshot();
    for (const n of nodes) n.x = Math.round(avgX / GRID) * GRID;
    markDirty();
    state.canvas.requestRender();
  }

  async function exportProject() {
    if (!state.currentProject) { updateStatus(t("exportEmpty")); return; }
    openModal(t("export"), (body, footer) => {
      body.innerHTML = `<div class="layout-choices" style="flex-wrap:wrap">
        <button class="layout-card" data-k="json"><span class="lc-icon">{ }</span><span>JSON</span></button>
        <button class="layout-card" data-k="md"><span class="lc-icon">M↓</span><span>${t("exportMd")}</span></button>
        <button class="layout-card" data-k="png"><span class="lc-icon">🖼</span><span>${t("exportPng")}</span></button>
        <button class="layout-card" data-k="svg"><span class="lc-icon">◇</span><span>${t("exportSvg")}</span></button>
        <button class="layout-card" data-k="pdf"><span class="lc-icon">▤</span><span>${t("exportPdf")}</span></button>
        <button class="layout-card" data-k="branch"><span class="lc-icon">⑂</span><span>${t("exportBranch")}</span></button>
      </div>`;
      body.querySelectorAll(".layout-card").forEach((b) => {
        b.addEventListener("click", async () => {
          const kind = b.getAttribute("data-k");
          closeModal();
          await doExport(kind);
        });
      });
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      footer.appendChild(cancel);
    });
  }

  async function doExport(kind) {
    const project = state.currentProject;
    const base = (project.name || "schematica").replace(/[\/:*?"<>|]+/g, "_");
    if (kind === "json") {
      const r = await Storage.exportFile({ suggestedName: base + ".json", data: JSON.stringify(project, null, 2) });
      if (r.ok) updateStatus(t("exported"));
    } else if (kind === "md") {
      const md = projectToMarkdown(project);
      const r = await Storage.exportFile({ suggestedName: base + ".md", data: md });
      if (r.ok) updateStatus(t("exported"));
    } else if (kind === "branch") {
      const scheme = currentScheme();
      const payload = { kind: "schematica-branch", version: 1, name: project.name, scheme: deepClone(scheme) };
      const r = await Storage.exportFile({ suggestedName: base + "-branch.json", data: JSON.stringify(payload, null, 2) });
      if (r.ok) updateStatus(t("exported"));
    } else if (kind === "png") {
      const dataUrl = state.canvas.exportImage("image/png");
      const r = await Storage.exportFile({ suggestedName: base + ".png", data: dataUrl });
      if (r.ok) updateStatus(t("exported"));
    } else if (kind === "svg") {
      const svg = state.canvas.exportSvg();
      const r = await Storage.exportFile({ suggestedName: base + ".svg", data: svg });
      if (r.ok) updateStatus(t("exported"));
    } else if (kind === "pdf") {
      const html = projectToPdfHtml(project);
      const r = await Storage.exportPdf({ suggestedName: base + ".pdf", html });
      if (r.ok) updateStatus(t("exported"));
      else if (r.error) updateStatus(t("exportFailed"));
    }
  }

  function projectToPdfHtml(project) {
    const walk = (scheme, depth) => {
      if (!scheme) return "";
      let out = "";
      for (const n of scheme.nodes || []) {
        const tag = depth === 0 ? "h1" : (depth === 1 ? "h2" : "h3");
        out += `<${tag}>${escapeHtml(n.title || t("untitled"))}</${tag}>`;
        if (n.description) out += `<p>${escapeHtml(String(n.description).replace(/<[^>]*>/g, ""))}</p>`;
        const tags = (n.tags || []).map((x) => "#" + x).join(" ");
        if (tags) out += `<p class="tags">${escapeHtml(tags)}</p>`;
        if (n.checklist && n.checklist.length) {
          out += "<ul>" + n.checklist.map((c) => `<li>${c.done ? "☑" : "☐"} ${escapeHtml(c.text)}</li>`).join("") + "</ul>";
        }
        for (const note of n.notes || []) out += `<blockquote>${escapeHtml(note)}</blockquote>`;
        if (n.childScheme) out += walk(n.childScheme, depth + 1);
      }
      return out;
    };
    const css = `@page{size:A4;margin:14mm} body{font-family:Arial,sans-serif;color:#222;line-height:1.5} h1{color:#2a4cff;border-bottom:2px solid #2a4cff;padding-bottom:4px} h2{color:#555} .tags{color:#888;font-size:12px} blockquote{border-left:3px solid #ccc;padding-left:10px;color:#555;font-style:italic} ul{margin:4px 0 8px 20px}`;
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>${css}</style></head><body><h1>${escapeHtml(project.name || "Schematica")}</h1>${project.description ? "<p>" + escapeHtml(project.description) + "</p>" : ""}${walk(project.schemes && project.schemes.root, 0)}</body></html>`;
  }

  function projectToMarkdown(project) {
    const lines = [`# ${project.name || "Schematica"}`, ""];
    if (project.description) { lines.push(project.description, ""); }
    const walk = (scheme, depth) => {
      if (!scheme) return;
      const prefix = "#".repeat(Math.min(6, depth + 1));
      for (const n of scheme.nodes || []) {
        lines.push(`${prefix} ${n.title || t("untitled")}`);
        if (n.description) lines.push("", n.description);
        const tags = (n.tags || []).map((x) => "#" + x).join(" ");
        if (tags) lines.push("", tags);
        if (n.checklist && n.checklist.length) {
          for (const c of n.checklist) lines.push(`- [${c.done ? "x" : " "}] ${c.text}`);
        }
        for (const note of n.notes || []) lines.push("", "> " + note);
        lines.push("");
        if (n.childScheme) walk(n.childScheme, depth + 1);
      }
    };
    if (project.schemes) for (const k of Object.keys(project.schemes)) walk(project.schemes[k], 1);
    return lines.join("\n");
  }

    async function importProject() {
    const r = await Storage.importFile();
    if (r.canceled) return;
    if (!r.ok) { updateStatus(t("importError")); return; }
    try {
      const parsed = JSON.parse(r.text);
      if (parsed && parsed.kind === "schematica-branch") {
        const scheme = currentScheme();
        if (!scheme) { updateStatus(t("selectProjectFirst")); return; }
        snapshot();
        const idMap = new Map();
        for (const n of (parsed.scheme.nodes || [])) {
          const copy = deepClone(n);
          copy.id = SchematicCanvas.uid();
          idMap.set(n.id, copy.id);
          scheme.nodes.push(copy);
        }
        for (const c of (parsed.scheme.connections || [])) {
          if (idMap.has(c.from) && idMap.has(c.to)) scheme.connections.push({ ...deepClone(c), id: SchematicCanvas.uid(), from: idMap.get(c.from), to: idMap.get(c.to) });
        }
        state.canvas.setScheme(scheme);
        markDirty(); renderNavList(); updateStatus(t("projectImported"));
        return;
      }
      const project = parsed;
      if (!project.id) project.id = SchematicCanvas.uid();
      project.updatedAt = Date.now();
      if (!project.schemes) project.schemes = { root: { nodes: [], connections: [] } };
      await Storage.saveProject(project);
      openProject(project);
      await refreshProjectList();
      updateStatus(t("projectImported"));
    } catch (e) {
      updateStatus(t("importError"));
    }
  }

  function parseMarkdownToScheme(md) {

  function parseOPMLToScheme(xml) {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const scheme = { nodes: [], connections: [] };
    const uid = SchematicCanvas.uid;
    const walk = (outline, parentId, depth) => {
      const title = outline.getAttribute('text') || outline.getAttribute('title') || 'Untitled';
      const node = { id: uid(), type: depth === 0 ? 'category' : 'topic', title, description: outline.getAttribute('_note') || '', color: '#7c9cff', x: depth * 220, y: scheme.nodes.length * 50, w: 180, h: 40, notes: [], createdAt: Date.now() };
      if (depth === 0) node.childScheme = { nodes: [], connections: [] };
      scheme.nodes.push(node);
      if (parentId) scheme.connections.push({ from: parentId, to: node.id, type: 'subordinate' });
      for (const child of [...outline.children]) walk(child, node.id, depth + 1);
    };
    const root = doc.querySelector('opml > body');
    if (root) for (const o of [...root.children]) walk(o, null, 0);
    return scheme;
  }

  function parseFreeMindToScheme(xml) {
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    const scheme = { nodes: [], connections: [] };
    const uid = SchematicCanvas.uid;
    const walk = (nodeEl, parentId, depth) => {
      const title = nodeEl.getAttribute('TEXT') || 'Untitled';
      const node = { id: uid(), type: depth === 0 ? 'category' : 'topic', title, description: '', color: '#7c9cff', x: depth * 220, y: scheme.nodes.length * 50, w: 180, h: 40, notes: [], createdAt: Date.now() };
      if (depth === 0) node.childScheme = { nodes: [], connections: [] };
      scheme.nodes.push(node);
      if (parentId) scheme.connections.push({ from: parentId, to: node.id, type: 'subordinate' });
      for (const c of [...nodeEl.children]) if (c.nodeName === 'node') walk(c, node.id, depth + 1);
    };
    const root = doc.querySelector('map');
    if (root) for (const c of [...root.children]) if (c.nodeName === 'node') walk(c, null, 0);
    return scheme;
  }

  async function importStructuredFile() {
    const r = await Storage.importFile();
    if (r.canceled) return;
    if (!r.ok) { updateStatus(t('importError')); return; }
    const text = r.text || '';
    const name = (r.name || '').toLowerCase();
    let scheme = null;
    if (name.endsWith('.md') || name.endsWith('.markdown')) scheme = parseMarkdownToScheme(text);
    else if (name.endsWith('.opml')) scheme = parseOPMLToScheme(text);
    else if (name.endsWith('.mm')) scheme = parseFreeMindToScheme(text);
    if (!scheme) { updateStatus(t('importError')); return; }
    if (!state.currentProject) { updateStatus(t('selectProjectFirst')); return; }
    snapshot();
    const cur = currentScheme();
    cur.nodes = scheme.nodes;
    cur.connections = scheme.connections;
    state.canvas.setScheme(cur);
    markDirty();
    renderNavList(); renderBreadcrumb(); renderProperties();
    updateStatus(t('imported') || 'Imported');
  }

    /* ----------------- clipboard ----------------- */
  function copySelection() {
    const nodes = state.canvas.getSelectedNodes();
    if (!nodes.length) return;
    state.clipboard = nodes.map((n) => deepClone(n));
    updateStatus(`${nodes.length} × ${t("copied")}`);
  }

  function pasteClipboard() {
    if (!state.clipboard || !state.clipboard.length) return;
    const scheme = currentScheme();
    if (!scheme) return;
    snapshot();
    const idMap = new Map();
    const newIds = [];
    for (const src of state.clipboard) {
      const copy = deepClone(src);
      copy.id = SchematicCanvas.uid();
      idMap.set(src.id, copy.id);
      copy.x += 40; copy.y += 40;
      scheme.nodes.push(copy);
      newIds.push(copy.id);
    }
    for (const conn of (scheme.connections || [])) {
      if (idMap.has(conn.from) && idMap.has(conn.to)) {
        scheme.connections.push({ ...deepClone(conn), id: SchematicCanvas.uid(), from: idMap.get(conn.from), to: idMap.get(conn.to) });
      }
    }
    state.canvas.setScheme(scheme);
    state.canvas.select(newIds);
    markDirty();
    renderNavList();
    renderProperties();
    state.clipboard = state.clipboard.map((n) => ({ ...n, x: n.x + 40, y: n.y + 40 }));
  }

  /* ----------------- legend, filters, table ----------------- */
  const STATUS_META = [
    ["idea", "#f5b544"],
    ["progress", "#6d8cff"],
    ["done", "#3ddc97"],
  ];
  const PRIORITY_META = [["low", 1], ["medium", 2], ["high", 3]];

  function activeFilters() { return state.filters || (state.filters = { status: new Set(), priority: new Set() }); }

  function nodePassesFilter(n) {
    const f = activeFilters();
    if (f.status.size && !f.status.has(n.status || "idea")) return false;
    if (f.priority.size && !f.priority.has(n.priority || "medium")) return false;
    return true;
  }

  function renderLegendFilters() {
    const f = activeFilters();
    const st = $("lfStatus");
    const pr = $("lfPriority");
    if (!st || !pr) return;
    st.innerHTML = "";
    for (const [v, col] of STATUS_META) {
      const b = el("button", "lf-btn" + (f.status.has(v) ? " active" : ""), `<span class="status-dot" style="background:${col}"></span>${escapeHtml(t("status" + v[0].toUpperCase() + v.slice(1)))}`);
      b.addEventListener("click", () => {
        f.status.has(v) ? f.status.delete(v) : f.status.add(v);
        renderLegendFilters(); applyFilters();
      });
      st.appendChild(b);
    }
    pr.innerHTML = "";
    for (const [v] of PRIORITY_META) {
      const b = el("button", "lf-btn" + (f.priority.has(v) ? " active" : ""), escapeHtml(t("prio" + v[0].toUpperCase() + v.slice(1))));
      b.addEventListener("click", () => {
        f.priority.has(v) ? f.priority.delete(v) : f.priority.add(v);
        renderLegendFilters(); applyFilters();
      });
      pr.appendChild(b);
    }
    const clear = $("lfClear");
    if (clear) clear.hidden = !(f.status.size || f.priority.size);
  }

  function applyFilters() {
    const scheme = currentScheme();
    if (!scheme) return;
    const f = activeFilters();
    const filtering = f.status.size || f.priority.size;
    const hidden = filtering ? new Set(scheme.nodes.filter((n) => !nodePassesFilter(n)).map((n) => n.id)) : new Set();
    state.canvas.setHidden(hidden);
    state.canvas.requestRender();
  }

  function renderStatusLegend() {
    const legend = $("legend");
    if (!legend) return;
    const scheme = currentScheme();
    if (!scheme || !(scheme.nodes || []).length) { legend.innerHTML = ""; return; }
    const counts = { idea: 0, progress: 0, done: 0 };
    for (const n of scheme.nodes) counts[n.status || "idea"] = (counts[n.status || "idea"] || 0) + 1;
    legend.innerHTML = STATUS_META.map(([v, col]) =>
      `<span class="legend-item"><span class="status-dot" style="background:${col}"></span>${escapeHtml(t("status" + v[0].toUpperCase() + v.slice(1)))} <b>${counts[v] || 0}</b></span>`
    ).join("");
  }

  let tableSort = { key: "title", dir: 1 };
  function openTableView() {
    $("tableView").hidden = false;
    renderTable();
  }
  function closeTableView() { $("tableView").hidden = true; }

  function collectAllNodes() {
    const out = [];
    const walk = (sch, path) => {
      if (!sch) return;
      for (const n of sch.nodes || []) {
        out.push({ node: n, path });
        if (n.childScheme) walk(n.childScheme, [...path, n.id]);
      }
    };
    if (state.currentProject) walk(state.currentProject.schemes && state.currentProject.schemes.root, []);
    return out;
  }

  function renderTable() {
    const body = $("tableBody");
    if (!body) return;
    let rows = collectAllNodes();
    const { key, dir } = tableSort;
    rows.sort((a, b) => {
      const av = key === "tags" ? (a.node.tags || []).join(",") : (a.node[key] || "");
      const bv = key === "tags" ? (b.node.tags || []).join(",") : (b.node[key] || "");
      return String(av).localeCompare(String(bv)) * dir;
    });
    body.innerHTML = "";
    for (const { node, path } of rows) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td class="t-title">${escapeHtml(node.title || "")}</td>
        <td>${escapeHtml(node.type || "")}</td>
        <td><span class="status-dot" style="background:${(STATUS_META.find(([v]) => v === (node.status || "idea")) || [])[1] || "#888"}"></span>${escapeHtml(node.status || "idea")}</td>
        <td>${escapeHtml(node.priority || "medium")}</td>
        <td>${node.due ? formatDue(node.due) : "—"}</td>
        <td>${escapeHtml((node.tags || []).join(", "))}</td>`;
      tr.addEventListener("click", () => {
        state.currentPath = [...path];
        refreshCanvasScheme();
        renderBreadcrumb(); renderNavList(); renderProperties();
        renderStatusLegend(); renderLegendFilters();
        state.canvas.select([node.id]);
        state.canvas.focusNode(node.id);
        closeTableView();
      });
      body.appendChild(tr);
    }
  }

  /* ----------------- resizable panels ----------------- */
  function setupResizers() {
    const saved = state.settings.panelWidths || {};
    if (saved.left) document.querySelector(".sidebar-left").style.width = saved.left + "px";
    if (saved.right) document.querySelector(".sidebar-right").style.width = saved.right + "px";

    const makeResizer = (resizer, panel, key, dir) => {
      if (!resizer || !panel) return;
      let startX = 0, startW = 0;
      const onMove = (e) => {
        const dx = e.clientX - startX;
        let w = startW + dx * dir;
        w = Math.max(200, Math.min(520, w));
        panel.style.width = w + "px";
        state.canvas._resize();
      };
      const onUp = async () => {
        document.removeEventListener("mousemove", onMove);
        document.removeEventListener("mouseup", onUp);
        const widths = { ...(state.settings.panelWidths || {}), [key]: parseInt(panel.style.width, 10) };
        state.settings.panelWidths = widths;
        await Storage.saveSettings({ panelWidths: widths });
      };
      resizer.addEventListener("mousedown", (e) => {
        e.preventDefault();
        startX = e.clientX;
        startW = panel.getBoundingClientRect().width;
        document.addEventListener("mousemove", onMove);
        document.addEventListener("mouseup", onUp);
      });
    };
    makeResizer($("resizerLeft"), document.querySelector(".sidebar-left"), "left", 1);
    makeResizer($("resizerRight"), document.querySelector(".sidebar-right"), "right", -1);
  }

  /* ----------------- focus mode ----------------- */
  function toggleFocus() {
    document.body.classList.toggle("focus-mode");
    setTimeout(() => state.canvas._resize(), 220);
  }

  /* ----------------- command palette ----------------- */
  function paletteCommands() {
    const cmds = [
      { id: "new-project", title: t("newProject"), run: newProjectModal },
      { id: "add-category", title: t("toolCategory"), run: () => { state.tool = "add-category"; state.canvas.setMode("add-category"); updateToolButtons(); } },
      { id: "add-topic", title: t("toolTopic"), run: () => { state.tool = "add-topic"; state.canvas.setMode("add-topic"); updateToolButtons(); } },
      { id: "add-description", title: t("toolDescription"), run: () => { state.tool = "add-description"; state.canvas.setMode("add-description"); updateToolButtons(); } },
      { id: "add-attachment", title: t("toolAttachment"), run: () => { state.tool = "add-attachment"; state.canvas.setMode("add-attachment"); updateToolButtons(); } },
      { id: "connect", title: t("toolConnect"), run: () => { state.tool = "connect"; state.canvas.setMode("connect"); updateToolButtons(); } },
      { id: "align", title: t("align"), run: alignSelected },
      { id: "group", title: t("group"), run: groupSelection },
      { id: "layout", title: t("layout"), run: openLayoutMenu },
      { id: "fit", title: t("zoomFit"), run: () => state.canvas.zoomToFit() },
      { id: "undo", title: t("undo"), run: undo },
      { id: "redo", title: t("redo"), run: redo },
      { id: "save", title: t("save"), run: () => $("btnSave").click() },
      { id: "export", title: t("export"), run: exportProject },
      { id: "import", title: t("import"), run: importProject },
      { id: "import-structured", title: "Import Markdown/OPML/FreeMind", run: importStructuredFile },
      { id: "import-encrypted", title: "Import encrypted project", run: decryptAndOpenProject },
      { id: "history", title: t("history"), run: () => state.currentProject && showHistory(state.currentProject.id) },
      { id: "focus", title: t("focusMode"), run: toggleFocus },
      { id: "theme", title: t("theme"), run: () => $("btnTheme").click() },
      { id: "settings", title: t("settings"), run: openSettings },
      { id: "back", title: t("back"), run: goUp },
      { id: "table", title: t("tableView"), run: openTableView },
      { id: "level-all", title: t("levelAll"), run: () => setLevelMode("all") },
      { id: "level-current", title: t("levelCurrent"), run: () => setLevelMode("current") },
      { id: "templates", title: t("projectTemplates") || "Project templates", run: openProjectTemplatesModal },
    ];
    const scheme = currentScheme();
    if (scheme) {
      for (const n of scheme.nodes) {
        cmds.push({ id: "goto-" + n.id, title: `${t("goTo")}: ${n.title}`, run: () => state.canvas.centerOn(n) });
      }
    }
    return cmds;
  }

  function openPalette() {
    $("paletteBackdrop").hidden = false;
    $("paletteInput").value = "";
    renderPalette("");
    setTimeout(() => $("paletteInput").focus(), 10);
  }
  function closePalette() { $("paletteBackdrop").hidden = true; }

  function renderPalette(query) {
    const q = query.trim().toLowerCase();
    const all = paletteCommands();
    const items = all
      .filter((c) => !q || c.title.toLowerCase().includes(q) || c.id.includes(q))
      .sort((a, b) => (a.title.toLowerCase().startsWith(q) ? -1 : 0) - (b.title.toLowerCase().startsWith(q) ? -1 : 0));
    const list = $("paletteList");
    list.innerHTML = "";
    if (!items.length) { list.innerHTML = `<div class="empty-state">${t("noResults")}</div>`; return; }
    items.slice(0, 40).forEach((c, i) => {
      const btn = el("button", "palette-item" + (i === 0 ? " active" : ""), escapeHtml(c.title));
      btn.addEventListener("click", () => { closePalette(); c.run(); });
      list.appendChild(btn);
    });
  }

  /* ----------------- password encryption ----------------- */
  async function deriveKey(password, salt) {
    const enc = new TextEncoder();
    const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" }, keyMaterial, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function encryptProject(project, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt);
    const data = new TextEncoder().encode(JSON.stringify(project));
    const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
    return { v: 1, salt: btoa(String.fromCharCode(...salt)), iv: btoa(String.fromCharCode(...iv)), ct: btoa(String.fromCharCode(...new Uint8Array(ct))) };
  }
  async function decryptProject(blob, password) {
    const salt = Uint8Array.from(atob(blob.salt), (c) => c.charCodeAt(0));
    const iv = Uint8Array.from(atob(blob.iv), (c) => c.charCodeAt(0));
    const ct = Uint8Array.from(atob(blob.ct), (c) => c.charCodeAt(0));
    const key = await deriveKey(password, salt);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return JSON.parse(new TextDecoder().decode(pt));
  }

  async function encryptCurrentProject() {
    if (!state.currentProject) { updateStatus(t("selectProjectFirst")); return; }
    const pw = prompt("Password to encrypt project:", "");
    if (!pw) return;
    const blob = await encryptProject(state.currentProject, pw);
    const r = await Storage.exportFile({ suggestedName: (state.currentProject.name || "project") + ".enc.json", data: JSON.stringify(blob) });
    if (r.ok) updateStatus(t("exported"));
  }

  async function decryptAndOpenProject() {
    const r = await Storage.importFile();
    if (r.canceled || !r.ok) return;
    let blob;
    try { blob = JSON.parse(r.text); } catch (_) { updateStatus(t("importError")); return; }
    if (!blob || !blob.ct) { updateStatus(t("importError")); return; }
    const pw = prompt("Password to decrypt project:", "");
    if (!pw) return;
    try {
      const project = await decryptProject(blob, pw);
      await Storage.saveProject(project);
      openProject(project);
      await refreshProjectList();
      updateStatus(t("projectImported"));
    } catch (e) { updateStatus(t("importError")); }
  }

  /* ----------------- history timeline ----------------- */
  async function showHistory(projectId) {
    const backups = await Storage.listBackups(projectId);
    openModal(t("history"), (body, footer) => {
      if (!backups.length) { body.innerHTML = `<div class="empty-state">${t("noBackups")}</div>`; }
      else {
        const timeline = el("div", "timeline");
        for (const b of backups) {
          const row = el("div", "timeline-item");
          const dot = el("span", "timeline-dot");
          const info = el("div", "timeline-info");
          info.innerHTML = `<div class="timeline-time">${new Date(b.time).toLocaleString()}</div><div class="timeline-size">${formatBytes(b.size)}</div>`;
          const actions = el("div", "timeline-actions");
          const view = el("button", "prop-btn", t("view"));
          view.addEventListener("click", async () => {
            const data = await Storage.readBackup(projectId, b.file);
            if (data) showBackupPreview(data, b, projectId);
          });
          const restore = el("button", "prop-btn primary", t("restore"));
          restore.addEventListener("click", async () => {
            const r = await Storage.restoreBackup(projectId, b.file);
            if (r.ok) { if (state.currentProject && state.currentProject.id === projectId) openProject(r.project); updateStatus(t("saved")); }
            closeModal();
          });
          actions.appendChild(view); actions.appendChild(restore);
          row.appendChild(dot); row.appendChild(info); row.appendChild(actions);
          timeline.appendChild(row);
        }
        body.appendChild(timeline);
      }
      const clear = el("button", "prop-btn danger", t("clearHistory"));
      clear.addEventListener("click", async () => {
        if (await confirmDialog(t("clearHistoryConfirm"))) {
          await Storage.clearHistory(projectId);
          closeModal();
        }
      });
      const close = el("button", "prop-btn", t("close"));
      close.addEventListener("click", closeModal);
      footer.appendChild(clear); footer.appendChild(close);
    });
  }

  function showBackupPreview(data, backup, projectId) {
    const current = state.currentProject;
    const diff = current ? compareProjects(current, data) : null;
    openModal(t("backupPreview"), (body, footer) => {
      body.innerHTML = `<div class="confirm-detail">${new Date(backup.time).toLocaleString()}</div>`;
      const stats = el("div", "backup-stats");
      const count = countProjectNodes(data);
      stats.innerHTML = `<div><b>${count}</b> ${t("elementsCount")}</div>` +
        (diff ? `<div class="diff-add">+${diff.added}</div><div class="diff-remove">−${diff.removed}</div>` : "");
      body.appendChild(stats);
      if (diff && diff.renamed.length) {
        const rl = el("div", "backup-renamed");
        rl.innerHTML = `<div class="prop-row"><label>${t("changedElements")}</label></div>`;
        diff.renamed.slice(0, 12).forEach((r) => {
          const row = el("div", "diff-row", `${escapeHtml(r.from)} → ${escapeHtml(r.to)}`);
          rl.appendChild(row);
        });
        body.appendChild(rl);
      }
      const restore = el("button", "prop-btn primary", t("restore"));
      restore.addEventListener("click", async () => {
        const r = await Storage.restoreBackup(projectId, backup.file);
        if (r.ok) { if (state.currentProject && state.currentProject.id === projectId) openProject(r.project); closeModal(); }
      });
      const close = el("button", "prop-btn", t("close"));
      close.addEventListener("click", closeModal);
      footer.appendChild(close); footer.appendChild(restore);
    });
  }

  function countProjectNodes(project) {
    let count = 0;
    const walk = (sch) => { if (!sch) return; count += (sch.nodes || []).length; for (const n of sch.nodes || []) if (n.childScheme) walk(n.childScheme); };
    if (project.schemes) for (const k of Object.keys(project.schemes)) walk(project.schemes[k]);
    return count;
  }

  function projectNodeIndex(project) {
    const map = new Map();
    const walk = (sch) => { if (!sch) return; for (const n of sch.nodes || []) { map.set(n.id, n); if (n.childScheme) walk(n.childScheme); } };
    if (project.schemes) for (const k of Object.keys(project.schemes)) walk(project.schemes[k]);
    return map;
  }

  function compareProjects(a, b) {
    const ia = projectNodeIndex(a), ib = projectNodeIndex(b);
    let added = 0, removed = 0;
    const renamed = [];
    for (const [id] of ib) { if (!ia.has(id)) added++; }
    for (const [id, n] of ia) {
      if (!ib.has(id)) removed++;
      else if (ib.get(id).title !== n.title) renamed.push({ from: n.title, to: ib.get(id).title });
    }
    return { added, removed, renamed };
  }

  /* ----------------- legend ----------------- */
  function renderLegend() {
    const legend = $("legend");
    if (!legend) return;
    const types = [["plain", t("typePlain")], ["depends", t("typeDepends")], ["subordinate", t("typeSubordinate")], ["custom", t("typeCustom")]];
    const colors = { plain: "#6f7a90", depends: "#f5a623", subordinate: "#b083ff", custom: "#3ddc97" };
    legend.innerHTML = types.map(([k, label]) => `<span class="legend-item"><span class="legend-line" style="background:${colors[k]}"></span>${escapeHtml(label)}</span>`).join("");
  }

  /* ----------------- session recovery ----------------- */
  function sessionFileKey() { return "schematica.session.v1"; }

  async function persistSession() {
    if (!state.currentProject) return;
    try {
      const payload = JSON.stringify({
        project: state.currentProject,
        path: state.currentPath,
        time: Date.now(),
      });
      localStorage.setItem(sessionFileKey(), payload);
    } catch (_) {}
  }

  async function recoverSession() {
    let raw = null;
    try { raw = localStorage.getItem(sessionFileKey()); } catch (_) {}
    if (!raw) return;
    let session = null;
    try { session = JSON.parse(raw); } catch (_) { localStorage.removeItem(sessionFileKey()); return; }
    if (!session || !session.project || !session.project.id) { localStorage.removeItem(sessionFileKey()); return; }
    // Only offer recovery if it differs from the last saved project on disk.
    const onDisk = await Storage.loadProject(session.project.id);
    const savedTime = onDisk ? (onDisk.updatedAt || 0) : 0;
    if (onDisk && savedTime >= (session.project.updatedAt || 0)) { localStorage.removeItem(sessionFileKey()); return; }
    if (!onDisk && !(session.project.schemes)) { localStorage.removeItem(sessionFileKey()); return; }
    const answered = await new Promise((resolve) => {
      openModal(t("recoverTitle"), (body, footer) => {
        body.innerHTML = `<div class="confirm-text">${escapeHtml(t("recoverText"))}</div>
          <div class="confirm-detail">${escapeHtml(session.project.name || "")} · ${new Date(session.time).toLocaleString()}</div>`;
        const discard = el("button", "prop-btn", t("discard"));
        const restore = el("button", "prop-btn primary", t("recoverAction"));
        discard.addEventListener("click", () => { closeModal(); resolve(false); });
        restore.addEventListener("click", () => { closeModal(); resolve(true); });
        footer.appendChild(discard); footer.appendChild(restore);
      });
    });
    if (answered) {
      openProject(session.project);
      state.currentPath = Array.isArray(session.path) ? session.path : [];
      state.canvas.setScheme(displayScheme());
      renderBreadcrumb();
      state.dirty = true;
      renderStatusLegend();
      renderLegendFilters();
      scheduleAutosave();
    }
    localStorage.removeItem(sessionFileKey());
  }

  /* ----------------- element templates ----------------- */
  async function openTemplates() {
    if (!state.currentProject) { updateStatus(t("selectProjectFirst")); return; }
    const templates = state.currentProject.templates || [];
    openModal(t("elementTemplates"), (body, footer) => {
      const list = el("div", "template-list");
      if (!templates.length) list.innerHTML = `<div class="empty-state">${t("noTemplates")}</div>`;
      templates.forEach((tpl, idx) => {
        const row = el("div", "template-item");
        const dot = el("span", "project-dot"); dot.style.background = tpl.color || "#7c9cff";
        const name = el("span", "", escapeHtml(tpl.name));
        name.style.flex = "1";
        const apply = el("button", "prop-btn primary", t("applyTemplate"));
        apply.addEventListener("click", () => { applyTemplate(tpl); closeModal(); });
        const rm = el("button", "prop-btn danger", "✕");
        rm.addEventListener("click", () => { templates.splice(idx, 1); state.currentProject.templates = templates; markDirty(); closeModal(); openTemplates(); });
        row.appendChild(dot); row.appendChild(name); row.appendChild(apply); row.appendChild(rm);
        list.appendChild(row);
      });
      body.appendChild(list);
      body.appendChild(el("div", "prop-row", `<label>${t("templateDesc")}</label>`));
      const newBtn = el("button", "prop-btn", "+ " + t("newTemplate"));
      newBtn.addEventListener("click", () => { closeModal(); openTemplateEditor(null); });
      footer.appendChild(newBtn);
      const close = el("button", "prop-btn", t("close"));
      close.addEventListener("click", closeModal);
      footer.appendChild(close);
    });
  }

  function openTemplateEditor(existing) {
    const tpl = existing ? deepClone(existing) : { id: SchematicCanvas.uid(), name: "", type: "topic", color: "#7c9cff", description: "", fields: [] };
    openModal(t("newTemplate"), (body, footer) => {
      body.innerHTML = `
        <div class="prop-row"><label>${t("templateName")}</label><input id="tplName" value="${escapeAttr(tpl.name)}"></div>
        <div class="prop-row"><label>${t("element")}</label>
          <select id="tplType">
            <option value="category"${tpl.type === "category" ? " selected" : ""}>${t("category")}</option>
            <option value="topic"${tpl.type === "topic" ? " selected" : ""}>${t("topic")}</option>
            <option value="description"${tpl.type === "description" ? " selected" : ""}>${t("description")}</option>
            <option value="attachment"${tpl.type === "attachment" ? " selected" : ""}>${t("attachment")}</option>
          </select></div>
        <div class="prop-row"><label>${t("color")}</label><input id="tplColor" type="color" value="${tpl.color}"></div>
        <div class="prop-row"><label>${t("description")}</label><textarea id="tplDesc">${escapeAttr(tpl.description || "")}</textarea></div>
        <div class="prop-row"><label>${t("templateFields")}</label><div id="tplFields" class="tag-wrap"></div>
          <div class="prop-actions"><input id="tplFieldNew" placeholder="${escapeAttr(t("newField"))}" style="flex:1"><button class="prop-btn" id="tplFieldAdd">+</button></div>
        </div>`;
      const fieldsWrap = body.querySelector("#tplFields");
      const renderFields = () => {
        fieldsWrap.innerHTML = "";
        tpl.fields.forEach((f, i) => {
          const chip = el("span", "tag-chip", escapeHtml(f));
          const x = el("button", "tag-x", "×");
          x.addEventListener("click", () => { tpl.fields.splice(i, 1); renderFields(); });
          chip.appendChild(x); fieldsWrap.appendChild(chip);
        });
      };
      renderFields();
      body.querySelector("#tplFieldAdd").addEventListener("click", () => {
        const v = body.querySelector("#tplFieldNew").value.trim();
        if (v) { tpl.fields.push(v); body.querySelector("#tplFieldNew").value = ""; renderFields(); }
      });
      const ok = el("button", "prop-btn primary", t("save"));
      const cancel = el("button", "prop-btn", t("cancel"));
      cancel.addEventListener("click", closeModal);
      ok.addEventListener("click", () => {
        tpl.name = body.querySelector("#tplName").value.trim() || t("untitled");
        tpl.type = body.querySelector("#tplType").value;
        tpl.color = body.querySelector("#tplColor").value;
        tpl.description = body.querySelector("#tplDesc").value;
        state.currentProject.templates = state.currentProject.templates || [];
        const idx = state.currentProject.templates.findIndex((x) => x.id === tpl.id);
        if (idx >= 0) state.currentProject.templates[idx] = tpl; else state.currentProject.templates.push(tpl);
        markDirty();
        closeModal();
      });
      footer.appendChild(cancel); footer.appendChild(ok);
    });
  }

  function applyTemplate(tpl) {
    const scheme = currentScheme();
    if (!scheme) return;
    snapshot();
    const meta = SchematicCanvas.TYPE_META[tpl.type] || SchematicCanvas.TYPE_META.topic;
    const center = state.canvas.screenToWorld(state.canvas.width / 2, state.canvas.height / 2);
    const node = {
      id: SchematicCanvas.uid(),
      type: tpl.type,
      title: tpl.name || t("untitled"),
      description: tpl.description || "",
      color: tpl.color || "#7c9cff",
      x: center.x - meta.w / 2,
      y: center.y - meta.h / 2,
      w: meta.w, h: meta.h,
      notes: [], tags: (tpl.fields || []).slice(),
      createdAt: Date.now(),
    };
    if (tpl.type === "category") node.childScheme = { nodes: [], connections: [] };
    if (tpl.type === "attachment") node.media = null;
    scheme.nodes.push(node);
    state.canvas.setScheme(scheme);
    state.canvas.select([node.id]);
    markDirty();
    renderProperties();
    renderNavList();
    renderStatusLegend();
    renderLegendFilters();
  }

  /* ----------------- AI assistant ----------------- */
  function aiConfig() {
    return (state.settings && state.settings.ai) || { endpoint: "http://localhost:11434/v1", model: "", apiKey: "" };
  }

  async function callAI(messages) {
    const cfg = aiConfig();
    if (!cfg.model) { updateStatus(t("aiOffline")); return null; }
    const url = String(cfg.endpoint || "").replace(/\/$/, "") + "/chat/completions";
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(cfg.apiKey ? { Authorization: "Bearer " + cfg.apiKey } : {}),
        },
        body: JSON.stringify({ model: cfg.model, messages, temperature: 0.7 }),
      });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const data = await res.json();
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      return content || null;
    } catch (err) {
      updateStatus(String(err.message || err));
      return null;
    }
  }

  function openAssistant() {
    if (!state.currentProject) { updateStatus(t("selectProjectFirst")); return; }
    const cfg = aiConfig();
    openModal(t("aiAssistant"), (body, footer) => {
      body.innerHTML = `
        <div class="prop-row"><label>${t("aiPrompt")}</label><textarea id="aiPrompt"></textarea></div>
        <div class="prop-actions">
          <button class="prop-btn" id="aiIdeas">${t("aiGenerateIdeas")}</button>
          <button class="prop-btn" id="aiExpand">${t("aiExpandDescription")}</button>
          <button class="prop-btn" id="aiConnect">${t("aiBuildConnections")}</button>
        </div>
        <div class="prop-row"><label>${t("aiResult")}</label><div id="aiResult" class="ai-result empty-state">${t("aiLocalHint")}</div></div>
        <div class="ai-config">
          <details><summary>${t("aiBackend")}</summary>
            <div class="prop-row"><label>${t("aiEndpoint")}</label><input id="aiEndpoint" value="${escapeAttr(cfg.endpoint)}"></div>
            <div class="prop-row"><label>${t("aiModel")}</label><input id="aiModel" value="${escapeAttr(cfg.model)}" placeholder="llama3.2"></div>
            <div class="prop-row"><label>${t("aiApiKey")}</label><input id="aiKey" type="password" value="${escapeAttr(cfg.apiKey || "")}"></div>
          </details>
        </div>`;
      const resultBox = body.querySelector("#aiResult");
      let lastText = "";
      const saveCfg = async () => {
        const ai = { endpoint: body.querySelector("#aiEndpoint").value.trim() || "http://localhost:11434/v1", model: body.querySelector("#aiModel").value.trim(), apiKey: body.querySelector("#aiKey").value.trim() };
        state.settings.ai = ai;
        await Storage.saveSettings({ ai });
      };
      const runAI = async (mode) => {
        await saveCfg();
        resultBox.classList.remove("empty-state");
        resultBox.textContent = "…";
        const prompt = body.querySelector("#aiPrompt").value.trim();
        const sys = "You are a brainstorming assistant for a mind-map app. Answer in the user's language, concise.";
        let user = prompt;
        if (mode === "ideas") user = `Generate 6 short idea titles related to: ${prompt || state.currentProject.name}. One per line, no numbering.`;
        if (mode === "expand") user = `Expand this into a clear description (2-3 sentences): ${prompt}`;
        if (mode === "connect") user = `Given the mind-map elements below, suggest connections as "Source -> Target: reason", max 6 lines.\n\n${(currentScheme().nodes || []).map((n) => n.title).join(", ")}`;
        const text = await callAI([{ role: "system", content: sys }, { role: "user", content: user }]);
        lastText = text || t("aiOffline");
        resultBox.textContent = lastText;
      };
      body.querySelector("#aiIdeas").addEventListener("click", () => runAI("ideas"));
      body.querySelector("#aiExpand").addEventListener("click", () => runAI("expand"));
      body.querySelector("#aiConnect").addEventListener("click", () => runAI("connect"));
      const insert = el("button", "prop-btn primary", t("aiInsert"));
      insert.addEventListener("click", () => {
        if (!lastText) return;
        const node = state.canvas.getSelectedNodes()[0];
        if (node) { node.description = (node.description ? node.description + "\n" : "") + lastText; markDirty(); renderProperties(); }
        closeModal();
      });
      const cancel = el("button", "prop-btn", t("close"));
      cancel.addEventListener("click", closeModal);
      footer.appendChild(cancel); footer.appendChild(insert);
    });
  }

  /* ----------------- utils ----------------- */
  function escapeHtml(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
  function escapeAttr(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;"); }

  /* ----------------- boot ----------------- */
  window.addEventListener("DOMContentLoaded", () => {
    init().catch((e) => console.error(e));
  });

  // expose for debugging
  window.AppState = state;
})();
