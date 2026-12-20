# Schematica

**Schematica** is a portable desktop app for creating, organizing and visualizing idea schemes. It's not just a flowchart editor but an interactive knowledge map: place elements on a free-form canvas, connect them with links, and build your own structure of thoughts, concepts and plans.

> Runs fully locally and offline. No sign-up, accounts or cloud services.

## Features

- **Idea schemes** — categories, topics, descriptions and attachments (photo/video) with a description.
- **Connections** between elements: plain, dependency, subordination, custom with a label.
- **Nested spaces** — each category has its own scheme; navigation and a breadcrumb path.
- **Organization** — tags, status, priority, checklists with progress, deadlines and reminders.
- **Canvas** — cursor-anchored zoom, dragging, marquee multi-select, minimap, groups, collapsible branches, 4 background styles.
- **Layouts** — tree, radial, organic cloud.
- **Projects** — several independent projects, autosave, duplication, backups.
- **Change history** with rollback and version comparison, session recovery after an unexpected close.
- **Export/import** — PNG, SVG, PDF, Markdown, JSON, individual branches.
- **Localization** in Ukrainian, Russian and English; dark and light themes.
- **Performance** — render virtualization for large schemes, media moved to cache.

## Platforms

| Platform | Format |
|---|---|
| Windows x64 | Portable folder / ZIP (`Запустить Schematica.bat`) |
| Linux x64 | `.AppImage` or a folder with `Schematica.sh` |

No installation required. Node.js or Electron not needed.

## Tech stack

- **JavaScript**
- **Electron** (desktop shell)
- **HTML / CSS** (interface)
- **Canvas 2D** (workspace)
- Local storage (files in the app data folder)

## Run from source

```sh
cd src
npm install        # installs Electron
npm start
```

## Structure

```text
src/
├── main.js          # Electron main process (window, storage, IPC)
├── preload.js       # secure bridge to the UI
└── public/
    ├── index.html
    ├── css/styles.css
    └── js/
        ├── app.js       # UI business logic
        ├── canvas.js    # workspace engine
        ├── storage.js   # client storage wrapper
        └── i18n.js      # localization system
```

## Data

By default everything is stored next to the app:

```text
data/
├── projects/    # JSON projects
├── settings/    # settings
├── backups/     # change history
└── cache/       # media cache
```

The data folder can be changed in settings. Moving the whole portable folder keeps projects and settings.

## License

MIT
