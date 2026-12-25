# MindNote

Stylus-first mind map with handwritten annotation, rich text nodes, and a portable HTML client.

## Architecture

- **Client**: single HTML file (`client/mindmap.html`) with TipTap editor, rendered in a WebView or browser.
- **Server**: Node.js (`server/`) serving the HTML and JSON document store via REST.
- **Data**: JSON document with schema versioning and chained migrations (`schema/`).

## Platforms

- Android (WebView + Node.js Mobile) — `platforms/android/`
- Desktop (browser or Electron/Tauri) — `platforms/desktop/`
- iPad (Capacitor or Swift shell, server on network) — `platforms/ios/`

## Concurrency

Software transactional memory. Each action is a transaction declaring its read/write set. Conflicting commits are rejected or retried. Live updates via websocket.

## Rendering

Compile-then-mount. Layout is a pure function over the JSON tree producing a position map. Only nodes intersecting the viewport plus buffer zone are mounted into the DOM. Minimap uses a cached binned density grid.

## Schema versioning

Documents carry a top-level `schemaVersion`. Migrations are pure functions chained in order (`v1→v2`, `v2→v3`). The loader runs every step up to the current version before rendering.

## JMM files

New `.jmm` saves are ZIP archives with `map.json` at the root and embedded files under `assets/`. The map's `archiveVersion` is `1`, its `assets` object maps archive paths to MIME types, and image and attachment references use those paths. Embedded images and document attachments remain available offline. HTTP and HTTPS image links remain external. The map UUID continues to identify each client's saved layout.

Long-press or right-click empty space on the map or below the text in a body editor to make a floating node at that spot. The same gesture on the map's **+** or **\*** buttons opens the child or sibling menu. Choose **Image** for a node with an image preview. The body editor's **Attachment** action creates a floating attachment near the saved caret.

MindNote saves JMM through Android's document picker as `application/vnd.mindmap.jmm`. It also opens files that providers label as ZIP, binary, or legacy JSON. The importer limits archives and their total expanded contents to 64 MiB, map metadata to 16 MiB, and individual assets to 32 MiB.

On Android, **Open attachment** opens an embedded document in an installed viewer using a temporary, read-only copy from MindNote's private cache. **Save attachment** exports a separate copy to a location you choose.

**Edit attachment** sends a private working copy to an Android app that can edit the file in place. Save and close the document in that app to apply the edits to the attachment in MindNote. Save the JMM to write the updated attachment into the archive.
