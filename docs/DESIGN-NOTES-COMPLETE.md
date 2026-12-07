# MindeNote — Design Notes (Voice Sessions + Chat)

Collected from the voice design discussion and subsequent chat. Parked items are marked.

---

## Status Check (as of late Nov 2026)

**Implemented:**
- Cloud-as-board (auto-grow, manual stretch as minimum)
- Floating nodes via long-press type picker
- Named nodes ($ variables)
- Equals-sign formula mode (storage only, no execution yet)
- Slash menus (respect formula context)
- Templates
- Capture-and-promote loop (board→node, body→subnode)
- Cloud wallpaper (tile/stretch)
- Ink system (stylus palm rejection, color/width/style, stored highlighter transparency, multiply blend on whole layer, median+Gaussian smoothing, undo/redo, session persistence, preview SVG)
- Board resize/drag
- Paper styles (visual only)
- Pressure-tapered strokes
- Annotation clipped to boards
- GPU positioning (visible-node threshold ~80)
- Co-animated select/unselect
- Transitionend-driven reflow
- Fade-in for new nodes
- Lucide icon buttons
- Light mode
- Accessibility ratios verified
- Syntax check before builds

**Not implemented (deferred):**
- Formula execution engine
- Progress bar + summarize-children rendering
- Cross-node references in formulas
- Table cells pulling live named-node values
- Date-based functions
- Task tracking/monitoring
- Image-as-wallpaper import
- Map-level ink outside boards
- Dashed-link on promoted body subnodes
- Query nodes, table nodes, GTD views, timeline view
- Outline-to-document expansion
- LaTeX/LyX export
- Multi-page bodies
- Cross-page references
- Handwriting search
- Sync without stroke loss

---

## Core Architecture

### Map as object
- Treat the map as a pure JSON object (nodes, edges, metadata, ink blobs, etc.).
- HTML/JS is the viewer/editor shell only.
- Enables offline validation, transforms, diffs, rules, and testing without the WebView/Android container.

### Git as backbone
- Private GitHub repo (or local Git) for version control and sync.
- Map JSON + assets live in the working tree.
- Local commits on a branch; push when ready.
- Auto-save = ephemeral rolling buffer (crash recovery only).
- Manual save = real revision with required commit message (becomes Git commit message).
- Compression via Git packs; easy rollback via checkout of any revision.
- External tools (including AI agents) can read/write the JSON and commit through the same flow.

### Versioning & compare / merge
- Map manager becomes a version browser (folder per map + timestamped revisions underneath).
- Compare view (same engine for local backup vs. current, or my version vs. theirs):
  - Added nodes: green
  - Removed: red + strikethrough
  - Modified: amber
  - Reparent: shown in both places with dashed link
- Accept/reject per change (node-level first; later per-field / per-cell).
- Bulk actions for obvious cases.
- Stage granularity: v1 whole-node, v2 per-field, v3 cell/schema-cascade.
- Wikimedia-style revision model: each revision has ID, parent pointer, timestamp, author.
- Automated conflict resolution only for compatible cases; otherwise land in compare queue.
- Dangling references (deleted node still referenced by formula, wiki link, table cell, etc.) flagged on load/merge with type-specific repair options.

### Recovery & safety
- Write-ahead log + checkpoints on SD card (outside app private dir so uninstall doesn't wipe them).
- Periodic timestamped full exports to Backups folder.
- Cloud mirror for the design map.
- Three copies, two media, one off-device.
- Synchronous write-ahead for critical maps (design map).
- Ink strokes stored as opaque blobs (Git stores but does not meaningfully diff); OCR text is the diffable/searchable layer.

---

## Rules Engine (Outlook-style)

- Declarative condition + action, evaluated on events (node created, checkbox flipped, date passed, due date hit, etc.).
- Actions: move, tag, set context, trigger formula, notify, etc.
- No scripting against app internals (unlike old FreePlane).
- Example: when due date passes and still unchecked → move under Overdue cloud + tag urgent.

---

## Logging / Long-term Use

- Activity logging while developing (predecessor to agent sessions).
- Easy context switch by reviewing last steps of a branch.
- Density problem over time: relevant vs. noise. Need folding, filtering, archiving, per-entry half-life / awareness gradient (pinned / promoted / deep log).
- Monthly spine + "Done" subfolder as manual retention policy; automate the sweep.
- Cross-node links for findability.
- Dogfooding: move design and plans of this app itself into a map managed by the app.

---

## Node Types & Features

### Board / Cloud as canvas
- Cloud grows to contain branch; can be stretched as minimum size.
- Board area is a writing surface for ink (stylus).
- Annotation clipped to board bounds.
- Board can have wallpaper (image, tile or stretch).
- Paper styles (lines, boxed) as visual only.
- Resize handle at bottom-right (right-placed) or bottom-left (left-placed).
- When board root is folded, appears as cloud of single node.
- Nested clouds supported.
- Sibling nodes of board stay outside board area.

### Floating nodes
- Absolutely positioned, not in hierarchical flow.
- Created via long-press on +/* buttons with type picker.
- Can be placed anywhere; useful for seating arrangements, freeform layouts.

### Formulas
- Title starting with `=` enters formula mode.
- Display calculated value; edit shows formula.
- Reference syntax: `$var` for named node, `$var:1` for first-level children, `$var:2` depth 2, `$var:2:4` depths 2-4, `*` for upto/from.
- Cross-node references via named nodes.
- Table cells can pull live values from named nodes (future).

### Slash menus
- `/` at start of paragraph opens function menu (no word starts with slash).
- Context-aware: in formula (preceded by `=`) behaves differently.
- Can insert functions, active tables, other structured content.

### Templates
- Create node or subgraph from template.
- Template ID and instances list linking copies back to source.

### Capture-and-promote
- Select part of board ink → convert to node (empty annotated node, then manually adjust).
- Inside node body: capture part of annotation/text → convert to subnode linked to parent.

### Named nodes
- Global scope name (prefixed `$` in UI, stored without).
- Used for formula references and cross-node links.
- Settings dialog for variable name, checkbox enable, progress bar, summarize-children.

### Checkboxes / Tasks
- Clickable checkbox left of title (hollow box with shadow + green check).
- In-progress state for nodes with checked/in-progress children.
- Priorities.
- Timed items with calendar integration and reminders.
- Summary nodes (auto-generated for now).

### Query nodes
- Body contains query string; result replaces body on accept.
- Shadow view option: results rendered as children with dotted frames and dash-dot edges.
- Shadow is a view of the same source; edits reflect in source.
- Separate fold/unroll state for shadow.
- Query tracked for updates; only recompute when filters change.
- Link edges to referenced nodes if not direct children.
- Different colors for different link edge types (query, reference, etc.).

### Join / multi-parent
- Hard edges are directed (parent-child); cannot create cycles.
- Soft edges (cross-node links) can create cycles; ignored for layout.
- Many-to-many via hard edges between neighboring nodes.
- Drag to reparent; drag to reorder among siblings.
- Drop zone between siblings shows dashed line.

### Layout
- Hierarchical with left/right of root independently balanced (not top-aligned).
- Subgraph area collectively and recursively on node's side of parent.
- Board treated as large node; recursive layout inside board area.
- Board area boundaries are zones other nodes cannot overlap.
- Force-directed and spectral explored but not production.
- Walker algorithm tried; reverted to custom hierarchical.
- Nodes reflow on size change (unroll, edit, resize).
- Root stays put; others reflow relative to it.
- Map pans so the node affecting reflow stays in place.

### Ink / Annotation
- Per-node annotation layer (transparent); tree mirrors node structure.
- Hide/show layer per node; hidden layers reject edits.
- Stylus: palm rejection when stylus active; finger for menus/selection/pan.
- Two-finger pan/zoom always.
- Pressure sensitivity: width adjusted relative to pressure at pen position (not accumulated).
- Highlighter: semi-transparent, multiply blend, width/alpha/color sub-toolbar.
- Undo/redo for annotations.
- Light smoothing (median + Gaussian).
- Stored as SVG; preview uses same.
- Annotation toolbar: pen styles, color (rainbow ball), width, line type, lasso, eraser, cut/copy/paste.
- Toolbars hierarchical: closing parent closes sub-toolbars.
- Selected option highlighted.

### Editor (TipTap)
- Title (one-line rich text) and body (multi-line).
- Double-click title edits title; double-click body edits body.
- Roll-up/roll-down on title bar (square unfilled = unroll, horizontal line = roll).
- Pill overlaps top of body frame (title bar look).
- Resize handle on body, not title.
- Scrollbars on body when clipped.
- Dragging/movement/reparenting only via title bar.
- Maximize button (4 diagonal arrows) for fullscreen; arrows point inward when maximized.
- Keyboard show/hide adjusts maximized size.
- Toolbar: B/I/U (stateful), H1-4, font (A button opens dialog for typeface/size/color/bg), alignment (horizontal + vertical), table controls (only when in table), link, undo/redo, annotate.
- Table: insert/delete row/col, seed with &nbsp; or better min size, row/col resize handles (50% translucent, only when editing).
- Links: title + URL; edit existing link under cursor; dialog for paste URL or link to device document.
- Node references from content create dashed directed edges; click edge shows source/target menu; pan to choice.
- WYSIWYG is live rich text, not markdown preview.
- Preview uses TipTap read-only or cached bitmap; must match editor.
- Empty lines: TipTap emits `<p><br></p>`; preview must handle.

### Multi-select
- Long-press on empty space starts rectangular selection.
- Touching nodes adds/removes from set.
- Click clear area cancels.
- Semi-transparent fill.
- Multi-select in same branch can create join/collect nodes (category nodes to the right).

### Folding
- Fold button only on nodes with children.
- Points in node direction when folded, down when unfolded.
- On left-placed nodes, fold button on right; on right-placed, on left.
- Folding hides children edges and annotations.
- Folding a node whose descendant is selected moves selection to folded node.
- Graph contracts on fold.
- Fold queries / unfold queries (one level deep, named).
- Views: query defines set of nodes exposed when unfolded; edges are cross-node style; visual replication of same object in original place and view; edits local but update source.

### Buttons & UI
- + (add child) right of selected node; * (add sibling) below.
- Buttons only around selected node; retain size regardless of zoom.
- Root has no add-sibling button.
- 3-dot menu between title and roll button; opens popup with icons (cloud, checkbox, settings, delete, share, etc.).
- Popup right above the ... button; auto-close on outside click.
- Node creation menu (long-press +/*): type picker with icons + text; auto-close.
- Selection expands pill to fit buttons without covering +; reflow on expand/shrink complete (transitionend).
- Unselect (click empty) triggers reflow.
- New nodes fade in at final position (no flash at top-left).
- Sibling inserted after selected node (not at end of list).
- Children of left-placed nodes added on left.
- When node moved to other side of parent, descendants flip side at animation speed; edges stretch then reflow.

### Toolbar
- Top toolbar: pen (annotate), pointer (select), hand (pan), undo, redo.
- Annotation sub-toolbar when annotate active.
- Edit toolbar below top when editing.
- Toolbars use less height; light scheme.
- Icons only (Lucide).
- Stateful buttons (B/I/U) show pressed state.
- Tooltips on hover or long-press (except buttons with long-press actions).
- Independent horizontal pan of toolbar without moving map.
- Toolbar positioned adjacent below Android toolbar; does not scroll away on keyboard.

### Persistence & Reload
- HTML is trusted shell; loads map data separately (JSON).
- Android reload button loads latest mindmap.html from Downloads.
- Map data is separate file.
- Back button: from linked page or edit, goes back; from top map goes to explorer.
- Map explorer: categories, tags, folders, favorites.
- Nodes can link to maps; back button follows link stack.
- Cycle detection on map links.

### Export / Share
- Share action (classic icon) with submenu: markdown, PDF, etc.
- Nested notes export.
- LaTeX/LyX export (future).

### Performance
- Panning: draw map to buffer, WebGL/view on it; or native WebView scroll.
- Pinch zoom: center at midpoint of fingers; translate to WebView scroll.
- Viewport size ~1/3 screen extra in each direction, adjusted for zoom and layout changes.
- On load, root centered on screen.
- Folding must hide board background.
- Edges must be drawn while panning.
- Large maps: only mount nodes in viewport + buffer.
- Minimap: binned density grid, cached.

### Known issues (at time of notes)
- Board resize handle tracking.
- Formula node pill sizing (formula vs value).
- Left/right independent vertical balance.
- Query body update timing.
- Shadow view propagation beyond one level.
- Toolbar focus steal and state sync in dual-WebView.
- Initial centering of root.
- Board growth with grand-descendants.
- Annotation visibility after accept.
- Empty lines in preview vs editor.

---

## Future / Parked

- Formula execution engine (spine for everything else).
- Progress bar + summarize-children rendering.
- Cross-node references in formulas via named nodes.
- Table cells pulling live values from named nodes.
- Date-based functions, task tracking/monitoring.
- Image import as board wallpaper.
- Map-level ink outside boards.
- Dashed-link on promoted body subnodes.
- Query nodes, table nodes, GTD views, timeline view.
- Outline-to-document expansion with cursor across node boundaries.
- LaTeX/LyX export pipeline.
- Multi-page bodies (board as page unit, text boxes as positioned editors).
- Cross-page references via named nodes.
- Handwriting search, sync without stroke loss.
- Import (lossy) vs export (value) for LaTeX.
- Rules engine.
- Git-backed versioning with compare/merge UI.
- Map explorer with categories/tags/folders/favorites.
- Multi-agent context retention via shared map.

---

## Platform Notes

- Android: WebView + Node.js Mobile (embedded, foreground service). Stylus via MotionEvent bridge. Reload from Downloads.
- Desktop: browser or Electron/Tauri. Wacom via PointerEvent (pressure, tilt).
- iPad: Capacitor or Swift shell. Server on network (no Node.js Mobile for iOS). Safari PointerEvents for Apple Pencil. Re-verify visual viewport on keyboard.

---

## Dev Workflow

- HTML is the trusted shell; it loads map data (JSON) separately.
- Android app has reload button that loads updated HTML from Downloads without reinstalling APK.
- Separate concerns: HTML/JS container vs. JSON map data.
- Syntax check before builds.
- UI regression tests (Playwright) for every feature; run full suite on major changes.
- At least 3 different tests per feature (retroactive and future).

---

*End of collected design notes.*
