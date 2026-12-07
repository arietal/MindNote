# Design Notes

## Architecture layers

- HTML client is pure: no platform assumptions.
- Node server serves static files and exposes read/write endpoints for the JSON store.
- Host (Android WebView, browser, iPad) is interchangeable.
- Android-specific hooks (file picker, back-button) become capability probes checked at startup.

## Node.js Mobile

- Embedded Node runtime inside the APK. No Termux dependency.
- Spawned from Kotlin, listens on localhost.
- Foreground service keeps it alive.
- Same Express routes run on Android and Linux.

## Stylus bridging

- Android: WebView captures MotionEvent, forwards pressure/tilt as structured messages.
- Desktop Wacom: PointerEvent exposes pressure and tiltX/tiltY natively.
- iPad: Safari PointerEvents for Apple Pencil.
- Client never asks whether it's talking to a phone or desktop; it receives stroke data with pressure attached.

## Schema versioning

- Top-level `schemaVersion` integer.
- Migrations are pure functions chained in order.
- Server can refuse to serve a file it can't migrate.

## Concurrency

- Software transactional memory.
- Each action (add node, move node, toggle fold, finish stroke) is a transaction declaring its read/write set.
- Server checks for overlap at commit. Conflicting transaction is retried or bounced with a reason.
- Live updates via websocket push committed transactions.
- Conflict policy per action type: stroke finishing can merge; two renames of the same node reject.

## Rendering

- Compile-then-mount. Layout is a pure function over the JSON tree producing a position map.
- Only nodes intersecting the viewport plus buffer zone are mounted into the DOM.
- Viewport-stable: recompute and animate only what intersects the viewport. Canvas grows in data but scroll offset stays put.
- Estimation for large maps: exact pass on visible region, approximate the rest with bounding boxes. Refine on the way in.
- Minimap: bin nodes into a coarse grid, draw density. Cache the binned grid; recompute only on tree structure change.

## Node types (v1)

- normal, floating, cloud, data, matrix, day
- floating: x, y
- cloud: shape, fill, border, wallpaper, manual size flag
- data: value, type
- matrix: rows-group, columns-group IDs
- day: date property

## References

- Hard: child IDs in parent's list.
- Soft: name-based strings, resolved at load, broken flag if target missing.

## Ink

- Stored per board node as SVG string, separate from body HTML.

## Templates

- Saved subgraphs with template ID and instances list linking copies back to source.
