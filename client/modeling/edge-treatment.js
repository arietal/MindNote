import { Matrix4, Triangle, Vector3 } from 'three';

const tolerance = 1e-5;
export const MAX_FINISH_EDGES = 64;

function prism(kernel, outline, distance, axes, origin) {
  const section = new kernel.CrossSection([outline]);
  let local;
  try {
    local = section.extrude(distance);
    return local.transform(new Matrix4().makeBasis(...axes).setPosition(origin).elements);
  } finally {
    section.delete();
    local?.delete();
  }
}

function matchingFaces(geometry, a, b) {
  const index = geometry.getIndex(), position = geometry.getAttribute('position');
  const result = [];
  for (let i = 0; i < (index?.count ?? position.count); i += 3) {
    const points = [0, 1, 2].map(offset => new Vector3().fromBufferAttribute(position, index ? index.getX(i + offset) : i + offset));
    const ends = [a, b].map(end => points.findIndex(point => point.distanceTo(end) < tolerance));
    if (ends.every(end => end >= 0)) {
      result.push({ normal: Triangle.getNormal(...points, new Vector3()), third: points.find((_, i) => !ends.includes(i)) });
    }
  }
  return result;
}

function lineTool(kernel, source, edge, { tool, size }) {
  const [a, b] = [edge.from, edge.to].map(point => new Vector3(...point).applyMatrix4(source.placement));
  const faces = matchingFaces(source.geometry, a, b);
  if (faces.length !== 2) throw new Error('Choose a complete edge shared by two faces.');
  const [first, second] = faces;
  const sides = [first.normal.dot(second.third.clone().sub(a)), second.normal.dot(first.third.clone().sub(a))];
  const convex = sides.every(side => side < -tolerance);
  if (!convex && !sides.every(side => side > tolerance)) throw new Error('Choose an edge between faces that meet at an angle.');
  const alongFace = (face, other) => other.normal.clone()
    .addScaledVector(face.normal, -other.normal.dot(face.normal)).normalize().multiplyScalar(convex ? -1 : 1);
  const u = alongFace(first, second), other = alongFace(second, first);
  const axis = b.clone().sub(a).normalize(), v = axis.clone().cross(u);
  const angle = u.angleTo(other);
  const reach = tool === 'fillet' ? size / Math.tan(angle / 2) : size;
  if (reach >= Math.min(first.third.clone().sub(a).dot(u), second.third.clone().sub(a).dot(other)) - tolerance) {
    throw new Error('The value is too large for the adjoining faces.');
  }
  let outline = [[0, 0], [reach, 0], [other.dot(u) * reach, other.dot(v) * reach]];
  if (tool === 'fillet') {
    const center = u.clone().add(other).normalize().multiplyScalar(size / Math.sin(angle / 2));
    const start = u.clone().multiplyScalar(reach).sub(center);
    const end = other.clone().multiplyScalar(reach).sub(center);
    const arc = Math.atan2(axis.dot(start.clone().cross(end)), start.dot(end));
    outline = [[0, 0], ...Array.from({ length: 17 }, (_, i) => {
      const point = start.clone().applyAxisAngle(axis, arc * i / 16).add(center);
      return [point.dot(u), point.dot(v)];
    })];
  }
  if (other.dot(v) < 0) outline.reverse();
  const margin = convex ? tolerance : 0;
  const solid = prism(kernel, outline, a.distanceTo(b) + margin * 2, [u, v, axis], a.addScaledVector(axis, -margin));
  return { solid, convex };
}

function rimOutline(outline, inset) {
  return outline.map(([x, y], i) => {
    const previous = outline[(i + outline.length - 1) % outline.length];
    const next = outline[(i + 1) % outline.length];
    const a = new Vector3(x - previous[0], y - previous[1], 0).normalize();
    const b = new Vector3(next[0] - x, next[1] - y, 0).normalize();
    if (a.clone().cross(b).z < -tolerance) throw new Error('A curved rim needs a convex outline.');
    const normal = new Vector3(-a.y - b.y, a.x + b.x, 0).multiplyScalar(inset / (1 + a.dot(b)));
    return [x + normal.x, y + normal.y];
  });
}

function rimMask(kernel, source, feature, rim, { tool, size }) {
  const depth = feature.size[0];
  const low = (feature.start ?? 0) - (feature.reverse ? depth : 0);
  if (feature.wall || feature.sweep || feature.revolve || size >= depth) {
    throw new Error('Choose a radius or bevel smaller than the straight extrusion depth.');
  }
  const profile = [...feature.profile];
  const area = profile.reduce((sum, point, i) => {
    const next = profile[(i + 1) % profile.length];
    return sum + point[0] * next[1] - point[1] * next[0];
  }, 0);
  if (area < 0) profile.reverse();
  const high = low + depth, upper = rim === 'end';
  const count = tool === 'fillet' ? 12 : 1;
  const rings = Array.from({ length: count + 1 }, (_, i) => {
    const fraction = i / count;
    const inset = size * (count === 1 ? fraction : 1 - Math.cos(fraction * Math.PI / 2));
    const rise = size * (count === 1 ? fraction : Math.sin(fraction * Math.PI / 2));
    return { z: upper ? high - size + rise : low + size - rise, outline: rimOutline(profile, inset) };
  });
  if (upper) rings.unshift({ z: low, outline: profile });
  else rings.reverse().push({ z: high, outline: profile });
  const n = profile.length, triangles = [];
  for (const ring of rings) {
    if (ring.outline.some((point, i) => {
      const end = ring.outline[(i + 1) % n], original = profile[(i + 1) % n];
      return (end[0] - point[0]) * (original[0] - profile[i][0]) + (end[1] - point[1]) * (original[1] - profile[i][1]) <= tolerance;
    })) throw new Error('The value is too large for this rim.');
  }
  const vertices = rings.flatMap(({ z, outline }) => outline.flatMap(([x, y]) => [x, y, z]));
  const last = (rings.length - 1) * n;
  for (let i = 1; i < n - 1; i++) triangles.push(0, i + 1, i, last, last + i, last + i + 1);
  for (let offset = 0; offset < last; offset += n) {
    for (let i = 0; i < n; i++) {
      const a = offset + i, b = offset + (i + 1) % n;
      triangles.push(a, b, b + n, a, b + n, a + n);
    }
  }
  const solid = new kernel.Manifold(new kernel.Mesh({ numProp: 3, vertProperties: new Float32Array(vertices),
    triVerts: new Uint32Array(triangles) }));
  try { return solid.transform(source.placement.elements); }
  finally { solid.delete(); }
}

export function finishEdge(kernel, source, feature, finish) {
  if (!source?.solid || source.invalid) throw new Error('Choose an edge on a closed solid.');
  const edges = finish.edges ?? [finish];
  const fills = [], cuts = [], rims = [], intermediates = [];
  const { union, difference, intersection } = kernel.Manifold;
  let result = source.solid;
  const apply = (combine, tools, direction) => {
    if (!tools.length) return;
    const next = combine([result, ...tools]);
    intermediates.push(next);
    if (next.status() !== 'NoError' || next.isEmpty() || direction * (next.volume() - result.volume()) <= 1e-8) {
      throw new Error('The edge treatment could not create a valid solid.');
    }
    result = next;
  };
  try {
    // Build every tool against the source. Adjacent selections still share their original edge endpoints.
    edges.forEach((edge, index) => {
      try {
        if (edge.rim) rims.push(rimMask(kernel, source, feature, edge.rim, finish));
        else {
          const { solid, convex } = lineTool(kernel, source, edge, finish);
          (convex ? cuts : fills).push(solid);
        }
      } catch (error) {
        throw edges.length === 1 ? error : new Error('Edge ' + (index + 1) + '. ' + error.message);
      }
    });
    apply(union, fills, 1);
    apply(difference, cuts, -1);
    apply(intersection, rims, -1);
    return intermediates.pop();
  } finally {
    for (const solid of [...fills, ...cuts, ...rims, ...intermediates]) solid.delete();
  }
}
