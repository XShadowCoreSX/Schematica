/* Schematica — настольное приложение на Electron.
   Главный процесс: окно, портативное хранилище данных, IPC-мост к интерфейсу. */
"use strict";

const { app, BrowserWindow, dialog, ipcMain, shell, Menu } = require("electron");
const fs = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");

const APP_DIR = __dirname;                       // .../runtime/resources/app
const PORTABLE_ROOT = path.resolve(APP_DIR, "../../.."); // корень портативной сборки
const PUBLIC_DIR = path.join(APP_DIR, "public");
const APP_VERSION = require("./package.json").version;

// Точка, где хранится указатель на пользовательскую папку данных.
const POINTER_DIR = app.getPath("userData");
const POINTER_FILE = path.join(POINTER_DIR, "data-location.json");

let DATA_DIR = null;
let mainWindow = null;
let pendingDataDirProblem = null;

/* ------------------------------------------------------------------ */
/* Портативное хранилище                                               */
/* ------------------------------------------------------------------ */

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function isWritable(dir) {
  try {
    ensureDir(dir);
    const probe = path.join(dir, `.schematica-write-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, "ok");
    fs.unlinkSync(probe);
    return true;
  } catch (err) {
    return false;
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  try {
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2), "utf8");
    try { fs.unlinkSync(tmp); } catch (_) {}
  }
}

function readPointer() {
  const value = readJson(POINTER_FILE, null);
  return value && typeof value.dataDir === "string" ? value.dataDir : null;
}

function writePointer(dir) {
  writeJsonAtomic(POINTER_FILE, { dataDir: dir });
}

function resolveDataDir() {
  const custom = readPointer();
  if (custom && isWritable(custom)) return { dir: custom, source: "custom" };

  const portable = path.join(PORTABLE_ROOT, "data");
  if (isWritable(portable)) return { dir: portable, source: "portable" };

  const fallback = path.join(POINTER_DIR, "data");
  if (isWritable(fallback)) return { dir: fallback, source: "fallback" };

  return { dir: path.join(os.homedir(), "SchematicaData"), source: "home" };
}

function initDataDir() {
  const resolved = resolveDataDir();
  DATA_DIR = resolved.dir;
  ensureDir(DATA_DIR);
  for (const sub of ["projects", "settings", "backups", "cache"]) {
    ensureDir(path.join(DATA_DIR, sub));
  }
  if (resolved.source === "fallback" || resolved.source === "home") {
    pendingDataDirProblem = resolved.source;
  }
}

async function maybeAskForDataDir() {
  if (!pendingDataDirProblem) return;
  const source = pendingDataDirProblem;
  pendingDataDirProblem = null;
  const result = await dialog.showMessageBox(mainWindow, {
    type: "warning",
    buttons: ["Выбрать папку", "Оставить как есть"],
    defaultId: 0,
    cancelId: 1,
    title: "Папка данных",
    message: "Папка приложения недоступна для записи.",
    detail:
      "Schematica не может сохранять данные рядом с исполняемым файлом. " +
      "Выберите другую папку для хранения проектов или продолжим в резервной папке:\n" +
      DATA_DIR,
  });
  if (result.response === 0) {
    await chooseDataDir();
  }
}

async function chooseDataDir() {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: "Выберите папку для данных Schematica",
    properties: ["openDirectory", "createDirectory"],
  });
  if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
  const dir = result.filePaths[0];
  if (!isWritable(dir)) return { ok: false, error: "not-writable" };
  writePointer(dir);
  DATA_DIR = dir;
  for (const sub of ["projects", "settings", "backups", "cache"]) {
    ensureDir(path.join(DATA_DIR, sub));
  }
  return { ok: true, dataDir: DATA_DIR };
}

/* ------------------------------------------------------------------ */
/* Проекты                                                             */
/* ------------------------------------------------------------------ */

function projectsDir() { return path.join(DATA_DIR, "projects"); }
function projectFile(id) { return path.join(projectsDir(), `${safeId(id)}.json`); }
function backupsDir(id) { return path.join(DATA_DIR, "backups", safeId(id)); }
function cacheDir() { return path.join(DATA_DIR, "cache"); }

function safeId(id) {
  return String(id).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80) || "project";
}

function listProjects() {
  const dir = projectsDir();
  ensureDir(dir);
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const full = path.join(dir, name);
    const data = readJson(full, null);
    if (!data) continue;
    const stat = fs.statSync(full);
    out.push({
      id: data.id || name.replace(/\.json$/, ""),
      name: data.name || "Без имени",
      description: data.description || "",
      color: data.color || "#7c9cff",
      createdAt: data.createdAt || stat.birthtimeMs,
      updatedAt: data.updatedAt || stat.mtimeMs,
      elements: countElements(data),
    });
  }
  out.sort((a, b) => b.updatedAt - a.updatedAt);
  return out;
}

function countElements(project) {
  let n = 0;
  const walk = (scheme) => {
    if (!scheme) return;
    n += (scheme.nodes || []).length;
    for (const node of scheme.nodes || []) {
      if (node.childScheme) walk(node.childScheme);
    }
  };
  if (project.schemes) for (const id of Object.keys(project.schemes)) walk(project.schemes[id]);
  else walk(project.scheme);
  return n;
}

function loadProject(id) {
  const data = readJson(projectFile(id), null);
  return hydrateMedia(data);
}

function backupProject(project) {
  try {
    const dir = backupsDir(project.id);
    ensureDir(dir);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    writeJsonAtomic(path.join(dir, `${stamp}.json`), project);
    pruneBackups(project.id, 50);
  } catch (err) { /* резервная копия не должна мешать сохранению */ }
}

function pruneBackups(id, keep) {
  const dir = backupsDir(id);
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  while (files.length > keep) {
    const victim = files.shift();
    try { fs.unlinkSync(path.join(dir, victim)); } catch (_) {}
  }
}

const MEDIA_DIR_NAME = "media";
function mediaDir(id) { return path.join(DATA_DIR, "cache", MEDIA_DIR_NAME, safeId(id)); }

// Media files are stored on disk (data/cache/media/<project>) and referenced by
// a short id, keeping project JSON small and fast to save.
function materializeMedia(project) {
  const refs = [];
  const walkScheme = (scheme) => {
    if (!scheme || !Array.isArray(scheme.nodes)) return;
    for (const node of scheme.nodes) {
      if (node && node.media && typeof node.media.dataUrl === "string" && node.media.dataUrl.startsWith("data:")) {
        try {
          const m = /^data:([^;]+);base64,(.*)$/s.exec(node.media.dataUrl);
          if (m) {
            const mime = m[1];
            const buf = Buffer.from(m[2], "base64");
            const ext = ({
              "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif",
              "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
            })[mime] || "bin";
            const mediaId = (node.media.id || crypto.randomUUID()) + "." + ext;
            const dir = mediaDir(project.id);
            ensureDir(dir);
            const file = path.join(dir, mediaId);
            if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
            node.media.id = mediaId;
            node.media.dataUrl = null;
            refs.push(mediaId);
          }
        } catch (_) { /* ignore broken media */ }
      }
      if (node && node.childScheme) walkScheme(node.childScheme);
    }
  };
  if (project.schemes) for (const k of Object.keys(project.schemes)) walkScheme(project.schemes[k]);
  if (project.scheme) walkScheme(project.scheme);
  return refs;
}

function hydrateMedia(project) {
  if (!project) return project;
  const walkScheme = (scheme) => {
    if (!scheme || !Array.isArray(scheme.nodes)) return;
    for (const node of scheme.nodes) {
      if (node && node.media && node.media.id && !node.media.dataUrl) {
        try {
          const file = path.join(mediaDir(project.id), path.basename(node.media.id));
          if (fs.existsSync(file)) {
            const buf = fs.readFileSync(file);
            const mime = node.media.type || "application/octet-stream";
            node.media.dataUrl = `data:${mime};base64,${buf.toString("base64")}`;
          }
        } catch (_) {}
      }
      if (node && node.childScheme) walkScheme(node.childScheme);
    }
  };
  if (project.schemes) for (const k of Object.keys(project.schemes)) walkScheme(project.schemes[k]);
  if (project.scheme) walkScheme(project.scheme);
  return project;
}

function saveProject(project) {
  if (!project || !project.id) return { ok: false, error: "no-id" };
  const existing = loadProject(project.id);
  if (existing) backupProject(existing);
  materializeMedia(project);
  project.updatedAt = Date.now();
  writeJsonAtomic(projectFile(project.id), project);
  return { ok: true, updatedAt: project.updatedAt };
}

function deleteProject(id) {
  const file = projectFile(id);
  if (fs.existsSync(file)) fs.unlinkSync(file);
  const bdir = backupsDir(id);
  if (fs.existsSync(bdir)) fs.rmSync(bdir, { recursive: true, force: true });
  const mdir = mediaDir(id);
  if (fs.existsSync(mdir)) fs.rmSync(mdir, { recursive: true, force: true });
  return { ok: true };
}

function duplicateProject(id) {
  const project = loadProject(id);
  if (!project) return { ok: false, error: "not-found" };
  const copy = JSON.parse(JSON.stringify(project));
  copy.id = crypto.randomUUID();
  copy.name = `${project.name} (копия)`;
  copy.createdAt = Date.now();
  copy.updatedAt = Date.now();
  writeJsonAtomic(projectFile(copy.id), copy);
  return { ok: true, project: copy };
}

function renameProject(id, name) {
  const project = loadProject(id);
  if (!project) return { ok: false, error: "not-found" };
  project.name = name;
  project.updatedAt = Date.now();
  writeJsonAtomic(projectFile(id), project);
  return { ok: true };
}

function listBackups(id) {
  const dir = backupsDir(id);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .reverse()
    .map((f) => {
      const stat = fs.statSync(path.join(dir, f));
      return { file: f, time: stat.mtimeMs, size: stat.size };
    });
}

function readBackup(id, file) {
  const full = path.join(backupsDir(id), path.basename(file));
  return readJson(full, null);
}

function restoreBackup(id, file) {
  const backup = readBackup(id, file);
  if (!backup) return { ok: false, error: "not-found" };
  const current = readJson(projectFile(id), null);
  if (current) backupProject(current);
  backup.updatedAt = Date.now();
  writeJsonAtomic(projectFile(id), backup);
  return { ok: true, project: hydrateMedia(backup) };
}

/* ------------------------------------------------------------------ */
/* Настройки                                                           */
/* ------------------------------------------------------------------ */

function settingsFile() { return path.join(DATA_DIR, "settings", "settings.json"); }

const DEFAULT_SETTINGS = {
  language: null,
  theme: "dark",
  uiScale: 1,
  gridVisible: true,
  snapToGrid: true,
  lastProjectId: null,
  reduceMotion: false,
};

function loadSettings() {
  const stored = readJson(settingsFile(), {});
  return { ...DEFAULT_SETTINGS, ...stored };
}

function saveSettings(patch) {
  const next = { ...loadSettings(), ...(patch || {}) };
  writeJsonAtomic(settingsFile(), next);
  return next;
}

/* ------------------------------------------------------------------ */
/* Окно                                                                */
/* ------------------------------------------------------------------ */

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 620,
    show: false,
    backgroundColor: "#0d1117",
    autoHideMenuBar: true,
    title: "Schematica",
    webPreferences: {
      preload: path.join(APP_DIR, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(PUBLIC_DIR, "index.html"));
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => { mainWindow = null; });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
}

/* ------------------------------------------------------------------ */
/* IPC                                                                 */
/* ------------------------------------------------------------------ */

function registerIpc() {
  ipcMain.handle("app:getInfo", () => ({
    version: APP_VERSION,
    platform: process.platform,
    dataDir: DATA_DIR,
    portableRoot: PORTABLE_ROOT,
    userData: POINTER_DIR,
    locale: app.getLocale(),
    systemLanguages: app.getPreferredSystemLanguages ? app.getPreferredSystemLanguages() : [],
    homedir: os.homedir(),
  }));

  ipcMain.handle("app:chooseDataDir", () => chooseDataDir());
  ipcMain.handle("app:openDataDir", () => { shell.openPath(DATA_DIR); return { ok: true }; });

  ipcMain.handle("settings:get", () => loadSettings());
  ipcMain.handle("settings:save", (_e, patch) => saveSettings(patch));

  ipcMain.handle("projects:list", () => listProjects());
  ipcMain.handle("projects:load", (_e, id) => loadProject(id));
  ipcMain.handle("projects:save", (_e, project) => saveProject(project));
  ipcMain.handle("projects:delete", (_e, id) => deleteProject(id));
  ipcMain.handle("projects:duplicate", (_e, id) => duplicateProject(id));
  ipcMain.handle("projects:rename", (_e, id, name) => renameProject(id, name));
  ipcMain.handle("projects:backups", (_e, id) => listBackups(id));
  ipcMain.handle("projects:restore", (_e, id, file) => restoreBackup(id, file));
  ipcMain.handle("projects:readBackup", (_e, id, file) => hydrateMedia(readBackup(id, file)));
  ipcMain.handle("projects:clearHistory", (_e, id) => {
    const dir = backupsDir(id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    return { ok: true };
  });

  ipcMain.handle("export:writeFile", (_e, { suggestedName, data }) => {
    return dialog.showSaveDialog(mainWindow, {
      title: "Экспорт",
      defaultPath: path.join(app.getPath("documents"), suggestedName || "schematica-export"),
    }).then((result) => {
      if (result.canceled || !result.filePath) return { ok: false, canceled: true };
      let buffer;
      if (typeof data === "string" && data.startsWith("data:")) {
        buffer = Buffer.from(data.split(",")[1] || "", "base64");
      } else {
        buffer = Buffer.from(String(data), "utf8");
      }
      fs.writeFileSync(result.filePath, buffer);
      return { ok: true, filePath: result.filePath };
    });
  });

  ipcMain.handle("export:pdf", async (_e, { suggestedName, dataUrl, html }) => {
    const result = await dialog.showSaveDialog(mainWindow, {
      title: "Експорт PDF",
      defaultPath: path.join(app.getPath("documents"), suggestedName || "schematica.pdf"),
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
    try {
      let docHtml = html;
      if (!docHtml) {
        docHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
          @page { size: A4 landscape; margin: 12mm; }
          html,body { margin:0; padding:0; background:#fff; }
          img { max-width:100%; max-height:100%; display:block; margin:0 auto; }
        </style></head><body><img src="${dataUrl}"></body></html>`;
      }
      await win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(docHtml));
      await new Promise((r) => setTimeout(r, 600));
      const pdf = await win.webContents.printToPDF({ landscape: true, printBackground: true, pageSize: "A4" });
      fs.writeFileSync(result.filePath, pdf);
      return { ok: true, filePath: result.filePath };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    } finally {
      win.destroy();
    }
  });

  ipcMain.handle("import:readFile", () => {
    return dialog.showOpenDialog(mainWindow, {
      title: "Импорт проекта",
      filters: [{ name: "Schematica JSON", extensions: ["json"] }],
      properties: ["openFile"],
    }).then((result) => {
      if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
      const text = fs.readFileSync(result.filePaths[0], "utf8");
      return { ok: true, text, filePath: result.filePaths[0] };
    });
  });
}

/* ------------------------------------------------------------------ */
/* Жизненный цикл                                                      */
/* ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    initDataDir();
    registerIpc();
    Menu.setApplicationMenu(null);
    createWindow();
    await maybeAskForDataDir();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
}
