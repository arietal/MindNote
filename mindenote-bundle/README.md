# MindeNote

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
