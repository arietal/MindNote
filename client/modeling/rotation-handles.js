import { MathUtils, Plane, Quaternion, Raycaster, Vector2, Vector3 } from 'three';
import { anglesNear, rotationQuaternion } from './geometry.js';

const colors = ['#bf3c36', '#148054', '#235cc9'];
const axes = ['X', 'Y', 'Z'];
const directions = axes.map((_, index) => new Vector3().setComponent(index, 1));
const samples = 96;
const svgElement = tag => document.createElementNS('http://www.w3.org/2000/svg', tag);

function nearestTangent(points, pointer) {
  let best = Infinity;
  let tangent = new Vector2(1, 0);
  for (let i = 0; i < points.length - 1; i++) {
    const step = points[i + 1].clone().sub(points[i]);
    if (step.lengthSq() < 0.001) continue;
    const offset = pointer.clone().sub(points[i]);
    const fraction = MathUtils.clamp(offset.dot(step) / step.lengthSq(), 0, 1);
    const distance = offset.addScaledVector(step, -fraction).lengthSq();
    if (distance < best) {
      best = distance;
      tangent = step.normalize();
    }
  }
  return tangent;
}

export function makeTransformHandles(element, camera, { onStart, onChange, onFinish, onControl, distinct }) {
  const layer = svgElement('svg');
  layer.classList.add('modeling-rotation-handles');
  if (!distinct) layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('hidden', '');
  element.append(layer);

  const rings = axes.map((axis, index) => {
    const group = svgElement('g');
    const title = svgElement('title');
    title.textContent = 'Rotate around ' + axis;
    const line = svgElement('path');
    line.classList.add('modeling-rotation-ring');
    line.setAttribute('stroke', colors[index]);
    const hit = svgElement('path');
    hit.classList.add('modeling-rotation-hit');
    hit.dataset.axis = axis;
    hit.setAttribute('aria-label', 'Rotate around ' + axis);
    group.append(title, line, hit);
    layer.append(group);
    return { group, line, hit, points: [] };
  });
  const moveGroup = svgElement('g');
  moveGroup.classList.add('modeling-move-handle');
  const moveHit = svgElement('circle');
  moveHit.setAttribute('r', '12');
  const moveIcon = svgElement('path');
  moveIcon.setAttribute('d', 'M0-8V8M-8 0H8M-3-5l3-3 3 3M-3 5l3 3 3-3M-5-3l-3 3 3 3M5-3l3 3-3 3');
  const moveTitle = svgElement('title');
  moveTitle.textContent = 'Move solid';
  moveGroup.append(moveTitle, moveHit, moveIcon);
  if (!distinct) layer.append(moveGroup);
  const arrows = distinct ? axes.map((axis, index) => {
    const group = svgElement('g');
    group.classList.add('modeling-axis-move');
    const line = svgElement('path'), hit = svgElement('path');
    line.classList.add('modeling-axis-line');
    line.setAttribute('stroke', colors[index]);
    hit.classList.add('modeling-rotation-hit');
    hit.setAttribute('aria-label', 'Move along ' + axis);
    hit.dataset.moveAxis = axis;
    group.append(line, hit);
    layer.append(group);
    return { group, line, hit, points: [] };
  }) : [];

  let selection, drag, active, pixels = 0, unitsPerPixel = 1;
  let displayMode = distinct ? 'pointer' : 'all';
  let frameAxes = directions;
  const raycaster = new Raycaster();
  let controls, value, steps = [];
  if (distinct) {
    controls = document.createElement('form');
    controls.className = 'modeling-axis-controls';
    controls.hidden = true;
    value = document.createElement('input');
    value.type = 'text';
    value.dataset.formulaDimension = '';
    value.setAttribute('aria-label', 'Axis value');
    controls.addEventListener('submit', event => {
      event.preventDefault();
      if (applyControl(value.value, active.value)) value.blur();
    });
    steps = [[-90, '◀'], [-5, '‹'], [5, '›'], [90, '▶']].map(([step, text]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = text;
      button.classList.toggle('modeling-quarter-turn', Math.abs(step) === 90);
      button.addEventListener('click', () => applyControl(String(active.value + step), active.value));
      return button;
    });
    const apply = document.createElement('button');
    apply.type = 'submit';
    apply.textContent = '✓';
    apply.setAttribute('aria-label', 'Apply axis value');
    controls.append(...steps.slice(0, 2), value, ...steps.slice(2), apply);
    element.append(controls);
  }

  function applyControl(source, previous) {
    if (!active || !selection) return false;
    const result = onControl?.(active.mode, frameAxes[active.index], selection.center, source, previous);
    if (!Number.isFinite(result) || !active) return false;
    active.value = result;
    value.value = source;
    draw();
    return true;
  }

  function activate(mode, index) {
    if (!distinct || (active?.mode === mode && active.index === index)) return;
    active = { mode, index, value: 0 };
    value.value = '0';
    value.setAttribute('aria-label', (mode === 'rotate' ? 'Angle ' : 'Distance ') + axes[index]);
    steps.forEach((button, i) => {
      const step = [-90, -5, 5, 90][i];
      button.hidden = mode === 'move';
      button.title = 'Rotate ' + axes[index] + ' by ' + step + '°';
      button.setAttribute('aria-label', button.title);
    });
  }

  function draw() {
    if (!selection) return;
    const { radius } = selection;
    const center = selection.center.clone().add(drag?.translation || new Vector3());
    const { clientWidth: width, clientHeight: height } = element;
    const depth = -new Vector3().copy(center).applyMatrix4(camera.matrixWorldInverse).z;
    const available = Math.min(width, height);
    const visible = depth > camera.near && available > 10;
    layer.toggleAttribute('hidden', !visible);
    if (!visible) {
      if (controls) controls.hidden = true;
      return;
    }
    unitsPerPixel = 2 * depth * Math.tan(MathUtils.degToRad(camera.fov / 2)) / height;
    pixels = MathUtils.clamp(radius / unitsPerPixel, Math.min(40, available * 0.23), available * 0.42);
    const worldRadius = Math.min(pixels * unitsPerPixel, depth * 0.8);
    layer.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const vertex = center.clone().project(camera);
    moveGroup.setAttribute('transform', `translate(${(vertex.x + 1) * width / 2} ${(1 - vertex.y) * height / 2})`);
    const displayPoint = point => {
      const { x, y } = point.project(camera);
      return new Vector2((x + 1) * width / 2, (1 - y) * height / 2);
    };
    const screenCenter = displayPoint(center.clone());
    for (let axis = 0; axis < rings.length && (displayMode === 'all' || displayMode === 'rotate'); axis++) {
      const ring = rings[axis];
      ring.points = Array.from({ length: samples + 1 }, (_, sample) => {
        const theta = sample * Math.PI * 2 / samples;
        vertex.copy(center);
        vertex.addScaledVector(frameAxes[(axis + 1) % 3], worldRadius * Math.cos(theta));
        vertex.addScaledVector(frameAxes[(axis + 2) % 3], worldRadius * Math.sin(theta));
        return displayPoint(vertex);
      });
      const path = 'M' + ring.points.map(point => `${point.x.toFixed(2)},${point.y.toFixed(2)}`).join('L');
      ring.line.setAttribute('d', path);
      ring.hit.setAttribute('d', path);
    }
    if (displayMode === 'move') arrows.forEach((arrow, i) => {
      const tip = displayPoint(center.clone().addScaledVector(frameAxes[i], worldRadius * .72));
      const direction = tip.clone().sub(screenCenter);
      arrow.pixelsPerUnit = direction.length() / (worldRadius * .72);
      if (direction.length() < 14) {
        direction.set(12 * (i - 1), -22);
        tip.copy(screenCenter).add(direction);
        arrow.pixelsPerUnit = 1 / unitsPerPixel;
      }
      arrow.direction = direction.normalize();
      const tail = tip.clone().addScaledVector(direction, -9);
      const normal = new Vector2(-direction.y, direction.x).multiplyScalar(4.5);
      const path = `M${screenCenter.x},${screenCenter.y}L${tip.x},${tip.y}`;
      const a = tail.clone().add(normal), b = tail.clone().sub(normal);
      arrow.hit.setAttribute('d', path);
      arrow.line.setAttribute('d', `${path}M${a.x},${a.y}L${tip.x},${tip.y}L${b.x},${b.y}`);
      arrow.tip = tip;
    });
    if (controls) {
      controls.hidden = !active;
      if (active) {
        const point = active.mode === 'rotate'
          ? rings[active.index].points.reduce((a, b) => a.y < b.y ? a : b)
          : arrows[active.index].tip;
        controls.style.left = MathUtils.clamp(point.x - controls.offsetWidth / 2, 2, Math.max(2, width - controls.offsetWidth - 2)) + 'px';
        controls.style.top = MathUtils.clamp(point.y - controls.offsetHeight - 5, 2, height - controls.offsetHeight) + 'px';
      }
    }
  }

  function pointOnLayer(event) {
    const rect = layer.getBoundingClientRect();
    return new Vector2(event.clientX - rect.left, event.clientY - rect.top);
  }

  function pointerRay(point) {
    const rect = layer.getBoundingClientRect();
    const ndc = new Vector2(2 * point.x / rect.width - 1, 1 - 2 * point.y / rect.height);
    raycaster.setFromCamera(ndc, camera);
    return raycaster.ray;
  }

  function radialDirection(point, plane) {
    const ray = pointerRay(point);
    if (Math.abs(ray.direction.dot(plane.normal)) < 0.08) return null;
    const intersection = ray.intersectPlane(plane, new Vector3());
    const radial = intersection?.sub(selection.center);
    return radial && radial.lengthSq() > 0.000001 ? radial.normalize() : null;
  }

  function start(event, index) {
    if (!selection || drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    const ring = rings[index];
    const pointer = pointOnLayer(event);
    const axis = frameAxes[index];
    const plane = new Plane().setFromNormalAndCoplanarPoint(axis, selection.center);
    const eye = camera.position.clone().sub(selection.center).normalize();
    activate('rotate', index);
    drag = {
      ring, pointerId: event.pointerId, axis, plane, pointer, angle: 0,
      tangent: nearestTangent(ring.points, pointer),
      radial: Math.abs(axis.dot(eye)) > 0.25 ? radialDirection(pointer, plane) : null,
      original: rotationQuaternion(selection.feature.rotation),
      lastAngles: selection.feature.rotation
    };
    ring.group.classList.add('dragging');
    ring.hit.setPointerCapture(event.pointerId);
    onStart();
    draw();
  }

  function startMove(event) {
    if (!selection || drag || event.button !== 0 || !event.isPrimary) return;
    const pointer = pointOnLayer(event);
    const plane = new Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new Vector3()), selection.center);
    const anchor = pointerRay(pointer).intersectPlane(plane, new Vector3());
    if (!anchor) return;
    event.preventDefault();
    drag = { ring: { group: moveGroup, hit: moveHit }, pointerId: event.pointerId, pointer, plane, anchor };
    moveGroup.classList.add('dragging');
    moveHit.setPointerCapture(event.pointerId);
    onStart();
  }

  function startAxisMove(event, index) {
    if (!selection || drag || event.button !== 0 || !event.isPrimary) return;
    const ring = arrows[index];
    if (!ring.direction) return;
    event.preventDefault();
    activate('move', index);
    drag = { ring, pointerId: event.pointerId, pointer: pointOnLayer(event),
      moveAxis: frameAxes[index], screenAxis: ring.direction.clone(), rate: ring.pixelsPerUnit, angle: 0 };
    ring.group.classList.add('dragging');
    ring.hit.setPointerCapture(event.pointerId);
    onStart();
    draw();
  }

  function move(event) {
    if (drag?.pointerId !== event.pointerId) return;
    const pointer = pointOnLayer(event);
    if (!drag.moved && pointer.distanceTo(drag.pointer) < 3) return;
    drag.moved = true;
    if (drag.anchor || drag.moveAxis) {
      const { center, feature } = selection;
      if (drag.moveAxis) {
        const distance = MathUtils.clamp(pointer.sub(drag.pointer).dot(drag.screenAxis) / drag.rate, -100000, 100000);
        drag.translation = drag.moveAxis.clone().multiplyScalar(distance);
        drag.value = distance;
        value.value = String(Number(distance.toPrecision(6)));
      } else {
        const location = pointerRay(pointer).intersectPlane(drag.plane, new Vector3());
        if (!location) return;
        drag.translation = location.sub(drag.anchor);
      }
      const position = new Vector3(...feature.position).add(drag.translation).toArray();
      drag.transform = { rotation: feature.rotation, position };
      onChange(center, new Quaternion(), drag.transform, drag.translation);
      return;
    }
    if (drag.radial) {
      const radial = radialDirection(pointer, drag.plane);
      if (!radial) return;
      const cross = drag.radial.clone().cross(radial);
      drag.angle += Math.atan2(drag.axis.dot(cross), drag.radial.dot(radial));
      drag.radial = radial;
    } else {
      drag.angle = pointer.sub(drag.pointer).dot(drag.tangent) / pixels;
    }
    drag.value = MathUtils.radToDeg(drag.angle);
    if (value) value.value = String(Number(drag.value.toPrecision(6)));
    const delta = new Quaternion().setFromAxisAngle(drag.axis, drag.angle);
    const orientation = delta.clone().multiply(drag.original);
    const rotation = anglesNear(orientation, drag.lastAngles);
    drag.lastAngles = rotation;
    const { center, feature } = selection;
    const position = new Vector3(...feature.position).sub(center).applyQuaternion(delta).add(center)
      .toArray().map(value => Number(value.toFixed(8)));
    drag.transform = { rotation, position };
    onChange(center, delta, drag.transform);
  }

  function finish(event, keep = true) {
    if (!drag || (event && drag.pointerId !== event.pointerId)) return false;
    const { ring, pointerId, transform, angle, anchor, moveAxis, value: delta } = drag;
    drag = null;
    ring.group.classList.remove('dragging');
    if (ring.hit.hasPointerCapture(pointerId)) ring.hit.releasePointerCapture(pointerId);
    if (active && keep && Number.isFinite(delta)) active.value = delta;
    onFinish(keep && (anchor || moveAxis || Math.abs(angle) > 0.0001) ? transform : null, !!(anchor || moveAxis));
    draw();
    return true;
  }

  rings.forEach((ring, index) => ring.hit.addEventListener('pointerdown', event => start(event, index)));
  arrows.forEach((ring, index) => ring.hit.addEventListener('pointerdown', event => startAxisMove(event, index)));
  moveHit.addEventListener('pointerdown', startMove);
  [...rings.map(ring => ring.hit), ...arrows.map(ring => ring.hit), moveHit].forEach(hit => {
    hit.addEventListener('pointermove', move);
    hit.addEventListener('pointerup', event => finish(event));
    hit.addEventListener('pointercancel', event => finish(event, false));
    hit.addEventListener('lostpointercapture', event => finish(event, false));
  });

  return {
    draw,
    mode(mode) {
      if (!distinct || displayMode === mode) return;
      finish(null, false);
      active = null;
      displayMode = mode;
      rings.forEach(ring => ring.group.style.display = mode === 'rotate' ? '' : 'none');
      arrows.forEach(arrow => arrow.group.style.display = mode === 'move' ? '' : 'none');
      if (controls) controls.hidden = true;
    },
    frame(values) { frameAxes = distinct ? values : directions; },
    select(feature, mesh) {
      finish(null, false);
      if (selection?.feature.id !== feature?.id) active = null;
      selection = null;
      if (feature && displayMode !== 'pointer' && mesh?.geometry.getAttribute('position').count) {
        mesh.geometry.computeBoundingBox();
        const bounds = mesh.geometry.boundingBox;
        if (!bounds.isEmpty()) {
          selection = {
            feature, center: bounds.getCenter(new Vector3()), radius: bounds.getSize(new Vector3()).length() * 0.54
          };
        }
      }
      layer.toggleAttribute('hidden', !selection);
      if (controls) controls.hidden = !selection || !active;
    },
    cancel: () => finish(null, false),
    close() { finish(null, false); layer.remove(); controls?.remove(); }
  };
}
