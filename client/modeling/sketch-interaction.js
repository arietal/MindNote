import { radiusSketch, sketchOutline, sketchTools } from './profiles.js';
import { lengthUnits } from './dimensions.js';
import { sketchPathControls } from './sketch-path.js';

const edges = [[0, 1], [1, 2], [2, 3], [3, 0]];
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const midpoint = (a, b) => a.map((value, i) => (value + b[i]) / 2);
const limit = (value, min, max) => Math.min(max, Math.max(min, value));

function segmentDistance(point, a, b) {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const t = limit(((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / (dx * dx + dy * dy || 1), 0, 1);
  return distance(point, [a[0] + t * dx, a[1] + t * dy]);
}

function dimensions(draft, drag, point) {
  const { origin, size, tool } = draft;
  const { hit, start, anchor } = drag;
  if (anchor) return sketchTools[tool].fromPoints(anchor, point);
  if (hit.center) return { origin: origin.map((value, i) => value + point[i] - start[i]), size };
  if (radiusSketch(tool)) return { origin, size: [size[0] + 2 * (distance(origin, point) - distance(origin, start))] };
  const nextOrigin = origin.slice(), nextSize = size.slice();
  for (const [axis, side] of Object.entries(hit.sides)) {
    const delta = point[axis] - start[axis];
    if (tool === 'center' || tool === 'ellipse') {
      nextSize[axis] = Math.max(.001, size[axis] + 2 * side * delta);
    } else {
      const fixed = origin[axis] + (side < 0 ? size[axis] : 0);
      const moving = origin[axis] + (side > 0 ? size[axis] : 0) + delta;
      nextOrigin[axis] = Math.min(fixed, moving);
      nextSize[axis] = Math.abs(fixed - moving);
    }
  }
  return { origin: nextOrigin, size: nextSize };
}

function radialGrip({ tool, origin, size, angle = 0 }) {
  const theta = (tool === 'circle' ? 0 : angle) * Math.PI / 180;
  return [origin[0] + Math.cos(theta) * size[0] / 2, origin[1] + Math.sin(theta) * size[0] / 2];
}

export function makeSketchInteraction(stage, canvas, {
  project, pointOnPlane, onGeometry, onDimension, onError, onPathPoint, onPathMove, wireButton, blockOrbit
}) {
  const layer = document.createElement('div');
  layer.className = 'modeling-sketch-overlay';
  layer.hidden = true;
  stage.append(layer);
  let draft = null, gesture = null, selectedCenter = false;
  const pathLayer = document.createElement('div');
  layer.append(pathLayer);

  const grips = Array.from({ length: 5 }, (_, index) => {
    const grip = document.createElement('span');
    grip.className = 'modeling-sketch-grip';
    grip.dataset.sketchGrip = index === 4 ? 'center' : String(index);
    grip.setAttribute('aria-hidden', 'true');
    layer.append(grip);
    return grip;
  });

  const labels = ['Width', 'Height', 'Radius'].map((name, i) => {
    const wrap = document.createElement('div');
    wrap.className = 'modeling-sketch-label';
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', 'Sketch ' + name.toLowerCase());
    button.title = 'Edit ' + name.toLowerCase();
    const input = document.createElement('input');
    input.type = 'text';
    input.dataset.formulaDimension = '';
    input.hidden = true;
    input.setAttribute('aria-label', name + ' on sketch');
    const axis = i === 2 ? 0 : i;
    let original = '';
    function finish(accept, restoreFocus = false) {
      if (input.hidden) return;
      if (accept && input.value.trim() !== original) {
        try { onDimension.change(axis, input.value.trim()); }
        catch (error) {
          onError(error);
          if (restoreFocus) {
            input.setAttribute('aria-invalid', 'true');
            return;
          }
        }
      }
      input.hidden = true;
      button.hidden = false;
      input.removeAttribute('aria-invalid');
      if (restoreFocus) button.focus({ preventScroll: true });
      draw();
    }
    wireButton(button, () => {
      original = onDimension.value(axis);
      input.value = original;
      input.hidden = false;
      button.hidden = true;
      input.focus({ preventScroll: true });
      input.select();
      draw();
    });
    input.addEventListener('blur', () => finish(true));
    input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      finish(event.key === 'Enter', true);
    });
    wrap.append(button, input);
    layer.append(wrap);
    return { wrap, button };
  });

  function positionLabel(label, anchor, center, text) {
    label.wrap.hidden = false;
    label.button.textContent = text;
    const [dx, dy] = [anchor[0] - center[0], anchor[1] - center[1]];
    const offset = Math.hypot(dx, dy) || 1;
    const w = label.wrap.offsetWidth / 2 + 5, h = label.wrap.offsetHeight / 2 + 4;
    label.wrap.style.left = limit(anchor[0] + dx * (w + 5) / offset, w, Math.max(w, layer.clientWidth - w)) + 'px';
    label.wrap.style.top = limit(anchor[1] + dy * (h + 4) / offset, h, Math.max(h, layer.clientHeight - h)) + 'px';
  }

  function draw() {
    layer.hidden = !draft;
    if (!draft) return;
    pathLayer.hidden = !draft.path;
    if (draft.path) {
      grips.forEach(grip => { grip.hidden = true; });
      labels.forEach(label => { label.wrap.hidden = true; });
      drawPathGrips();
      return;
    }
    const { complete, first, tool, origin, size, unit } = draft;
    const ellipse = tool === 'ellipse';
    const radial = radiusSketch(tool);
    const text = tool === 'text';
    const corners = complete && !radial && !text ? (ellipse
      ? [[origin[0] + size[0] / 2, origin[1]], [origin[0], origin[1] + size[1] / 2]]
      : sketchOutline(draft)).map(project) : [];
    const center = complete && tool !== 'corner' ? project(origin) : null;
    const firstGrip = complete && radial ? project(radialGrip(draft)) :
      corners[0] ?? (!complete && tool === 'corner' && first ? project(first) : null);
    const markers = [firstGrip,
      ...[1, 2, 3].map(i => corners[i]), center ?? (!complete && tool !== 'corner' && first ? project(first) : null)];
    grips.forEach((grip, i) => {
      const point = markers[i];
      grip.hidden = !point;
      if (point) {
        grip.style.left = point[0] + 'px';
        grip.style.top = point[1] + 'px';
      }
      grip.toggleAttribute('data-selected', i === 4 && selectedCenter);
    });
    labels.forEach((label, index) => { label.wrap.hidden = !complete || text || radial !== (index === 2); });
    if (!complete || text) return;
    const format = value => Number((value / lengthUnits[unit]).toPrecision(5)) + ' ' + unit;
    if (radial) {
      const r = size[0] / 2;
      positionLabel(labels[2], tool === 'circle' ? project([origin[0] + r * .8, origin[1] + r * .6]) : firstGrip,
        center, 'R ' + format(r));
    } else if (ellipse) {
      positionLabel(labels[0], corners[0], center, format(size[0]));
      positionLabel(labels[1], corners[1], center, format(size[1]));
    } else {
      const middles = edges.map(([a, b]) => midpoint(corners[a], corners[b]));
      const middle = midpoint(corners[0], corners[2]);
      const widthHorizontal = Math.abs(corners[0][0] - corners[1][0]) >= Math.abs(corners[0][1] - corners[1][1]);
      const widthAxis = widthHorizontal ? 1 : 0;
      const heightAxis = 1 - widthAxis;
      positionLabel(labels[0], middles[0][widthAxis] < middles[2][widthAxis] ? middles[0] : middles[2], middle, format(size[0]));
      positionLabel(labels[1], middles[1][heightAxis] < middles[3][heightAxis] ? middles[1] : middles[3], middle, format(size[1]));
    }
  }

  function drawPathGrips() {
    const controls = sketchPathControls(draft.path, draft.pending);
    const active = gesture?.control;
    while (pathLayer.childElementCount < controls.length) {
      const grip = document.createElement('span');
      grip.className = 'modeling-sketch-grip';
      grip.setAttribute('aria-hidden', 'true');
      pathLayer.append(grip);
    }
    for (const [i, grip] of Array.from(pathLayer.children).entries()) {
      const control = controls[i];
      grip.hidden = !control;
      if (!control) continue;
      const [x, y] = project(control.point);
      grip.style.left = x + 'px';
      grip.style.top = y + 'px';
      grip.dataset.sketchPathGrip = control.segment + ':' + control.index;
      grip.toggleAttribute('data-control-point', control.handle === true);
      grip.toggleAttribute('data-locked', lockedPathStart(control));
      grip.toggleAttribute('data-selected', active?.segment === control.segment && active.index === control.index);
    }
  }

  function lockedPathStart(control) {
    return control.segment === -1 && !!(draft.sweepOf || draft.sweepStartDirection);
  }

  function hitPath(screen, tolerance) {
    let nearest = null;
    let best = tolerance;
    for (const control of sketchPathControls(draft.path, draft.pending)) {
      if (lockedPathStart(control)) continue;
      const separation = distance(screen, project(control.point));
      if (separation > best) continue;
      nearest = control;
      best = separation;
    }
    return nearest;
  }

  function dragPathControl(drag, point, preview) {
    const next = drag.control.point.map((value, axis) => value + (point[axis] - drag.start[axis]));
    onPathMove(drag.control, next, preview);
  }

  function hitShape(event) {
    const rect = canvas.getBoundingClientRect();
    const screen = [event.clientX - rect.left, event.clientY - rect.top];
    const tolerance = event.pointerType === 'touch' ? 17 : 9;
    const { origin, size, tool } = draft;
    if (radiusSketch(tool) || tool === 'text' || tool === 'ellipse') {
      const centerDistance = distance(screen, project(origin));
      const rimDistance = tool === 'text' ? Infinity : distance(screen,
        project(tool === 'ellipse' ? [origin[0] + size[0] / 2, origin[1]] : radialGrip(draft)));
      const heightDistance = tool === 'ellipse' ? distance(screen, project([origin[0], origin[1] + size[1] / 2])) : Infinity;
      if (heightDistance <= tolerance && heightDistance <= Math.min(centerDistance, rimDistance)) {
        return { sides: { 1: 1 }, cursor: 'crosshair' };
      }
      if (centerDistance <= tolerance && centerDistance <= rimDistance) return { center: true, cursor: 'move' };
      return rimDistance <= tolerance ? { sides: { 0: 1 }, cursor: 'crosshair' } : null;
    }
    const corners = sketchOutline(draft).map(project);
    const sizeOnScreen = Math.min(distance(corners[0], corners[1]), distance(corners[0], corners[3]));
    const gripTolerance = Math.min(tolerance, sizeOnScreen * .4);
    if (tool === 'center' && distance(screen, project(origin)) <= gripTolerance) return { center: true, cursor: 'move' };
    const near = (points, measure, maxDistance = tolerance) => points.reduce((best, candidate, i) => {
      const d = measure(candidate);
      return d < best.distance ? { i, distance: d } : best;
    }, { i: -1, distance: maxDistance }).i;
    const corner = near(corners, value => distance(screen, value), gripTolerance);
    if (corner >= 0) {
      const [x, y] = corners[corner], [u, v] = corners[(corner + 2) % 4];
      return { sides: { 0: corner === 0 || corner === 3 ? -1 : 1, 1: corner < 2 ? -1 : 1 },
        cursor: (x - u) * (y - v) < 0 ? 'nesw-resize' : 'nwse-resize' };
    }
    const side = near(edges, ([a, b]) => segmentDistance(screen, corners[a], corners[b]));
    if (side < 0) return null;
    const axis = side % 2 ? 0 : 1;
    const [[x, y], [u, v]] = edges[side].map(i => corners[i]);
    return { sides: { [axis]: side === 1 || side === 2 ? 1 : -1 },
      cursor: Math.abs(x - u) < Math.abs(y - v) ? 'ew-resize' : 'ns-resize' };
  }

  canvas.addEventListener('pointerdown', event => {
    if (!draft) return;
    if (!event.isPrimary) { cancel(); return; }
    if (event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey) return;
    const start = pointOnPlane(event);
    if (!start) return;
    const rect = canvas.getBoundingClientRect();
    const screen = [event.clientX - rect.left, event.clientY - rect.top];
    if (draft.path) {
      const tolerance = event.pointerType === 'touch' ? 18 : 11;
      const control = hitPath(screen, tolerance);
      gesture = { path: true, id: event.pointerId, start, screen, tolerance, control, owned: !!control };
      blockOrbit(gesture.owned);
      if (gesture.control) drawPathGrips();
      return;
    }
    const hit = draft.complete ? hitShape(event) : null;
    selectedCenter = !!hit?.center;
    const anchor = draft.complete || draft.tool === 'text' ? null : draft.first;
    gesture = { original: draft, id: event.pointerId, start, screen, hit, anchor, owned: !!(hit || anchor) };
    blockOrbit(gesture.owned);
    draw();
  }, { capture: true });
  canvas.addEventListener('pointermove', event => {
    if (!draft || !event.isPrimary) return;
    const rect = canvas.getBoundingClientRect();
    const screen = [event.clientX - rect.left, event.clientY - rect.top];
    const drag = gesture?.id === event.pointerId ? gesture : null;
    if (drag && distance(drag.screen, screen) >= 4) drag.moved = true;
    if (drag && (!drag.owned || !drag.moved)) return;
    const point = pointOnPlane(event);
    if (!point) return;
    if (draft.path) {
      const overControl = drag?.control || hitPath(screen, event.pointerType === 'touch' ? 18 : 11);
      canvas.dataset.sketchCursor = overControl ? 'move' : draft.complete ? 'default' : 'crosshair';
      if (drag?.control) dragPathControl(drag, point, true);
      return;
    }
    if (!drag) {
      canvas.dataset.sketchCursor = draft.complete ? hitShape(event)?.cursor ?? 'default' : 'crosshair';
      return;
    }
    const geometry = dimensions(drag.original, drag, point);
    if (geometry.size.every(value => value >= .001)) onGeometry(geometry, true);
  });
  canvas.addEventListener('pointerup', event => {
    if (gesture?.id !== event.pointerId) return;
    const drag = gesture;
    gesture = null;
    blockOrbit(false);
    if (drag.moved && !drag.owned) return;
    if (drag.path) {
      const point = pointOnPlane(event);
      const rect = canvas.getBoundingClientRect();
      const screen = [event.clientX - rect.left, event.clientY - rect.top];
      if (drag.moved) {
        if (point) dragPathControl(drag, point, false);
        else onGeometry(null, true);
      } else if (!draft.complete && point && distance(drag.screen, screen) < 5) {
        const close = draft.path.start && distance(screen, project(draft.path.start)) <= drag.tolerance;
        onPathPoint(point, close);
      }
      draw();
      return;
    }
    if (!drag.owned) {
      if (!drag.original.complete) onGeometry({ first: drag.start });
      return;
    }
    if (!drag.moved && drag.hit) return;
    const point = pointOnPlane(event);
    if (!point) { onGeometry(null, true); return; }
    onGeometry(dimensions(drag.original, drag, point));
  });
  function cancel(event) {
    if (!gesture || (event && event.pointerId !== gesture.id)) return false;
    const restore = gesture.owned && gesture.moved;
    gesture = null;
    blockOrbit(false);
    if (restore) onGeometry(null, true);
    return true;
  }
  canvas.addEventListener('pointercancel', cancel);
  canvas.addEventListener('lostpointercapture', cancel);

  return {
    update(next) {
      if (draft?.tool !== next?.tool || !next) {
        gesture = null;
        blockOrbit(false);
        selectedCenter = false;
        delete canvas.dataset.sketchCursor;
      }
      draft = next;
    },
    draw, cancel
  };
}
