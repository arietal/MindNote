import { MathUtils, Matrix4, Vector3 } from 'three';
import { editMeasuredSketch, length, onSegment, segmentFraction, sketchDimensionTargets, subtract } from './dimension-geometry.js';
import { scaleSketchLength, withModelSize } from './dimensions.js';
import { placementFields, rotationQuaternion } from './geometry.js';
import { sketchBasis, sketchTools } from './profiles.js';

function close(a, b) {
  return Math.abs(a - b) <= Math.max(1e-5, Math.abs(b) * 1e-6);
}

function spans(first, second, axis, lo, hi) {
  const [min, max] = [first[axis], second[axis]].sort((a, b) => a - b);
  return close(min, lo) && close(max, hi)
    && first.every((value, index) => index === axis || close(value, second[index]));
}

function matches(a, b) {
  return close(a[0], b[0]) && close(a[1], b[1]);
}

function matchingProfileEdge(sketch, source, a, b) {
  return sketchDimensionTargets(sketch, new Matrix4(), sketchBasis('xy'), source).find(target => target.kind === 'edge' &&
    (matches(target.a, a) && matches(target.b, b) || matches(target.a, b) && matches(target.b, a)));
}

// Only a full parameter span can drive a solid. Trimmed mesh edges can be shorter
// than the profile or extrusion dimension that produced them.
export function solidDimensionParameter(feature, placement, dimension) {
  if (!placement || !['box', 'cylinder', 'extrusion'].includes(feature.kind)) return;
  const inverse = placement.clone().invert();
  const local = point => new Vector3(...point).applyMatrix4(inverse).toArray();
  const a = local(dimension.a), b = local(dimension.b);
  const source = feature.id;
  if (feature.kind === 'box') {
    const sizeAxis = feature.size.findIndex((value, axis) => spans(a, b, axis, -value / 2, value / 2));
    if (sizeAxis !== -1) return { source, sizeAxis, ratio: dimension.value / feature.size[sizeAxis] };
    return;
  }
  if (feature.kind === 'cylinder') {
    const [radius, height] = feature.size;
    if (spans(a, b, 2, -height / 2, height / 2) && close(Math.hypot(a[0], a[1]), radius)) {
      return { source, sizeAxis: 1, ratio: dimension.value / height };
    }
    return;
  }
  if (feature.revolve || feature.sweep || feature.throughAll) return;
  const depth = feature.size[0];
  const start = (feature.start ?? 0) - (feature.reverse ? depth : 0);
  if (spans(a, b, 2, start, start + depth)) return { source, sizeAxis: 0, ratio: dimension.value / depth };
  if (!close(a[2], b[2]) || !(close(a[2], start) || close(a[2], start + depth))) return;
  const sketch = feature.sketch;
  if (dimension.perpendicular && sketch && (sketch.tool === 'center' || sketch.tool === 'corner')) {
    const corners = sketchTools[sketch.tool].outline(sketch.origin, sketch.size);
    const axis = sketch.size.findIndex((_, i) => spans(a, b, i, corners[0][i], corners[2][i]));
    if (axis !== -1) {
      return { source, profileEdge: { axis, ratio: 1 }, ratio: dimension.value / sketch.size[axis] };
    }
  }
  if (dimension.label !== 'Edge length') return;
  const length = new Vector3(...a).distanceTo(new Vector3(...b));
  const ratio = dimension.value / length;
  const matchingEdge = (from, to) => matches(from, a) && matches(to, b) || matches(from, b) && matches(to, a);
  if (sketch) {
    const edge = matchingProfileEdge(sketch, source, a, b);
    if (edge) return { source, profileEdge: edge, ratio };
  } else {
    const vertices = feature.profile;
    const from = vertices.findIndex((point, i) => matchingEdge(point, vertices[(i + 1) % vertices.length]));
    if (from !== -1) return { source, vertices: [from, (from + 1) % vertices.length], ratio };
  }
}

export function cutterDimensionParameter(feature, placement, dimension) {
  if (feature.kind !== 'extrusion' || !feature.cutTarget) return;
  const parameter = solidDimensionParameter(feature, placement, dimension);
  if (!parameter || parameter.sizeAxis == null) return parameter;
  const inverse = placement.clone().invert();
  const local = new Vector3(...dimension.a).applyMatrix4(inverse).toArray().slice(0, 2);
  // Match a wall of this cutter, since other edges can have the same axial span.
  if (feature.profile.some((a, index, profile) => {
    const b = profile[(index + 1) % profile.length];
    const point = onSegment(a, b, segmentFraction(local, a, b));
    return length(subtract(local, point)) <= 1e-5;
  })) return parameter;
}

export function extrusionCorner(feature, placement, first, second) {
  if (feature?.kind !== 'extrusion' || !placement || !feature.sketch?.path ||
      feature.revolve || feature.sweep || feature.throughAll) return;
  const inverse = placement.clone().invert();
  const local = point => new Vector3(...point).applyMatrix4(inverse).toArray();
  const depth = feature.size[0];
  const start = (feature.start ?? 0) - (feature.reverse ? depth : 0);
  const height = local(first.a)[2];
  if (!close(height, start) && !close(height, start + depth)) return;
  function bind(edge) {
    const a = local(edge.a), b = local(edge.b);
    if (!close(a[2], height) || !close(b[2], height)) return;
    const line = matchingProfileEdge(feature.sketch, feature.id, a, b);
    if (!line) return;
    const forward = matches(line.a, a);
    return { ...edge, fromVertex: forward ? line.fromVertex : line.vertex,
      vertex: forward ? line.vertex : line.fromVertex, toLocal: point => local(point).slice(0, 2) };
  }
  const a = bind(first), b = bind(second);
  if (a && b) return [a, b];
}

export function turnAboutIntersection({ center, axis }, degrees) {
  const pivot = new Vector3(...center);
  const rotation = new Matrix4().makeRotationAxis(new Vector3(...axis), MathUtils.degToRad(degrees));
  return rotation.setPosition(pivot.clone().sub(pivot.clone().applyMatrix4(rotation)));
}

export function rotateMeasuredFeature(feature, placement, frame, rotation) {
  const local = rotation.clone().multiply(placement);
  if (frame) local.premultiply(frame.clone().invert());
  const pose = placementFields(local, feature.rotation);
  const reconstructed = new Matrix4().compose(new Vector3(...pose.position), rotationQuaternion(pose.rotation),
    new Vector3(...pose.scale));
  if (local.elements.some((value, i) => Math.abs(value - reconstructed.elements[i]) > Math.max(1, Math.abs(value)) * 1e-6)) {
    throw new Error('This anchor’s scale prevents a rigid rotation around the intersection.');
  }
  if (pose.position.some(value => !Number.isFinite(value) || Math.abs(value) > 100000) ||
      pose.scale.some(value => !Number.isFinite(value) || value < .001 - 1e-8 || value > 1000 + 1e-8)) {
    throw new Error('The rotated object is outside the supported range.');
  }
  pose.scale = pose.scale.map((value, i) => close(value, feature.scale[i]) ? feature.scale[i] : value);
  const expressions = { ...feature.expressions };
  for (const key of ['position', 'rotation']) {
    if (expressions[key]) expressions[key] = expressions[key].map((text, i) => close(pose[key][i], feature[key][i]) ? text : '');
  }
  const motions = { ...feature.motions };
  delete motions.rotate;
  return { ...feature, ...pose, expressions, motions };
}

export function resizeSolidDimension(feature, change, value, text, unit) {
  const local = value / change.ratio;
  if (!Number.isFinite(local) || local < .001 || local > 100000) throw new Error('Enter a dimension within the supported range.');
  const storedUnit = feature.sketch?.unit ?? unit;
  const input = unit === storedUnit && Math.abs(change.ratio - 1) < 1e-6
    ? text : scaleSketchLength(text, unit, 1 / change.ratio);
  if (change.sizeAxis != null) {
    const size = feature.size.slice();
    size[change.sizeAxis] = local;
    if (!feature.sketch) return withModelSize(feature, size, change.sizeAxis, input);
    const sketch = { ...feature.sketch, inputs: { ...feature.sketch.inputs, depth: input } };
    return { ...feature, size, sketch };
  }
  if (change.profileEdge) {
    return { ...feature, sketch: editMeasuredSketch(feature.sketch, { edge: change.profileEdge }, local, input) };
  }
  const [from, to] = change.vertices;
  const vertices = feature.profile;
  const distance = Math.hypot(vertices[to][0] - vertices[from][0], vertices[to][1] - vertices[from][1]);
  const profile = vertices.map((point, i) => i === to
    ? point.map((value, axis) => vertices[from][axis] + (value - vertices[from][axis]) * local / distance) : point);
  return { ...feature, profile };
}

export function translateMeasuredFeature(feature, frame, direction, delta) {
  const shift = direction.clone().multiplyScalar(delta);
  if (frame) {
    const inverse = frame.clone().invert();
    shift.applyMatrix4(inverse).sub(new Vector3().applyMatrix4(inverse));
  }
  const local = shift.toArray();
  const position = feature.position.map((value, i) => value + local[i]);
  if (position.some(value => !Number.isFinite(value) || Math.abs(value) > 100000)) {
    throw new Error('The new position is outside the supported range.');
  }
  const expressions = { ...feature.expressions };
  if (expressions.position) expressions.position = expressions.position.map((text, i) => Math.abs(local[i]) < 1e-6 ? text : '');
  const motions = { ...feature.motions };
  delete motions.move;
  if (motions.rotate) {
    motions.rotate = { ...motions.rotate, center: motions.rotate.center.map((value, i) => value + local[i]) };
  }
  return { ...feature, position, expressions, motions };
}
