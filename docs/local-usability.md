# Local usability backlog

The current priority is making the local editor dependable for daily use. Shared storage and collaboration can follow once that workflow is solid.

## Editing and layout

- [x] Keep existing and new ink visible over custom node-body backgrounds in the regular editor. Verify that ink also appears after leaving annotation mode and reopening a JMM.
- [x] Keep the node menu's Pill shape, Share, and Background submenus above their parent, including near viewport edges.
- [x] Pan the map while resizing an unrolled body near the bottom or right viewport edge. Keep the resize handle accessible as the body grows.
- [x] Right-align newly inserted checked siblings on the left after the first layout pass, including when the second sibling has a different title width.
- [x] Open the floating-node menu with a long press or right-click on empty canvas space or below the text in the body editor. Open the child and sibling menus with either gesture on `+` and `*`.

## Formulas

- [x] Show the function signature, arguments, and examples while typing a call, browsing suggestions, or reopening a formula.
- [x] Show the source formula when the user hovers over its evaluated value with a mouse or a hover-capable stylus.
- [x] Make suggestions work for both function names and variables. Up and Down select a suggestion, and Enter accepts it while the list is active. Keep the existing Enter behavior within formulas and after a completed formula when the list is closed.

## Attachments and document nodes

- [x] Offer attachment nodes in the map's child, sibling, and floating-node menus. In the body editor, the toolbar uses the saved caret and the long-press menu uses the saved press location. Both create floating attachment nodes. Keep existing attachment chips readable and save embedded files in the JMM archive.
- [x] Create image nodes from the map and body creation menus. Show a raster image preview in the node and use the usual node controls for selection, movement, resizing, naming, and shape. Existing inline images remain usable.
- [x] Show embedded PDFs in the MindNote reader. Browse and annotate their pages in the app and save a copy with annotations. Other attachment types keep their file cards and attachment actions.
- [x] Add **Crop image** to the image node's three-dot menu. Show the full original with four corner handles around the retained area and a translucent white wash over the excluded area. Keep the original file available and offer export of the cropped result.
- [x] Keep node ink out of image-only exports. Include the displayed image and its annotations in a PDF export of the node.
- [x] Show a **Move**, **Copy**, **Link**, or **Shadow** menu after a reparenting drop for all node types, including images, documents, and branches with descendants. Offer it at each drop zone. A title drop, including the visible full-screen title, puts the result in the note's branch. A sibling gap specifies the order. A body drop puts it on the body's canvas. Dismissing the menu leaves the source in place.
- [x] Make **Move** relocate the original, **Copy** create an independent node, **Link** create a reference that opens the source, and **Shadow** show a live view with the existing shadow border and its own local position and size.
- [x] Put **Go to source** in existing shadow node menus and prevent direct shadow chains, including cycles in imported shadow references.
- [x] Offer **Move**, **Copy**, and **Link** when dropping a shadow. Keep live shadow references pointing directly to an original node and check for loops when placing nodes in a branch or body.
- [x] Keep floating objects below written content in rich-text bodies. Let users scroll down to reach them when the body is too short. Canvas bodies keep free placement, and ink can still overlay the note deliberately.

Attachments use the existing JMM asset storage and Android document picker. The map buttons add attachment nodes to the hierarchy. The body editor adds floating attachment nodes inside the note. When a floating object would cover text, it moves below the last written line. The node retains its own controls and stays in the same body.

## Canvas bodies and node appearance

- [x] Give Canvas bodies an independent viewport. Drag blank space to pan and use the wheel to zoom. Keep the inner viewport in the local layout for that map.
- [x] Add a **Text label** floating node with a hidden title. The rolled state shows roughly a line and a half of the body, and the node menu can show or edit its title later.
- [x] Keep the existing frame shapes and offer an optional frame shadow. Save appearance in the map.
- [x] Use aligned icons and labels in the node menu, its shape and share submenus, creation and insertion menus, attachment actions, cloud and background menus, and the table cell menu.

## Edges

- [x] Give connections and their labels a selectable, touch-friendly hit area. Store edge labels and appearance in the map.
- [x] Offer solid, dashed, dotted, and dash-dot strokes, with adjustable color, width, and taper.
- [x] Offer separately sized start and end markers, including open arrows, hollow triangles, hollow or filled diamonds, and circles.
- [x] Offer straight, automatic, and manually routed paths. Manual routes can be angular or use draggable spline points. Right-click or long-press the edge or a point to manage points.
- [x] Keep manual points relative to the endpoint nodes during reflow. Route automatic edges around unrelated nodes where possible, allowing crossings between edges.

Edge labels and styles are map data. Manual control points are stored relative to the connection endpoints. Automatic routing looks for a path around nearby node frames when a direct route is blocked.

## Annotation selection and shapes

- [x] Give rectangle, lasso, and brush selection a shared choice between whole objects and the ink covered by the selection. A tap also selects ink under the pointer. Hit-test the visible ink, including stroke width and erased regions. The selectable set consists of annotations on the current editing surface.
- [x] Move, resize, rotate, or delete the selection. Offer color, thickness, and opacity controls, with undo for each edit.
- [x] Let an active stylus take over from an unfinished touch stroke. Keep rejecting the held palm while the pen lifts between strokes. Resume touch drawing after both are off the surface.
- [ ] Expose shape-specific parameters, such as the selected arrow's head, body fill, and direction.
- [x] Use one Shapes button for drawing. The initial picker includes Rectangle, Circle, Ellipse, Triangle, Diamond, Line, and Arrow. Reversing the drawing drag updates the shape before release.
- [ ] Extend the picker with trapezoids, hexagons, pies, stars, outlined and filled block arrows, speech bubbles, and speech clouds. Add user-drawn outlines with straight or spline segments and editable control points.
- [ ] For text-bearing shapes, reuse the floating node and TipTap body. Use the shape outline as the node frame, with a text area sized to fit the interior. The resulting object follows the existing node placement, editing, and selection rules.

## Formula-driven dimensions and 3D modeling

Create a **3D Model** node in the map or from the **+** menu in a body. Drag the preview to rotate the model around its center of mass using the current screen axes. Start both fingers on the preview to twist the model at the current map zoom. Double-tap the preview or use **3D modeling** to open the editor.

Use **Pointer** to select a solid and then tap its face, or choose a named work plane from **Model tools**. Sketch keeps the current view orientation. Use Top view to look directly at the drawing plane. Drag the view to orbit and scroll or pinch to zoom. Start a circle or centered rectangle at its center and drag outward. Start a corner rectangle at one corner and drag to the opposite corner. Drag a circle’s outline or a rectangle’s edges and corners to resize it. Drag the center handle to move a centered sketch.

Tap the radius or an edge length on the sketch to enter a precise value. The two opposite edges of a rectangle share one dimension. Dimension fields accept lengths in mm, cm, m, in, and ft, plus inputs like `$Width` and `=2*$Width`. MindNote reevaluates the saved expressions when map values change.

Extrude a blue solid or a red cutter. A fixed-depth cutter affects earlier features in the model order. Reorder features under **Solids and coordinates** to change which material is present when it cuts. **Through all** extends the cut along its path and includes later solids. The anchor determines which solid the cutter moves with. Use **Unanchor** under **Solids and coordinates** to move it independently. **Edit sketch** reopens the plane in the extrusion’s current orientation.

Use **Sketch options** to join lines, three-point arcs, or splines with two control points. Drag a spline’s square handles to reshape it, even while you’re still placing points. **Undo** and **Redo** step through taps and drags while you edit the path. Tap the start point to close the sketch or use **Close with line**. Under **Extrude profile**, choose **Revolve**, select a straight edge or a sketch axis, and enter start and stop angles.

Use **Save sketch** to keep a profile flat on its sketch plane. Open it from **Solids and coordinates** to edit or extrude it later. **Done** also saves a new flat sketch.

To sweep a circle, choose **Sweep along path** under **Extrude profile** and pick one of the two perpendicular path planes. The circle stays visible while you draw connected lines or splines from its center. Tap **Save path** to keep the path as its own sketch, or **Use path** to continue to extrusion. Use **Saved path** to choose a compatible open path when you return to the circle. Maps with saved flat sketches use JMM schema 6 and open in MindNote 1.0.77 or later.

A new sweep keeps the circle and path as editable sketches. Select the sweep under **Solids and coordinates**, then choose **Edit circle** or **Edit path**. Tap **Save sketch** or **Done** to rebuild the solid. The path start stays at the circle center, and the first control point slides along the perpendicular. To link a sweep made before 1.0.78, open **Edit sketch → Extrude profile**, choose a **Saved path**, and tap **Apply sketch**. Linked sweeps use JMM schema 7 and require MindNote 1.0.78 or later.

Drag a move arrow along an axis. The handles start at the solid center and follow the work-plane axes. Tap a rotation ring to show its angle controls, including ±5° and ±90° steps. The angle and distance fields accept exact numbers and formulas.

To shade a solid, select it under **Solids and coordinates** and open its **Appearance** fields. Choose Matte, Satin, Glossy, or Metal and use the color picker or enter a hex color. Tap **Apply changes** or **Done**. The finish and color travel with the solid in the JMM.

**Import STL** offers a unit conversion or a custom longest side. JMM saves keep the original STL alongside editable sketches, formulas, and live cutters. Legacy Canvas models open as embedded 3D Model nodes at their saved offsets.

## Slicing and model exchange

**Equal slices** divides a dimension into pieces by count. **From picked faces** adds cuts from planes on the original solid, each with its own width and gap. Choose **Offset pieces** to move pieces apart or **Cut gaps** to remove material while preserving the model’s footprint. Counts, widths, and gaps can use formulas. Use **Export STL** in the workbench to save the whole model or selected solid.

## Editor and properties controls

- [x] Reuse the font face and numeric font size controls in the Aa menu and Node properties, with the current choices visible in both places. Keep precise custom sizes available for automatic branch title sizing.
- [ ] Give menu-like property dropdowns an icon and left-aligned label for each choice, with the selected choice visible. Start with node layout and edge geometry and styling.
- [ ] Add an offline emoji picker to the text toolbar using Unicode's published emoji data. Insert standard Unicode at the caret using the current text size.
