# MindNote

Stylus-first mind map with handwritten annotation, rich text nodes, and a portable HTML client.

## Run MindNote

Open the standalone HTML in `client/mindmap.html` directly in a browser for offline editing. The Android app hosts the same editor in a WebView and provides native file picking, attachment handling, and sharing. The repository also has a development server that can serve the HTML.

The built-in Demo opens with examples for tables, formulas, tasks, notes, ink, and 3D modeling. Unfold **Tables and formulas** to edit sample parts and suppliers and watch the reports update.

## Tables and formulas

Double-tap an editable body to work with its table. Drag the dotted handles at the left or top to reorder rows or columns. Use `*` at the bottom or right to append a row or column. New columns grow with their contents. Drag a resize grip to set a fixed width. Use **Table properties** to name a table and **Column properties** to name a column. A column can also get its name from its header, with spaces replaced by underscores.

A table variable returns a list of rows. Use **TABLE** to display that data as a read-only table. In a function call, the editor shows its signature, arguments, and examples. Hover over an evaluated formula to see its source.

```text
=TABLE(FILTER($parts, $parts.GETVALUE($_row, $Cost) >= 100, {keepHeader: true}), {headerRow: true})
=TABLE(LET($my_data = JOIN($parts, $suppliers, "Supplier_ID", "ID", {type: "full", order_by: "left.Cost", descending: true, keepHeader: true})), {headerRow: true})
=TABLE($my_data, {headerRow: true})
```

In a **FILTER** over a named table or JOIN result, `$_row` is the original one-based row number. `keepHeader` keeps the first row, and `headerRow` styles it in the display. **JOIN** matches rows by column name or one-based column number and supports inner, left, right, and full joins. It sorts in ascending order when you specify `order_by`. Set `descending` to true to reverse the sort. If both sides use the same column name, qualify it with `left.` or `right.`.

Use `=CHOICE(["Low","Medium","High"],"Medium")` as the whole formula in a pill or table cell to show a dropdown. A reference to the pill or cell returns its selected value. `=MULTIPLE_CHOICE(["Email","Chat","Review"],["Email"])` lets you select several options and returns their values as a list. Edit either formula to change its options or defaults. Older `CHOOSE` formulas still work. Square brackets create lists and can be nested, as in `=TABLE([["Part","Cost"],["Bolt",40]],{headerRow:true})`.

`DATE(2026, 12, 30)` creates a date that formulas can compare, sort, and pass through variables or table cells. `=NEXTDAY(LET($d, DATE(2026, 12, 30)), 2)` returns `2027-01-01`. Calendar functions use UTC and default to `TODAY()` where the date is optional. Month and year shifts use the last valid day in a shorter month. `DAYOFWEEK(date, [firstDay])` counts Sunday as 1 by default. Pass a weekday name or a number from 1 (Sunday) through 7 (Saturday) to start the week on a different day. `WEEKOFYEAR([date], [firstDay])` uses the same weekday argument. The week containing January 1 is week 1, and the chosen weekday starts week 2. `DATEDIFF(start, end)` counts signed calendar days, while `NOW()` includes the current time to the minute.

Use `CHILDREN()` for the current note’s direct children or `CHILDREN($branch)` for a named node’s children. In the Demo’s **Tree queries** note, `COLLECT(CHILDREN(),[GETVALUE($_,"title"),GETVALUE($_,"$owner")])` reads each child’s title and its own scoped owner. `FILTER` can keep selected children, and `CHILDREN($_)` descends another level. These queries include folded branches and return read-only node references.

The Demo’s **Query a saved join** note accesses the LET variable from another note. Its **Selected region** dropdown reads choices from the Region column in **Supplier regions**. The report follows the selection, and the selected value saves with the map. Saved JOIN and named-table FILTER results support GETVALUE, GETROW, and GETCOLUMN and can be inputs to another JOIN. Query rows can be identified by a unique name from the first column or by a one-based number, counting the heading when present.

```text
=$root.$reports.$my_data.GETVALUE("Bracket", "right.Name")
=TABLE(FILTER($root.$reports.$my_data, $root.$reports.$my_data.GETVALUE($_row, $Cost) >= 100, {keepHeader: true}), {headerRow: true})
```

## Multiple maps on one canvas

When the canvas has multiple maps, the bottom taskbar lists them. A dashed, shaded button represents a minimized map, and a blue highlight marks the map with the current selection. Hover over a button or press and hold it on a touchscreen to read the full map name. Tap the highlighted map to minimize it. Tap a minimized map to restore it, or tap another open map to bring its root into view. The root node menu also has a **Minimize map** action. If the map’s previous space is occupied, MindNote moves the restored map as a unit. The taskbar state is remembered with the canvas layout on this device.

## Calendar

Hold the child `+` button and choose **More → Calendar**. **Open calendar** opens the current month using the device’s date. Tap the month heading to jump directly to a month in any year. Use **Previous**, **Next**, and **Today** for quick navigation. **All months** opens the folded archive branch with the months you have visited.

Double-tap a day’s body to edit it like any note. A highlighted day number means the body contains something, including ink or objects outside the visible area. Drag a selected day’s resize handle to resize the whole month grid and keep month-wide ink aligned with the same days. Use **Month ink** to draw across days and **Layers** to organize and show or hide the month’s ink. Save a JMM archive to keep the day notes, grid size, and ink together.

Select a day and press **+** to open its event form. Enter a title, start time, duration, location, and notes. Saved events appear in the table above the day’s scrollable notes. Tap an event title to edit it or see its details. Empty tables leave the day number unhighlighted unless the day has other content.

Open **Calendars** to choose which external calendars are shown. Google Calendar uses separate read-only consent and caches viewed months on the device. On Android, **Connect Android calendar** enables the system calendar list and lets you choose a writable calendar and alert reminder in the event form. MindNote can update and delete the Android copies of linked events, and shows system edits from the last refresh.

## Matrix boards

Choose **Matrix** in **Node properties → Layout → Branch layout**. The node’s children become columns, and each column’s children become cards. Rows align across columns and expand for open note bodies and card subtrees. Drag a card by its pill into a column to move it in the tree. Drag a column heading left or right to reorder it, or use **Shift + Left/Right**.

Use **⋯ → Entry Form** on the board to enter a title and body and add the card to a column. Column headings use larger, bold, underlined text. Set pill colors on a column to give its cards a shared style. Cards that inherit their colors pick up their new column’s style as they move. The Demo’s **Kanban board** has Inbox, In Progress, Done, and Deferred columns. Its report uses `CHILDREN()` to read the current column order and card assignments.

## Notes, ink, and 3D

Select a note pill or body with one tap. Double-tap the body to edit text or annotate a Canvas, PDF, or image. Choose Pointer to select and move objects or navigate. Use **Layers** to organize ink, change visibility, and merge a shadow’s local annotation layer into its source when you want the markup to appear across views.

A **3D Model** node has an interactive preview and an editor for sketches, extrusions, sweeps, revolves, slices, edge finishing, mirrors, and linear repetition. The editor imports and exports STL. Numeric fields can use named variables or formulas.

## Map versions

JMM map metadata includes an app version and a schema version. MindNote checks compatibility on import and converts older content when needed, including legacy Canvas models and saved `^` power expressions. Use `**` or `POW` for powers in new formulas. `^` means XOR.

## JMM files

**My maps** can use a local store and a [Google Drive JMM store](docs/google-drive.md). Use **Transfer** to copy or move a map between them. Connected clients synchronize Drive maps and keep an offline working copy.

New `.jmm` saves are ZIP archives with `map.json` at the root and embedded files under `assets/`. The map's `archiveVersion` is `1`, its `assets` object maps archive paths to MIME types, and image and attachment references use those paths. Embedded images and document attachments remain available offline. HTTP and HTTPS image links remain external. The map UUID continues to identify each client's saved layout.

Long-press or right-click empty space on the map or below the text in a body editor to make a floating node at that spot. The same gesture on the map's **+** or **\*** buttons opens the child or sibling menu. Choose **Image** to take a photo, take a screenshot, or select a saved image. In the Android app, screenshots capture the current MindNote view. A browser that supports screen capture lets you pick a tab, window, or display. The body editor's **Attachment** action creates a floating attachment near the saved caret.

Select a node and press **Enter** to add a sibling after it or **Shift+Enter** to add one before it.

MindNote saves JMM through Android's document picker as `application/vnd.mindmap.jmm`. It also opens files that providers label as ZIP, binary, or legacy JSON. The importer limits archives and their total expanded contents to 64 MiB, map metadata to 16 MiB, and individual assets to 32 MiB.

On Android, **Open attachment** opens an embedded document in an installed viewer using a temporary, read-only copy from MindNote's private cache. **Save attachment** exports a separate copy to a location you choose.

**Edit attachment** sends a private working copy to an Android app that can edit the file in place. Save and close the document in that app to apply the edits to the attachment in MindNote. Save the JMM to write the updated attachment into the archive.
