/* Schematica — безопасный мост между интерфейсом и главным процессом. */
"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("schematica", {
  getInfo: () => ipcRenderer.invoke("app:getInfo"),
  chooseDataDir: () => ipcRenderer.invoke("app:chooseDataDir"),
  openDataDir: () => ipcRenderer.invoke("app:openDataDir"),

  getSettings: () => ipcRenderer.invoke("settings:get"),
  saveSettings: (patch) => ipcRenderer.invoke("settings:save", patch),

  listProjects: () => ipcRenderer.invoke("projects:list"),
  loadProject: (id) => ipcRenderer.invoke("projects:load", id),
  saveProject: (project) => ipcRenderer.invoke("projects:save", project),
  deleteProject: (id) => ipcRenderer.invoke("projects:delete", id),
  duplicateProject: (id) => ipcRenderer.invoke("projects:duplicate", id),
  renameProject: (id, name) => ipcRenderer.invoke("projects:rename", id, name),
  listBackups: (id) => ipcRenderer.invoke("projects:backups", id),
  restoreBackup: (id, file) => ipcRenderer.invoke("projects:restore", id, file),
  readBackup: (id, file) => ipcRenderer.invoke("projects:readBackup", id, file),
  clearHistory: (id) => ipcRenderer.invoke("projects:clearHistory", id),

  exportFile: (payload) => ipcRenderer.invoke("export:writeFile", payload),
  exportPdf: (payload) => ipcRenderer.invoke("export:pdf", payload),
  importFile: () => ipcRenderer.invoke("import:readFile"),
});
