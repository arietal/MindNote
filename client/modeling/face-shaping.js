import { Box3, Matrix3, Vector3 } from 'three';
import { scaleSketchLength, withModelSize } from './dimensions.js';
import { translateMeasuredFeature } from './dimension-edits.js';
import { planeAt, rectangleSketch, sketchBasis, sketchTools } from './profiles.js';

function featurePlane(placement, local, direction, amount, scale, label, resize) {
  const point = local.clone().applyMatrix4(placement);
  const normal = direction.applyNormalMatrix(new Matrix3().getNormalMatrix(placement));
  return { plane: planeAt(point, normal), amount, scale, label, resize };
}

function resizeExtrusionCap(feature, upper, opposite, depth, input) {
  const movingStart = upper === !!feature.reverse;
  const start = movingStart ? opposite + (upper ? depth : -depth) : feature.start;
  const sketch = feature.sketch;
  if (!sketch) return { ...withModelSize(feature, [depth], 0, input), start };
  return { ...feature, size: [depth], start, sketch: { ...sketch, inputs: { ...sketch.inputs,
    depth: input, ...(movingStart && { start: start + ' mm' }) } } };
}

function insideProfile([x, y], profile) {
  let inside = false;
  for (let i = 0, j = profile.length - 1; i < profile.length; j = i++) {
    const [ax, ay] = profile[j], [bx, by] = profile[i];
    if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
  }
  return inside;
}

function rectangularSpans(feature) {
  const { profile, sketch } = feature;
  if (profile.length !== 4 || sketch?.tool === 'circle' ||
      sketch?.path?.segments.some(segment => segment.kind !== 'line')) return;
  const spans = [0, 1].map(axis => {
    const values = profile.map(point => point[axis]);
    return [Math.min(...values), Math.max(...values)];
  });
  if (spans.every(([low, high]) => low < high) &&
      profile.every(point => point.every((value, axis) => spans[axis].includes(value)))) return spans;
}

function prismBounds(feature, rectangular = true) {
  if (feature.kind === 'box') return feature.size.map(length => [-length / 2, length / 2]);
  if (feature.kind !== 'extrusion' || feature.revolve || feature.sweep || feature.throughAll || feature.wall) return;
  const sides = rectangular ? rectangularSpans(feature) : [null, null];
  if (!sides) return;
  const depth = feature.size[0];
  const start = (feature.start ?? 0) - (feature.reverse ? depth : 0);
  return [...sides, [start, start + depth]];
}

function prismSpan(feature, placement, point, normal) {
  if (!placement) return;
  const inverse = placement.clone().invert();
  const local = point.clone().applyMatrix4(inverse).toArray();
  const direction = normal.clone().applyNormalMatrix(new Matrix3().getNormalMatrix(inverse)).toArray();
  const axis = direction.findIndex(value => Math.abs(value) > .99999);
  if (axis < 0) return;

  const spans = prismBounds(feature, axis !== 2);
  if (!spans || (spans[0] === null && !insideProfile(local, feature.profile))) return;
  const [low, high] = spans[axis];
  const tolerance = Math.max(1e-5, Math.max(Math.abs(low), Math.abs(high)) * 1e-6);
  if (spans.some((span, i) => span && (local[i] < span[0] - tolerance || local[i] > span[1] + tolerance))) return;

  const worldAxis = new Vector3().setComponent(axis, 1).applyMatrix4(placement).sub(new Vector3().applyMatrix4(placement));
  const scale = Math.abs(worldAxis.dot(normal));
  const sign = Math.sign(direction[axis]);
  const forward = sign > 0 ? high : low;
  const back = sign > 0 ? low : high;
  return { box: feature.kind === 'box', axis, sign, forward, back, length: high - low, worldAxis, scale, tolerance: tolerance * scale,
    ahead: sign * (forward - local[axis]) * scale, behind: sign * (local[axis] - back) * scale };
}

function remapCutProfile(feature, move) {
  const profile = feature.profile.map(move);
  const { sketch } = feature;
  if (!sketch) return { ...feature, profile };
  if (sketch.path) {
    const { path } = sketch;
    const segments = path.segments.map(segment => ({ ...segment, points: segment.points.map(move) }));
    return { ...feature, profile, sketch: { ...sketch, path: { ...path, start: move(path.start), segments } } };
  }
  const spans = rectangularSpans({ profile });
  const size = spans.map(([low, high]) => high - low);
  const origin = spans.map(([low, high]) => sketch.tool === 'center' ? (low + high) / 2 : low);
  const inputs = { ...sketch.inputs,
    size: sketch.inputs.size.map((value, i) => Math.abs(size[i] - sketch.size[i]) < 1e-8 ? value : size[i] + ' mm'),
    origin: sketch.inputs.origin.map((value, i) => Math.abs(origin[i] - sketch.origin[i]) < 1e-8 ? value : origin[i] + ' mm') };
  return { ...feature, profile, sketch: { ...sketch, size, origin, inputs } };
}

function resizeCutter(feature, cutter, frame, length) {
  if (!cutter.box) {
    if (cutter.axis !== 2) {
      const { axis, sign, forward, back } = cutter;
      return remapCutProfile(feature, point => point.map((value, i) => i === axis && value === back ? forward - sign * length : value));
    }
    return resizeExtrusionCap(feature, cutter.sign < 0, cutter.forward, length, length + ' mm');
  }
  const size = feature.size.map((value, i) => i === cutter.axis ? length : value);
  // Shift the box by half the amount so the opposite face stays in place.
  const shift = -cutter.sign * (length - cutter.length) * cutter.worldAxis.length() / 2;
  return withModelSize(translateMeasuredFeature(feature, frame, cutter.worldAxis.clone().normalize(), shift), size);
}

function resizeCavityWalls(feature, placement, frame, original, spans, axes) {
  if (feature.kind === 'box') {
    const size = spans.map(([low, high]) => high - low);
    const shift = new Vector3(...spans.map(([low, high]) => (low + high) / 2)).applyMatrix4(placement)
      .sub(new Vector3().applyMatrix4(placement));
    return withModelSize(translateMeasuredFeature(feature, frame, shift, 1), size);
  }
  const resized = remapCutProfile(feature, point => point.map((value, i) =>
    axes.includes(i) ? spans[i][value === original[i][0] ? 0 : 1] : value));
  if (!axes.includes(2)) return resized;
  const [low, high] = spans[2];
  const depth = high - low;
  const start = feature.reverse ? high : low;
  const sketch = resized.sketch;
  if (!sketch) return { ...withModelSize(resized, [depth]), start };
  return { ...resized, size: [depth], start, sketch: { ...sketch,
    inputs: { ...sketch.inputs, start: start + ' mm', depth: depth + ' mm' } } };
}

function allCavityWalls(host, hostPlacement, feature, { placement, frame }, pickedAxis, thickness) {
  const outerSpans = prismBounds(host);
  const inner = prismBounds(feature);
  if (!outerSpans || !inner) return;

  const inverse = placement.clone().invert();
  const relative = inverse.clone().multiply(hostPlacement);
  const linear = new Matrix3().setFromMatrix4(relative);
  const alignedAxes = [0, 1, 2].map(axis => new Vector3().setComponent(axis, 1).applyMatrix3(linear).normalize()
    .toArray().findIndex(value => Math.abs(value) > 1 - 1e-12));
  if (alignedAxes.includes(-1) || new Set(alignedAxes).size !== 3) return;
  const outer = new Box3(new Vector3(...outerSpans.map(([low]) => low)),
    new Vector3(...outerSpans.map(([, high]) => high))).applyMatrix4(relative);
  const bounds = outer.min.toArray().map((low, i) => [low, outer.max.getComponent(i)]);
  const normal = new Matrix3().getNormalMatrix(placement);
  const gaps = [], axes = [], scales = [];
  let opening = -1;
  for (const [axis, [low, high]] of bounds.entries()) {
    const [from, to] = inner[axis];
    const lower = from - low, upper = high - to;
    const tolerance = Math.max(1e-5, Math.max(Math.abs(low), Math.abs(high)) * 1e-6);
    if (lower > tolerance && upper > tolerance) {
      const scale = 1 / new Vector3().setComponent(axis, 1).applyMatrix3(normal).length();
      axes.push(axis);
      scales[axis] = scale;
      gaps.push(lower * scale, upper * scale);
    } else if (opening < 0 && ((lower <= tolerance && to > low + tolerance && upper > tolerance) ||
        (upper <= tolerance && from < high - tolerance && lower > tolerance))) {
      opening = axis;
    } else return;
  }
  if (!axes.includes(pickedAxis) || axes.length !== 2) return;
  const widths = length => axes.map(axis => (bounds[axis][1] - bounds[axis][0] - length) * scales[axis] / 2);
  const min = Math.max(Math.min(.001, ...gaps.map(gap => gap / 2)), ...widths(100000));
  const max = Math.min(100000, ...widths(.001));
  if (max <= min) return;
  const atThickness = value => inner.map((span, axis) => {
    if (!axes.includes(axis) || value == null) return span;
    const inset = value / scales[axis];
    return [bounds[axis][0] + inset, bounds[axis][1] - inset];
  });
  return { min, max, mixed: gaps.some(gap => Math.abs(gap - thickness) > Math.max(1e-6, thickness * 1e-6)),
    resize: value => resizeCavityWalls(feature, placement, frame, inner, atThickness(value), axes),
    selection: value => ({ host: host.id, axes, inverse, bounds: atThickness(value)
      .map(([low, high], i) => [Math.max(low, bounds[i][0]), Math.min(high, bounds[i][1])]) }) };
}

export function cavityShaping(host, placement, plane, solids, results) {
  const point = new Vector3(...plane.origin);
  const { normal } = sketchBasis(plane);
  const span = prismSpan(host, placement, point, normal);
  if (!span || span.ahead <= span.tolerance || span.behind <= span.tolerance) return;

  const matches = [];
  for (const feature of solids) {
    if (!feature.cutTarget) continue;
    const result = results.get(feature.id);
    const cutter = prismSpan(feature, result?.placement, point, normal);
    if (cutter && Math.abs(cutter.behind) <= cutter.tolerance) {
      matches.push({ feature, cutter, result });
    }
  }
  if (!matches.length) return;
  if (matches.length > 1) throw new Error('This face is shared by overlapping cutters. Edit them in Solids and coordinates.');
  const { feature, cutter, result } = matches[0];
  const floor = cutter.ahead + cutter.tolerance >= span.ahead;
  const direction = floor ? -1 : 1;
  // Measure to the cutter plane to remove any small error from the mesh hit.
  const thickness = span.behind - cutter.behind;
  const amount = floor ? span.ahead + cutter.behind : thickness;
  const travel = floor ? thickness : cutter.length * cutter.scale;
  if (amount <= 0 || travel <= 0) return;
  const clearance = Math.min(.001, amount / 2, travel / 2);
  const limits = [.001, 100000].map(length => amount - direction * (length - cutter.length) * cutter.scale);
  const min = Math.max(clearance, Math.min(...limits));
  const max = Math.min(amount + travel - clearance, Math.max(...limits), 100000);
  if (max <= min) return;

  const reference = point.addScaledVector(normal, floor ? span.ahead : -span.behind);
  return { feature, plane: planeAt(reference, normal), amount, min, max, initialDepth: direction * amount, scale: direction,
    label: floor ? 'Cavity depth' : 'Wall thickness', rangeHint: floor ? 'to keep a floor' : 'to preserve the wall and the opening',
    allWalls: floor ? null : allCavityWalls(host, placement, feature, result, cutter.axis, amount),
    resize(value) {
      const length = cutter.length - direction * (value - amount) / cutter.scale;
      return resizeCutter(feature, cutter, result.frame, length);
    }
  };
}

export function faceShaping(feature, placement, plane) {
  if (!placement || !feature || feature.revolve || feature.sweep || feature.throughAll) return;
  const local = new Vector3(...plane.origin).applyMatrix4(placement.clone().invert());
  const basis = [0, 1, 2].map(axis => new Vector3().setComponent(axis, 1));
  const origin = new Vector3().applyMatrix4(placement);
  const scales = basis.map(axis => axis.clone().applyMatrix4(placement).distanceTo(origin));
  const epsilon = Math.max(.0001, local.length() * .00001);
  const near = (a, b) => Math.abs(a - b) <= epsilon;

  if (feature.kind === 'box') {
    const axis = feature.size.findIndex((size, i) => near(Math.abs(local.getComponent(i)), size / 2));
    if (axis < 0) return;
    const sign = Math.sign(local.getComponent(axis));
    return featurePlane(placement, new Vector3().setComponent(axis, sign * feature.size[axis] / 2),
      basis[axis].multiplyScalar(sign), feature.size[axis] * scales[axis], 2, ['Width', 'Depth', 'Height'][axis], (amount, input) => {
        const size = feature.size.slice();
        size[axis] = amount / scales[axis];
        return withModelSize(feature, size, axis, scaleSketchLength(input, 'mm', 1 / scales[axis]));
      });
  }
  if (feature.kind !== 'extrusion') return;
  const sketch = feature.sketch;
  const low = (feature.start ?? 0) - (feature.reverse ? feature.size[0] : 0);
  const high = low + feature.size[0];
  const middle = sketch?.origin ?? feature.profile.reduce(([x, y], [u, v]) =>
    [x + u / feature.profile.length, y + v / feature.profile.length], [0, 0]);
  if (near(local.z, low) || near(local.z, high)) {
    const upper = near(local.z, high);
    return featurePlane(placement, new Vector3(...middle, upper ? high : low), new Vector3(0, 0, upper ? 1 : -1),
      feature.size[0] * scales[2], 1, 'Extrusion depth', (amount, input) => {
        const depth = amount / scales[2];
        return resizeExtrusionCap(feature, upper, upper ? low : high, depth, scaleSketchLength(input, 'mm', 1 / scales[2]));
      });
  }
  if (!sketch || !sketchTools[sketch.tool]) return;
  const resize = (axis, factor) => (amount, input) => {
    const size = sketch.size.slice();
    size[axis] = amount * factor;
    const inputs = { ...sketch.inputs, size: sketch.inputs.size.map((value, i) =>
      i === axis ? scaleSketchLength(input, 'mm', factor) : value) };
    return { ...feature, sketch: { ...sketch, size, inputs }, profile: sketchTools[sketch.tool].outline(sketch.origin, size) };
  };
  if (sketch.tool === 'circle') {
    const radial = new Vector3(local.x - middle[0], local.y - middle[1], 0).normalize();
    const radius = sketch.size[0] / 2;
    if (!radial.lengthSq() || Math.abs(Math.hypot(local.x - middle[0], local.y - middle[1]) - radius) > radius * .005) return;
    const factor = radial.clone().applyMatrix4(placement).distanceTo(origin);
    return featurePlane(placement, new Vector3(...middle, (low + high) / 2).addScaledVector(radial, radius),
      radial, radius * factor, 1, 'Radius', resize(0, 2 / factor));
  }
  if (!rectangleSketch(sketch.tool)) return;
  const corners = sketchTools[sketch.tool].outline(sketch.origin, sketch.size);
  const axis = [0, 1].find(i => near(local.getComponent(i), corners[0][i]) || near(local.getComponent(i), corners[2][i]));
  if (axis == null) return;
  const upper = near(local.getComponent(axis), corners[2][axis]);
  if (!upper && sketch.tool === 'corner') throw new Error('Drag the opposite face to keep the sketch corner anchored.');
  const center = corners[0].map((value, i) => (value + corners[2][i]) / 2);
  return featurePlane(placement, new Vector3(...center, (low + high) / 2).setComponent(axis, local.getComponent(axis)),
    basis[axis].multiplyScalar(upper ? 1 : -1), sketch.size[axis] * scales[axis], sketch.tool === 'center' ? 2 : 1,
    axis === 0 ? 'Width' : 'Height', resize(axis, 1 / scales[axis]));
}
