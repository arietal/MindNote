import { Group, Matrix3, Matrix4, Mesh, Vector3 } from 'three';
import { STLExporter } from 'three/addons/exporters/STLExporter.js';
import { DEFAULT_VIEW_DIRECTION, evaluateModel, initializeGeometry, MAX_STL_BYTES, mergeStlSolids, motionFrame, motionInWorld, moveOrRotate,
  placementFields, placementInFrame, rigidFrame, rootFeatures, rotateAssembly, savedSweepPath, shapes, stlBounds,
  textExtrusionPreview, validateProfile } from './geometry.js';
import { makeViewport } from './viewport.js';
import { createModelPreview, orbitModelView } from './preview.js';
import { radiusSketch, sketchBasis, sketchOutline, sketchPlacement, sketchPlanes, sketchSettings, sketchTools, sweepSketchPlane } from './profiles.js';
import { MAX_PATH_SEGMENTS, arcEnd, pathTools, revolutionAxes, samePoint, sketchPathPoints } from './sketch-path.js';
import { lengthUnits, parseModelNumber, readModelValue, resolveModelDimensions, scaleSketchLength } from './dimensions.js';
import { DEFAULT_SOLID_COLOR, SOLID_MATERIALS } from './appearance.js';
import { editMeasuredSketch, sketchDimensionTargets, turnSketchLine } from './dimension-geometry.js';
import { cutterDimensionParameter, extrusionCorner, resizeSolidDimension, rotateMeasuredFeature, solidDimensionParameter, translateMeasuredFeature,
  turnAboutIntersection } from './dimension-edits.js';
import { consumedFeatures, featureDependencies, linearOffsets } from './linked-features.js';
import { cavityShaping, faceShaping as describeFaceShaping } from './face-shaping.js';
import { bindFeatureOrder, reorderFeatures } from './feature-order.js';
import { sliceProjection, worldSliceFace } from './slicer.js';
import { MAX_FINISH_EDGES } from './edge-treatment.js';
import { evaluateLabel, textContours } from './sketch-text.js';

const MAX_FEATURES = 64;
const STL_HEADER_BYTES = 84;
const STL_TRIANGLE_BYTES = 50;
const DEFAULT_PROFILE = [[-12, -10], [12, -10], [12, 10], [-12, 10]];
const DEFAULT_TRANSFORM = { position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] };
const WORKBENCH_ICONS = {
  center: 'M3 5h18v14H3zM9 12h6m-3-3v6',
  corner: 'M3 5h18v14H3zM3 10V5h5',
  circle: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 9h.1',
  ellipse: 'M3 12a9 6 0 1 0 18 0 9 6 0 1 0-18 0Zm9 0h.1',
  inscribed: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20ZM12 2l9 7-3 11H6L3 9Z',
  circumscribed: 'm12 2 10 7-4 12H6L2 9Zm0 5a6 6 0 1 0 0 12 6 6 0 1 0 0-12Z',
  text: 'M4 7V4h16v3M12 4v16m-4 0h8',
  centerArc: 'M4 18a8 8 0 0 1 16 0M12 18h.1',
  line: 'M5 19 19 5M4 20h.1m16-16h.1',
  arc: 'M4 18a8 8 0 0 1 16 0M4 18h.1m15.9 0h.1',
  spline: 'M3 18c6 0 2-12 9-12 6 0 4 12 9 12',
  disclosure: 'm7 10 5 5 5-5',
  extrude: 'm3 15 9 5 9-5v-6l-9 5-9-5v6m0-6 4-2m10 0 4 2M12 11V2m-3 3 3-3 3 3',
  move: 'M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3m14-6 3 3-3 3',
  rotate: 'M19 7a8 8 0 1 0 1 10m-1-15v5h-5',
  mirror: 'M12 3v18M9 6l-6 6 6 6zm6 0 6 6-6 6z',
  linear: 'M3 7h4v4H3zM10 7h4v4h-4zm7 0h4v4h-4zM4 17h16m-3-3 3 3-3 3',
  slicer: 'm4 8 8-4 8 4-8 4-8-4Zm0 4 8 4 8-4M4 16l8 4 8-4',
  fillet: 'M4 20V12a8 8 0 0 1 8-8h8M4 20h16V4',
  chamfer: 'M4 20v-8l8-8h8M4 20h16V4',
  saveSketch: 'M4 4h16v16H4zM8 12l3 3 5-6',
  import: 'M3 12v8h18v-8M12 3v12m-4-4 4 4 4-4',
  measure: 'm3 15 12-12 6 6L9 21zM7 11l2 2m2-6 2 2m2-6 2 2',
  solids: 'M4 5h4v4H4zm0 10h4v4H4zM12 7h8m-8 10h8',
  more: 'M4 12h.1m7.9 0h.1m7.9 0h.1',
  top: 'M4 4h16v16H4zM4 12h16M12 4v16',
  pointer: 'm5 3 14 10-7 1-3 7z'
};
const SKETCH_TOOL_KEY = 'mindnote-3d-sketch-tool';
const TRANSFORM_FIELDS = [
  { key: 'position', label: 'Position', suffix: '', unit: 'mm', min: -100000, max: 100000 },
  { key: 'rotation', label: 'Rotation', suffix: ' (°)', unit: 'deg', min: -36000, max: 36000 },
  { key: 'scale', label: 'Scale', suffix: '', unit: '', min: .001, max: 1000 }
];
let modelClipboard;

function drawToolIcon(item, key) {
  item.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="'
    + WORKBENCH_ICONS[key] + '"/></svg>';
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

function button(text, action, wire) {
  const control = element('button', text);
  control.type = 'button';
  if (wire) wire(control, action, () => !control.disabled);
  else control.addEventListener('click', action);
  return control;
}

function hasStlGeometry(result) {
  return !result?.invalid && !result?.sketch && !!result?.geometry.getAttribute('position').count;
}

function binaryStl(geometries) {
  const assembly = new Group();
  for (const geometry of geometries) assembly.add(new Mesh(geometry));
  const data = new STLExporter().parse(assembly, { binary: true });
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function cutDepthField(throughAll) {
  const input = element('select');
  for (const [value, label] of [['fixed', 'Fixed depth'], ['through', 'Through all']]) {
    const option = element('option', label);
    option.value = value;
    input.append(option);
  }
  input.value = throughAll ? 'through' : 'fixed';
  const field = element('label', 'Depth mode');
  field.append(input);
  return { input, field };
}

function readPoints(value) {
  return value.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line =>
    line.split(/\s*,\s*|\s+/).map(part => part.trim() ? Number(part) : NaN));
}

function formatPoints(points) {
  return points.map(point => point.join(', ')).join('\n');
}

export async function prepareModeler(wasmBytes) {
  const kernel = await initializeGeometry(wasmBytes);
  let renderPreview;
  const previews = () => renderPreview ??= createModelPreview(kernel);
  return {
    defaultViewDirection: DEFAULT_VIEW_DIRECTION,
    open: options => openWorkspace(kernel, options),
    preview: (model, decodeAsset, viewDirection, roll, centeredOrbit, wireframe, hideHiddenLines) =>
      previews().snapshot(model, decodeAsset, viewDirection, roll, centeredOrbit, wireframe, hideHiddenLines),
    beginView: (model, decodeAsset, wireframe, hideHiddenLines) => previews().beginView(model, decodeAsset, wireframe, hideHiddenLines),
    orbitModelView,
    resolveDimensions: resolveModelDimensions,
    beginRotation: (model, decodeAsset, viewDirection, wireframe, hideHiddenLines) =>
      previews().beginRotation(model, decodeAsset, viewDirection, wireframe, hideHiddenLines)
  };
}

function openWorkspace(kernel, options) {
  let model = options.getModel();
  let selected = model.solids.find(feature => feature.id === options.selected)?.id
    ?? rootFeatures(model).at(-1)?.id;
  let evaluation = new Map();
  let profileDraft = null;
  let drawing, measuring = false, dimensionBasis, sketchTool = 'center', sketchPlane = 'xy', importFile;
  let directExtrusion, faceShaping, sketchViewButton;
  let sketchButton, pointerButton, edgeButton, extrusionButton, saveSketchButton, workSurface;
  let activeTool = 'pointer', modeButtons = new Map(), operationPreview, mirrorDraft;
  const finishSelection = new Map();
  const finishInputs = { fillet: '2', chamfer: '1' };
  for (const mode of Object.keys(finishInputs)) {
    try { finishInputs[mode] = localStorage.getItem('mindnote-' + mode) || finishInputs[mode]; } catch {}
  }
  try {
    const lastTool = localStorage.getItem(SKETCH_TOOL_KEY);
    if (Object.hasOwn(sketchTools, lastTool) || Object.hasOwn(pathTools, lastTool)) sketchTool = lastTool;
  } catch {}
  let pendingEdit, pendingSliceFace;
  let transformInputs, transformDraft;
  const dialog = element('dialog');
  dialog.id = 'canvasModeler';
  dialog.classList.toggle('modeling-workbench', !!options.dedicated);
  dialog.setAttribute('aria-labelledby', 'canvasModelerTitle');

  const header = element('header');
  const title = element('h2', '3D modeling');
  title.id = 'canvasModelerTitle';
  const history = element('div');
  const undo = button('Undo', () => changeHistory('undo'), options.wireToolbarButton);
  const redo = button('Redo', () => changeHistory('redo'), options.wireToolbarButton);
  if (options.editable) {
    history.append(undo, redo);
  }
  header.append(title, history, button('Done', finishEditing, options.wireToolbarButton));

  const modelTools = element('div');
  modelTools.className = 'modeling-tools';
  const modelList = element('select');
  modelList.setAttribute('aria-label', '3D model');
  modelList.addEventListener('change', () =>
    options.chooseModel(modelList.value ? Number(modelList.value) : null, viewport.viewDirection()));
  const newModel = button('New model', () => options.chooseModel(null, viewport.viewDirection()));
  const removeModel = button('Remove model', () => options.removeModel());
  const rotateModel = button('Rotate model in 3D', showAssemblyRotation);
  modelTools.append(modelList);
  if (options.editable) modelTools.append(newModel, rotateModel, removeModel);

  const tools = element('div');
  tools.className = 'modeling-tools';
  const views = element('div');
  views.className = 'modeling-tools';
  const frame = element('div');
  frame.className = 'modeling-frame';
  const stage = element('div');
  stage.className = 'modeling-stage';
  const hint = element('p');
  hint.className = 'modeling-hint';
  const stagePanel = element('section');
  stagePanel.className = 'modeling-stage-panel';
  stagePanel.append(views, stage, hint);

  const panel = element('section');
  panel.className = 'modeling-panel';
  const list = element('ul');
  list.className = 'modeling-features';
  const cancelFeatureDrag = options.dedicated && options.editable && bindFeatureOrder(list, panel,
    (id, index, keyboard) => attempt(() => reorderFeature(id, index, keyboard))());
  const inspector = element('div');
  const status = element('p');
  const sheet = element('section');
  sheet.className = 'modeling-sheet';
  sheet.hidden = true;
  status.className = 'modeling-status';
  status.setAttribute('role', 'status');
  panel.append(element('h3', 'Solids'), list, inspector);
  frame.append(stagePanel, panel);
  dialog.append(header, modelTools, tools, status, frame, sheet);
  if (options.dedicated) {
    stagePanel.append(status);
    panel.hidden = true;
    views.hidden = true;
    tools.hidden = true;
  } else if (options.copyToNode) {
    modelTools.append(button('Copy to 3D node', () => {
      if (!model.solids.length) return;
      dialog.close();
      options.copyToNode();
    }));
  }
  dialog.addEventListener('keydown', event => {
    if (options.editable && (event.ctrlKey || event.metaKey) && !event.target.closest('input, textarea, select, [contenteditable]')) {
      const key = event.key.toLowerCase();
      if (key === 'c' || key === 'v') {
        event.preventDefault();
        attempt(key === 'c' ? copyObject : pasteObject)();
      }
    }
    if (event.key === 'Escape' && (cancelSlicePick() || cancelEdgeFinish() || endDirectExtrusion() || endMeasurement() || viewport.cancelSketch() ||
        viewport.cancelTransform())) event.preventDefault();
    event.stopPropagation();
  });
  options.attachFormulaAssist?.(dialog);
  document.body.append(dialog);
  dialog.showModal();
  document.addEventListener('keydown', handlePathHistoryKey, true);

  function handlePathHistoryKey(event) {
    // Touch toolbar actions can leave focus on the body even with the modal open.
    if (!dialog.open || !drawing?.path || !(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing ||
        event.target.closest?.('input, textarea, [contenteditable]')) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault();
    event.stopPropagation();
    changeHistory(key === 'y' || event.shiftKey ? 'redo' : 'undo');
  }

  function report(message, error = false) {
    status.textContent = message;
    status.classList.toggle('modeling-error', error);
  }

  function attempt(action) {
    return async () => {
      try {
        await action();
      } catch (error) {
        report(error.message || 'Could not update the model.', true);
      }
    };
  }

  function finishEditing() {
    viewport.cancelTransform();
    if (pendingEdit?.form.hasAttribute('data-sketch-label')) {
      const edit = pendingEdit;
      if (!sheet.hidden && sheet.contains(edit.form) && [...edit.baseline].some(([field, value]) => field.value !== value)) {
        if (!edit.form.reportValidity()) return;
        try { edit.apply(); }
        catch (error) { report(error.message, true); return; }
      }
      pendingEdit = null;
    }
    if (operationPreview) {
      try {
        applyEdgeFinish();
        dialog.close();
      } catch (error) {
        report(error.message || 'Could not finish the edge.', true);
      }
      return;
    }
    if (finishSelection.size) {
      report('Adjust the edge selection or cancel the preview before finishing.', true);
      return;
    }
    if (faceShaping) {
      if (applyFaceShaping()) dialog.close();
      return;
    }
    if (directExtrusion) {
      applyDirectExtrusion(true);
      return;
    }
    if (!savePlanarDraft()) return;
    if (drawing?.feature && drawing.feature.kind !== 'sketch' && drawing.dirty) {
      try {
        const extrusion = drawing.extrusion ??= makeExtrusionForm(drawing);
        if (!extrusion.form.reportValidity()) return;
        extrusion.apply();
      } catch (error) {
        report(error.message || 'Could not update the sketch.', true);
        return;
      }
    }
    const edit = pendingEdit;
    if (edit && [...edit.baseline].some(([field, value]) => field.value !== value)) {
      if (!edit.form.reportValidity()) return;
      try {
        edit.apply();
      } catch (error) {
        report(error.message || 'Could not update the model.', true);
        return;
      }
    }
    dialog.close();
  }

  const viewport = makeViewport(stage, {
    onPick(id) {
      const feature = model.solids.find(solid => solid.id === id);
      choose(id);
      if (activeTool === 'extrude' && feature?.kind === 'sketch' && !feature.construction) toggleExtrusion();
    },
    onPoint: point => {
      if (!profileDraft) return;
      const points = readPoints(profileDraft.value);
      if (points.length >= 128) return;
      profileDraft.value = formatPoints([...points, point]);
      updateSketch();
    },
    sketchControls: {
      wireButton: options.wireToolbarButton,
      onGeometry: changeSketchGeometry,
      onPathPoint: addPathPoint,
      onPathMove: movePathPoint,
      onDimension: { value: sketchDimensionText, change: changeSketchDimension },
      onError: error => report(error.message, true)
    },
    dimensionControls: {
      editable: options.editable,
      resolveEdit: resolveMeasurementEdit, onEdit: editMeasurement,
      onHint: report, onError: error => report(error.message, true),
      wireButton: options.wireToolbarButton
    },
    extrusionControls: { wireButton: options.wireToolbarButton, onError: error => report(error.message, true) },
    onTransform: previewTransform,
    onTransformEnd: finishTransform,
    onTransformControl: applyMotion,
    onEdge: toggleFinishEdge,
    distinct: options.dedicated,
    onSketchViewChange(top) { sketchViewButton?.setAttribute('aria-pressed', String(top)); },
    onSurface(plane, id, sketchNow, picking) {
      if (picking === 'extrude-face') { startFaceShaping(plane, id); return; }
      if (picking === 'mirror-face') { chooseMirrorFace(plane, id); return; }
      if (picking === 'slice-face') { pendingSliceFace?.(plane, id); return; }
      viewport.pickMode(null);
      workSurface = { plane, id };
      choose(id);
      viewport.workPlane(workSurface?.plane ?? sketchPlane, !!workSurface);
      if (sketchNow) beginSketch(plane, id);
      else report(id == null ? 'Work plane selected.' : 'Face selected. Choose Sketch to draw.');
    }
  });
  const directionButtons = ['orbit', 'top', 'front', 'right'].map(view =>
    button(view[0].toUpperCase() + view.slice(1), () => {
      if (!profileDraft) viewport.view(view);
    }));
  views.append(...directionButtons);
  if (!options.dedicated) views.append(wireframeButton(), hiddenLinesButton(), stlExportButton());
  const cancelSlicePlane = button('Cancel face pick', cancelSlicePick);
  cancelSlicePlane.hidden = true;
  views.append(button('Fit', () => viewport.view(undefined, true)), cancelSlicePlane);

  function wireframeButton() {
    const control = button('Wireframe', () => {
      options.setWireframe(!options.getWireframe());
      updateHistory();
      viewport.setWireframe(options.getWireframe(), options.getHideHiddenLines());
    });
    control.dataset.modelWireframe = '';
    control.setAttribute('aria-pressed', String(options.getWireframe()));
    control.disabled = !options.editable || !model.solids.length;
    return control;
  }

  function hiddenLinesButton() {
    const control = button('Hide hidden lines', () => {
      options.setHideHiddenLines(!options.getHideHiddenLines());
      updateHistory();
      viewport.setWireframe(options.getWireframe(), options.getHideHiddenLines());
    });
    control.dataset.modelHiddenLines = '';
    control.setAttribute('aria-pressed', String(options.getHideHiddenLines()));
    control.hidden = !options.getWireframe();
    control.disabled = !options.editable || !model.solids.length;
    return control;
  }

  function updateHint() {
    sketchButton?.setAttribute('aria-pressed', String(activeTool === 'sketch'));
    if (sketchButton && drawing?.path) drawToolIcon(sketchButton, drawing.tool);
    updateHistoryButtons();
    pointerButton?.setAttribute('aria-pressed', String(activeTool === 'pointer'));
    for (const [mode, control] of modeButtons) control.setAttribute('aria-pressed', String(activeTool === mode));
    edgeButton?.setAttribute('aria-pressed', String(!!measuring));
    if (sketchViewButton) {
      sketchViewButton.hidden = !drawing;
      sketchViewButton.setAttribute('aria-pressed', String(viewport.isSketchTop()));
    }
    if (saveSketchButton) {
      const label = drawing?.sweepOf ? 'Save path' : 'Save sketch';
      saveSketchButton.title = label;
      saveSketchButton.setAttribute('aria-label', label);
      saveSketchButton.hidden = !canSaveSketch(drawing);
    }
    if (extrusionButton) {
      const label = drawing?.sweepOf ? 'Use path' : 'Extrude profile';
      extrusionButton.title = label;
      extrusionButton.setAttribute('aria-label', label);
    }
    hint.textContent = drawing?.path ? pathHint(drawing)
      : drawing ? (drawing.complete
      ? (drawing.feature ? 'Drag to adjust or tap a dimension. Done applies the sketch.' : 'Adjust dimensions, save the sketch, or extrude.')
      : drawing.first ? (drawing.tool === 'text' ? 'Enter the label text.' : 'Drag outward or tap the second point.')
        : 'Tap to place the ' + sketchTools[drawing.tool].point + '. Drag to orbit.')
      : profileDraft ? 'Tap the XY grid to add points. Points snap to whole units.'
      : activeTool === 'move' ? 'Select an object and drag a move arrow.'
      : activeTool === 'rotate' ? 'Select an object and drag a rotation ring.'
        : 'Drag to orbit · Scroll or pinch to zoom · Right drag or two fingers to pan';
    for (const control of directionButtons) control.disabled = !!profileDraft;
  }

  function pathHint({ path, pending, tool, sweepOf, sweepStartDirection }) {
    if (sweepOf && path.segments.length && !pending.length) return 'Drag points to adjust, tap to extend, or choose Use path.';
    if (sweepStartDirection && !pending.length) return 'Drag points to adjust, tap to extend, or save the sketch.';
    if (sweepOf) return pathTools[tool].hints[pending.length];
    if (path.closed) return 'Drag sketch points to adjust. Use Extrude when ready.';
    if (!path.start) return tool === 'centerArc'
      ? pending.length ? 'Tap the start of the arc.' : 'Tap the center of the arc.'
      : 'Tap the start of the sketch.';
    const { hints, points } = pathTools[tool];
    const closing = path.segments.length && pending.length + 1 === points;
    return hints[pending.length] + (closing ? ' Tap the first point to close the outline.' : '');
  }

  function disposeEvaluation() {
    for (const result of evaluation.values()) result.geometry.dispose();
  }

  function saveModel(next, requiredId, verify) {
    if (next.solids.length > MAX_FEATURES) throw new Error('This model has reached its 64-feature limit.');
    const evaluated = evaluateModel(kernel, next, options.decodeAsset);
    try {
      const issue = evaluated.get(requiredId)?.invalid;
      if (issue) throw new Error(issue);
      verify?.(evaluated);
      options.commit(next);
    } catch (error) {
      evaluated.forEach(result => result.geometry.dispose());
      throw error;
    }
    disposeEvaluation();
    evaluation = evaluated;
    model = next;
  }

  function commit(next, id, message, fit = false, requiredId) {
    viewport.cancelTransform();
    saveModel(next, requiredId);
    endDirectExtrusion();
    endMeasurement();
    selected = id;
    profileDraft = null;
    drawing = null;
    if (options.dedicated) dismissSheet();
    refresh();
    if (fit) viewport.view(undefined, true);
    reportFeatureChange(id, message);
  }

  function reportFeatureChange(id, message) {
    const dependent = model.solids.find(feature => feature.sweep?.profileId && (feature.sweep.profileId === id || feature.sweep.pathId === id)
      && evaluation.get(feature.id)?.invalid);
    report(dependent ? dependent.name + ': ' + evaluation.get(dependent.id).invalid : message, !!dependent);
  }

  function canSaveSketch(draft) {
    return draft && (!draft.feature || draft.feature.kind === 'sketch') &&
      (draft.path ? draft.path.segments.length : draft.complete) &&
      (!draft.feature || draft.geometryDirty);
  }

  function planarFeature(draft, id) {
    const { feature, path, plane, unit, origin, size } = draft;
    const profile = path ? sketchPathPoints(path) : sketchOutline(draft);
    if (path?.closed !== false) validateProfile(profile);
    if (profile.some(point => point.some(value => !Number.isFinite(value) || Math.abs(value) > 100000))) {
      throw new Error('Keep sketch points within ±100000 units.');
    }
    const basis = sketchBasis(plane);
    const anchor = evaluation.get(draft.anchor)?.placement;
    const name = path ? path.closed ? 'Profile sketch' : 'Path sketch' : sketchTools[draft.tool].label + ' sketch';
    return { ...(feature ?? { id, kind: 'sketch', name, position: basis.origin.toArray(), rotation: basis.rotation,
      scale: basis.scale, anchor: anchor && { id: draft.anchor, frame: rigidFrame(anchor).toArray(), rigid: true } }),
      ...(draft.construction ? { construction: true } : {}),
      profile, sketch: path ? { tool: 'path', path, unit, inputs: {} }
        : { tool: draft.tool, origin, size, unit, inputs: draft.inputs, ...sketchSettings(draft) } };
  }

  function savePlanarDraft(explicit = false) {
    if (!drawing) return true;
    const drafts = (drawing.sweepOf ? [drawing.sweepOf, drawing] : [drawing, drawing.sweepPathDrawing]).filter(canSaveSketch);
    if (!drafts.length) return true;
    try {
      const solids = [...model.solids];
      let nextId = Math.max(0, ...solids.map(solid => solid.id)) + 1;
      let saved;
      for (const draft of drafts) {
        saved = planarFeature(draft, draft.feature?.id ?? nextId++);
        if (draft.feature) solids[solids.findIndex(solid => solid.id === saved.id)] = saved;
        else solids.push(saved);
      }
      if (solids.length > MAX_FEATURES) throw new Error('This model has reached its 64-feature limit.');
      commit({ solids }, saved.id, explicit ? 'Sketch saved on its plane.' : '');
      return true;
    } catch (error) {
      report(error.message || 'Could not save the sketch.', true);
      return false;
    }
  }

  function previewTransform(transform, moved) {
    const feature = model.solids.find(solid => solid.id === selected);
    if (feature.anchor) transform = placementInFrame(feature, transform, evaluation.get(feature.id)?.frame);
    transformDraft ??= {
      rotation: transformInputs.rotation.map(input => input.value),
      position: transformInputs.position.map(input => input.value)
    };
    if (!moved) transformInputs.rotation.forEach((input, axis) => { input.value = transform.rotation[axis]; });
    transformInputs.position.forEach((input, axis) => {
      const original = transformDraft.position[axis];
      const shift = transform.position[axis] - feature.position[axis];
      const value = readModelValue(original, options.evaluateDimension);
      input.value = Number.isFinite(value) && shift ? Number((value + shift).toFixed(8)) : original;
    });
  }

  function finishTransform(transform, moved) {
    if (!transformDraft) return;
    const draft = transformDraft;
    transformDraft = null;
    const restore = () => {
      for (const [key, values] of Object.entries(draft)) {
        transformInputs[key].forEach((input, axis) => { input.value = values[axis]; });
      }
    };
    if (!transform || !dialog.open) {
      restore();
      return;
    }
    try {
      const feature = model.solids.find(solid => solid.id === selected);
      const local = placementInFrame(feature, transform, evaluation.get(feature.id)?.frame);
      const expressions = { ...feature.expressions };
      for (const key of ['position', 'rotation']) {
        expressions[key] = expressions[key]?.map((value, axis) =>
          Math.abs(feature[key][axis] - local[key][axis]) < 1e-6 ? value : '');
      }
      const motions = { ...feature.motions };
      if (moved && motions.rotate) {
        motions.rotate = { ...motions.rotate, center: motions.rotate.center.map((point, axis) => point + local.position[axis] - feature.position[axis]) };
      }
      delete motions[moved ? 'move' : 'rotate'];
      if (options.dedicated) replaceFeature({ ...feature, ...local, expressions, motions }, moved ? 'Solid moved.' : 'Rotation applied.');
      else {
        saveModel({ solids: model.solids.map(solid => solid.id === selected ? { ...solid, ...local, expressions } : solid) });
        const baseline = pendingEdit?.baseline;
        if (baseline) {
          if (!moved) transformInputs.rotation.forEach(input => baseline.set(input, input.value));
          transformInputs.position.forEach((input, axis) => {
            baseline.set(input, baseline.get(input) === draft.position[axis] ? input.value : String(local.position[axis]));
          });
        }
        updateViewport();
        updateHistory();
        report(moved ? 'Solid moved.' : 'Rotation applied.');
      }
    } catch (error) {
      restore();
      report(error.message || 'Could not transform this solid.', true);
    }
  }

  function replaceFeature(feature, message = '') {
    commit({ solids: model.solids.map(solid => solid.id === feature.id ? feature : solid) }, feature.id, message);
  }

  function applyMotion(mode, axis, center, source, previous) {
    try {
      const feature = model.solids.find(solid => solid.id === selected);
      const world = evaluation.get(selected)?.placement;
      if (!feature || !world) return;
      const rotation = mode === 'rotate';
      const limit = rotation ? 36000 : 100000;
      const value = readModelValue(source, options.evaluateDimension, rotation ? 'deg' : 'mm', rotation);
      if (!Number.isFinite(value) || Math.abs(value) > limit) throw new Error(rotation ? 'Enter a valid angle.' : 'Enter a valid distance.');
      const pose = placementFields(world, feature.rotation);
      const frame = evaluation.get(feature.id)?.frame;
      const change = moveOrRotate(pose, center, axis, value - previous, mode);
      const local = placementInFrame(feature, { ...pose, ...change }, frame);
      const motions = { ...feature.motions };
      if (rotation) delete motions.rotate;
      else {
        delete motions.move;
        if (motions.rotate) motions.rotate = { ...motions.rotate,
          center: motions.rotate.center.map((point, i) => point + local.position[i] - feature.position[i]) };
      }
      if (/^[=$]/.test(source.trim())) motions[mode] = { ...motionFrame(frame, axis, center), value, source: source.trim() };
      const expressions = { ...feature.expressions };
      for (const key of ['position', 'rotation']) {
        if (local[key].some((value, i) => Math.abs(value - feature[key][i]) > 1e-6)) delete expressions[key];
      }
      replaceFeature({ ...feature, ...local, expressions, motions }, rotation ? 'Rotation applied.' : 'Solid moved.');
      return value;
    } catch (error) {
      report(error.message, true);
    }
  }

  function add(fields, fit = model.solids.length === 0) {
    if (model.solids.length >= MAX_FEATURES) throw new Error('This model has reached its 64-feature limit.');
    const id = Math.max(0, ...model.solids.map(solid => solid.id)) + 1;
    const next = { solids: [...model.solids, { ...DEFAULT_TRANSFORM, ...fields, id }] };
    commit(next, id, fields.name + ' added.', fit);
  }

  function updateSketch() {
    const points = readPoints(profileDraft.value);
    const valid = points.filter(pair => pair.length === 2 &&
      pair.every(value => Number.isFinite(value) && Math.abs(value) <= 100000));
    viewport.sketch(valid);
    updateHint();
  }

  function profileFields(form, initial, startDrawing = false) {
    const label = element('label', 'Profile points (X, Y per line)');
    const points = element('textarea');
    points.rows = 5;
    points.required = true;
    points.maxLength = 12000;
    points.value = formatPoints(initial);
    label.append(points);
    form.append(label);
    const controls = element('div');
    controls.className = 'modeling-tools';
    const sketch = button('Draw profile', () => {
      profileDraft = profileDraft ? null : points;
      if (profileDraft) updateSketch();
      else { viewport.sketch(null); updateHint(); }
      sketch.setAttribute('aria-pressed', String(!!profileDraft));
    });
    sketch.setAttribute('aria-pressed', 'false');
    controls.append(sketch, button('Undo point', () => {
      points.value = points.value.trimEnd().split('\n').slice(0, -1).join('\n');
      if (profileDraft) updateSketch();
    }), button('Clear points', () => {
      points.value = '';
      if (profileDraft) updateSketch();
    }), button('Rectangle', () => {
      points.value = formatPoints(DEFAULT_PROFILE);
      if (profileDraft) updateSketch();
    }));
    form.append(controls);
    points.addEventListener('input', () => { if (profileDraft) updateSketch(); });
    if (startDrawing) sketch.click();
    return () => {
      const profile = readPoints(points.value);
      validateProfile(profile);
      return profile;
    };
  }

  function formAction(form, label, action, applyOnDone = false) {
    const apply = element('button', label);
    apply.type = 'submit';
    apply.className = 'modeling-primary';
    form.append(apply);
    form.addEventListener('submit', event => {
      event.preventDefault();
      attempt(action)();
    });
    if (applyOnDone) {
      const baseline = new Map([...form.querySelectorAll('input, textarea, select')].map(field => [field, field.value]));
      pendingEdit = { form, apply: action, baseline };
    }
  }

  function startExtrusion() {
    pendingEdit = null;
    profileDraft = null;
    viewport.sketch(null);
    transformInputs = null;
    inspector.replaceChildren(element('h3', 'Extrude XY profile'));
    report('');
    const form = element('form');
    const profile = profileFields(form, DEFAULT_PROFILE, true);
    const depth = dimensionField('Height', shapes.extrusion.size[0]);
    form.append(depth.field);
    formAction(form, 'Create extrusion', () => {
      add({ kind: 'extrusion', name: 'Extrusion', size: [readingDimension(depth.input, .001)], profile: profile(),
        expressions: { size: [dimensionExpression(depth.input)] } }, true);
    });
    form.append(button('Cancel', () => choose(selected)));
    inspector.append(form);
    inspector.scrollIntoView({ block: 'nearest' });
  }

  function showFeatureList() {
    if (cancelFeatureDrag) cancelFeatureDrag();
    list.replaceChildren();
    if (options.dedicated) {
      for (const feature of model.solids) {
        const row = element('li');
        row.className = 'modeling-feature-row';
        row.dataset.featureId = feature.id;
        const select = button(feature.name, () => choose(feature.id));
        select.setAttribute('aria-pressed', String(feature.id === selected));
        if (feature.cutTarget) {
          const label = feature.throughAll ? 'Through all' : 'Fixed cut';
          select.setAttribute('aria-description', label);
          const scope = element('span', label);
          scope.className = 'modeling-feature-scope';
          scope.setAttribute('aria-hidden', 'true');
          select.append(scope);
        }
        row.append(select);
        if (cancelFeatureDrag && model.solids.length > 1) {
          const handle = element('button');
          handle.type = 'button';
          handle.className = 'modeling-feature-grip';
          handle.title = 'Drag to reorder, or use the Up and Down arrow keys';
          handle.setAttribute('aria-label', 'Reorder ' + feature.name);
          handle.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown');
          row.append(handle);
        }
        list.append(row);
      }
      if (!model.solids.length) list.append(element('li', 'No sketches or solids yet.'));
      return;
    }
    const roots = rootFeatures(model);
    const append = (feature, parent) => {
      const entry = element('li');
      const row = button(feature.name, () => choose(feature.id));
      row.setAttribute('aria-pressed', String(feature.id === selected));
      entry.append(row);
      parent.append(entry);
      const consumed = consumedFeatures(feature);
      if (consumed.length) {
        const inputs = element('ul');
        for (const id of consumed) append(model.solids.find(solid => solid.id === id), inputs);
        entry.append(inputs);
      }
    };
    roots.forEach(feature => append(feature, list));
    for (const feature of model.solids.filter(feature => feature.cutTarget)) append(feature, list);
    if (!list.children.length) list.append(element('li', 'No sketches or solids yet.'));
  }

  function reorderFeature(id, index, keyboard) {
    const solids = reorderFeatures(model.solids, id, index);
    if (!solids) return;
    const scroll = panel.scrollTop;
    const editing = pendingEdit && [...pendingEdit.baseline].some(([field, value]) => field.value !== value);
    viewport.cancelTransform();
    saveModel({ solids }, null, evaluated => {
      const broken = solids.find(feature => !evaluation.get(feature.id)?.invalid && evaluated.get(feature.id)?.invalid);
      if (broken) throw new Error(broken.name + ': ' + evaluated.get(broken.id).invalid);
    });
    showFeatureList();
    if (!editing) showInspector();
    updateHistory();
    updateViewport();
    panel.scrollTop = scroll;
    if (keyboard) {
      const handle = list.querySelector('[data-feature-id="' + id + '"] .modeling-feature-grip');
      handle?.focus({ preventScroll: true });
      handle?.scrollIntoView({ block: 'nearest' });
    }
    report('Moved ' + solids[index].name + ' to position ' + (index + 1) + '.');
  }

  function changeAnchor(feature, parentId, patch = {}) {
    const world = evaluation.get(feature.id)?.placement;
    const parent = evaluation.get(parentId)?.placement;
    if (!world || (parentId && !parent)) throw new Error('Select an available solid.');
    const next = { ...feature, ...placementFields(world, feature.rotation), ...patch,
      anchor: parent && { id: parentId, frame: rigidFrame(parent).toArray(), rigid: true } };
    const previous = evaluation.get(feature.id)?.frame;
    if (feature.motions) next.motions = Object.fromEntries(Object.entries(feature.motions)
      .map(([mode, motion]) => [mode, motionInWorld(previous, motion)]));
    if (feature.expressions) {
      next.expressions = { ...feature.expressions };
      for (const key of ['position', 'rotation', 'scale']) {
        next.expressions[key] = feature.expressions[key]?.map((value, i) =>
          Math.abs(next[key][i] - feature[key][i]) < 1e-6 ? value : '');
      }
    }
    if (patch.cutTarget && !feature.cutTarget) {
      commit({ solids: [...model.solids.filter(solid => solid.id !== feature.id), next] },
        next.id, 'Solid anchored.', false, next.id);
    } else replaceFeature(next, parent ? 'Solid anchored.' : 'Solid unanchored.');
  }

  function showAnchors(feature) {
    if (!options.dedicated) return;
    if (feature.sketch && !feature.sweep?.profileId) inspector.append(button('Edit sketch', () => editSketch(feature)));
    if (feature.cutTarget) inspector.append(element('p', feature.throughAll
      ? 'Cuts intersecting solids, including ones added later.'
      : 'Cuts intersecting solids above it in the list.'));
    if (feature.anchor) {
      inspector.append(button('Unanchor', attempt(() => changeAnchor(feature, null))));
      return;
    }
    const targets = rootFeatures(model).filter(solid => solid.kind !== 'sketch' && solid.id !== feature.id &&
      evaluation.get(solid.id)?.placement);
    if (!targets.length) return;
    const select = element('select');
    const label = element('label', 'Anchor to solid');
    for (const solid of targets) {
      const option = element('option', solid.name);
      option.value = solid.id;
      select.append(option);
    }
    label.append(select);
    inspector.append(label, button('Anchor', attempt(() => changeAnchor(feature, Number(select.value)))));
  }

  function appearanceFields(form, appearance) {
    const field = element('fieldset');
    field.className = 'modeling-appearance';
    field.append(element('legend', 'Appearance'));
    const material = element('select');
    const materialLabel = element('label', 'Material');
    for (const [key, { label }] of Object.entries(SOLID_MATERIALS)) material.append(new Option(label, key));
    material.value = appearance?.material ?? 'matte';
    materialLabel.append(material);
    const color = element('input');
    color.type = 'text';
    color.required = true;
    color.pattern = '#?[0-9a-fA-F]{6}';
    color.maxLength = 7;
    color.value = appearance?.color ?? DEFAULT_SOLID_COLOR;
    const colorLabel = element('label', 'Shading color');
    colorLabel.append(color);
    const picker = element('input');
    picker.type = 'color';
    picker.value = color.value;
    const pickerLabel = element('label', 'Picker');
    pickerLabel.append(picker);
    const shade = () => '#' + color.value.replace(/^#/, '').toLowerCase();
    color.addEventListener('input', () => {
      if (color.validity.valid) picker.value = shade();
    });
    picker.addEventListener('input', () => { color.value = picker.value; });
    field.append(materialLabel, colorLabel, pickerLabel);
    form.append(field);
    return () => {
      const value = shade();
      if (value !== DEFAULT_SOLID_COLOR || material.value !== 'matte') return { material: material.value, color: value };
    };
  }

  function showInspector() {
    pendingEdit = null;
    transformInputs = null;
    inspector.replaceChildren();
    const feature = model.solids.find(solid => solid.id === selected);
    if (!feature) {
      if (options.editable) inspector.append(element('p', 'Add a shape, draw a profile, or import an STL.'));
      return;
    }
    const result = evaluation.get(feature.id);
    const flat = feature.kind === 'sketch';
    const detail = result?.invalid || (!result ? 'Geometry unavailable' : flat ? '2D sketch'
      : result.volume == null ? 'Open mesh · available for viewing and transforms'
      : result.volume === 0 ? 'Empty solid' : 'Volume ' + Number(result.volume.toPrecision(7)).toLocaleString() + ' units³');
    inspector.append(element('h3', feature.name), element('p', detail));
    if (!feature.cutTarget && hasStlGeometry(result)) {
      inspector.append(button('Save STL', attempt(() => saveStl(feature.name, [result.geometry]))));
    }
    if (!options.editable) return;
    if (options.dedicated && feature.sweep?.profileId) {
      for (const [label, id] of [['Edit circle', feature.sweep.profileId], ['Edit path', feature.sweep.pathId]]) {
        if (evaluation.get(id)?.placement) inspector.append(button(label, () => editSweepSource(id)));
      }
    }
    const roots = rootFeatures(model);
    const isRoot = !!feature.cutTarget || roots.some(solid => solid.id === selected);
    const remove = () => button(flat ? 'Remove sketch' : 'Remove solid', attempt(() => {
      if (model.solids.some(item => item.source === selected || item.reference?.id === selected)) {
        throw new Error('Remove the linked features before removing their source or reference.');
      }
      const next = { solids: model.solids.filter(solid => solid.id !== selected) };
      commit(next, rootFeatures(next).at(-1)?.id, flat ? 'Sketch removed.' : 'Solid removed.');
    }));
    if (feature.kind === 'slicer') {
      inspector.append(button('Select source', () => choose(feature.source)), button('Edit slicer', showSlicer));
    }
    if (!result || result.invalid) {
      if (isRoot) inspector.append(remove());
      return;
    }
    if (options.dedicated && ['mirror', 'linear', 'edgeFinish'].includes(feature.kind)) {
      inspector.append(button('Select source', () => choose(feature.source)),
        button('Edit ' + (feature.kind === 'edgeFinish' ? feature.finish.tool : feature.kind === 'linear' ? 'linear replication' : 'mirror'),
          () => feature.kind === 'edgeFinish' ? showFinishOptions(feature.finish.tool, feature) : showLinkedTool(feature.kind, feature)));
    }
    showAnchors(feature);

    const form = element('form');
    const name = element('input');
    name.required = true;
    name.maxLength = 60;
    name.value = feature.name;
    const nameField = element('label', 'Name');
    nameField.append(name);
    form.append(nameField);
    const appearance = !flat && !feature.cutTarget ? appearanceFields(form, feature.appearance) : null;
    const cutDepth = feature.kind === 'extrusion' && feature.cutTarget && !feature.sketch
      ? cutDepthField(feature.throughAll) : null;
    if (cutDepth) form.append(cutDepth.field);
    const sizes = !feature.sketch && shapes[feature.kind]?.dimensions.map((label, index) => {
      const field = dimensionField(label, feature.expressions?.size?.[index] || feature.size[index]);
      if (cutDepth) {
        const sync = () => { field.field.hidden = field.input.disabled = cutDepth.input.value === 'through'; };
        cutDepth.input.addEventListener('change', sync);
        sync();
      }
      form.append(field.field);
      return field.input;
    });
    const profile = feature.kind === 'extrusion' && !feature.sketch ? profileFields(form, feature.profile) : null;

    const transforms = {};
    for (const { key, label, suffix } of TRANSFORM_FIELDS) {
      const group = element('fieldset');
      group.append(element('legend', label));
      transforms[key] = ['X', 'Y', 'Z'].map((axis, index) => {
        const field = dimensionField(axis + suffix, feature.expressions?.[key]?.[index] || feature[key][index]);
        field.input.setAttribute('aria-label', label + ' ' + axis + suffix);
        group.append(field.field);
        return field.input;
      });
      form.append(group);
    }
    transformInputs = transforms;
    formAction(form, 'Apply changes', () => {
      const current = model.solids.find(solid => solid.id === selected);
      const next = { ...current, name: name.value.trim() || current.name, expressions: { ...current.expressions } };
      if (appearance) next.appearance = appearance();
      for (const { key, unit, min, max } of TRANSFORM_FIELDS) {
        const fields = transforms[key];
        next[key] = fields.map(input => readingDimension(input, min, max, unit, key === 'rotation'));
        next.expressions[key] = fields.map(dimensionExpression);
      }
      if (cutDepth) next.throughAll = cutDepth.input.value === 'through';
      if (sizes && !next.throughAll) {
        next.size = sizes.map(input => readingDimension(input, .001));
        next.expressions.size = sizes.map(dimensionExpression);
      }
      if (profile) next.profile = profile();
      commit({ solids: model.solids.map(solid => solid.id === selected ? next : solid) }, selected, 'Changes applied.');
    }, true);
    if (isRoot) form.append(remove());
    inspector.append(form);
    if (isRoot && !feature.cutTarget && result.volume > 0) showBoolean(roots, feature);
  }

  function showBoolean(roots, feature) {
    const candidates = roots.filter(other => other.id !== feature.id && evaluation.get(other.id)?.volume > 0);
    if (!candidates.length) return;
    const other = element('select');
    const label = element('label', 'Second solid');
    label.append(other);
    for (const candidate of candidates) {
      const option = element('option', candidate.name);
      option.value = candidate.id;
      other.append(option);
    }
    const actions = element('div');
    actions.className = 'modeling-tools';
    for (const [operation, name] of [['union', 'Combine'], ['subtract', 'Subtract']]) {
      actions.append(button(name, attempt(() => {
        if (operation === 'subtract' && options.dedicated) {
          const cutter = model.solids.find(solid => solid.id === Number(other.value));
          changeAnchor(cutter, feature.id, { cutTarget: feature.id });
        } else add({ kind: 'boolean', name, operation, operands: [feature.id, Number(other.value)], appearance: feature.appearance });
      })));
    }
    const field = element('fieldset');
    field.append(element('legend', 'Solid operations'), label, actions);
    inspector.append(field);
  }

  function showAssemblyRotation() {
    viewport.cancelTransform();
    profileDraft = null;
    transformInputs = null;
    viewport.sketch(null);
    inspector.replaceChildren(element('h3', 'Rotate model in 3D'));
    const form = element('form');
    const fieldset = element('fieldset');
    fieldset.append(element('legend', 'Rotate by'));
    const fields = ['X', 'Y', 'Z'].map(axis => {
      const field = dimensionField(axis + ' (°)', 0);
      field.input.setAttribute('aria-label', 'Model rotation ' + axis + ' (°)');
      fieldset.append(field.field);
      return field.input;
    });
    form.append(fieldset);
    formAction(form, 'Apply model rotation', () => {
      const angles = fields.map(field => readingDimension(field, -36000, 36000, 'deg', true));
      if (angles.every(angle => angle % 360 === 0)) { choose(selected); return; }
      commit(rotateAssembly(model, evaluation, angles), selected, 'Model rotated.');
    }, true);
    form.append(button('Cancel', () => choose(selected)));
    inspector.append(form);
    updateViewport();
    updateHint();
    inspector.scrollIntoView({ block: 'nearest' });
  }

  function updateModelChoices() {
    const { ids, active, limit } = options.getModelChoices();
    modelList.replaceChildren();
    for (const id of ids) {
      const option = element('option', 'Model ' + id);
      option.value = id;
      modelList.append(option);
    }
    const exists = ids.includes(active);
    if (!exists) {
      const draft = element('option', 'New model');
      draft.value = '';
      modelList.append(draft);
    }
    modelList.value = exists ? String(active) : '';
    modelList.disabled = modelList.options.length <= 1;
    modelTools.hidden = options.dedicated || !ids.length;
    newModel.hidden = !exists;
    removeModel.hidden = !exists;
    rotateModel.hidden = !exists;
    newModel.disabled = !exists || ids.length >= limit;
    removeModel.disabled = !exists;
    rotateModel.disabled = !model.solids.length;
  }

  function updateHistoryButtons() {
    undo.disabled = drawing?.path ? !drawing.pathHistory.undo.length : !options.canUndo();
    redo.disabled = drawing?.path ? !drawing.pathHistory.redo.length : !options.canRedo();
  }

  function updateHistory() {
    updateHistoryButtons();
    updateModelChoices();
    for (const control of dialog.querySelectorAll('[data-model-wireframe]')) {
      control.setAttribute('aria-pressed', String(options.getWireframe()));
      control.disabled = !options.editable || !model.solids.length;
    }
    for (const control of dialog.querySelectorAll('[data-model-hidden-lines]')) {
      control.setAttribute('aria-pressed', String(options.getHideHiddenLines()));
      control.hidden = !options.getWireframe();
      control.disabled = !options.editable || !model.solids.length;
    }
    for (const control of dialog.querySelectorAll('[data-model-stl-export]')) {
      control.disabled = !rootFeatures(model).some(feature => hasStlGeometry(evaluation.get(feature.id)));
    }
  }

  function updateViewport(results = evaluation, displayedModel = model, previewCutter) {
    const feature = transformInputs ? model.solids.find(solid => solid.id === selected &&
      !['mirror', 'linear'].includes(solid.kind)) : null;
    const world = feature && evaluation.get(feature.id)?.placement;
    const pose = world && feature.anchor ? { ...feature, ...placementFields(world, feature.rotation) } : feature;
    const moving = new Set([selected]);
    if (options.dedicated) {
      for (const solid of model.solids) {
        const seen = new Set();
        let target = evaluation.get(solid.id)?.inheritedAnchor ?? solid.anchor?.id;
        while (target && !seen.has(target)) {
          if (target === selected) { moving.add(solid.id); break; }
          seen.add(target);
          target = model.solids.find(feature => feature.id === target)?.anchor?.id;
        }
      }
    }
    viewport.update(results, rootFeatures(displayedModel), selected, pose,
      displayedModel.solids.filter(feature => feature.cutTarget && feature.id !== previewCutter), moving);
    if (measuring === 'dimensions') updateDimensionTargets();
  }

  function refresh() {
    updateHistory();
    viewport.sketch(null);
    showFeatureList();
    showInspector();
    updateHint();
    updateViewport();
    viewport.setWireframe(options.getWireframe(), options.getHideHiddenLines());
  }

  function choose(id) {
    if (!savePlanarDraft()) return;
    clearOperationPreview();
    finishSelection.clear();
    endMeasurement();
    profileDraft = null;
    drawing = null;
    selected = id;
    if (workSurface?.id !== id) {
      workSurface = null;
      viewport.clearPick();
      viewport.workPlane(sketchPlane);
    }
    refresh();
    const linked = model.solids.some(solid => solid.id === id && ['mirror', 'linear'].includes(solid.kind));
    report(linked && ['move', 'rotate'].includes(activeTool) ? 'Select the linked source to move or rotate this result.' : '');
  }

  if (options.editable) {
    const shape = element('select');
    shape.setAttribute('aria-label', '3D shape');
    for (const [kind, settings] of Object.entries(shapes)) {
      if (kind === 'extrusion') continue;
      const option = element('option', settings.label);
      option.value = kind;
      shape.append(option);
    }
    const file = importFile = element('input');
    file.type = 'file';
    file.accept = '.stl';
    file.hidden = true;
    file.setAttribute('aria-label', 'STL file');
    file.addEventListener('change', attempt(async () => {
      const source = file.files[0];
      file.value = '';
      if (!source) return;
      if (source.size > MAX_STL_BYTES) throw new Error('Choose an STL file up to 8 MiB.');
      const bytes = new Uint8Array(await source.arrayBuffer());
      if (!dialog.open) return;
      if (options.dedicated) { showMeshImport(source.name, bytes); return; }
      add({
        kind: 'stl', name: source.name.replace(/\.stl$/i, '').slice(0, 60) || 'Imported STL',
        attachment: { name: source.name, mimeType: 'model/stl', content: options.encodeAsset(bytes) }
      }, true);
    }));
    tools.append(shape, button('Add 3D shape', attempt(() => add({
      kind: shape.value, name: shapes[shape.value].label, size: [...shapes[shape.value].size]
    }))), button('Extrude profile', startExtrusion), button('Import STL', () => file.click()), file);
  } else tools.append(element('span', 'Read-only view'));

  function dismissSheet() {
    sheet.hidden = true;
    if (drawing?.axisGuide) {
      drawing.axisGuide = null;
      renderSketch();
    }
  }

  function showSheet(label, close = dismissSheet) {
    panel.hidden = true;
    sheet.replaceChildren();
    const heading = element('header');
    heading.append(element('h3', label), button('Close', close));
    sheet.append(heading);
    sheet.hidden = false;
  }

  function dimensionField(label, value) {
    const field = element('label', label);
    const input = element('input');
    input.type = 'text';
    input.dataset.formulaDimension = '';
    input.value = String(value);
    input.required = true;
    input.placeholder = 'Number, $variable, or =formula';
    field.append(input);
    return { field, input };
  }

  function dimensionExpression(input) {
    const value = input.value.trim();
    return /^[=$]/.test(value) ? value : '';
  }

  function readingDimension(input, min = -100000, max = 100000, unit = 'mm', angle = false) {
    const value = readModelValue(input.value, options.evaluateDimension, unit, angle);
    if (!Number.isFinite(value) || value < min || value > max) {
      throw new Error('Enter a dimension between ' + min + ' and ' + max + '.');
    }
    return value;
  }

  function stopTool() {
    clearOperationPreview();
    finishSelection.clear();
    mirrorDraft = null;
    cancelSlicePick();
    endDirectExtrusion();
    if (!savePlanarDraft()) return false;
    endMeasurement();
    drawing = null;
    profileDraft = null;
    viewport.pickMode(null);
    viewport.clearPick();
    viewport.sketch(null);
    dismissSheet();
    refresh();
    report('');
    return true;
  }

  function beginSketch(plane = workSurface?.plane ?? sketchPlane, anchor = workSurface?.id, feature = null) {
    setWorkbenchTool('sketch');
    endDirectExtrusion();
    if (!savePlanarDraft()) return;
    endMeasurement();
    viewport.cancelTransform();
    pendingEdit = null;
    profileDraft = null;
    viewport.pickMode(null);
    dismissSheet();
    panel.hidden = true;
    const draft = {
      plane, anchor, tool: sketchTool, first: null,
      origin: [0, 0], size: radiusSketch(sketchTool) ? [20] : sketchTool === 'text' ? [8] : [24, 18], unit: 'mm',
      sides: 6, angle: 0
    };
    if (feature?.sketch.path || (!feature && Object.hasOwn(pathTools, sketchTool))) {
      drawing = { ...draft, feature, tool: Object.hasOwn(pathTools, sketchTool) ? sketchTool : 'line',
        path: feature?.sketch.path ?? { start: null, segments: [], closed: false },
        unit: feature?.sketch.unit ?? draft.unit, complete: !!feature?.sketch.path?.closed, pending: [],
        construction: !!feature?.construction,
        pathHistory: { undo: [], redo: [] }, sweepStartDirection: feature && linkedSweepStart(feature, plane) };
      renderSketch();
      updateHint();
      report('');
      return;
    }
    drawing = feature ? { ...draft, ...feature.sketch, feature, complete: true } : draft;
    if (feature?.sweep) drawing.sweepDraft = feature.sweep;
    drawing.inputs = { origin: drawing.origin.map((_, i) => feature?.sketch.inputs.origin[i] || ''),
      size: drawing.size.map((_, i) => feature?.sketch.inputs.size[i] || '') };
    renderSketch();
    updateHint();
    report('');
  }

  function editSketch(feature) {
    if (feature.sweep?.profileId) {
      editSweepSource(feature.sweep.profileId);
      return;
    }
    const world = evaluation.get(feature.id)?.placement;
    if (!world || !feature.sketch) return;
    const { position, rotation, scale } = placementFields(world, feature.rotation);
    beginSketch({ origin: position, rotation, scale }, feature.anchor?.id, feature);
    if (feature.sketch.tool === 'text') showTextLabel();
    else if (!options.dedicated) showExtrusion();
  }

  function editSweepSource(id) {
    const source = model.solids.find(solid => solid.id === id && solid.kind === 'sketch');
    if (!source) return;
    choose(source.id);
    editSketch(source);
  }

  function linkedSweepStart(feature, plane) {
    const placement = sketchPlacement(plane);
    for (const solid of model.solids) {
      if (solid.sweep?.pathId !== feature.id) continue;
      const circle = model.solids.find(item => item.id === solid.sweep.profileId && item.sketch?.tool === 'circle');
      const profilePlacement = circle && evaluation.get(circle.id)?.placement;
      if (!profilePlacement || !savedSweepPath(profilePlacement, circle.sketch.origin, feature.sketch.path, placement)) continue;
      const normal = new Vector3(0, 0, 1).transformDirection(profilePlacement).transformDirection(placement.clone().invert());
      const length = Math.hypot(normal.x, normal.y);
      if (length > 0) return [normal.x / length, normal.y / length];
    }
  }

  function renderSketch(draft = drawing) {
    if (!draft) return;
    const points = draft.path ? sketchPathPoints(draft.path)
      : draft.complete ? sketchOutline(draft) : draft.first ? [draft.first] : [];
    if (draft.complete && draft.tool === 'text') draft = { ...draft, contours: textContours(draft) };
    const circle = draft.sweepOf;
    if (circle) {
      const ring = sketchTools.circle.outline(circle.origin, circle.size);
      draft = { ...draft, reference: { plane: circle.plane, points: [...ring, ring[0]] } };
    }
    viewport.sketch(points, draft.plane, draft);
    if (measuring === 'dimensions') updateDimensionTargets(draft);
  }

  function pathState() {
    const { path, pending, tool, dirty, geometryDirty } = drawing;
    return { path, pending, tool, dirty, geometryDirty };
  }

  function rememberPathEdit() {
    drawing.pathHistory.undo.push(pathState());
    drawing.pathHistory.redo.length = 0;
  }

  function applyPathState(state) {
    if (drawing.complete !== state.path.closed) drawing.extrusion = null;
    Object.assign(drawing, state, { complete: state.path.closed, axisGuide: null });
    renderSketch();
    updateHint();
    report('');
  }

  function changeHistory(direction) {
    if (!drawing?.path) return options[direction]();
    const { undo, redo } = drawing.pathHistory;
    const from = direction === 'undo' ? undo : redo;
    if (!from.length) return;
    const to = direction === 'undo' ? redo : undo;
    to.push(pathState());
    applyPathState(from.pop());
  }

  function updatePath(path, pending = []) {
    const points = sketchPathPoints(path);
    if (path.closed) validateProfile(points);
    rememberPathEdit();
    applyPathState({ path, pending, dirty: true, geometryDirty: true });
  }

  function addPathSegment(kind, points, closed) {
    const path = drawing.path;
    if (path.segments.length >= MAX_PATH_SEGMENTS) throw new Error('A profile can use up to 24 segments.');
    const clockwise = kind === 'centerArc' && drawing.arcClockwise;
    updatePath({ ...path, closed, segments: [...path.segments, { kind, points, ...(clockwise ? { clockwise } : {}) }] });
  }

  function addPathPoint(point, snap) {
    const { path, pending, tool } = drawing;
    if (!path.start) {
      if (tool === 'centerArc' && !pending.length) {
        rememberPathEdit();
        applyPathState({ path, pending: [point] });
      } else updatePath({ ...path, start: point }, pending);
      return;
    }
    if (drawing.sweepOf && !path.segments.length && !pending.length) point = [0, point[1]];
    const needed = pathTools[tool].points;
    if (pending.length + 1 < needed) {
      rememberPathEdit();
      applyPathState({ path, pending: [...pending, point] });
      return;
    }
    const closed = !drawing.sweepOf && path.segments.length > 0 && (snap || samePoint(point, path.start));
    try {
      const end = closed ? path.start : tool === 'centerArc' ? arcEnd(path.segments.at(-1)?.points.at(-1) ?? path.start,
        pending[0], point) : point;
      addPathSegment(tool, [...pending, end], closed);
    } catch (error) {
      report(error.message, true);
    }
  }

  function movePathPoint(control, point, preview) {
    const { path, pending } = drawing;
    const direction = drawing.sweepOf ? [0, 1] : drawing.sweepStartDirection;
    if (direction && control.segment === 0 && control.index === 0) {
      // The first handle can change length while the path leaves the circle normally.
      const distanceFromStart = ([x, y]) => (x - path.start[0]) * direction[0] + (y - path.start[1]) * direction[1];
      const side = Math.sign(distanceFromStart(control.point)) || 1;
      const length = Math.max(.001, side * distanceFromStart(point));
      point = path.start.map((value, i) => value + direction[i] * side * length);
    }
    if (samePoint(point, control.point)) {
      renderSketch();
      return;
    }
    if (control.segment === path.segments.length) {
      const next = pending.map((value, i) => i === control.index ? point : value);
      if (preview) renderSketch({ ...drawing, pending: next });
      else {
        rememberPathEdit();
        applyPathState({ path, pending: next });
      }
      return;
    }
    const next = { ...path, segments: [...path.segments] };
    if (control.segment === -1) {
      next.start = point;
      if (next.closed) {
        const last = next.segments.at(-1);
        next.segments[next.segments.length - 1] = { ...last, points: [...last.points.slice(0, -1), point] };
      }
    } else {
      const segment = next.segments[control.segment];
      next.segments[control.segment] = { ...segment, points: segment.points.map((value, i) => i === control.index ? point : value) };
    }
    try {
      if (preview) {
        const points = sketchPathPoints(next);
        if (next.closed) validateProfile(points);
        renderSketch({ ...drawing, path: next, axisGuide: null });
      } else updatePath(next, pending);
    } catch (error) {
      if (!preview) {
        renderSketch();
        report(error.message, true);
      }
    }
  }

  function changeSketchGeometry(next, preview = false) {
    if (!drawing) return;
    if (!next) { renderSketch(); return; }
    if (next.first) {
      drawing.first = next.first;
      drawing.origin = next.first;
      if (drawing.tool === 'text') showTextLabel();
      renderSketch();
      updateHint();
      return;
    }
    if (preview) {
      renderSketch({ ...drawing, ...next, complete: true });
      return;
    }
    try {
      validateProfile(sketchOutline({ ...drawing, ...next }));
      if (next.size.some(value => value < .001 || value > 100000)) throw new Error('Choose a valid sketch size.');
    } catch (error) {
      renderSketch();
      report(error.message, true);
      return;
    }
    for (const key of ['origin', 'size']) {
      drawing.inputs[key] = drawing.inputs[key].map((text, index) =>
        Math.abs(next[key][index] - drawing[key][index]) < 1e-8 ? text : '');
    }
    if (next.angle != null && next.angle !== drawing.angle) drawing.angleInput = '';
    Object.assign(drawing, next, { complete: true, dirty: true, geometryDirty: true });
    drawing.extrusion?.sync();
    renderSketch();
    updateHint();
    report('');
  }

  function sketchDimensionText(axis) {
    const text = drawing.inputs.size[axis];
    if (radiusSketch(drawing.tool) && text) return scaleSketchLength(text, drawing.unit, .5);
    return text || String(sketchLengthInUnit(drawing.size[axis] / (radiusSketch(drawing.tool) ? 2 : 1), drawing.unit));
  }

  function changeSketchDimension(axis, text) {
    const value = readModelValue(text, options.evaluateDimension, drawing.unit);
    const radial = radiusSketch(drawing.tool);
    const length = value * (radial ? 2 : 1);
    if (!Number.isFinite(length) || length < .001 || length > 100000) throw new Error('Enter a valid sketch dimension.');
    const size = drawing.size.slice();
    size[axis] = length;
    validateProfile(sketchOutline({ ...drawing, size }));
    drawing.size = size;
    drawing.inputs.size[axis] = radial ? scaleSketchLength(text, drawing.unit, 2) : text;
    drawing.dirty = true;
    drawing.geometryDirty = true;
    drawing.extrusion?.sync();
    renderSketch();
    updateHint();
    report('');
  }

  function sketchLengthInUnit(value, unit) {
    return Number((value / lengthUnits[unit]).toPrecision(9));
  }

  function showSketchTools() {
    endDirectExtrusion();
    endMeasurement();
    showSheet('Sketch tools');
    const shapes = element('div');
    shapes.className = 'modeling-tools';
    const choices = drawing?.sweepOf ? pathTools : { ...sketchTools, ...pathTools };
    for (const [key, tool] of Object.entries(choices)) {
      if (drawing?.sweepOf && ['arc', 'centerArc'].includes(key)) continue;
      const item = button(tool.label, () => {
        sketchTool = key;
        if (sketchButton) drawToolIcon(sketchButton, key);
        try { localStorage.setItem(SKETCH_TOOL_KEY, key); } catch {}
        if (drawing?.path && Object.hasOwn(pathTools, key)) {
          if (drawing.tool !== key) {
            if (drawing.pending.length) rememberPathEdit();
            drawing.tool = key;
            drawing.pending = [];
          }
          dismissSheet();
          renderSketch();
          updateHint();
        } else beginSketch(drawing?.plane ?? workSurface?.plane ?? sketchPlane, drawing?.anchor ?? workSurface?.id);
      });
      item.setAttribute('aria-pressed', String(key === (drawing?.path ? drawing.tool : sketchTool)));
      shapes.append(item);
    }
    if (drawing?.path?.start) {
      const pathActions = element('div');
      pathActions.className = 'modeling-tools';
      if (drawing.pathHistory.undo.length) {
        pathActions.append(button('Undo point', () => {
          dismissSheet();
          changeHistory('undo');
        }));
      } else if (drawing.path.segments.length) {
        pathActions.append(button('Remove last segment', () => {
          const path = drawing.path;
          dismissSheet();
          updatePath({ ...path, closed: false, segments: path.segments.slice(0, -1) });
        }));
      }
      if (drawing.sweepOf) {
        pathActions.append(button('Back to circle', () => returnToCircle(false)));
      } else if (!drawing.complete && drawing.path.segments.length) {
        pathActions.append(button('Close with line', attempt(() => {
          addPathSegment('line', [drawing.path.start], true);
          dismissSheet();
        })));
      }
      sheet.append(shapes, pathActions);
    } else sheet.append(shapes);
    if (drawing?.sweepOf) return;
    if (drawing?.tool === 'centerArc') {
      const direction = element('input');
      direction.type = 'checkbox';
      direction.checked = !!drawing.arcClockwise;
      direction.addEventListener('change', () => { drawing.arcClockwise = direction.checked; });
      const label = element('label', 'Clockwise arc');
      label.className = 'modeling-check';
      label.prepend(direction);
      sheet.append(label);
    }
    if (sketchTools[drawing?.tool]?.polygon) shapes.append(button('Polygon settings', showPolygonSettings));
    if (drawing?.tool === 'text' && (drawing.first || drawing.complete)) shapes.append(button('Edit label', showTextLabel));
    shapes.append(button('Construction line', () => {
      const previous = sketchTool;
      sketchTool = 'line';
      beginSketch(drawing?.plane ?? workSurface?.plane ?? sketchPlane, workSurface?.id);
      sketchTool = previous;
      if (drawing?.path) {
        drawing.construction = true;
        renderSketch();
        report('Draw a dashed reference line and save it for Mirror.');
      }
    }));
    const planes = element('div');
    planes.className = 'modeling-tools';
    for (const [key, plane] of Object.entries(sketchPlanes)) {
      planes.append(button(plane.label, () => { sketchPlane = key; beginSketch(key); }));
    }
    const pick = button('Pick face', () => {
      if (!stopTool()) return;
      viewport.pickMode('sketch-face');
      report('Tap a surface to start the sketch.');
    });
    pick.disabled = !rootFeatures(model).some(feature => feature.kind !== 'sketch');
    planes.append(pick);
    const selectedFeature = model.solids.find(feature => feature.id === selected);
    if (selectedFeature?.sketch) shapes.append(button('Edit sketch', () => editSketch(selectedFeature)));
    sheet.append(element('h3', 'Sketch plane'), planes);
  }

  function showTextLabel() {
    const current = drawing;
    showSheet('Text label');
    const form = element('form');
    form.dataset.sketchLabel = '';
    const label = dimensionField('Label text', current.textInput || current.text || '');
    label.input.dataset.formulaText = '';
    label.input.placeholder = 'Text, $variable, or =formula';
    label.input.maxLength = 4096;
    const height = dimensionField('Letter height', current.inputs.size[0] ||
      sketchLengthInUnit(current.size[0], current.unit));
    form.append(label.field, height.field);
    formAction(form, 'Apply label', () => {
      const source = label.input.value.trim();
      const text = evaluateLabel(source, options.evaluateDimension);
      const size = [readingDimension(height.input, .001, 100000, current.unit)];
      const next = { ...current, text, textInput: /^[=$]/.test(source) ? source : '', size };
      validateProfile(sketchOutline(next));
      current.inputs.size[0] = height.input.value.trim();
      Object.assign(current, next, { complete: true, dirty: true, geometryDirty: true });
      current.extrusion?.sync();
      dismissSheet();
      renderSketch();
      updateHint();
    }, true);
    sheet.append(form);
  }

  function showPolygonSettings() {
    const current = drawing;
    showSheet('Polygon settings');
    const form = element('form');
    const sides = dimensionField('Sides', current.sidesInput || current.sides);
    const angle = dimensionField(current.tool === 'inscribed' ? 'Vertex angle' : 'Edge normal angle',
      current.angleInput || current.angle);
    form.append(sides.field, angle.field);
    formAction(form, 'Apply polygon settings', () => {
      const count = readingDimension(sides.input, 3, 128, '');
      if (!Number.isInteger(count)) throw new Error('Enter a whole number of sides.');
      const rotation = readingDimension(angle.input, -36000, 36000, 'deg', true);
      const next = { ...current, sides: count, sidesInput: sides.input.value.trim(),
        angle: rotation, angleInput: angle.input.value.trim() };
      if (current.complete) validateProfile(sketchOutline(next));
      Object.assign(current, next, { dirty: true, geometryDirty: true });
      dismissSheet();
      renderSketch();
      updateHint();
    });
    sheet.append(form);
  }

  function extrusionSketch() {
    if (!drawing) {
      const feature = model.solids.find(solid => solid.id === selected && solid.kind === 'sketch');
      if (feature) editSketch(feature);
      else beginSketch();
    }
    return drawing;
  }

  function setSketchTop(top) {
    viewport.sketchView(top);
    updateHint();
  }

  function endDirectExtrusion() {
    if (!directExtrusion) return endFaceShaping();
    const active = directExtrusion;
    directExtrusion = null;
    viewport.extrusion(null);
    clearCutPreview(active);
    report('');
    return true;
  }

  function clearCutPreview(active) {
    clearTimeout(active.cutTimer);
    active.cutTimer = undefined;
    if (!active.cutPreview) return;
    updateViewport();
    active.cutPreview.forEach(result => result.geometry.dispose());
    active.cutPreview = null;
  }

  function scheduleCutPreview(active) {
    if (active.cutTimer != null) return;
    active.cutTimer = setTimeout(() => {
      active.cutTimer = undefined;
      if (directExtrusion !== active || !active.form.dragState()?.cut) return;
      let preview;
      try {
        const proposal = active.form.propose();
        preview = evaluateModel(kernel, proposal.next, options.decodeAsset);
        updateViewport(preview, proposal.next, proposal.id);
        active.cutPreview?.forEach(result => result.geometry.dispose());
        active.cutPreview = preview;
      } catch {
        preview?.forEach(result => result.geometry.dispose());
        clearCutPreview(active);
      }
    }, 70);
  }

  function updateDirectExtrusion() {
    const active = directExtrusion;
    const depth = active.form.dragState();
    viewport.extrusion({ ...depth, basis: active.basis, profile: active.profile, geometry: active.geometry, center: active.center, plane: drawing.plane,
      pushToCut: active.autoCut && !depth.cut,
      drag: (value, restore) => {
        if (active.autoCut) active.form.setCut(restore?.cut ?? value < 0);
        if (restore) active.form.restoreDepth(restore);
        else active.form.dragDepth(value);
        updateDirectExtrusion();
      },
      edit: text => { active.form.editDepth(text); updateDirectExtrusion(); },
      setCut: cut => {
        active.autoCut = false;
        active.form.setCut(cut, true);
        updateDirectExtrusion();
      },
      cancel: endDirectExtrusion, options: () => showExtrusion(), apply: () => applyDirectExtrusion(false) });
    if (depth.cut) scheduleCutPreview(active);
    else clearCutPreview(active);
    if (active.cut !== depth.cut) {
      active.cut = depth.cut;
      report(depth.cut ? 'Drag into the solid to set the cut depth. Tap the depth to edit it.'
        : depth.canCut && active.autoCut ? 'Pull to add material or push into the face to cut. Tap the depth to edit it.'
          : 'Drag the profile or arrow to extrude. Tap the depth to edit it.');
    }
  }

  function applyDirectExtrusion(close) {
    try {
      directExtrusion.form.apply();
      if (close) dialog.close();
    } catch (error) {
      report(error.message || 'Could not apply the extrusion.', true);
    }
  }

  function toggleExtrusion() {
    if (directExtrusion || drawing?.sweepOf) { showExtrusion(); return; }
    endMeasurement();
    const current = extrusionSketch();
    setWorkbenchTool('extrude');
    if (current?.construction) {
      report('Construction lines can serve as mirror references.');
      return;
    }
    if (!current?.complete) { showExtrusion(); return; }
    const form = current.extrusion ??= makeExtrusionForm(current);
    if (!form.dragState()) { showExtrusion(); return; }
    const profile = measuredProfile(current);
    const center = [0, 1].map(axis => {
      const values = profile.map(point => point[axis]);
      return (Math.min(...values) + Math.max(...values)) / 2;
    });
    dismissSheet();
    const geometry = current.tool === 'text' ? textExtrusionPreview(kernel, current, profile) : null;
    directExtrusion = { form, profile, geometry, center, basis: sketchBasis(current.plane), autoCut: form.canPushToCut() };
    updateHint();
    updateDirectExtrusion();
  }

  function showExtrusion(focusDimension) {
    endDirectExtrusion();
    endMeasurement();
    if (drawing?.sweepOf) {
      if (!drawing.path.segments.length || drawing.pending.length) {
        report('Finish at least one path segment before using the path.', true);
        return;
      }
      returnToCircle(true);
      return;
    }
    const current = extrusionSketch();
    if (current?.construction) { report('Construction lines can serve as mirror references.'); return; }
    if (current.path && !current.complete) {
      report('Close the outline before extruding. Use Sketch options to close it with a line.', true);
      return;
    }
    const extrusion = current.extrusion ??= makeExtrusionForm(current);
    showSheet((current.feature ? 'Edit ' : 'Extrude ') + (current.path ? 'profile' : sketchTools[current.tool].label.toLowerCase()));
    sheet.append(extrusion.form);
    extrusion.sync();
    extrusion.updateDimensions();
    if (Number.isInteger(focusDimension)) extrusion.sizes[focusDimension]?.input.focus();
  }

  function endFaceShaping() {
    if (!faceShaping) return false;
    const previous = faceShaping;
    faceShaping = null;
    viewport.extrusion(null);
    viewport.clearPick();
    updateViewport();
    previous.results?.forEach(result => result.geometry.dispose());
    return true;
  }

  function startFaceShaping(plane, id) {
    endFaceShaping();
    const feature = model.solids.find(item => item.id === id);
    const result = evaluation.get(id);
    try {
      const descriptor = result?.placement && (cavityShaping(feature, result.placement, plane, model.solids, evaluation)
        ?? describeFaceShaping(feature, result.placement, plane));
      if (!descriptor) throw new Error('Select a box face, a cavity wall or floor, an extrusion cap, or a rectangular or circular extrusion side.');
      if (selected !== id) {
        selected = id;
        refresh();
      }
      faceShaping = faceShapingState(descriptor, descriptor.feature ?? feature);
      viewport.pickMode(null);
      updateFaceShaping();
      report('Drag the face handle or enter an exact ' + descriptor.label.toLowerCase() + '.');
    } catch (error) {
      report(error.message, true);
    }
  }

  function faceShapingState(single, feature, grouped = false) {
    const descriptor = grouped ? { ...single, ...single.allWalls } : single;
    const { amount, initialDepth = 0, mixed = false } = descriptor;
    return { min: .001, max: 100000, ...descriptor, single, grouped, mixed, feature, candidate: feature, initialDepth,
      depth: initialDepth, display: amount, input: mixed ? '' : String(Number(amount.toPrecision(7))) };
  }

  function toggleShapingWalls() {
    const previous = faceShaping;
    const edited = previous.candidate !== previous.feature;
    faceShaping = faceShapingState(previous.single, previous.feature, !previous.grouped);
    try {
      if (edited) updateFaceShaping(previous.display, previous.input);
      else {
        updateFaceShaping();
        report(faceShaping.grouped ? 'Enter one thickness for all four walls.' : 'Drag the face handle or enter an exact wall thickness.');
      }
      previous.results?.forEach(result => result.geometry.dispose());
    } catch (error) {
      faceShaping = previous;
      report(error.message, true);
    }
  }

  function updateFaceShaping(value, input) {
    const active = faceShaping;
    if (!active) return;
    if (value != null) {
      if (!(value >= active.min && value <= active.max)) {
        if (!active.rangeHint) throw new Error('Enter a positive dimension within the supported range.');
        throw new Error('Enter a ' + active.label.toLowerCase() + ' between ' + Number(active.min.toPrecision(7)) + ' and ' +
          Number(active.max.toPrecision(7)) + ' mm ' + active.rangeHint + '.');
      }
      const candidate = active.resize(value, input);
      if (candidate.profile) validateProfile(candidate.profile);
      const modelPreview = { solids: model.solids.map(item => item === active.feature ? candidate : item) };
      const results = evaluateModel(kernel, modelPreview, options.decodeAsset);
      if (results.get(candidate.id)?.invalid) {
        const reason = results.get(candidate.id).invalid;
        results.forEach(result => result.geometry.dispose());
        throw new Error(reason);
      }
      updateViewport(results, modelPreview);
      active.results?.forEach(result => result.geometry.dispose());
      const depth = active.initialDepth + (value - active.amount) / active.scale;
      Object.assign(active, { results, candidate, depth, display: value, input, mixed: false });
      report('');
    }
    viewport.extrusion({ depth: active.depth, initialDepth: active.initialDepth, start: 0, shaping: active.label, text: active.input,
      display: active.mixed ? 'Mixed' : Number(active.display.toPrecision(7)) + ' mm', mixed: active.mixed,
      toggleWalls: active.allWalls ? toggleShapingWalls : null, grouped: active.grouped,
      wallSelection: active.grouped ? active.selection(active.candidate === active.feature ? null : active.display) : null,
      center: [0, 0], plane: active.plane, basis: sketchBasis(active.plane), profile: [[-.1, -.1], [.1, -.1], [.1, .1], [-.1, .1]],
      drag: offset => {
        const delta = (offset - active.initialDepth) * active.scale;
        const value = Math.min(active.max, Math.max(active.min, active.amount + delta));
        try { updateFaceShaping(value, String(value)); } catch (error) { report(error.message, true); }
      },
      edit: text => updateFaceShaping(readModelValue(text, options.evaluateDimension), text),
      cancel: () => { endFaceShaping(); viewport.pickMode('extrude-face'); },
      options: openShapeOptions, apply: applyFaceShaping });
  }

  function openShapeOptions() {
    const feature = faceShaping.feature;
    endFaceShaping();
    choose(feature.id);
    if (feature.sketch) {
      editSketch(feature);
      showExtrusion();
    } else showSolids();
  }

  function applyFaceShaping() {
    if (!faceShaping) return false;
    const { feature, candidate } = faceShaping;
    try {
      if (candidate !== feature) saveMeasuredFeature(candidate);
      endFaceShaping();
      viewport.pickMode('extrude-face');
      report('Select another face to shape.');
      return true;
    } catch (error) {
      report(error.message, true);
      return false;
    }
  }

  function drawSweepPath(circle, plane) {
    const surface = sweepSketchPlane(circle.plane, circle.origin, plane);
    const path = circle.sweepDraft?.plane === plane ? circle.sweepDraft.path : { start: [0, 0], segments: [], closed: false };
    const previous = circle.sweepPathDrawing?.path === path ? circle.sweepPathDrawing : null;
    const pathHistory = { undo: previous?.pathHistory.undo.slice() ?? [], redo: previous?.pathHistory.redo.slice() ?? [] };
    drawing = { plane: surface, tool: previous?.tool ?? 'line', unit: circle.unit, path, pending: [],
      sweepOf: circle, sweepPlane: plane, pathHistory };
    dismissSheet();
    renderSketch();
    updateHint();
    report('The path starts at the circle center and leaves perpendicular to the circle.');
  }

  function returnToCircle(accept) {
    const { sweepOf, sweepPlane, path } = drawing;
    if (accept) {
      sweepOf.sweepDraft = { plane: sweepPlane, path };
      sweepOf.sweepPathDrawing = drawing;
      sweepOf.savedSweepPathId = '';
      sweepOf.dirty = true;
    }
    drawing = sweepOf;
    renderSketch();
    updateHint();
    report('');
    showExtrusion();
  }

  function makeExtrusionForm(current) {
    const tool = sketchTools[current.tool];
    const basis = sketchBasis(current.plane);
    const feature = current.feature;
    const existingSolid = feature && feature.kind !== 'sketch';
    const oldInputs = feature?.sketch.inputs;
    const form = element('form');
    const units = element('select');
    const unitLabel = element('label', 'Length units');
    for (const unit of Object.keys(lengthUnits)) {
      const option = element('option', unit);
      option.value = unit;
      units.append(option);
    }
    unitLabel.append(units);
    units.value = current.unit || 'mm';
    const method = element('select');
    const methodLabel = element('label', 'Extrusion type');
    for (const [value, name] of [['linear', 'Linear'], ['revolve', 'Revolve'], ['sweep', 'Sweep along path']]) {
      if ((value === 'sweep' && current.tool !== 'circle') || (value === 'revolve' && current.tool === 'text')) continue;
      const option = element('option', name);
      option.value = value;
      method.append(option);
    }
    methodLabel.append(method);
    method.value = feature?.revolve ? 'revolve' : feature?.sweep ? 'sweep' : 'linear';
    const axis = element('select');
    const axisLabel = element('label', 'Rotation axis');
    axisLabel.append(axis);
    const angleStart = dimensionField('Start angle', feature?.revolve?.inputs.start || feature?.revolve?.start || 0);
    const angleStop = dimensionField('Stop angle', feature?.revolve?.inputs.stop || feature?.revolve?.stop || 360);
    const angles = element('div');
    angles.className = 'modeling-dimensions';
    angles.append(angleStart.field, angleStop.field);
    const sweepOptions = element('div');
    sweepOptions.className = 'modeling-tools';
    for (const [plane, label] of [['u', 'Path plane U'], ['v', 'Path plane V']]) {
      sweepOptions.append(button(label, () => drawSweepPath(current, plane)));
    }
    const pathStatus = element('p');
    pathStatus.className = 'modeling-hint';
    const savedPaths = element('select');
    const savedPathsLabel = element('label', 'Saved path');
    savedPathsLabel.append(savedPaths);
    function useSavedPath(id) {
      const candidate = model.solids.find(solid => solid.id === Number(id) && solid.kind === 'sketch' && solid.sketch.path?.closed === false);
      const placement = candidate && evaluation.get(candidate.id)?.placement;
      return placement && savedSweepPath(sketchPlacement(current.plane), current.origin, candidate.sketch.path, placement);
    }
    function updateSavedPaths() {
      savedPaths.replaceChildren(new Option('Draw a path', ''));
      for (const candidate of model.solids) {
        if (useSavedPath(candidate.id)) savedPaths.append(new Option(candidate.name, candidate.id));
      }
      savedPathsLabel.hidden = method.value !== 'sweep' || savedPaths.options.length === 1;
      savedPaths.value = current.savedSweepPathId ?? '';
      if (savedPaths.value) current.sweepDraft = useSavedPath(savedPaths.value);
      else if (current.savedSweepPathId) {
        current.savedSweepPathId = '';
        current.sweepDraft = null;
      }
    }
    savedPaths.addEventListener('change', () => {
      current.savedSweepPathId = savedPaths.value;
      current.sweepPathDrawing = null;
      current.sweepDraft = useSavedPath(savedPaths.value);
      current.dirty = true;
      updateOperation();
    });
    const displayValue = value => sketchLengthInUnit(value, units.value);
    const [horizontal, vertical] = (sketchPlanes[current.plane]?.coordinates || 'U, V').split(', ');
    const origin = current.path ? [] : [horizontal, vertical].map((axis, i) =>
      dimensionField(axis + ' position', current.inputs.origin[i] || displayValue(current.origin[i])));
    const sizes = tool ? tool.dimensions.map((label, i) =>
      dimensionField(label, current.inputs.size[i] || displayValue(current.size[i]))) : [];
    const depth = dimensionField('Depth', oldInputs?.depth || displayValue(feature?.size?.[0] ?? 10));
    const cutDepth = cutDepthField(feature?.throughAll);
    const start = dimensionField('Start offset', oldInputs?.start || displayValue(feature?.start ?? 0));
    const wall = dimensionField('Wall thickness', oldInputs?.wall || displayValue(feature?.wall ?? 1));
    const reverse = element('input');
    reverse.type = 'checkbox';
    reverse.checked = !!feature?.reverse;
    const reverseLabel = element('label', 'Reverse direction');
    reverseLabel.className = 'modeling-check';
    reverseLabel.prepend(reverse);
    const op = element('select');
    const opLabel = element('label', 'Extrusion operation');
    opLabel.append(op);
    const roots = rootFeatures(model).filter(solid => solid.id !== feature?.id && evaluation.get(solid.id)?.volume > 0);
    const target = element('select');
    const targetLabel = element('label');
    const targetCaption = document.createTextNode('Target solid');
    targetLabel.append(targetCaption, target);
    if (roots.length > 1) {
      const placeholder = element('option', 'Choose a solid');
      placeholder.value = '';
      target.append(placeholder);
    }
    for (const feature of roots) {
      const option = element('option', feature.name);
      option.value = feature.id;
      target.append(option);
    }
    const originalAnchor = feature?.anchor?.id;
    if (feature?.cutTarget) {
      const anchor = model.solids.find(solid => solid.id === originalAnchor);
      if (anchor && !roots.includes(anchor)) {
        const option = element('option', anchor.name);
        option.value = anchor.id;
        target.append(option);
      } else if (!anchor) {
        const option = element('option', 'Unanchored');
        option.value = '';
        target.prepend(option);
      }
      target.value = originalAnchor ?? '';
    } else if (roots.some(feature => feature.id === current.anchor)) target.value = current.anchor;
    else if (roots.some(feature => feature.id === selected)) target.value = selected;
    for (const [value, text] of [['new', 'New solid'], ['union', 'Add to solid'], ['subtract', 'Cut intersecting solids'], ['thin', 'Thin wall']]) {
      const option = element('option', text);
      option.value = value;
      option.disabled = value === 'union' && !!existingSolid || value === 'subtract' && !roots.length && !feature?.cutTarget
        || value === 'union' && !roots.length;
      op.append(option);
    }
    function updateOperation() {
      const isCut = op.value === 'subtract';
      const linear = method.value === 'linear', revolve = method.value === 'revolve', sweep = method.value === 'sweep';
      const thin = op.querySelector('[value="thin"]');
      thin.disabled = !linear;
      if (!linear && op.value === 'thin') op.value = 'new';
      cutDepth.field.hidden = !isCut || !linear;
      depth.field.hidden = depth.input.disabled = !linear || (isCut && cutDepth.input.value === 'through');
      start.field.hidden = start.input.disabled = !linear;
      reverseLabel.hidden = !linear;
      axisLabel.hidden = angles.hidden = angleStart.input.disabled = angleStop.input.disabled = !revolve;
      sweepOptions.hidden = pathStatus.hidden = !sweep;
      if (sweep) updateSavedPaths();
      else savedPathsLabel.hidden = true;
      pathStatus.textContent = current.sweepDraft?.path.segments.length ? 'Path ready.' : 'Choose a perpendicular plane to draw the path.';
      targetCaption.textContent = op.value === 'subtract' ? 'Anchor to solid' : 'Target solid';
      wall.field.hidden = wall.input.disabled = op.value !== 'thin';
      targetLabel.hidden = op.value !== 'union' && op.value !== 'subtract';
      target.required = !targetLabel.hidden && roots.length > 0 && !(feature?.cutTarget && op.value === 'subtract');
    }
    op.value = feature?.cutTarget ? 'subtract' : feature?.wall ? 'thin' : 'new';
    op.addEventListener('change', () => {
      if (!feature && current.anchor) reverse.checked = op.value === 'subtract';
      updateOperation();
    });
    cutDepth.input.addEventListener('change', () => {
      current.dirty = true;
      updateOperation();
    });
    method.addEventListener('change', () => {
      current.dirty = true;
      updateOperation();
      updateAxis();
    });
    axis.addEventListener('change', () => {
      current.dirty = true;
      updateAxis();
    });
    updateOperation();
    const dimensions = element('div');
    dimensions.className = 'modeling-dimensions';
    dimensions.append(...[...origin, ...sizes, depth, start].map(field => field.field));
    const evaluated = element('output');
    form.append(methodLabel, unitLabel, dimensions, evaluated, axisLabel, angles, savedPathsLabel, sweepOptions, pathStatus,
      opLabel, cutDepth.field, targetLabel, reverseLabel, wall.field);
    const read = (field, min = -100000) => readingDimension(field.input, min, 100000, units.value);
    const value = field => field.input.value.trim();
    const cutAnchor = () => Number(target.value) || feature?.cutTarget;
    const canCut = () => !op.querySelector('[value="subtract"]').disabled && !!cutAnchor();
    function canPushToCut() {
      return !existingSolid && op.value === 'new' && canCut() && cutAnchor() === current.anchor;
    }
    function setCut(cut, inward = false) {
      const operation = cut ? 'subtract' : 'new';
      if (op.value !== operation) {
        op.value = operation;
        if (cut) cutDepth.input.value = 'fixed';
        updateOperation();
      }
      if (inward && cut && current.anchor && cutAnchor() === current.anchor) reverse.checked = true;
    }
    function dragState() {
      const cut = op.value === 'subtract';
      if (method.value !== 'linear' || (op.value !== 'new' && (!cut || cutDepth.input.value !== 'fixed' || !canCut()))) return;
      const magnitude = readModelValue(depth.input.value, options.evaluateDimension, units.value);
      const offset = readModelValue(start.input.value, options.evaluateDimension, units.value);
      if (!(magnitude >= .001 && magnitude <= 100000) || !(Math.abs(offset) <= 100000)) return;
      const signed = reverse.checked ? -magnitude : magnitude;
      const factor = reverse.checked ? -basis.scale[2] : basis.scale[2];
      const displayFactor = cut ? Math.abs(factor) : factor;
      return { depth: signed, start: offset, cut, canCut: canCut(), depthInput: depth.input.value,
        display: displayValue(magnitude * displayFactor) + ' ' + units.value,
        text: displayFactor === 1 ? depth.input.value : scaleSketchLength(depth.input.value, units.value, displayFactor) };
    }
    function dragDepth(signed) {
      const magnitude = Math.min(100000, Math.max(.001, Math.abs(signed)));
      depth.input.value = String(displayValue(magnitude));
      reverse.checked = signed < 0;
      current.dirty = true;
    }
    function editDepth(text) {
      const cut = op.value === 'subtract';
      const distance = readModelValue(text, options.evaluateDimension, units.value) / basis.scale[2];
      const magnitude = cut ? distance : Math.abs(distance);
      if (!(magnitude >= .001 && magnitude <= 100000)) {
        throw new Error('Enter a ' + (cut ? 'cut' : 'extrusion') + ' depth within the supported range.');
      }
      const factor = (cut ? 1 : Math.sign(distance)) / basis.scale[2];
      depth.input.value = factor === 1 ? text : scaleSketchLength(text, units.value, factor);
      if (!cut) reverse.checked = distance < 0;
      current.dirty = true;
    }
    function restoreDepth({ depth: signed, depthInput }) {
      depth.input.value = depthInput;
      reverse.checked = signed < 0;
    }
    const updateOutput = () => {
      evaluated.textContent = tool ? current.size.map(length => Number(length.toPrecision(6))).join(' × ') + ' mm' : '';
    };
    function updateAxis() {
      const chosen = axis.value || feature?.revolve?.axis;
      axis.replaceChildren();
      current.axisGuide = null;
      if (method.value === 'revolve') {
        const profile = current.path ? sketchPathPoints(current.path) : sketchOutline(current);
        const options = revolutionAxes(current.path ? current : { tool: current.tool }, profile);
        for (const candidate of options) {
          const option = element('option', candidate.label);
          option.value = candidate.key;
          axis.append(option);
        }
        if (options.some(candidate => candidate.key === chosen)) axis.value = chosen;
        const selected = options.find(candidate => candidate.key === axis.value);
        const extent = Math.max(1, ...profile.flatMap(point => point.map(Math.abs)));
        current.axisGuide = axis.value === 'x' ? [[-extent, 0], [extent, 0]]
          : axis.value === 'y' ? [[0, -extent], [0, extent]] : selected.points;
      }
      renderSketch(current);
    }
    function sync() {
      origin.forEach((field, i) => { field.input.value = current.inputs.origin[i] || displayValue(current.origin[i]); });
      sizes.forEach((field, i) => { field.input.value = current.inputs.size[i] || displayValue(current.size[i]); });
      updateOutput();
      updateOperation();
    }
    function updateDimensions() {
      if (!tool) {
        current.unit = units.value;
        updateAxis();
        return;
      }
      try {
        const position = origin.map(field => read(field));
        const size = sizes.map(field => read(field, .001));
        validateProfile(sketchOutline({ ...current, origin: position, size }));
        Object.assign(current, { origin: position, size, unit: units.value, complete: true,
          inputs: { origin: origin.map(value), size: sizes.map(value) } });
        if (method.value === 'sweep') updateOperation();
        updateAxis();
        updateHint();
        updateOutput();
      } catch {
        evaluated.textContent = 'Enter valid sketch dimensions.';
      }
    }
    let previousUnit = units.value;
    units.addEventListener('change', () => {
      for (const { input } of [...origin, ...sizes, depth, start, wall]) {
        const number = parseModelNumber(input.value);
        if (Number.isFinite(number)) {
          input.value = String(Number((number * lengthUnits[previousUnit] / lengthUnits[units.value]).toPrecision(9)));
        }
      }
      previousUnit = units.value;
      current.geometryDirty = true;
      updateDimensions();
    });
    form.addEventListener('input', () => { current.dirty = true; });
    for (const { input } of [...origin, ...sizes]) input.addEventListener('input', () => {
      current.geometryDirty = true;
      updateDimensions();
    });
    const propose = () => {
      const position = origin.map(field => read(field));
      const size = sizes.map(field => read(field, .001));
      if (current.path && !current.path.closed) throw new Error('Close the outline before extruding.');
      const profile = current.path ? sketchPathPoints(current.path) : sketchOutline({ ...current, origin: position, size });
      validateProfile(profile);
      const combine = op.value === 'union';
      const linear = method.value === 'linear';
      const revolve = method.value === 'revolve' ? {
        axis: axis.value, start: readingDimension(angleStart.input, -36000, 36000, 'deg', true),
        stop: readingDimension(angleStop.input, -36000, 36000, 'deg', true),
        inputs: { start: value(angleStart), stop: value(angleStop) }
      } : undefined;
      let sweep = method.value === 'sweep' ? current.sweepDraft : undefined;
      if (method.value === 'sweep' && !sweep?.path.segments.length) throw new Error('Draw a path for the sweep.');
      const throughAll = linear && op.value === 'subtract' && cutDepth.input.value === 'through';
      const enteredDepth = readModelValue(depth.input.value, options.evaluateDimension, units.value);
      const useFallback = (!linear || throughAll) && !(enteredDepth >= .001 && enteredDepth <= 100000);
      const fixedDepth = useFallback ? feature?.size?.[0] ?? 10 : read(depth, .001);
      const solids = [...model.solids];
      let nextId = Math.max(0, ...solids.map(solid => solid.id)) + 1;
      const linked = sweep && (!existingSolid || current.savedSweepPathId || current.sweepPathDrawing);
      if (linked) {
        const source = feature?.kind === 'sketch' ? feature : null;
        const index = source ? solids.findIndex(solid => solid.id === source.id) : -1;
        const circle = planarFeature({
          ...current, feature: source, origin: position, size, unit: units.value,
          inputs: { origin: origin.map(value), size: sizes.map(value) }
        }, source?.id ?? nextId++);
        if (index >= 0) solids[index] = circle;
        else solids.push(circle);
        let pathId = Number(current.savedSweepPathId);
        if (!pathId && current.sweepPathDrawing) {
          const path = planarFeature(current.sweepPathDrawing, nextId++);
          solids.push(path);
          pathId = path.id;
        }
        if (!pathId) throw new Error('Save or draw a path to link to this sweep.');
        sweep = { profileId: circle.id, pathId };
      }
      const sourceInUse = feature?.kind === 'sketch' && model.solids.some(solid => solid.sweep?.profileId === feature.id);
      const replaced = (linked && !existingSolid) || sourceInUse ? null : feature;
      const id = replaced?.id ?? nextId++;
      const next = { ...(replaced ?? { ...DEFAULT_TRANSFORM, id,
        name: op.value === 'subtract' ? 'Cutter' : revolve ? 'Revolve' : sweep ? 'Sweep' : 'Extrusion',
        rotation: basis.rotation, position: basis.origin.toArray(), ...((linked || sourceInUse) ? { scale: basis.scale } : {}) }),
        kind: 'extrusion', profile, size: [fixedDepth], start: linear ? read(start) : feature?.start,
        reverse: reverse.checked, throughAll, revolve, sweep,
        wall: op.value === 'thin' ? read(wall, .001) : undefined,
        cutTarget: op.value === 'subtract' ? Number(target.value) || feature?.cutTarget : undefined,
        sketch: { ...(current.path ? { tool: 'path', path: current.path } : { tool: current.tool, origin: position, size, ...sketchSettings(current) }),
          unit: units.value,
          inputs: { origin: origin.map(value), size: sizes.map(value),
            depth: useFallback ? String(displayValue(fixedDepth)) : value(depth), start: value(start), wall: value(wall) } }
      };
      const followsCircle = linked && !replaced && !next.cutTarget && !combine;
      const anchorId = followsCircle ? sweep.profileId
        : next.cutTarget ? Number(target.value) || undefined : combine ? Number(target.value) : current.anchor;
      const anchor = followsCircle ? sketchPlacement(current.plane) : evaluation.get(anchorId)?.placement;
      if (!replaced || ((op.value === 'subtract' || combine) && anchorId !== originalAnchor)) {
        if (replaced) {
          const result = evaluation.get(id);
          Object.assign(next, placementFields(result.placement, feature.rotation));
          if (feature.motions) next.motions = Object.fromEntries(Object.entries(feature.motions)
            .map(([mode, motion]) => [mode, motionInWorld(result.frame, motion)]));
        }
        next.anchor = anchor ? { id: anchorId, frame: (followsCircle ? anchor : rigidFrame(anchor)).toArray(),
          rigid: !followsCircle } : undefined;
      }
      if (replaced) {
        const index = solids.findIndex(solid => solid.id === id);
        if (replaced.kind === 'sketch' || !!replaced.cutTarget !== !!next.cutTarget) {
          solids.splice(index, 1);
          solids.push(next);
        } else solids[index] = next;
      } else solids.push(next);
      const combinedId = nextId;
      if (combine) solids.push({ ...DEFAULT_TRANSFORM, id: combinedId, kind: 'boolean', name: 'Add extrusion',
        operation: 'union', operands: [Number(target.value), id],
        appearance: model.solids.find(solid => solid.id === Number(target.value))?.appearance });
      if (solids.length > MAX_FEATURES) throw new Error('This model has reached its 64-feature limit.');
      return { next: { solids }, id, selected: combine ? combinedId : id,
        message: existingSolid ? 'Sketch updated.' : next.cutTarget ? 'Cutter added.' : 'Solid extruded.',
        fit: !existingSolid, required: linked ? id : undefined };
    };
    const apply = () => {
      const proposal = propose();
      commit(proposal.next, proposal.selected, proposal.message, proposal.fit, proposal.required);
    };
    formAction(form, existingSolid ? 'Apply sketch' : 'Extrude', apply);
    return { form, sync, updateDimensions, sizes, apply, propose, dragState, dragDepth, editDepth, restoreDepth, canPushToCut, setCut };
  }

  function showMeshImport(name, bytes) {
    const { center, longest } = stlBounds(bytes);
    showSheet('Import STL');
    const form = element('form');
    form.append(element('p', 'Longest side ' + Number(longest.toPrecision(6)) + ' STL units.'));
    const units = element('select');
    const unitsLabel = element('label', 'Import scale');
    unitsLabel.append(units);
    for (const [value, text] of [
      ['1', 'As supplied'], ['10', 'Centimetres to millimetres'], ['1000', 'Metres to millimetres'],
      ['25.4', 'Inches to millimetres'], ['fit', 'Set longest side']
    ]) {
      const option = element('option', text);
      option.value = value;
      units.append(option);
    }
    const minScale = .001;
    const maxScale = 1000;
    const fitLength = Math.max(longest * minScale, Math.min(50, longest * maxScale));
    if (longest > 0 && (longest < 1 || longest > 1000)) units.value = 'fit';
    const length = dimensionField('Longest side in model units', fitLength || 50);
    const centerMesh = element('input');
    centerMesh.type = 'checkbox';
    centerMesh.checked = true;
    const centerLabel = element('label', 'Center mesh in model');
    centerLabel.className = 'modeling-check';
    centerLabel.prepend(centerMesh);
    const toggle = () => { length.field.hidden = units.value !== 'fit'; };
    units.addEventListener('change', toggle);
    toggle();
    form.append(unitsLabel, length.field, centerLabel);
    formAction(form, 'Import mesh', () => {
      const requested = units.value === 'fit' ? readingDimension(length.input, 0) / longest : Number(units.value);
      if (!Number.isFinite(requested) || requested < minScale - 1e-12 || requested > maxScale + 1e-9) {
        throw new Error('Choose a scale between 0.001× and 1000×.');
      }
      const factor = Math.max(minScale, Math.min(maxScale, requested));
      const position = centerMesh.checked ? center.map(value => -value * factor) : [0, 0, 0];
      add({ kind: 'stl', name: name.replace(/\.stl$/i, '').slice(0, 60) || 'Imported STL',
        position, scale: [factor, factor, factor], attachment: { name, mimeType: 'model/stl', content: options.encodeAsset(bytes) } }, true);
    });
    sheet.append(form);
  }

  function stlExportButton() {
    const control = button('Export STL', showStlExport, options.wireToolbarButton);
    control.dataset.modelStlExport = '';
    control.disabled = !rootFeatures(model).some(feature => hasStlGeometry(evaluation.get(feature.id)));
    return control;
  }

  function saveStl(name, geometries) {
    const triangles = geometries.reduce((total, geometry) => total +
      (geometry.getIndex()?.count ?? geometry.getAttribute('position').count) / 3, 0);
    if (!triangles) throw new Error('There is no mesh to export.');
    if (STL_HEADER_BYTES + triangles * STL_TRIANGLE_BYTES > options.maxExportBytes) {
      throw new Error('The STL exceeds the file size limit. Try exporting a single solid.');
    }
    return options.exportSTL(name, binaryStl(geometries));
  }

  function showStlExport() {
    showSheet('Export STL');
    const exportModel = model;
    const form = element('form');
    const scope = element('select');
    const label = element('label', 'Export scope');
    scope.append(new Option('Whole model', 'whole'));
    const picked = rootFeatures(model).find(feature => feature.id === selected && hasStlGeometry(evaluation.get(feature.id)));
    if (picked) scope.append(new Option('Selected solid (' + picked.name + ')', String(picked.id)));
    label.append(scope);
    form.append(label);
    formAction(form, 'Save STL', async () => {
      if (model !== exportModel) {
        showStlExport();
        report('The model changed. Review the export scope.');
        return;
      }
      if (scope.value !== 'whole') {
        const feature = rootFeatures(model).find(item => item.id === Number(scope.value));
        const result = feature && evaluation.get(feature.id);
        if (!hasStlGeometry(result)) throw new Error('Select an available solid to export.');
        await saveStl(feature.name, [result.geometry]);
      } else {
        const meshes = [], solids = [];
        for (const feature of rootFeatures(model)) {
          if (feature.kind === 'sketch') continue;
          const result = evaluation.get(feature.id);
          if (!result || result.invalid) {
            throw new Error(feature.name + '. ' + (result?.invalid || 'Geometry is unavailable.'));
          }
          if (!hasStlGeometry(result)) continue;
          (result.volume > 0 ? solids : meshes).push(result.geometry);
        }
        const triangleLimit = Math.floor((options.maxExportBytes - STL_HEADER_BYTES) / STL_TRIANGLE_BYTES);
        const merged = solids.length > 1 ? mergeStlSolids(kernel, solids, triangleLimit) : null;
        try {
          await saveStl(options.getModelName(), meshes.concat(merged ? [merged] : solids));
        } finally {
          merged?.dispose();
        }
      }
    });
    sheet.append(form);
  }

  function showModelTools() {
    cancelEdgeFinish();
    showSheet('Model tools');
    const actions = element('div');
    actions.className = 'modeling-tools';
    for (const view of ['orbit', 'top', 'front', 'right']) {
      actions.append(button(view[0].toUpperCase() + view.slice(1), () => {
        if (view === 'top' && drawing) {
          dismissSheet();
          setSketchTop(true);
        } else if (stopTool()) {
          viewport.view(view, true);
        }
      }));
    }
    actions.append(wireframeButton(), hiddenLinesButton(), button('Fit', () => { dismissSheet(); viewport.view(undefined, true); }),
      button('Measure distance', startMeasuring), button('Solids and coordinates', showSolids), stlExportButton());
    if (options.editable) {
      const paste = button('Paste object', attempt(pasteObject));
      paste.disabled = !modelClipboard;
      const clipboard = element('div');
      clipboard.className = 'modeling-tools';
      clipboard.append(button('Copy object', attempt(copyObject)), paste);
      sheet.append(clipboard);
    }
    for (const [key, plane] of Object.entries(sketchPlanes)) {
      actions.append(button(plane.label, () => {
        workSurface = null;
        sketchPlane = key;
        stopTool();
        viewport.workPlane(key, true);
        report('Work plane selected.');
      }));
    }
    if (options.editable && model.solids.length) actions.append(button('Rotate model in 3D', () => {
      stopTool();
      panel.hidden = false;
      showAssemblyRotation();
    }));
    sheet.append(actions);
    const url = options.sourceUrl?.();
    if (url) {
      const link = element('a', 'Open source model');
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      sheet.append(link);
    }
    if (options.editable) {
      const form = element('form');
      const label = element('label', 'Source link');
      const input = element('input');
      input.type = 'url';
      input.placeholder = 'https://…';
      input.value = url || '';
      label.append(input);
      form.append(label);
      formAction(form, 'Save source link', () => {
        options.setSourceUrl(input.value);
        dismissSheet();
      });
      sheet.append(form);
    }
  }

  function endMeasurement() {
    if (!measuring) return false;
    measuring = false;
    viewport.pickMode(null);
    updateHint();
    report('');
    return true;
  }

  function updateDimensionTargets(draft = drawing, align = false) {
    const targets = [];
    if (draft?.complete || draft?.path?.start) {
      targets.push(...sketchDimensionTargets(draft, sketchPlacement(draft.plane), dimensionBasis, 'draft'));
    }
    for (const feature of model.solids) {
      if (feature.kind !== 'sketch' || !feature.sketch || feature.id === draft?.feature?.id) continue;
      const pose = evaluation.get(feature.id)?.placement;
      if (pose) targets.push(...sketchDimensionTargets(feature.sketch, pose, dimensionBasis, feature.id));
    }
    viewport.dimensions(dimensionBasis, targets, align && targets.length > 0);
    return targets.length > 0;
  }

  function referenceMovesWith(reference, target) {
    const seen = new Set();
    function follows(id) {
      if (id === target) return true;
      if (id == null || seen.has(id)) return false;
      seen.add(id);
      const feature = model.solids.find(item => item.id === id);
      return [evaluation.get(id)?.inheritedAnchor, ...(feature ? featureDependencies(feature) : [])].some(follows);
    }
    return follows(reference);
  }

  function resolveMeasurementEdit(dimension, first, second) {
    if (dimension.edit) return dimension.edit;
    if (dimension.angle) return resolveAngleEdit(dimension, first, second);
    if (!dimension.a || dimension.value < 1e-6) return;
    const solid = dimension.a.length === 3;
    const direction = solid ? new Vector3(...dimension.b).sub(new Vector3(...dimension.a)).normalize()
      : dimensionBasis.u.clone().multiplyScalar(dimension.b[0] - dimension.a[0])
        .addScaledVector(dimensionBasis.v, dimension.b[1] - dimension.a[1]).normalize();
    if (second && first.source !== second.source) {
      if (model.solids.some(item => item.id === second.source && ['mirror', 'linear'].includes(item.kind))) return;
      if ((dimension.perpendicular || dimension.externalClearance || dimension.label === 'Point distance')
          && first.source !== 'draft' && second.source !== 'draft' && !referenceMovesWith(first.source, second.source)) {
        if (dimension.externalClearance && second.kind === 'edge') direction.negate();
        return { move: { source: second.source, direction, value: dimension.value } };
      }
      return;
    }
    const feature = model.solids.find(item => item.id === first.source);
    if (solid) {
      const parameter = feature && solidDimensionParameter(feature, evaluation.get(feature.id)?.placement, dimension);
      if (parameter) return { parameter };
      if (feature && !feature.cutTarget) {
        const cutters = model.solids.filter(item => item.cutTarget)
          .map(item => cutterDimensionParameter(item, evaluation.get(item.id)?.placement, dimension)).filter(Boolean);
        if (cutters.length === 1) return { parameter: cutters[0] };
      }
    } else if (dimension.perpendicular && second) {
      const sketch = first.source === 'draft' ? drawing : feature?.sketch;
      if (first.axis != null && first.axis === second.axis && sketch?.size) {
        const axis = 1 - second.axis;
        return { edge: { ...second, axis, ratio: dimension.value / sketch.size[axis] } };
      }
      if (sketch?.path) {
        const vector = dimension.b.map((coordinate, i) => (coordinate - dimension.a[i]) / dimension.value);
        return { edge: second, spacing: { direction: vector, value: dimension.value } };
      }
    }
  }

  function resolveAngleEdit(dimension, first, second) {
    if (!dimension.turnSign || !second) return;
    const source = second.source;
    const feature = model.solids.find(item => item.id === source);
    const solid = dimension.center.length === 3;
    const angle = {
      source, center: dimension.center, axis: solid ? dimension.axis : [0, 0, 1],
      sign: dimension.turnSign, value: dimension.value, first, second
    };
    if (first.source !== source) {
      if (!feature || ['mirror', 'linear'].includes(feature.kind) || first.source === 'draft' ||
          referenceMovesWith(first.source, source)) return;
      return { angle: { ...angle, object: true } };
    }
    if (solid) {
      const edges = extrusionCorner(feature, evaluation.get(source)?.placement, first, second);
      if (edges) return { angle: { ...angle, first: edges[0], second: edges[1] } };
      return;
    }
    const sketch = feature ? feature.sketch : drawing;
    if (!sketch?.path) return;
    const linked = sketch.sweepOf || sketch.sweepStartDirection ||
      model.solids.some(item => item.sweep?.pathId === (feature ?? sketch.feature)?.id && item.sweep?.profileId);
    if (linked && [second.fromVertex, second.vertex].some(vertex =>
      vertex < 2 && vertex !== first.fromVertex && vertex !== first.vertex)) return;
    return { angle };
  }

  function editAngleMeasurement(angle, feature, value) {
    const delta = (value - angle.value) * angle.sign;
    const rotation = turnAboutIntersection(angle, delta);
    const rotatePoint = point => new Vector3(...point).applyMatrix4(rotation).toArray().slice(0, point.length);
    const rotated = [angle.second.a, angle.second.b].map(rotatePoint);
    if (angle.object) {
      let worldRotation = rotation;
      if (angle.center.length === 2) {
        const [x, y] = angle.center;
        const center = dimensionBasis.origin.clone().addScaledVector(dimensionBasis.u, x)
          .addScaledVector(dimensionBasis.v, y).toArray();
        worldRotation = turnAboutIntersection({ center, axis: dimensionBasis.normal.toArray() }, delta);
      }
      const { placement, frame } = evaluation.get(feature.id);
      saveMeasuredFeature(rotateMeasuredFeature(feature, placement, frame, worldRotation));
    } else {
      const sketch = turnSketchLine(feature?.sketch ?? drawing, angle.first, angle.second, rotated);
      const profile = measuredProfile(sketch);
      if (feature) saveMeasuredFeature({ ...feature, sketch, profile });
      else {
        updatePath(sketch.path, drawing.pending);
        report('Angle updated.');
      }
    }
    return { value, rotated, alignment: { center: angle.center, axis: angle.axis, sign: angle.sign } };
  }

  function measuredProfile(sketch) {
    const profile = sketch.path ? sketchPathPoints(sketch.path) : sketchOutline(sketch);
    if (sketch.size?.some(size => size < .001 || size > 100000) ||
        profile.some(point => point.some(value => !Number.isFinite(value) || Math.abs(value) > 100000))) {
      throw new Error('Keep sketch dimensions and coordinates within the supported range.');
    }
    if (sketch.path?.closed !== false) validateProfile(profile);
    return profile;
  }

  function saveMeasuredFeature(feature) {
    const solids = model.solids.map(item => item.id === feature.id ? feature : item);
    saveModel({ solids }, feature.id);
    if (!drawing) showInspector();
    updateHistory();
    updateViewport();
    reportFeatureChange(feature.id, 'Dimension updated.');
  }

  function editMeasurement(change, text, unit) {
    if (change.angle) {
      const value = readModelValue(text, options.evaluateDimension, unit, true);
      if (!Number.isFinite(value) || value < (change.angle.object ? 0 : .001) || value > 180) {
        throw new Error('Enter an angle within the supported range.');
      }
      const feature = model.solids.find(item => item.id === change.angle.source);
      return editAngleMeasurement(change.angle, feature, value);
    }
    const value = readModelValue(text, options.evaluateDimension, unit);
    const minimum = change.parameter || (change.edge && !change.spacing) ? .001 : 0;
    if (!Number.isFinite(value) || value < minimum || value > 100000) throw new Error('Enter a valid dimension.');
    const source = (change.parameter ?? change.move ?? change.edge ?? change.to).source;
    const feature = model.solids.find(item => item.id === source);
    if (change.move && feature) {
      const { direction, value: previous } = change.move;
      saveMeasuredFeature(translateMeasuredFeature(feature, evaluation.get(source)?.frame, direction, value - previous));
      return value;
    }
    if (change.parameter && feature) {
      const next = resizeSolidDimension(feature, change.parameter, value, text, unit);
      if (next.sketch !== feature.sketch && change.parameter.profileEdge) next.profile = measuredProfile(next.sketch);
      else if (next.profile && next.profile !== feature.profile) validateProfile(next.profile);
      saveMeasuredFeature(next);
      return value;
    }
    const sketch = feature ? feature.sketch : drawing;
    if (!sketch) throw new Error('This dimension is no longer available.');
    const next = editMeasuredSketch(sketch, change, value, text);
    const profile = measuredProfile(next);
    if (!feature && next.path) {
      updatePath(next.path, drawing.pending);
    } else if (!feature) {
      Object.assign(drawing, next, { dirty: true, geometryDirty: true });
      drawing.extrusion?.sync();
      renderSketch();
      updateHint();
    } else {
      saveMeasuredFeature({ ...feature, sketch: next, profile });
      return value;
    }
    report('Dimension updated.');
    return value;
  }

  function startMeasuring() {
    endDirectExtrusion();
    if (endMeasurement()) return;
    setWorkbenchTool('measure');
    viewport.cancelTransform();
    const feature = model.solids.find(item => item.id === selected && item.kind === 'sketch');
    const onSolid = !drawing && !feature && viewport.hasSolidEdges();
    let hasTargets = onSolid;
    if (!onSolid) {
      const pose = feature && evaluation.get(feature.id)?.placement;
      const placement = pose && placementFields(pose, feature.rotation);
      const plane = drawing?.plane ?? (placement ? { origin: placement.position, rotation: placement.rotation }
        : workSurface?.plane ?? sketchPlane);
      // Measurements are in world units along this plane, even when the sketch itself is scaled.
      dimensionBasis = { ...sketchBasis(plane), scale: [1, 1, 1] };
      hasTargets = updateDimensionTargets(drawing, true);
    }
    if (!hasTargets && drawing && !drawing.path && !drawing.complete) {
      showExtrusion(0);
      return;
    }
    dismissSheet();
    panel.hidden = true;
    measuring = onSolid ? 'solid-dimensions' : 'dimensions';
    viewport.pickMode(measuring);
    updateHint();
    if (!hasTargets) report('Draw a sketch first, then select an edge or point.');
  }

  function showSolids() {
    if (!panel.hidden) { panel.hidden = true; return; }
    stopTool();
    panel.hidden = false;
  }

  function setWorkbenchTool(mode) {
    activeTool = mode;
    viewport.transformMode(mode === 'move' || mode === 'rotate' ? mode : 'pointer');
    updateHint();
  }

  function activateFeatureTool(mode) {
    const repeated = activeTool === mode;
    if (!repeated && !stopTool()) return;
    setWorkbenchTool(mode);
    if (mode === 'fillet' || mode === 'chamfer') {
      const feature = finishSelection.size ? undefined : model.solids.find(item => item.id === selected && item.finish?.tool === mode);
      if (repeated) showFinishOptions(mode, feature);
      else pickFinishEdge(mode);
    } else showLinkedTool(mode);
  }

  function copyObject() {
    if (!stopTool()) return;
    const feature = model.solids.find(item => item.id === selected);
    const result = evaluation.get(selected);
    if (!feature || !result || result.invalid) throw new Error('Select an available object to copy.');
    let copies;
    if (result.sketch) {
      copies = sketchClipboardParts(feature).map(({ feature: sketch, placement }) => independentObject(sketch, placement));
    } else if (['mirror', 'linear', 'edgeFinish', 'boolean', 'slicer'].includes(feature.kind) || feature.sweep?.profileId) {
      const bytes = binaryStl([result.geometry]);
      if (bytes.byteLength > MAX_STL_BYTES) throw new Error('The copied mesh exceeds the STL size limit.');
      copies = [{ ...DEFAULT_TRANSFORM, kind: 'stl', name: feature.name, appearance: result.appearance,
        attachment: { name: feature.name + '.stl', mimeType: 'model/stl', content: options.encodeAsset(bytes) } }];
    } else {
      copies = [independentObject(feature, result.placement)];
    }
    modelClipboard = copies;
    dismissSheet();
    report('Object copied.');
  }

  function sketchClipboardParts(feature) {
    const placement = evaluation.get(feature.id).placement;
    if (feature.kind === 'sketch') return [{ feature, placement }];
    const source = model.solids.find(item => item.id === feature.source);
    const parts = sketchClipboardParts(source);
    if (feature.kind === 'mirror') {
      const reflection = placement.clone().multiply(evaluation.get(source.id).placement.clone().invert());
      return parts.map(part => ({ ...part, placement: part.placement.clone().premultiply(reflection) }));
    }
    const offsets = linearOffsets(feature.counts, feature.spacing, new Matrix4().fromArray(feature.axes));
    if (offsets.length * parts.length >= MAX_FEATURES) throw new Error('Select a smaller sketch pattern to copy.');
    return offsets.flatMap(offset => {
      const copy = placement.clone().multiply(new Matrix4().makeTranslation(offset.x, offset.y, offset.z));
      return parts.map(part => ({ ...part, placement: part.placement.clone().premultiply(copy) }));
    });
  }

  function independentObject(feature, placement) {
    const { id, anchor, cutTarget, throughAll, motions, expressions, ...data } = structuredClone(feature);
    if (data.sketch && placement.determinant() < 0) {
      // Move the reflection into the sketch, so its editable plane keeps positive scale.
      placement = placement.clone().multiply(new Matrix4().makeScale(-1, 1, 1));
      const { sketch } = data;
      const crossPlane = ([x, y]) => [-x, y];
      if (sketch.path) {
        sketch.path.start = crossPlane(sketch.path.start);
        for (const segment of sketch.path.segments) {
          segment.points = segment.points.map(crossPlane);
          if (segment.kind === 'centerArc') segment.clockwise = !segment.clockwise;
        }
        data.profile = data.profile.map(crossPlane);
      } else {
        sketch.origin[0] = -sketch.origin[0] - (sketch.tool === 'corner' ? sketch.size[0] : 0);
        sketch.inputs.origin[0] = sketchLengthInUnit(sketch.origin[0], sketch.unit) + ' ' + sketch.unit;
        if (sketchTools[sketch.tool].polygon) {
          sketch.angle = 180 - sketch.angle;
          sketch.angleInput = '';
        } else if (sketch.tool === 'text') sketch.mirroredText = !sketch.mirroredText;
        data.profile = sketchOutline(sketch);
      }
    }
    return { ...data, ...placementFields(placement, feature.rotation) };
  }

  function pasteObject() {
    if (!modelClipboard) return;
    if (!stopTool()) return;
    const firstId = Math.max(0, ...model.solids.map(feature => feature.id)) + 1;
    const copies = structuredClone(modelClipboard).map((copy, index) => {
      copy.position[0] += 10;
      return { ...copy, id: firstId + index, name: (copy.name + ' copy').slice(0, 60) };
    });
    commit({ solids: [...model.solids, ...copies] }, firstId,
      copies.length === 1 ? 'Independent copy added.' : 'Independent copies added.', false, firstId);
  }

  function chooseMirrorFace(plane, id) {
    const placement = evaluation.get(id)?.placement;
    if (!placement) return;
    const basis = sketchBasis(plane);
    const inverse = placement.clone().invert();
    mirrorDraft.reference = { id, point: basis.origin.applyMatrix4(inverse).toArray(),
      normal: basis.normal.applyNormalMatrix(new Matrix3().getNormalMatrix(inverse)).toArray() };
    showLinkedTool('mirror');
  }

  function showLinkedTool(mode) {
    if (mode === 'slicer') return showSlicer();
    setWorkbenchTool(mode);
    viewport.pickMode(null);
    const selectedFeature = model.solids.find(item => item.id === selected);
    const existing = selectedFeature?.kind === mode ? selectedFeature : null;
    const candidates = (existing ? model.solids.slice(0, model.solids.indexOf(existing)) : rootFeatures(model))
      .filter(item => !item.construction && !item.cutTarget && !evaluation.get(item.id)?.invalid);
    if (!candidates.length) {
      report('Draw a sketch or add a solid first.');
      return;
    }
    dismissSheet();
    showSheet(mode === 'mirror' ? 'Mirror' : 'Linear replication', () => {
      mirrorDraft = null;
      viewport.clearPick();
      dismissSheet();
    });
    const form = element('form');
    const source = element('select');
    const sourceLabel = element('label', 'Source object');
    sourceLabel.append(source);
    for (const item of candidates) source.append(new Option(item.name, item.id));
    source.value = (mode === 'mirror' ? mirrorDraft?.source : undefined) ?? existing?.source ??
      (candidates.some(item => item.id === selected) ? selected : candidates.at(-1).id);
    form.append(sourceLabel);
    const previous = existing?.reference;
    let build;
    if (mode === 'mirror') {
      const references = new Map([
        ['XY plane', { point: [0, 0, 0], normal: [0, 0, 1] }],
        ['XZ plane', { point: [0, 0, 0], normal: [0, 1, 0] }],
        ['YZ plane', { point: [0, 0, 0], normal: [1, 0, 0] }]
      ]);
      if (previous?.id != null && previous.line == null) references.set('Saved face', previous);
      if (mirrorDraft?.reference) references.set('Picked face', mirrorDraft.reference);
      for (const sketch of model.solids) {
        if (sketch.kind !== 'sketch' || ['circle', 'ellipse', 'text'].includes(sketch.sketch.tool) || (existing && sketch.id >= existing.id)) continue;
        const edges = sketch.sketch.path?.segments ?? sketch.profile.map(() => ({ kind: 'line' }));
        for (const [line, segment] of edges.entries()) {
          if (segment.kind === 'line') references.set(edges.length === 1 ? 'Line in ' + sketch.name :
            sketch.name + ' · Edge ' + (line + 1), { id: sketch.id, line });
        }
      }
      const reference = element('select');
      const label = element('label', 'Mirror reference');
      label.append(reference);
      for (const name of references.keys()) reference.append(new Option(name, name));
      const match = [...references].find(([, plane]) => JSON.stringify(plane) === JSON.stringify(previous));
      reference.value = mirrorDraft?.reference ? 'Picked face' : match?.[0] ?? 'YZ plane';
      form.append(label, button('Pick planar face', () => {
        mirrorDraft = { source: source.value };
        dismissSheet();
        viewport.pickMode('mirror-face');
        report('Tap a planar face to use it as the mirror plane.');
      }));
      build = () => ({ reference: references.get(reference.value) });
    } else {
      const directions = element('select');
      const directionLabel = element('label', 'Pattern axes');
      directionLabel.append(directions);
      const frames = new Map([['World axes', new Matrix4()],
        ['Sketch plane', rigidFrame(sketchPlacement(workSurface?.plane ?? sketchPlane)).setPosition(0, 0, 0)]]);
      if (existing) frames.set('Saved axes', new Matrix4().fromArray(existing.axes));
      for (const name of frames.keys()) directions.append(new Option(name, name));
      directions.value = existing ? 'Saved axes' : 'World axes';
      form.append(directionLabel);
      const fields = element('div');
      fields.className = 'modeling-dimensions';
      const counts = ['X', 'Y', 'Z'].map((axis, i) =>
        dimensionField(axis + ' count', existing?.patternInputs?.counts[i] || (existing?.counts[i] ?? (i === 0 ? 3 : 1))));
      const spacing = ['X', 'Y', 'Z'].map((axis, i) =>
        dimensionField(axis + ' spacing', existing?.patternInputs?.spacing[i] || (existing?.spacing[i] ?? 20)));
      fields.append(...counts.flatMap((field, i) => [field.field, spacing[i].field]));
      form.append(fields);
      build = () => {
        const repeats = counts.map(field => readingDimension(field.input, 1, 128, ''));
        const distances = spacing.map(field => readingDimension(field.input));
        const total = repeats.reduce((product, count) => product * count, 1);
        if (!repeats.every(Number.isInteger) || total < 2 || total > 128) throw new Error('Enter whole counts for 2–128 instances.');
        if (distances.some((value, i) => repeats[i] > 1 && Math.abs(value) < .001)) throw new Error('Enter spacing for each repeated axis.');
        return { counts: repeats, spacing: distances, axes: frames.get(directions.value).toArray(),
          patternInputs: { counts: counts.map(field => field.input.value), spacing: spacing.map(field => field.input.value) } };
      };
    }
    formAction(form, existing ? 'Apply changes' : mode === 'mirror' ? 'Create mirror' : 'Create pattern', () => {
      const id = existing?.id ?? Math.max(0, ...model.solids.map(item => item.id)) + 1;
      const feature = { ...DEFAULT_TRANSFORM, ...existing, kind: mode, id,
        name: existing?.name ?? (mode === 'mirror' ? 'Mirror of ' : 'Pattern of ') + model.solids.find(item => item.id === Number(source.value)).name,
        source: Number(source.value), ...build() };
      const solids = existing ? model.solids.map(item => item.id === id ? feature : item) : [...model.solids, feature];
      commit({ solids }, id, mode === 'mirror' ? 'Linked mirror updated.' : 'Linked pattern updated.', false, id);
      mirrorDraft = null;
      viewport.clearPick();
    });
    sheet.append(form);
  }

  function setSlicePicking(picking) {
    viewport.pickMode(picking ? 'slice-face' : null);
    if (options.dedicated) views.hidden = !picking;
    cancelSlicePlane.hidden = !picking;
  }

  function cancelSlicePick() {
    if (!pendingSliceFace) return false;
    pendingSliceFace = null;
    setSlicePicking(false);
    viewport.clearPick();
    sheet.hidden = false;
    report('');
    return true;
  }

  function showSlicer() {
    setWorkbenchTool('slicer');
    pendingSliceFace = null;
    setSlicePicking(false);
    viewport.clearPick();
    const selectedFeature = model.solids.find(feature => feature.id === selected);
    const existing = selectedFeature?.kind === 'slicer' ? selectedFeature : null;
    const roots = rootFeatures(existing ? { solids: model.solids.filter(feature => feature !== existing) } : model);
    const eligible = existing ? model.solids.slice(0, model.solids.indexOf(existing)) : roots;
    const candidates = eligible.filter(feature => roots.includes(feature) && evaluation.get(feature.id)?.volume > 0);
    if (!candidates.length) {
      report('Select a closed solid to slice.', true);
      return;
    }
    function closeSlicer() {
      pendingSliceFace = null;
      setSlicePicking(false);
      viewport.clearPick();
      dismissSheet();
      updateViewport();
    }
    showSheet('Slicer', closeSlicer);
    const form = element('form');
    const source = element('select');
    source.setAttribute('aria-label', 'Source object');
    const sourceLabel = element('label', 'Source object');
    sourceLabel.append(source);
    for (const feature of candidates) source.append(new Option(feature.name, feature.id));
    const preferred = candidates.find(feature => feature.id === (existing?.source ?? selected)) ?? candidates.at(-1);
    source.value = preferred.id;
    const sourceFeature = () => candidates.find(feature => feature.id === Number(source.value));

    const mode = element('select');
    mode.setAttribute('aria-label', 'Slice mode');
    const modeLabel = element('label', 'Slice mode');
    mode.append(new Option('Equal slices', 'count'), new Option('From picked faces', 'face'),
      new Option('Axis intervals', 'interval'));
    mode.value = existing ? existing.slice.mode ?? 'interval' : 'count';
    modeLabel.append(mode);
    const spacing = element('select');
    spacing.setAttribute('aria-label', 'Spacing');
    const spacingLabel = element('label', 'Spacing');
    spacing.append(new Option('Offset pieces', 'offset'), new Option('Cut gaps', 'cut'));
    spacing.value = existing?.slice.spacing ?? 'offset';
    spacingLabel.append(spacing);
    const axes = element('select');
    axes.setAttribute('aria-label', 'Slice axes');
    const axesLabel = element('label', 'Slice axes');
    axes.append(new Option('World axes', 'world'), new Option('Object axes', 'object'));
    axes.value = existing?.slice.axes ?? 'world';
    axesLabel.append(axes);
    form.append(sourceLabel, modeLabel, spacingLabel, axesLabel);

    const geometry = evaluation.get(preferred.id).geometry;
    geometry.computeBoundingBox();
    const widest = geometry.boundingBox.getSize(new Vector3()).x;
    const defaultStep = Math.min(100000, Math.max(.001, Math.ceil(widest / 3 * 1000) / 1000));
    const defaultGap = Math.max(.001, Number((defaultStep / 10).toPrecision(3)));
    const axisNames = ['X', 'Y', 'Z'];
    const intervals = axisNames.map((axis, i) => dimensionField(axis + ' interval',
      existing?.slice.inputs?.intervals?.[i] || (existing?.slice.intervals?.[i] ?? (i === 0 ? defaultStep : 0))));
    const counts = axisNames.map((axis, i) => dimensionField(axis + ' count',
      existing?.slice.inputs?.counts?.[i] || (existing?.slice.counts?.[i] ?? (i === 0 ? 3 : 1))));
    const gaps = axisNames.map((axis, i) => dimensionField(axis + ' gap',
      existing?.slice.inputs?.gaps?.[i] || (existing?.slice.gaps?.[i] ?? defaultGap)));

    const axisFields = element('div');
    axisFields.className = 'modeling-dimensions';
    const faceFields = element('div');
    faceFields.className = 'modeling-slice-planes';
    const note = element('p');
    form.append(axisFields, faceFields, note);
    const entries = (existing?.slice.planes || []).map(plane => ({
      face: plane,
      width: plane.inputs?.width || plane.width,
      gap: plane.inputs?.gap || plane.gap
    }));

    function mark(entry) {
      if (!entry?.face) return;
      const item = sourceFeature();
      const result = evaluation.get(item.id);
      const { point, normal } = worldSliceFace(entry.face, result.placement);
      if (entry.face.boundary) {
        const [, high] = sliceProjection(result.geometry, normal);
        point.addScaledVector(normal, high - normal.dot(point));
      }
      viewport.markSliceFace(item.id, point, normal);
    }
    function pick(entry) {
      const input = sourceFeature();
      viewport.update(evaluation, [input], input.id, null, []);
      sheet.hidden = true;
      setSlicePicking(true);
      pendingSliceFace = (plane, id) => {
        if (id !== input.id) {
          report('Pick a face on the source object.', true);
          return;
        }
        const { origin, normal } = sketchBasis(plane);
        const result = evaluation.get(id);
        const inverse = result.placement.clone().invert();
        const inward = normal.clone().negate();
        const [min, max] = sliceProjection(result.geometry, inward);
        entry.face = {
          boundary: Math.abs(inward.dot(origin) - min) <= Math.max(1e-5, (max - min) * 1e-6),
          point: origin.clone().applyMatrix4(inverse).toArray(),
          normal: normal.clone().applyNormalMatrix(new Matrix3().getNormalMatrix(inverse)).toArray()
        };
        pendingSliceFace = null;
        if (!entries.includes(entry)) entries.push(entry);
        setSlicePicking(false);
        sheet.hidden = false;
        renderFaces();
        mark(entry);
        report('Slice plane selected.');
      };
      report('Tap a face on the source object.');
    }
    function renderFaces() {
      faceFields.replaceChildren();
      entries.forEach((entry, i) => {
        const row = element('fieldset');
        const title = 'Plane ' + (i + 1);
        const dimensions = element('div');
        dimensions.className = 'modeling-dimensions';
        const width = dimensionField(title + ' slice width', entry.width);
        const gap = dimensionField(title + ' gap', entry.gap);
        width.input.oninput = () => { entry.width = width.input.value; };
        gap.input.oninput = () => { entry.gap = gap.input.value; };
        row.onfocusin = () => mark(entry);
        dimensions.append(width.field, gap.field);
        row.append(element('legend', title), dimensions, button('Pick ' + title.toLowerCase(), () => pick(entry)),
          button('Remove ' + title.toLowerCase(), () => {
            entries.splice(i, 1);
            viewport.clearPick();
            renderFaces();
          }));
        faceFields.append(row);
        entry.fields = { width: width.input, gap: gap.input };
      });
      const add = button('Add slice plane', () => pick({ width: defaultStep, gap: defaultGap }));
      add.disabled = entries.length >= 16;
      faceFields.append(add);
    }
    function refreshSliceForm() {
      const faceMode = mode.value === 'face';
      const legacy = mode.value === 'interval';
      axesLabel.hidden = faceMode;
      spacingLabel.hidden = legacy;
      axisFields.hidden = faceMode;
      faceFields.hidden = !faceMode;
      axisFields.replaceChildren();
      if (!faceMode) {
        const values = legacy ? intervals : counts;
        axisFields.append(...values.flatMap((field, i) => [field.field, gaps[i].field]));
      }
      faceFields.querySelectorAll('input').forEach(field => { field.disabled = !faceMode; });
      viewport.clearPick();
      if (faceMode) {
        const input = sourceFeature();
        viewport.update(evaluation, [input], input.id, null, []);
        mark(entries[0]);
      } else updateViewport();
      note.textContent = faceMode ? 'Pick each plane on the original solid. Slice width is measured inward from the picked face.'
        : legacy ? 'Intervals start at the low edge. Enter 0 to skip an axis.'
        : 'Divide the full dimension into equal slices. Enter 1 to leave an axis whole.';
    }
    mode.onchange = refreshSliceForm;
    source.onchange = () => {
      entries.length = 0;
      renderFaces();
      refreshSliceForm();
    };
    renderFaces();
    refreshSliceForm();
    const entered = field => field.input.value.trim();
    formAction(form, existing ? 'Apply changes' : 'Slice solid', () => {
      let slice;
      if (mode.value === 'face') {
        if (!entries.length) throw new Error('Pick at least one slice plane.');
        slice = { mode: 'face', spacing: spacing.value, planes: entries.map(entry => ({
          ...entry.face,
          width: readingDimension(entry.fields.width, .001),
          gap: readingDimension(entry.fields.gap, 0),
          inputs: { width: entry.width.toString().trim(), gap: entry.gap.toString().trim() }
        })) };
      } else {
        const distances = gaps.map(field => readingDimension(field.input, 0));
        if (mode.value === 'count') {
          const numbers = counts.map(field => readingDimension(field.input, 1, 128, ''));
          if (!numbers.every(Number.isInteger) || !numbers.some(value => value > 1)) {
            throw new Error('Enter whole slice counts, with at least one axis set above 1.');
          }
          if (numbers.reduce((total, value) => total * value, 1) > 128) throw new Error('Use at most 128 pieces.');
          slice = { mode: 'count', axes: axes.value, spacing: spacing.value, counts: numbers, gaps: distances,
            inputs: { counts: counts.map(entered), gaps: gaps.map(entered) } };
        } else {
          const steps = intervals.map(field => readingDimension(field.input, 0));
          if (!steps.some(Boolean)) throw new Error('Enter a positive interval on at least one axis.');
          if (steps.some(step => step > 0 && step < .001)) throw new Error('Use intervals of at least 0.001 mm.');
          slice = { axes: axes.value, intervals: steps, gaps: distances, inputs: { intervals: intervals.map(entered), gaps: gaps.map(entered) } };
        }
      }
      const id = existing?.id ?? Math.max(0, ...model.solids.map(feature => feature.id)) + 1;
      const input = sourceFeature();
      const feature = { ...DEFAULT_TRANSFORM, ...existing, id, kind: 'slicer',
        name: existing?.name ?? 'Slices of ' + input.name, source: input.id, slice };
      const solids = existing ? model.solids.map(item => item === existing ? feature : item) : [...model.solids, feature];
      commit({ solids }, id, existing ? 'Slices updated.' : 'Solid sliced.', !existing, id);
      viewport.clearPick();
    });
    sheet.append(form);
  }

  function clearOperationPreview() {
    if (!operationPreview) return false;
    const preview = operationPreview;
    operationPreview = null;
    updateViewport();
    preview.results.forEach(result => result.geometry.dispose());
    viewport.markEdges();
    dismissSheet();
    return true;
  }

  function pickFinishEdge(mode) {
    viewport.pickMode('edge-finish');
    if (finishSelection.size) {
      previewEdgeFinish();
      return;
    }
    dismissSheet();
    viewport.markEdges();
    report('Select edges on one solid to preview the ' + mode + '.');
  }

  function cancelEdgeFinish() {
    if (!finishSelection.size) return false;
    finishSelection.clear();
    clearOperationPreview();
    pickFinishEdge(activeTool);
    return true;
  }

  function applyEdgeFinish() {
    const { model: next, id, tool } = operationPreview;
    clearOperationPreview();
    finishSelection.clear();
    viewport.pickMode('edge-finish');
    commit(next, id, tool + ' applied.', false, id);
  }

  function showFinishOptions(mode, feature) {
    clearOperationPreview();
    const picking = activeTool === mode;
    if (picking) {
      viewport.markEdges();
      viewport.pickMode(null);
      report('');
    }
    const name = mode === 'fillet' ? 'Fillet' : 'Chamfer';
    showSheet(name + ' options', picking ? () => pickFinishEdge(mode) : dismissSheet);
    const form = element('form');
    const amount = dimensionField(mode === 'fillet' ? 'Radius' : 'Distance', feature?.finish.input || finishInputs[mode]);
    const count = feature?.finish.edges?.length ?? finishSelection.size;
    if (count > 1) form.append(element('p', count + ' edges share this ' + (mode === 'fillet' ? 'radius.' : 'distance.')));
    form.append(amount.field);
    formAction(form, feature ? 'Apply changes' : finishSelection.size ? 'Update preview' : 'Select edges', () => {
      const size = readingDimension(amount.input, .001);
      if (feature) {
        const solids = model.solids.map(item => item === feature ?
          { ...item, finish: { ...item.finish, size, input: amount.input.value } } : item);
        commit({ solids }, feature.id, name + ' updated.', false, feature.id);
        if (picking) viewport.pickMode('edge-finish');
      }
      finishInputs[mode] = amount.input.value;
      try { localStorage.setItem('mindnote-' + mode, amount.input.value); } catch {}
      if (!feature) pickFinishEdge(mode);
    });
    sheet.append(form);
  }

  function toggleFinishEdge(edge) {
    if (!['fillet', 'chamfer'].includes(activeTool)) return;
    const existing = finishSelection.values().next().value;
    if (existing && existing.source !== edge.source) {
      report('Select more edges on the same solid.', true);
      return;
    }
    const source = model.solids.find(item => item.id === edge.source);
    const placement = evaluation.get(edge.source)?.placement;
    if (!source || !placement) return;
    const inverse = placement.clone().invert();
    const [from, to] = [edge.a, edge.b].map(point => new Vector3(...point).applyMatrix4(inverse).toArray());
    const target = { from, to };
    let highlight = edge;
    if (source.kind === 'extrusion' && !source.revolve && !source.sweep && !source.wall &&
        Math.abs(from[2] - to[2]) < 1e-5 &&
        (source.sketch?.tool === 'circle' || source.sketch?.path?.segments.some(segment => segment.kind !== 'line'))) {
      const lower = (source.start ?? 0) - (source.reverse ? source.size[0] : 0);
      const upper = lower + source.size[0];
      const at = ([x, y], point) => Math.hypot(x - point[0], y - point[1]) < 1e-5;
      const profile = source.profile;
      const onRim = profile.some((point, i) => {
        const next = profile[(i + 1) % profile.length];
        return (at(point, from) && at(next, to)) || (at(point, to) && at(next, from));
      });
      if (onRim && Math.abs(from[2] - lower) < 1e-5) target.rim = 'start';
      if (onRim && Math.abs(from[2] - upper) < 1e-5) target.rim = 'end';
      if (target.rim) {
        const depth = target.rim === 'start' ? lower : upper;
        const outline = [...profile, profile[0]].map(([x, y]) => new Vector3(x, y, depth).applyMatrix4(placement).toArray());
        highlight = { ...edge, outline };
      }
    }
    const key = target.rim ?? edge.key;
    if (finishSelection.has(key)) finishSelection.delete(key);
    else if (finishSelection.size < MAX_FINISH_EDGES) finishSelection.set(key, { source: source.id, target, highlight });
    else {
      report('Select up to ' + MAX_FINISH_EDGES + ' edges in one operation.', true);
      return;
    }
    clearOperationPreview();
    pickFinishEdge(activeTool);
  }

  function previewEdgeFinish() {
    const mode = activeTool;
    const tool = mode === 'fillet' ? 'Fillet' : 'Chamfer';
    const selection = [...finishSelection.values()];
    const edges = selection.map(item => item.target);
    const highlights = selection.map(item => item.highlight);
    const finish = { tool: mode, input: finishInputs[mode], ...(edges.length === 1 ? edges[0] : { edges }) };
    const count = edges.length === 1 ? '1 edge' : edges.length + ' edges';
    showSheet(tool + ' preview', cancelEdgeFinish);
    const apply = button('Apply ' + mode, attempt(applyEdgeFinish), options.wireToolbarButton);
    apply.disabled = true;
    sheet.append(element('p', count + ' selected. Tap an edge again to remove it.'),
      apply, button('Cancel', cancelEdgeFinish, options.wireToolbarButton));
    let results;
    try {
      finish.size = readModelValue(finish.input, options.evaluateDimension);
      if (!(finish.size >= .001 && finish.size <= 100000)) throw new Error('Enter a valid ' + mode + ' value in Options.');
      const id = Math.max(0, ...model.solids.map(item => item.id)) + 1;
      const name = edges.length === 1 ? tool : tool + ' (' + count + ')';
      const next = { solids: [...model.solids, { ...DEFAULT_TRANSFORM, id, kind: 'edgeFinish', name,
        source: selection[0].source, finish }] };
      if (next.solids.length > MAX_FEATURES) throw new Error('This model has reached its feature limit.');
      results = evaluateModel(kernel, next, options.decodeAsset);
      if (results.get(id).invalid) throw new Error(results.get(id).invalid);
      operationPreview = { results, model: next, id, tool };
      viewport.update(results, rootFeatures(next), null, null, next.solids.filter(item => item.cutTarget), undefined, true);
      viewport.markEdges(highlights);
      apply.disabled = false;
      report(tool + ' preview is ready.');
    } catch (error) {
      if (!operationPreview) results?.forEach(result => result.geometry.dispose());
      else clearOperationPreview();
      viewport.markEdges(highlights, false);
      report(error.message, true);
    }
  }

  function addWorkbenchControls() {
    const toolbar = element('div');
    toolbar.className = 'modeling-workbench-tools';
    toolbar.setAttribute('aria-label', '3D tools');
    const tool = (icon, label, action, disclosure = false) => {
      const item = button('', action, options.wireToolbarButton);
      drawToolIcon(item, icon);
      item.title = label;
      item.setAttribute('aria-label', label);
      item.classList.toggle('toolbar-disclosure', disclosure);
      toolbar.append(item);
      return item;
    };
    const activate = mode => () => {
      if (stopTool()) setWorkbenchTool(mode);
    };
    pointerButton = tool('pointer', 'Pointer', activate('pointer'));
    if (options.editable) {
      sketchButton = tool(sketchTool, 'Sketch', () => {
        if (activeTool === 'sketch') showSketchTools();
        else {
          const feature = model.solids.find(solid => solid.id === selected && solid.kind === 'sketch');
          if (feature) editSketch(feature);
          else if (workSurface) beginSketch();
          else if (stopTool()) {
            setWorkbenchTool('sketch');
            viewport.pickMode('sketch-face');
            report('Select the grid or a face to start the sketch.');
          }
        }
      }, true);
      tool('disclosure', 'Sketch options', showSketchTools);
      edgeButton = tool('measure', 'Sketch dimension', startMeasuring);
      sketchViewButton = tool('top', 'Top view', () => setSketchTop(!viewport.isSketchTop()));
      saveSketchButton = tool('saveSketch', 'Save sketch', () => savePlanarDraft(true));
      extrusionButton = tool('extrude', 'Extrude profile', attempt(() => {
        if (faceShaping) { openShapeOptions(); return; }
        const feature = model.solids.find(item => item.id === selected);
        if (!drawing && !directExtrusion && feature?.kind !== 'sketch') {
          if (activeTool === 'extrude') {
            if (feature?.kind === 'extrusion' && feature.sketch && !feature.sweep?.profileId) editSketch(feature);
            setWorkbenchTool('extrude');
            showExtrusion();
            return;
          }
          if (!stopTool()) return;
          setWorkbenchTool('extrude');
          viewport.pickMode('extrude-face');
          report('Select a saved profile or push or pull a solid face.');
        } else toggleExtrusion();
      }), true);
      modeButtons.set('extrude', extrusionButton);
      modeButtons.set('move', tool('move', 'Move', activate('move')));
      modeButtons.set('rotate', tool('rotate', 'Rotate', activate('rotate')));
      modeButtons.set('fillet', tool('fillet', 'Fillet', attempt(() => activateFeatureTool('fillet')), true));
      modeButtons.set('chamfer', tool('chamfer', 'Chamfer', attempt(() => activateFeatureTool('chamfer')), true));
      modeButtons.set('mirror', tool('mirror', 'Mirror', attempt(() => activateFeatureTool('mirror')), true));
      modeButtons.set('linear', tool('linear', 'Linear replication', attempt(() => activateFeatureTool('linear')), true));
      modeButtons.set('slicer', tool('slicer', 'Slicer', attempt(() => activateFeatureTool('slicer')), true));
      tool('import', 'Import STL', () => importFile.click());
    }
    tool('more', 'Model tools', showModelTools);
    header.after(toolbar);
  }

  if (options.dedicated) addWorkbenchControls();

  function reload(switching = false, restoreView = switching) {
    viewport.cancelTransform();
    clearOperationPreview();
    if (finishSelection.size) {
      finishSelection.clear();
      pickFinishEdge(activeTool);
    }
    endDirectExtrusion();
    endMeasurement();
    model = options.getModel();
    profileDraft = null;
    drawing = null;
    if (switching || !model.solids.some(feature => feature.id === selected)) selected = rootFeatures(model).at(-1)?.id;
    disposeEvaluation();
    evaluation = new Map();
    try {
      evaluation = evaluateModel(kernel, model, options.decodeAsset);
      report('');
    } catch (error) {
      report(error.message || 'Could not display this model.', true);
    }
    refresh();
    if (restoreView) viewport.restoreView(options.getViewDirection());
  }

  dialog.addEventListener('close', () => {
    document.removeEventListener('keydown', handlePathHistoryKey, true);
    clearOperationPreview();
    endDirectExtrusion();
    const direction = viewport.viewDirection();
    viewport.close();
    disposeEvaluation();
    dialog.remove();
    options.onClose(direction);
  }, { once: true });
  reload(false, true);
  if (options.dedicated) viewport.workPlane(sketchPlane);
  return { reload };
}
