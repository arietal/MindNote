# MindMap Stylus — Design Discussion (pending after current debugging)

**Status:** Parked. Resume after current debugging of the existing design is complete.

## Immediate next steps (before this design)
- Finish debugging current HTML/JS mindmap behavior (reflow, unroll/re-roll animation, button positioning, etc.).
- Dev workflow: Android app with reload button that loads `mindmap.html` from Downloads (`/sdcard/Download/mindmap.html` or equivalent). HTML is the trusted shell; it loads map data separately.
- Separate concerns: HTML/JS container (app shell) vs. JSON map data.

## Core architecture direction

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

### Rules engine (Outlook-style)
- Declarative condition + action, evaluated on events (node created, checkbox flipped, date passed, due date hit, etc.).
- Actions: move, tag, set context, trigger formula, notify, etc.
- No scripting against app internals (unlike old FreePlane).
- Example: when due date passes and still unchecked → move under Overdue cloud + tag urgent.

### Logging / long-term use (30+ years of mind mapping experience)
- Activity logging while developing (predecessor to agent sessions).
- Easy context switch by reviewing last steps of a branch.
- Density problem over time: relevant vs. noise. Need folding, filtering, archiving, per-entry half-life / awareness gradient (pinned / promoted / deep log).
- Monthly spine + “Done” subfolder as manual retention policy; automate the sweep.
- Cross-node links for findability.
- Dogfooding: move design and plans of this app itself into a map managed by the app.

### Other notes
- FreePlane/FreeMind as historical reference (scriptable but old and high maintenance).
- Goal: far more automated, less menial labor to maintain the map.
- Bootstrapping / eat-your-own-dogfood approach.
- Multiple agents (one per task) can each retain context; shared map provides cross-branch visibility.

## Parked until current debugging is finished
Once the current HTML/JS behavior is solid and the HTML/JSON split + reload workflow is in place, resume here. The design discussion can be pasted back into the chat from this file.
