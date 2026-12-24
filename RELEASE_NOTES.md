# Schematica v1.0.2

Major update: data-safety fixes and a large batch of search, import/export, AI and accessibility features.

## Downloads

| Platform | File | How to launch |
|---|---|---|
| Windows (x64) | `Schematica-Windows-x64-v1.0.2.zip` | Extract and run `Запустить Schematica.bat` |
| Linux (x64, folder) | `Schematica-Linux-x64-v1.0.2.tar.gz` | Extract and run `Schematica.sh` |
| Linux (x64, AppImage) | `Schematica-x86_64-v1.0.1.AppImage` | `chmod +x` and launch (see note below) |

No installation required. Node.js or Electron are not required.

> **AppImage note:** the AppImage could not be repackaged (the original image has no squashfs superblock),
> so `Schematica-x86_64-v1.0.1.AppImage` is byte-identical to `Schematica-x86_64-v1.0.0.AppImage` and does
> not include the v1.0.2 changes. On Linux, use `Schematica-Linux-x64-v1.0.2.tar.gz` to get v1.0.2.
> Artifacts for v1.0.0 and v1.0.1 are kept in this folder for reference.

## Integrity Check

All artifacts in this folder are listed in `SHA256SUMS.txt`.

To verify the downloaded files, run:

```bash
sha256sum -c SHA256SUMS.txt
```

## What's New in v1.0.2

### Data safety and storage

- **Media is no longer embedded in project JSON.** Images and videos are stored as files per project; saving migrates legacy inline `dataUrl` media into files and keeps only media IDs in the project. Loading old projects migrates them lazily.
- **Media protocol.** Files are served to the interface through the privileged `schematica-media://media/<projectId>/<file>` protocol (correct MIME types, CORS, HTTP Range/206, immutable caching) with path-traversal protection.
- **Duplicate project copies media.** A duplicated project has its own copy of every media file and no longer depends on the original.
- **Garbage collection.** Media files that are no longer referenced by the project, its backups or its templates are removed automatically.
- **Lighter backups and history.** Backups are stripped of inline media; history snapshots (undo/redo) and crash-session snapshots no longer contain base64 media.
- **Backup rotation.** Backups are throttled (at most one every 5 minutes) and pruned: the 10 most recent copies, plus one per hour for 48 hours, plus one per day for 30 days.
- **Crash-recovery session on disk.** The unsaved session and current path are persisted by the main process in `cache/session.json`; a legacy `localStorage` session is migrated once.
- **Whole-data ZIP backup.** Export and restore the entire data folder (`projects`, `settings`, `backups`, `cache`) as a single ZIP archive, with validation and protection against path traversal.
- **Import ID-collision handling.** When an imported JSON project has the same ID as an existing project, choose to overwrite it, import it as a copy, or cancel.

### Search, navigation and editing

- **Global search** now covers nested schemes, tags and checklists, and adds filters by status, priority and tag.
- **Move to category** for nodes and topics, including nested categories.
- **Save as template** directly from a node and apply it to the current scheme.
- **Deadline reminders:** upcoming and overdue deadlines show a toast with a shortcut to the node (plus a system notification when permitted).
- **Keyboard shortcuts cheat sheet** (`?` or the Shortcuts button in Settings).
- **Localized dialogs** — confirmation prompts, recovery prompt and import collision dialog follow the interface language.

### Export and import

- **Vector multi-page PDF** export: the scheme is exported as vector SVG tiled onto A4 pages in auto, portrait or landscape orientation. Raster fallback remains for very large schemes.
- **PNG export scale:** 1×–4× (clamped to 16000 px on the longest side).
- **New import formats:** Markdown outlines (`.md`), OPML (`.opml`) and FreeMind (`.mm`), in addition to JSON. Headings, nested lists, checklists, notes, statuses and `#tags` are mapped to categories, topics and tasks.

### AI assistant

- **API key handled by the main process** and encrypted with the OS safe storage (`safeStorage`); the key is never kept in renderer settings.
- **Streaming responses** with a Stop button, a 120-second timeout/abort, and the request is aborted if the dialog is closed.
- **Test connection** button that checks the endpoint and whether the configured model is available.
- **Insert results:** generated ideas, expansions and connections can be inserted into the scheme as nodes.

### Accessibility and interface

- Full keyboard navigation: the canvas can be focused, selected nodes can be moved with the arrow keys, tool shortcuts (`V C T D A L`, `F`, `G`), command palette with arrow keys/Enter/Escape, focus-trapped modals and keyboard-navigable context menus.
- Visible focus outlines, skip link, `aria-live` status announcements, ARIA labels on toolbar and canvas, and reduced-motion support.
- Redesigned Settings drawer with language, theme, grid style, AI settings, backup buttons, data folder, version and shortcuts.

### Bug fixes

- Ctrl/Cmd+S, Ctrl/Cmd+K and Ctrl/Cmd+F now also work while typing in an input field.
- Closing a dialog with Esc or a backdrop click correctly cancels confirm, session-recovery and import-collision prompts (no dangling promises).
- SSE streaming flushes the trailing data line and UTF-8 decoder remainder at end of stream.
- **Upgrade from v1.0.1 — AI key is migrated:** the plaintext `ai.apiKey` from a v1.0.1 `settings.json` is moved into the OS safe storage (`settings/ai-key.bin`) on first launch instead of being discarded; the key is removed from `settings.json`.
- **Restoring a data backup replaces data:** importing a ZIP backup now replaces the current `projects`, `settings`, `backups` and `cache` contents with the archive contents, so projects created after the backup are not left behind.
- **AI errors are reported correctly:** a request timeout or server error is shown as a localized error instead of "cancelled" or "export failed", and SSE streams served without a `text/event-stream` content type are still parsed.
- **Insert description status:** inserting an AI-generated description now reports that the description was added.

## Features

- Idea maps: categories, topics, descriptions, attachments (images and videos), and connections.
- Nested workspaces, navigation, and search.
- Tags, status, priority, checklists, and deadlines.
- Layouts: tree, radial, and cloud.
- Groups, minimap, and branch collapsing.
- Group context menu: rename, change color, ungroup, and delete.
- Change history with rollback, backups, and session recovery.
- Export to PNG, SVG, PDF, Markdown, and JSON, including individual branches.
- Import from JSON, Markdown, OPML, and FreeMind.
- Localization: Ukrainian, Russian, and English.
- Dark and light themes.
- Portable data storage and fully offline operation (AI assistant is optional and uses your own endpoint).

## What's New in v1.0.1

### Bug Fixes

- **Groups — full context menu:** Right-clicking a group now opens a context menu with the options Rename, Change Color, Ungroup, and Delete. Previously, it incorrectly opened the Add Node menu.
- **Groups — context menu event handling:** The canvas now correctly passes the detected group along with the node and connection to the context menu event handler in `app.js`.
- **Filters reset when opening another project:** Status and priority filters are now reset when switching projects. Previously, filters from the previous project could hide nodes in the newly opened project.
- **Grid snapping — indicator position:** The snap indicator is now calculated using the correct snapped position (`startPos + delta → snap`) instead of the current unsnapped position.
- **Duplicate `importProject` function removed:** One of the duplicate functions incorrectly performed an export instead of an import. Only the correct implementation remains.
