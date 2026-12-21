/* Клієнтська обгортка над IPC-сховищем. */
(function () {
  "use strict";

  const S = window.schematica;

  const Storage = {
    info: null,

    async init() {
      this.info = await S.getInfo();
      const settings = await S.getSettings();
      if (!settings.language) {
        const detected = window.I18n.detectLanguage(this.info.systemLanguages.concat(this.info.locale));
        settings.language = detected;
        await S.saveSettings({ language: detected });
      }
      window.I18n.setLanguage(settings.language);
      return settings;
    },

    async listProjects() { return S.listProjects(); },
    async loadProject(id) { return S.loadProject(id); },
    async saveProject(project) { return S.saveProject(project); },
    async deleteProject(id) { return S.deleteProject(id); },
    async duplicateProject(id) { return S.duplicateProject(id); },
    async renameProject(id, name) { return S.renameProject(id, name); },
    async listBackups(id) { return S.listBackups(id); },
    async restoreBackup(id, file) { return S.restoreBackup(id, file); },
    async readBackup(id, file) { return S.readBackup(id, file); },
    async clearHistory(id) { return S.clearHistory(id); },

    async getSettings() { return S.getSettings(); },
    async saveSettings(patch) { return S.saveSettings(patch); },

    async exportFile(payload) { return S.exportFile(payload); },
    async exportPdf(payload) { return S.exportPdf(payload); },
    async importFile() { return S.importFile(); },

    async chooseDataDir() { return S.chooseDataDir(); },
    async openDataDir() { return S.openDataDir(); },
  };

  window.Storage = Storage;
})();
