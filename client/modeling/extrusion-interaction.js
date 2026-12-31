import { add, clamp, dot, length, normal, scale, subtract, unit } from './dimension-geometry.js';
import { wireDimensionEdit } from './dimension-interaction.js';

const svgNamespace = 'http://www.w3.org/2000/svg';

export function makeExtrusionInteraction(stage, { project, settle, wireButton, onError }) {
  const layer = document.createElement('div');
  layer.className = 'modeling-extrusion-overlay';
  layer.hidden = true;
  const guides = document.createElementNS(svgNamespace, 'svg');
  guides.setAttribute('aria-hidden', 'true');
  function shape(kind, type) {
    const node = document.createElementNS(svgNamespace, kind);
    node.setAttribute('class', type);
    guides.append(node);
    return node;
  }
  const baseHit = shape('polygon', 'extrusion-hit');
  const capHit = shape('polygon', 'extrusion-hit');
  const arrowHit = shape('polyline', 'extrusion-arrow-hit extrusion-hit');
  const axisLine = shape('polyline', 'extrusion-axis');
  const tip = shape('polygon', 'extrusion-tip');
  const label = document.createElement('div');
  label.className = 'modeling-sketch-label';
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.title = 'Click or tap to edit the dimension';
  const input = document.createElement('input');
  input.type = 'text';
  input.dataset.formulaDimension = '';
  input.inputMode = 'text';
  input.setAttribute('aria-label', 'Extrusion depth');
  input.hidden = true;
  label.append(edit, input);
  const actions = document.createElement('div');
  actions.className = 'modeling-extrusion-actions';
  const operation = document.createElement('div');
  operation.className = 'modeling-extrusion-operation';
  operation.setAttribute('role', 'group');
  operation.setAttribute('aria-label', 'Extrusion operation');
  const choices = [['Add', false], ['Cut', true]].map(([name, cut]) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    wireButton(button, () => { if (current && current.cut !== cut) current.setCut(cut); });
    operation.append(button);
    return button;
  });
  const row = document.createElement('div');
  const walls = document.createElement('button');
  walls.type = 'button';
  walls.textContent = 'All four walls';
  walls.hidden = true;
  wireButton(walls, () => current?.toggleWalls?.());
  const controls = {};
  for (const [name, action] of [['Cancel', 'cancel'], ['Options', 'options'], ['Apply extrusion', 'apply']]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = name;
    if (action === 'cancel') button.setAttribute('aria-label', 'Cancel extrusion');
    if (action === 'options') button.setAttribute('aria-label', 'Extrusion options');
    wireButton(button, () => current?.[action]());
    row.append(button);
    controls[action] = button;
  }
  actions.append(operation, walls, row);
  layer.append(guides, actions, label);
  stage.append(layer);

  let current, gesture;
  let editing = false;
  const resetTap = wireDimensionEdit(edit, wireButton, () => {
    if (!current || editing) return;
    input.value = current.text;
    editing = true;
    draw();
    input.focus({ preventScroll: true });
    input.select();
  }, () => true);

  function finish(accept, focus = false) {
    if (!editing) return;
    if (accept && input.value.trim() !== current.text) {
      try { current.edit(input.value.trim()); }
      catch (error) {
        onError(error);
        if (focus) {
          input.setAttribute('aria-invalid', 'true');
          return;
        }
      }
    }
    editing = false;
    input.removeAttribute('aria-invalid');
    draw();
    if (focus) edit.focus({ preventScroll: true });
  }

  input.addEventListener('input', () => input.removeAttribute('aria-invalid'));
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finish(event.key === 'Enter', true);
  });

  function world([x, y], z) {
    const basis = current.basis;
    return basis.origin.clone().addScaledVector(basis.u, x * basis.scale[0])
      .addScaledVector(basis.v, y * basis.scale[1]).addScaledVector(basis.normal, z * basis.scale[2]);
  }

  function screenAxis(depth) {
    const { center, basis } = current;
    const origin = world(center, depth);
    const base = project(origin.clone());
    const step = direction => subtract(project(origin.clone().addScaledVector(direction, basis.scale[2])), base);
    const projected = step(basis.normal);
    const tangentScale = Math.max(length(step(basis.u)), length(step(basis.v)), .001);
    if (length(projected) > tangentScale * .06) return { base, step: projected, headOn: false };
    // A face viewed head-on has no usable projected normal. Use vertical screen motion.
    return { base, step: [0, -tangentScale], headOn: true };
  }

  function positionLabel(tip, side, [width, height]) {
    const halfWidth = label.offsetWidth / 2 + 5, halfHeight = label.offsetHeight / 2 + 5;
    const gap = 15 + Math.abs(side[0]) * halfWidth + Math.abs(side[1]) * halfHeight;
    const place = sign => {
      const desired = add(tip, scale(side, gap * sign));
      const point = [clamp(desired[0], halfWidth, width - halfWidth),
        clamp(desired[1], halfHeight, Math.max(halfHeight, Math.min(height, actions.offsetTop) - halfHeight - 5))];
      return { point, correction: length(subtract(desired, point)) };
    };
    const first = place(1), second = place(-1);
    const [x, y] = first.correction <= second.correction ? first.point : second.point;
    label.style.left = x + 'px';
    label.style.top = y + 'px';
  }

  function visibleArrow(base, along, preferredLength, size) {
    const limits = [size[0], Math.min(size[1], actions.offsetTop)];
    const margin = limits.map(value => Math.min(22, value / 4));
    let near = -Infinity, far = Infinity;
    const origin = base.map((value, i) => Math.abs(along[i]) < 1e-7 ? clamp(value, margin[i], limits[i] - margin[i]) : value);
    for (let axis = 0; axis < 2; axis++) {
      if (Math.abs(along[axis]) < 1e-7) continue;
      const a = (margin[axis] - origin[axis]) / along[axis];
      const b = (limits[axis] - margin[axis] - origin[axis]) / along[axis];
      near = Math.max(near, Math.min(a, b));
      far = Math.min(far, Math.max(a, b));
    }
    // Keep the normal's projection when the moving face approaches or leaves the viewport.
    if (far - near < 18) {
      const tip = origin.map((value, i) => clamp(value, margin[i] + Math.max(0, along[i] * 18),
        limits[i] - margin[i] + Math.min(0, along[i] * 18)));
      return [subtract(tip, scale(along, 18)), tip];
    }
    const start = clamp(0, near, far - 18);
    return [add(origin, scale(along, start)), add(origin, scale(along, Math.min(start + preferredLength, far)))];
  }

  function draw() {
    layer.hidden = !current;
    if (!current) return;
    const { profile, start, depth, display, cut, canCut } = current;
    layer.dataset.operation = cut ? 'cut' : 'add';
    operation.hidden = !canCut;
    choices[0].setAttribute('aria-pressed', String(!cut));
    choices[1].setAttribute('aria-pressed', String(cut));
    walls.hidden = !current.toggleWalls;
    walls.setAttribute('aria-pressed', String(!!current.grouped));
    controls.apply.disabled = !!current.mixed;
    controls.cancel.setAttribute('aria-label', current.shaping ? 'Cancel shaping' : cut ? 'Cancel cut' : 'Cancel extrusion');
    controls.apply.textContent = current.shaping ? 'Apply shape' : cut ? 'Apply cut' : 'Apply extrusion';
    const pointList = points => points.map(point => point.join(',')).join(' ');
    baseHit.setAttribute('points', pointList(profile.map(point => project(world(point, start)))));
    capHit.setAttribute('points', pointList(profile.map(point => project(world(point, start + depth)))));
    const { base, step, headOn } = screenAxis(start + depth);
    const along = scale(unit(step), Math.sign(depth) || 1);
    const side = normal(along);
    const size = [stage.clientWidth, stage.clientHeight];
    const preferredLength = headOn ? Math.min(80, 34 + Math.abs(depth) * length(step)) : 50;
    const [tail, end] = visibleArrow(base, along, preferredLength, size);
    const neck = subtract(end, scale(along, 13));
    arrowHit.setAttribute('points', pointList([tail, end]));
    axisLine.setAttribute('points', pointList([tail, end]));
    tip.setAttribute('points', pointList([end, add(neck, scale(side, 7)), add(neck, scale(side, -7))]));
    edit.hidden = editing;
    input.hidden = !editing;
    edit.textContent = display;
    const depthName = current.shaping || (cut ? 'Cut depth' : 'Extrusion depth');
    input.setAttribute('aria-label', depthName);
    edit.setAttribute('aria-label', 'Edit ' + depthName.toLowerCase() + ', ' + display);
    positionLabel(end, side, size);
  }

  guides.addEventListener('pointerdown', event => {
    if (!current || !event.isPrimary || event.button !== 0 || !event.target.closest('.extrusion-hit')) return;
    event.preventDefault();
    resetTap();
    settle();
    const profileAxis = current.pushToCut && screenAxis(current.start);
    // With the face head-on, its profile and cap overlap on screen.
    const rect = guides.getBoundingClientRect();
    const pointer = [event.clientX - rect.left, event.clientY - rect.top];
    const headOnProfile = profileAxis?.headOn &&
      (event.target === capHit || length(subtract(pointer, profileAxis.base)) <= 10);
    const fromProfile = profileAxis && (event.target === baseHit || headOnProfile);
    const { step: axis } = fromProfile ? profileAxis : screenAxis(current.start + current.depth);
    gesture = { id: event.pointerId, start: [event.clientX, event.clientY], axis,
      initial: fromProfile ? 0 : current.depth, original: {
        cut: current.cut, depth: current.depth, depthInput: current.depthInput
      }, moved: false };
    guides.setPointerCapture(event.pointerId);
  });
  guides.addEventListener('touchstart', event => {
    if (event.target.closest('.extrusion-hit')) event.preventDefault();
  }, { passive: false });
  guides.addEventListener('pointermove', event => {
    if (!current || gesture?.id !== event.pointerId) return;
    const motion = subtract([event.clientX, event.clientY], gesture.start);
    if (!gesture.moved && length(motion) < 4) return;
    gesture.moved = true;
    const delta = dot(motion, gesture.axis) / dot(gesture.axis, gesture.axis);
    current.drag(gesture.initial + delta);
  });
  guides.addEventListener('pointerup', event => {
    if (gesture?.id === event.pointerId) gesture = undefined;
  });
  function cancelGesture(event) {
    if (gesture?.id !== event.pointerId) return;
    const { original, moved } = gesture;
    gesture = undefined;
    if (moved) current?.drag(original.depth, original);
  }
  guides.addEventListener('pointercancel', cancelGesture);
  guides.addEventListener('lostpointercapture', cancelGesture);

  return {
    update(frame) {
      current = frame;
      if (!frame) {
        editing = false;
        gesture = undefined;
        input.removeAttribute('aria-invalid');
        resetTap();
      }
      draw();
    },
    draw
  };
}
