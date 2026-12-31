import { add, clamp, dot, length, midpoint, normal, onSegment, scale, segmentFraction,
  sketchMeasurement, subtract, unit } from './dimension-geometry.js';
import { lengthUnits } from './dimensions.js';

const svgNamespace = 'http://www.w3.org/2000/svg';
const instructions = {
  Edges: 'Tap near an edge to select it. Drag to place its length, or tap another edge.',
  Points: 'Select two corners or sketch points.'
};

export function wireDimensionEdit(button, wireButton, beginEditing, single = () => false) {
  let lastTap;
  wireButton(button, event => {
    if (single()) {
      beginEditing();
      return;
    }
    if (event.type === 'touchend') {
      const touch = event.changedTouches[0];
      const now = { time: event.timeStamp, point: [touch.clientX, touch.clientY] };
      if (lastTap && now.time - lastTap.time < 420 && length(subtract(now.point, lastTap.point)) < 24) {
        lastTap = undefined;
        beginEditing();
      } else lastTap = now;
    } else if (event.detail === 0) beginEditing();
  });
  button.addEventListener('dblclick', event => {
    event.preventDefault();
    event.stopPropagation();
    beginEditing();
  });
  return () => { lastTap = undefined; };
}

export function makeDimensionInteraction(stage, canvas, { project, visible, editable, resolveEdit, onEdit, onHint, onError, wireButton }) {
  const overlay = document.createElement('div');
  overlay.className = 'modeling-dimension-overlay';
  overlay.hidden = true;
  const guides = document.createElementNS(svgNamespace, 'svg');
  guides.setAttribute('aria-hidden', 'true');
  const label = document.createElement('div');
  label.className = 'modeling-sketch-label';
  const display = document.createElement('span');
  const edit = document.createElement('button');
  edit.type = 'button';
  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.formulaDimension = '';
  input.setAttribute('aria-label', 'Dimension value');
  label.append(display, edit, input);
  const modes = document.createElement('div');
  modes.className = 'modeling-dimension-modes';
  modes.setAttribute('role', 'group');
  modes.setAttribute('aria-label', 'Measure by');
  const buttons = Object.keys(instructions).map(name => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    wireButton(button, () => {
      if (mode === name) return;
      mode = name;
      resetSelection();
    });
    modes.append(button);
    return button;
  });
  overlay.append(guides, modes, label);
  stage.append(overlay);

  let active = false, targets = [], selection = [], gesture, hovered;
  let mode = 'Edges';
  let projection = 'direct', offset = null, editing = false, applying = false;
  let alignment;
  const selectedTargets = () => selection.map(pick => targets.find(target => target.key === pick.key));
  function measurement() {
    const [first, second] = selectedTargets();
    const dimension = sketchMeasurement(first, second, projection, selection[0]?.t, selection[1]?.t, alignment);
    if (dimension && editable) dimension.edit = resolveEdit(dimension, first, second);
    return dimension;
  }
  const circlePoints = ({ center, radius }) => Array.from({ length: 65 }, (_, i) =>
    add(center, scale([Math.cos(i * Math.PI / 32), Math.sin(i * Math.PI / 32)], radius)));
  const screenPoint = event => {
    const rect = canvas.getBoundingClientRect();
    return [event.clientX - rect.left, event.clientY - rect.top];
  };

  function pick(point, tolerance) {
    let nearest;
    let best = tolerance;
    for (const target of targets) {
      if ((mode === 'Points') !== (target.kind === 'point')) continue;
      if (target.kind === 'point') {
        const distance = length(subtract(point, project(target.point)));
        if (distance < best && visible(target)) {
          nearest = { key: target.key };
          best = distance;
        }
        continue;
      }
      const curve = (target.kind === 'edge' ? [target.a, target.b] : circlePoints(target)).map(project);
      for (let i = 1; i < curve.length; i++) {
        const a = curve[i - 1], b = curve[i];
        const t = segmentFraction(point, a, b);
        const distance = length(subtract(point, onSegment(a, b, t)));
        if (distance < best && visible(target, t)) {
          nearest = { key: target.key, t };
          best = distance;
        }
      }
    }
    return nearest;
  }

  function path(points, type, key) {
    const line = document.createElementNS(svgNamespace, 'polyline');
    line.setAttribute('points', points.map(point => point.join(',')).join(' '));
    line.setAttribute('class', type);
    if (key) line.dataset.dimensionTarget = key;
    guides.append(line);
  }

  function marker(point, radius, type) {
    const dot = document.createElementNS(svgNamespace, 'circle');
    dot.setAttribute('cx', point[0]);
    dot.setAttribute('cy', point[1]);
    dot.setAttribute('r', radius);
    dot.setAttribute('class', type);
    guides.append(dot);
  }

  function lineIndicator(dimension) {
    const { a, b, extensions, perpendicular: anchored } = dimension;
    extensions.forEach(segment => path(segment.map(project), anchored ? 'edge-continuation' : 'extension'));
    const start = project(a), end = project(b);
    const center = midpoint(start, end);
    const axis = unit(subtract(end, start));
    if (length(subtract(start, end)) < 1) {
      marker(center, 4, 'selected-point');
      return add(center, [12, -18]);
    }
    const perpendicular = normal(axis);
    const shift = scale(perpendicular, anchored ? 0 : offset ?? -26);
    const from = add(start, shift), to = add(end, shift);
    if (!anchored) {
      path([start, add(from, scale(perpendicular, Math.sign(offset ?? -26) * 5))], 'extension');
      path([end, add(to, scale(perpendicular, Math.sign(offset ?? -26) * 5))], 'extension');
    }
    path([from, to], 'indicator');
    for (const [p, direction] of [[from, axis], [to, scale(axis, -1)]]) {
      const base = add(p, scale(direction, Math.min(7, length(subtract(from, to)) / 3)));
      const wing = scale(perpendicular, 3);
      path([add(base, wing), p, subtract(base, wing)], 'indicator');
    }
    return midpoint(from, to);
  }

  function angleIndicator(dimension) {
    const center = project(dimension.center);
    marker(center, 3, 'selected-point');
    dimension.extensions?.forEach(segment => path(segment.map(project), 'edge-continuation'));
    if (!dimension.arc.length) return add(center, [0, -23]);
    const arc = dimension.arc.map(offset => add(center,
      scale(unit(subtract(project(dimension.center.map((value, index) => value + offset[index])), center)), 32)));
    path([center, arc[0]], 'extension');
    path([center, arc.at(-1)], 'extension');
    path(arc, 'indicator');
    return add(center, scale(unit(subtract(arc[8], center)), 51));
  }

  function unitName(dimension) {
    return dimension.angle ? '°' : selectedTargets()[0]?.unit ?? 'mm';
  }

  function numericValue(dimension) {
    return Number((dimension.value / (lengthUnits[unitName(dimension)] ?? 1)).toPrecision(8));
  }

  function draw() {
    if (!active) return;
    guides.replaceChildren();
    if (mode === 'Points') {
      for (const target of targets) {
        if (target.kind === 'point' && target.point.length === 2) marker(project(target.point), 3, 'target-point');
      }
    }
    const candidate = targets.find(target => target.key === hovered);
    if (candidate && !selection.some(pick => pick.key === hovered)) highlight(candidate, 'hover');
    for (const target of selectedTargets()) {
      if (target) highlight(target, 'selected');
    }
    const dimension = measurement();
    label.hidden = !dimension || (selection.length === 1 && offset == null);
    if (label.hidden) return;
    const anchor = dimension.angle ? angleIndicator(dimension) : lineIndicator(dimension);
    const text = numericValue(dimension) + (dimension.angle ? '°' : ' ' + unitName(dimension));
    const canEdit = editable && !!dimension.edit;
    label.dataset.dimension = dimension.label;
    label.dataset.value = String(dimension.value);
    input.setAttribute('aria-label', dimension.angle ? 'Angle value' : 'Dimension value');
    input.hidden = !editing;
    edit.hidden = editing || !canEdit;
    display.hidden = editing || canEdit;
    display.textContent = text;
    display.setAttribute('aria-label', dimension.label + ' ' + text);
    display.title = 'Read-only measurement';
    edit.textContent = text;
    const action = 'Edit ' + dimension.label.toLowerCase();
    edit.title = (dimension.angle ? 'Double-click or double-tap to ' : 'Click or tap to ') + action.toLowerCase();
    edit.setAttribute('aria-label', action + ', ' + text);
    const width = label.offsetWidth / 2 + 6, height = label.offsetHeight / 2 + 5;
    label.style.left = clamp(anchor[0], width, Math.max(width, stage.clientWidth - width)) + 'px';
    label.style.top = clamp(anchor[1], height, Math.max(height, modes.offsetTop - height - 4)) + 'px';
  }

  function highlight(target, state) {
    if (target.kind === 'point') {
      marker(project(target.point), 5, state + '-point');
      return;
    }
    const points = target.kind === 'edge' ? [target.a, target.b] : circlePoints(target);
    path(points.map(project), state + '-geometry', target.key);
  }

  function resetSelection() {
    gesture = null;
    hovered = undefined;
    selection = [];
    projection = 'direct';
    offset = null;
    editing = false;
    resetEditTap();
    alignment = undefined;
    input.removeAttribute('aria-invalid');
    buttons.forEach(button => button.setAttribute('aria-pressed', String(button.textContent === mode)));
    if (active) onHint(instructions[mode]);
    draw();
  }

  function beginEditing() {
    const dimension = measurement();
    if (editing || !editable || !dimension?.edit) return;
    resetEditTap();
    input.value = numericValue(dimension);
    editing = true;
    draw();
    input.focus({ preventScroll: true });
    input.select();
  }

  const resetEditTap = wireDimensionEdit(edit, wireButton, beginEditing, () => !measurement()?.angle);

  function retargetAngle(previous, [a, b], nextAlignment) {
    const near = (a, b) => a.every((value, i) => Math.abs(value - b[i]) <= Math.max(.00002, Math.abs(value) * .000001));
    const selected = previous.map(({ target, pick }, index) => {
      const [start, end] = index ? [a, b] : [target.a, target.b];
      for (const edge of targets) {
        if (edge.kind !== 'edge' || edge.source !== target.source) continue;
        if (near(start, edge.a) && near(end, edge.b)) return { key: edge.key, t: pick.t };
        if (near(start, edge.b) && near(end, edge.a)) return { key: edge.key, t: 1 - pick.t };
      }
    });
    if (selected.every(Boolean) && selected[0].key !== selected[1].key) {
      selection = selected;
      alignment = nextAlignment;
    }
  }

  function accept() {
    const dimension = measurement();
    if (applying || !dimension?.edit) return;
    applying = true;
    try {
      let value;
      if (input.value.trim() !== String(numericValue(dimension))) {
        const previous = dimension.angle && selectedTargets().map((target, i) => ({ target, pick: selection[i] }));
        const result = onEdit(dimension.edit, input.value.trim(), unitName(dimension));
        if (previous) {
          retargetAngle(previous, result.rotated, result.alignment);
          value = result.value;
        } else value = result;
      }
      editing = false;
      input.removeAttribute('aria-invalid');
      const updated = measurement();
      // A rebuild can replace or reorder mesh edges. Clear a measurement that no longer tracks the edited geometry.
      if (value != null && (!updated || Math.abs(updated.value - value) > Math.max(.00001, value * .00001))) {
        selection = [];
        offset = null;
        alignment = undefined;
      }
      draw();
    } catch (error) {
      input.setAttribute('aria-invalid', 'true');
      onError(error);
    } finally {
      applying = false;
    }
  }

  input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  input.addEventListener('blur', () => {
    if (applying) return;
    if (editing) accept();
    if (editing) {
      editing = false;
      draw();
    }
  });
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Enter') accept();
    else {
      editing = false;
      input.removeAttribute('aria-invalid');
      draw();
    }
    if (!editing) edit.focus({ preventScroll: true });
  });

  function choose(hit) {
    if (selection.some(pick => pick.key === hit.key)) return;
    resetEditTap();
    alignment = undefined;
    if (selection.length > 1) selection = [];
    selection = [...selection, hit];
    projection = 'direct';
    offset = null;
    const dimension = measurement();
    if (selection.length === 2 && !dimension) {
      selection = [hit];
      onHint('Choose two parallel or intersecting edges, or a circle and an edge.');
    } else if (selection.length === 2 && dimension.edit?.to) {
      onHint('Drag above or below for horizontal distance, or beside the points for vertical distance.');
    } else if (selection.length < 2) {
      onHint(mode === 'Points' ? 'Select a second point.' : selectedTargets()[0]?.kind === 'circle'
        ? 'Select an edge to measure from the highlighted circle.'
        : 'Drag away from the highlighted edge, or select another edge.');
    } else if (editable && !dimension.edit) {
      onHint(dimension.angle ? 'This angle is fixed by the geometry.' : 'This distance has no editable model dimension.');
    }
    else onHint('');
  }

  function place(point) {
    const [first, second] = selectedTargets();
    if (first?.kind === 'point' && second?.kind === 'point' && first.point.length === 2) {
      const center = midpoint(first.point, second.point);
      const start = project(center);
      const delta = subtract(point, gesture.start);
      const xAxis = unit(subtract(project(add(center, [1, 0])), start));
      const yAxis = unit(subtract(project(add(center, [0, 1])), start));
      const x = Math.abs(dot(delta, xAxis)), y = Math.abs(dot(delta, yAxis));
      projection = y > x * 1.65 ? 'x' : x > y * 1.65 ? 'y' : 'direct';
    }
    const dimension = measurement();
    if (!dimension?.a) return;
    const start = project(dimension.a), end = project(dimension.b);
    offset = dot(subtract(point, midpoint(start, end)), normal(unit(subtract(end, start))));
  }

  canvas.addEventListener('pointerdown', event => {
    if (!active || !event.isPrimary || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return;
    if (editing) {
      accept();
      if (editing) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    }
    resetEditTap();
    const start = screenPoint(event);
    const hit = pick(start, mode === 'Points' ? 12 : event.pointerType === 'touch' ? 28 : 16);
    if (!hit && !measurement()) return;
    event.stopImmediatePropagation();
    gesture = { id: event.pointerId, start, hit, previous: { selection, projection, offset, alignment }, moved: false };
    if (hit) choose(hit);
    canvas.setPointerCapture(event.pointerId);
    draw();
  }, true);

  canvas.addEventListener('pointermove', event => {
    if (gesture?.id !== event.pointerId) {
      if (!active || gesture || event.pointerType === 'touch' || event.buttons) return;
      const key = pick(screenPoint(event), mode === 'Points' ? 12 : 16)?.key;
      if (key !== hovered) {
        hovered = key;
        draw();
      }
      return;
    }
    event.stopImmediatePropagation();
    const point = screenPoint(event);
    if (!gesture.moved && length(subtract(point, gesture.start)) < 5) return;
    gesture.moved = true;
    place(point);
    draw();
  }, true);

  canvas.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    event.stopImmediatePropagation();
    const placed = gesture.moved;
    if (gesture.moved) place(screenPoint(event));
    else if (gesture.hit && gesture.previous.selection.some(pick => pick.key === gesture.hit.key)) {
      const previous = gesture.previous.selection.filter(pick => pick.key !== gesture.hit.key);
      resetSelection();
      if (previous.length) choose(previous[0]);
    }
    gesture = null;
    draw();
    if (editable && !label.hidden && (placed || mode === 'Edges')) {
      const dimension = measurement();
      if (dimension?.edit) onHint(dimension.angle ? 'Double-click or double-tap the angle to edit it.' : 'Click or tap the distance to edit it.');
      else if (!dimension?.angle) onHint('This distance has no editable model dimension.');
    }
  }, true);

  function cancel(event) {
    if (gesture?.id !== event.pointerId) return;
    ({ selection, projection, offset, alignment } = gesture.previous);
    gesture = null;
    draw();
  }

  canvas.addEventListener('pointercancel', cancel, true);
  canvas.addEventListener('lostpointercapture', cancel, true);
  canvas.addEventListener('pointerleave', () => {
    if (!hovered) return;
    hovered = undefined;
    draw();
  });
  return {
    setTargets(next) {
      targets = next;
      selection = selection.filter(pick => targets.some(target => target.key === pick.key));
      draw();
    },
    setActive(next) {
      if (active === next) return;
      active = next;
      overlay.hidden = !active;
      mode = 'Edges';
      resetSelection();
    },
    draw
  };
}
