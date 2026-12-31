import { Vector3 } from 'three';
import { rectangleSketch, sketchOutline, sketchTools } from './profiles.js';
import { scaleSketchLength } from './dimensions.js';

export const add = ([x, y], [u, v]) => [x + u, y + v];
export const subtract = ([x, y], [u, v]) => [x - u, y - v];
export const scale = ([x, y], factor) => [x * factor, y * factor];
export const dot = ([x, y], [u, v]) => x * u + y * v;
export const cross = ([x, y], [u, v]) => x * v - y * u;
export const length = point => Math.hypot(...point);
export const normal = ([x, y]) => [-y, x];
export const unit = point => scale(point, 1 / (length(point) || 1));
export const midpoint = (a, b) => scale(add(a, b), .5);
export const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const EPSILON = 1e-6;

export function segmentFraction(point, a, b) {
  const delta = subtract(b, a);
  return clamp(dot(subtract(point, a), delta) / (dot(delta, delta) || 1), 0, 1);
}

export function onSegment(a, b, t) {
  return add(a, scale(subtract(b, a), t));
}

export function sketchDimensionTargets(sketch, pose, basis, source) {
  const pointInPlane = ([x, y]) => {
    const offset = new Vector3(x, y, 0).applyMatrix4(pose).sub(basis.origin);
    return [offset.dot(basis.u), offset.dot(basis.v), offset.dot(basis.normal)];
  };
  const o = pointInPlane([0, 0]);
  const u = subtract(pointInPlane([1, 0]), o);
  const v = subtract(pointInPlane([0, 1]), o);
  const transform = new Vector3(0, 0, 1).transformDirection(pose);
  if (Math.abs(o[2]) > EPSILON || transform.cross(basis.normal).length() > EPSILON) return [];
  const toLocal = ([x, y]) => {
    const delta = subtract([x, y], o);
    const denominator = cross(u, v);
    return [cross(delta, v) / denominator, cross(u, delta) / denominator];
  };
  const target = (key, kind, data) => ({ key: source + ':' + key, source, kind, toLocal, unit: sketch.unit, ...data });
  const point = (key, local, data) => target(key, 'point', { point: pointInPlane(local).slice(0, 2), ...data });
  const edge = (key, localA, localB, data) => target(key, 'edge', {
    a: pointInPlane(localA).slice(0, 2), b: pointInPlane(localB).slice(0, 2),
    ratio: length(subtract(pointInPlane(localB), pointInPlane(localA))) / length(subtract(localB, localA)), ...data
  });
  if (sketch.path) {
    if (!sketch.path.start) return [];
    const vertices = [sketch.path.start, ...sketch.path.segments.map(segment => segment.points.at(-1))];
    const points = (sketch.path.closed ? vertices.slice(0, -1) : vertices).map((vertex, index) =>
      point('vertex-' + index, vertex, { vertex: index }));
    const edges = sketch.path.segments.flatMap((segment, index) => segment.kind === 'line' &&
      length(subtract(vertices[index + 1], vertices[index])) > EPSILON
      ? [edge('edge-' + index, vertices[index], vertices[index + 1], {
        fromVertex: index,
        vertex: sketch.path.closed && index + 1 === vertices.length - 1 ? 0 : index + 1
      })] : []);
    return [...points, ...edges];
  }
  if (!sketch.origin || !sketch.size) return [];
  if (sketch.tool === 'circle') {
    const center = point('center', sketch.origin);
    const uniform = Math.abs(length(u) - length(v)) < EPSILON;
    return uniform ? [center, target('circle', 'circle', { center: center.point, radius: sketch.size[0] * length(u) / 2 })]
      : [center];
  }
  if (!rectangleSketch(sketch.tool)) {
    const center = point('origin', sketch.origin);
    if (!sketchTools[sketch.tool].polygon) return [center];
    const vertices = sketchOutline(sketch);
    return [center, ...vertices.map((a, i) => {
      const target = edge('edge-' + i, a, vertices[(i + 1) % vertices.length], { axis: 0 });
      target.ratio *= length(subtract(a, vertices[(i + 1) % vertices.length])) / sketch.size[0];
      return target;
    })];
  }
  const corners = sketchOutline(sketch);
  return [
    ...corners.map((corner, index) => point('corner-' + index, corner, { corner: index })),
    ...corners.map((corner, index) => edge('edge-' + index, corner, corners[(index + 1) % 4], { axis: index % 2 }))
  ];
}

function linear(label, a, b, edit, extensions = []) {
  return { label, value: length(subtract(b, a)), a, b, edit, extensions };
}

function angleBetween(first, second, sideA, sideB, center, sign) {
  function ray({ a, b }, side) {
    const edge = subtract(b, a);
    const extent = length(edge);
    const direction = unit(edge);
    const from = dot(subtract(center, a), direction);
    const forward = from < EPSILON || (from < extent - EPSILON && side * extent >= from);
    return scale(direction, forward ? 1 : -1);
  }
  const a = ray(first, sideA), b = ray(second, sideB);
  const start = Math.atan2(a[1], a[0]);
  const signed = Math.atan2(cross(a, b), dot(a, b));
  const sweep = sign ? sign * Math.abs(signed) : signed;
  const distance = edge => {
    const end = onSegment(edge.a, edge.b, segmentFraction(center, edge.a, edge.b));
    return length(subtract(end, center)) > EPSILON ? [[end, center]] : [];
  };
  return { label: 'Angle', angle: true, value: Math.abs(sweep * 180 / Math.PI), center,
    turnSign: sign || Math.sign(sweep), extensions: [...distance(first), ...distance(second)],
    arc: Array.from({ length: 17 }, (_, i) => {
      const angle = start + i * sweep / 16;
      return [Math.cos(angle), Math.sin(angle)];
    }) };
}

function edgePair(first, second, sideA, sideB, alignment) {
  const u = unit(subtract(first.b, first.a));
  const v = unit(subtract(second.b, second.a));
  const relative = subtract(second.a, first.a);
  const determinant = cross(u, v);
  if (Math.abs(determinant) < EPSILON) {
    const gap = dot(relative, normal(u));
    if (Math.abs(gap) < EPSILON && alignment) {
      return angleBetween(first, second, sideA, sideB, alignment.center, alignment.sign);
    }
    const projections = [dot(relative, u), dot(subtract(second.b, first.a), u)].sort((a, b) => a - b);
    const extent = length(subtract(first.b, first.a));
    const low = Math.max(projections[0], 0), high = Math.min(projections[1], extent);
    if (Math.abs(gap) < EPSILON && low <= high + EPSILON) {
      const center = add(first.a, scale(u, (low + high) / 2));
      return { label: 'Angle', value: 0, angle: true, center, arc: [] };
    }
    const location = clamp((low + high) / 2, 0, extent);
    const a = add(first.a, scale(u, location));
    const b = add(a, scale(normal(u), gap));
    const continuation = low > high ? [[b, onSegment(second.a, second.b, segmentFraction(b, second.a, second.b))]] : [];
    return { ...linear('Parallel spacing', a, b, null, continuation), perpendicular: true };
  }
  const center = add(first.a, scale(u, cross(relative, v) / determinant));
  return angleBetween(first, second, sideA, sideB, center);
}

function circleClearance(circle, edge) {
  const { center, radius } = circle;
  const nearest = onSegment(edge.a, edge.b, segmentFraction(center, edge.a, edge.b));
  const farthest = length(subtract(edge.a, center)) > length(subtract(edge.b, center)) ? edge.a : edge.b;
  const radial = point => add(center, scale(unit(subtract(point, center)), radius));
  if (length(subtract(nearest, center)) > radius) {
    return { ...linear('Circle clearance', nearest, radial(nearest)), externalClearance: true };
  }
  if (length(subtract(farthest, center)) < radius) return linear('Circle clearance', farthest, radial(farthest));
  // The segment meets the circumference. Mark the contact, including at tangency.
  const axis = unit(subtract(farthest, nearest));
  const relative = subtract(nearest, center);
  const projection = dot(relative, axis);
  const offset = Math.sqrt(Math.max(0, projection ** 2 + radius ** 2 - dot(relative, relative))) - projection;
  const contact = add(nearest, scale(axis, offset));
  return linear('Circle clearance', contact, contact);
}

function solidMeasurement(first, second, sideA, sideB, alignment) {
  const vec = point => new Vector3(...point);
  if (!second) return first.kind === 'edge'
    ? { label: 'Edge length', value: vec(first.a).distanceTo(vec(first.b)), a: first.a, b: first.b, extensions: [] }
    : null;
  if (first.kind === 'point' && second.kind === 'point') {
    return { label: 'Point distance', value: vec(first.point).distanceTo(vec(second.point)),
      a: first.point, b: second.point, extensions: [] };
  }
  if (first.kind !== 'edge' || second.kind !== 'edge') return null;
  const origin = vec(first.a);
  const u = vec(first.b).sub(origin).normalize();
  const secondAxis = vec(second.b).sub(vec(second.a)).normalize();
  const separation = vec(second.a).sub(origin);
  const normal = u.clone().cross(secondAxis);
  const parallel = normal.length() < EPSILON;
  if (!parallel && Math.abs(separation.dot(normal.normalize())) > 1e-5) return null;
  const parallelOffset = separation.clone().addScaledVector(u, -separation.dot(u));
  const aligned = parallel && alignment?.axis && parallelOffset.length() < 1e-5;
  const axis = aligned ? vec(alignment.axis) : normal;
  const v = !parallel || aligned ? axis.clone().cross(u).normalize() : parallelOffset.normalize();
  const local = point => {
    const offset = vec(point).sub(origin);
    return [offset.dot(u), offset.dot(v)];
  };
  const direction = ([x, y]) => u.clone().multiplyScalar(x).addScaledVector(v, y);
  const world = point => direction(point).add(origin).toArray();
  const edge = ({ a, b }) => ({ a: local(a), b: local(b) });
  const dimension = edgePair(edge(first), edge(second), sideA, sideB,
    aligned ? { center: local(alignment.center), sign: alignment.sign } : undefined);
  if (!dimension) return null;
  if (dimension.angle) {
    return { ...dimension, center: world(dimension.center), axis: axis.toArray(),
      extensions: dimension.extensions?.map(segment => segment.map(world)),
      arc: dimension.arc.map(offset => direction(offset).toArray()) };
  }
  return { ...dimension, a: world(dimension.a), b: world(dimension.b),
    extensions: dimension.extensions.map(segment => segment.map(world)) };
}

export function sketchMeasurement(first, second, projection, sideA, sideB, alignment) {
  if (!first) return null;
  if (first.a?.length === 3 || first.point?.length === 3) return solidMeasurement(first, second, sideA, sideB, alignment);
  if (!second) return first.kind === 'edge' ? linear('Edge length', first.a, first.b, { edge: first }) : null;
  if (first.kind === 'edge' && second.kind === 'edge') return edgePair(first, second, sideA, sideB, alignment);
  if (first.kind === 'circle' && second.kind === 'edge') return circleClearance(first, second);
  if (second.kind === 'circle' && first.kind === 'edge') return circleClearance(second, first);
  if (first.kind !== 'point' || second.kind !== 'point') return null;
  const a = first.point, b = second.point;
  const edit = { from: first, to: second, projection };
  if (projection === 'x') return linear('Horizontal distance', a, [b[0], a[1]], edit, [[[b[0], a[1]], b]]);
  if (projection === 'y') return linear('Vertical distance', a, [a[0], b[1]], edit, [[[a[0], b[1]], b]]);
  return linear('Point distance', a, b, edit);
}

function moveVertex(path, vertex, point) {
  const index = vertex > 0 ? vertex - 1 : path.closed ? path.segments.length - 1 : -1;
  const segments = path.segments.map((segment, i) => i !== index ? segment :
    { ...segment, points: [...segment.points.slice(0, -1), point] });
  return { ...path, start: vertex === 0 ? point : path.start, segments };
}

export function turnSketchLine(sketch, first, second, rotated) {
  let path = sketch.path;
  const fixed = [first.fromVertex, first.vertex];
  [second.fromVertex, second.vertex].forEach((vertex, index) => {
    if (!fixed.includes(vertex)) path = moveVertex(path, vertex, second.toLocal(rotated[index]));
  });
  return { ...sketch, path };
}

function withGeometry(sketch, origin, size) {
  const inputs = { ...sketch.inputs, origin: sketch.inputs.origin.map((text, i) => origin[i] === sketch.origin[i] ? text : ''),
    size: sketch.inputs.size.map((text, i) => size[i] === sketch.size[i] ? text : '') };
  return { ...sketch, origin, size, inputs };
}

export function editMeasuredSketch(sketch, change, value, text) {
  const { edge, from, to, projection, spacing } = change;
  if (spacing) {
    const shift = scale(spacing.direction, value - spacing.value);
    const start = edge.toLocal(add(edge.a, shift));
    const finish = edge.toLocal(add(edge.b, shift));
    return { ...sketch, path: moveVertex(moveVertex(sketch.path, edge.fromVertex, start), edge.vertex, finish) };
  }
  if (edge?.axis != null) {
    const size = sketch.size.slice();
    size[edge.axis] = value / edge.ratio;
    const result = withGeometry(sketch, sketch.origin, size);
    result.inputs.size[edge.axis] = Math.abs(edge.ratio - 1) < EPSILON ? text
      : scaleSketchLength(text, sketch.unit, 1 / edge.ratio);
    return result;
  }
  if (edge) {
    const destination = add(edge.a, scale(unit(subtract(edge.b, edge.a)), value));
    return { ...sketch, path: moveVertex(sketch.path, edge.vertex, edge.toLocal(destination)) };
  }
  const delta = subtract(to.point, from.point);
  const direction = length(delta) > EPSILON ? unit(delta) : [1, 0];
  const destination = projection === 'x' ? [from.point[0] + (Math.sign(delta[0]) || 1) * value, to.point[1]]
    : projection === 'y' ? [to.point[0], from.point[1] + (Math.sign(delta[1]) || 1) * value]
      : add(from.point, scale(direction, value));
  const next = to.toLocal(destination);
  if (sketch.path) return { ...sketch, path: moveVertex(sketch.path, to.vertex, next) };
  if (to.corner == null) return withGeometry(sketch, next, sketch.size);
  const corners = sketchTools[sketch.tool].outline(sketch.origin, sketch.size);
  const current = corners[to.corner];
  if (from.source !== to.source) {
    return withGeometry(sketch, add(sketch.origin, subtract(next, current)), sketch.size);
  }
  const fixed = corners[from.corner];
  const size = sketch.size.map((value, i) => Math.abs(fixed[i] - current[i]) > EPSILON ? Math.abs(fixed[i] - next[i]) : value);
  const updated = sketchTools[sketch.tool].outline(sketch.origin, size);
  return withGeometry(sketch, add(sketch.origin, subtract(fixed, updated[from.corner])), size);
}
