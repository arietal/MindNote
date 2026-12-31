import initManifold from 'manifold-3d';
import {
  Box3, BufferAttribute, BufferGeometry, Euler, MathUtils, Matrix3, Matrix4, Quaternion, Vector3
} from 'three';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { revolutionAxes, sketchPathPoints } from './sketch-path.js';
import { consumedFeatures, linearOffsets, reflectionMatrix, reflectionPlane, repeatedSketch } from './linked-features.js';
import { finishEdge } from './edge-treatment.js';
import { textContours } from './sketch-text.js';
import { sliceFromSource, sliceSolid } from './slicer.js';

export const shapes = {
  box: { label: 'Box', dimensions: ['Width', 'Depth', 'Height'], size: [30, 24, 20] },
  sphere: { label: 'Sphere', dimensions: ['Radius'], size: [12] },
  cylinder: { label: 'Cylinder', dimensions: ['Radius', 'Height'], size: [10, 24] },
  cone: { label: 'Cone', dimensions: ['Radius', 'Height'], size: [12, 24] },
  pyramid: { label: 'Pyramid', dimensions: ['Base width', 'Height'], size: [22, 24] },
  extrusion: { label: 'Extrusion', dimensions: ['Height'], size: [10] }
};

export const MAX_STL_BYTES = 8 * 1024 * 1024;
export const DEFAULT_VIEW_DIRECTION = Object.freeze(new Vector3(1, -1.5, 1.1).normalize().toArray());
const MAX_TRIANGLES = 160000;

export function rootFeatures(model) {
  const inputs = new Set(model.solids.flatMap(consumedFeatures));
  return model.solids.filter(feature => !feature.cutTarget && !inputs.has(feature.id));
}

export async function initializeGeometry(wasmBinary) {
  const kernel = await initManifold({ wasmBinary, locateFile: file => file });
  kernel.setup();
  return kernel;
}

// A profile is a single closed contour. The last point connects back to the first.
export function validateProfile(points) {
  if (points.length < 3 || points.length > 128 || points.some(point =>
    point.length !== 2 || point.some(value => !Number.isFinite(value) || Math.abs(value) > 100000))) {
    throw new Error('Enter 3–128 points as X, Y pairs between −100000 and 100000.');
  }
  if (new Set(points.map(point => point.join(','))).size !== points.length) {
    throw new Error('Each profile point must be distinct. The outline closes automatically.');
  }
  const turn = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const overlaps = (a, b, c, d) => a.every((value, axis) =>
    Math.max(value, b[axis]) >= Math.min(c[axis], d[axis]) &&
    Math.max(c[axis], d[axis]) >= Math.min(value, b[axis]));
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    area += a[0] * b[1] - a[1] * b[0];
    for (let j = i + 2; j < points.length; j++) {
      if (i === 0 && j === points.length - 1) continue;
      const c = points[j];
      const d = points[(j + 1) % points.length];
      if (overlaps(a, b, c, d) && turn(a, b, c) * turn(a, b, d) <= 0 &&
          turn(c, d, a) * turn(c, d, b) <= 0) {
        throw new Error('Profile edges must form one outline without crossing.');
      }
    }
  }
  if (Math.abs(area) < 0.000001) throw new Error('The profile needs a nonzero area.');
  return area;
}

function readSTL(bytes) {
  if (bytes.byteLength > MAX_STL_BYTES) throw new Error('Choose an STL file smaller than 8 MiB.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = bytes.byteLength >= 84 ? view.getUint32(80, true) : 0;
  const binary = count > 0 && 84 + count * 50 === bytes.byteLength;
  const text = binary ? '' : new TextDecoder().decode(bytes);
  if (binary ? count > MAX_TRIANGLES : !/^\s*solid(?:\s|$)/i.test(text) ||
      !/\bendsolid\b/i.test(text) || !/\bfacet\s+normal\b/.test(text)) {
    throw new Error('This file is not a supported ASCII or binary STL.');
  }
  const geometry = new STLLoader().parse(binary ? bytes.buffer : text.trimStart());
  const positions = geometry.getAttribute('position');
  if (!positions || !positions.count || positions.count % 3 ||
      positions.count / 3 > MAX_TRIANGLES || positions.array.some(value => !Number.isFinite(value) || Math.abs(value) > 1000000)) {
    geometry.dispose();
    throw new Error('The STL has invalid coordinates or too many triangles.');
  }
  geometry.computeVertexNormals();
  return geometry;
}

export function stlBounds(bytes) {
  const geometry = readSTL(bytes);
  try {
    geometry.computeBoundingBox();
    const bounds = geometry.boundingBox;
    const size = bounds.getSize(new Vector3());
    return { longest: Math.max(size.x, size.y, size.z), center: bounds.getCenter(new Vector3()).toArray() };
  } finally {
    geometry.dispose();
  }
}

function meshSolid(kernel, geometry) {
  const vertices = geometry.getAttribute('position').array;
  const indices = geometry.getIndex();
  const faces = indices ? Uint32Array.from(indices.array) : Uint32Array.from({ length: vertices.length / 3 }, (_, index) => index);
  const build = () => new kernel.Manifold(new kernel.Mesh({
    numProp: 3, vertProperties: vertices, triVerts: faces
  }).merge());
  let solid;
  try {
    solid = build();
    if (solid.status() === 'NoError' && solid.volume() < 0) {
      solid.delete();
      solid = null;
      for (let i = 0; i < faces.length; i += 3) {
        [faces[i + 1], faces[i + 2]] = [faces[i + 2], faces[i + 1]];
      }
      solid = build();
    }
    if (solid.status() === 'NoError' && solid.volume() > 0) return solid;
  } catch (error) {
    if (error.name !== 'ManifoldError') {
      solid?.delete();
      throw error;
    }
  }
  solid?.delete();
  return null;
}

function extrude(kernel, feature, height) {
  const { sketch, profile, wall } = feature;
  const area = validateProfile(profile);
  const outline = area < 0 ? [...profile].reverse() : profile;
  const section = sketch?.tool === 'text' ? new kernel.CrossSection(textContours(sketch))
    : new kernel.CrossSection([outline]);
  let inner, rim;
  try {
    if (!wall) return section.extrude(height);
    inner = section.offset(-wall, 'Miter');
    if (inner.isEmpty()) throw new Error('The wall is too thick for this profile.');
    rim = section.subtract(inner);
    return rim.extrude(height);
  } finally {
    inner?.delete();
    rim?.delete();
    section.delete();
  }
}

function extrusionSolid(kernel, feature, depth = feature.size[0]) {
  const solid = extrude(kernel, feature, depth);
  const start = (feature.start ?? 0) - (feature.reverse ? depth : 0);
  if (!start) return solid;
  try {
    return solid.translate([0, 0, start]);
  } finally {
    solid.delete();
  }
}

export function textExtrusionPreview(kernel, sketch, profile) {
  const solid = extrude(kernel, { sketch, profile }, 1);
  try { return displayGeometry(solid); }
  finally { solid.delete(); }
}

function revolveSolid(kernel, feature) {
  const { axis, start, stop } = feature.revolve;
  const sweep = stop - start;
  if (!Number.isFinite(sweep) || Math.abs(sweep) < .001 || Math.abs(sweep) > 360) {
    throw new Error('Start and stop must define a sweep between 0.001° and 360°.');
  }
  const line = revolutionAxes(feature.sketch, feature.profile).find(candidate => candidate.key === axis);
  if (!line) throw new Error('Choose a straight sketch edge or a sketch axis.');
  validateProfile(feature.profile);
  const [[x, y], [u, v]] = line.points;
  const along = new Vector3(u - x, v - y, 0).normalize();
  if (!along.lengthSq()) throw new Error('The rotation axis needs two distinct points.');
  const radial = new Vector3(along.y, -along.x, 0);
  const outline = feature.profile.map(([px, py]) => [
    (px - x) * radial.x + (py - y) * radial.y, (px - x) * along.x + (py - y) * along.y
  ]);
  if (outline.some(([radius]) => radius < -1e-8)) {
    if (outline.some(([radius]) => radius > 1e-8)) throw new Error('The profile must lie on one side of the rotation axis.');
    radial.negate();
    for (const point of outline) point[0] = -point[0];
  }
  let area = 0;
  outline.forEach((point, index) => {
    if (Math.abs(point[0]) < 1e-8) point[0] = 0;
    const next = outline[(index + 1) % outline.length];
    area += point[0] * next[1] - point[1] * next[0];
  });
  if (area < 0) outline.reverse();
  const frame = new Matrix4().makeBasis(radial, along.clone().cross(radial), along)
    .multiply(new Matrix4().makeRotationZ(MathUtils.degToRad(start))).setPosition(x, y, 0);
  const section = new kernel.CrossSection([outline]);
  let solid;
  try {
    solid = section.revolve(kernel.forDivisions(Math.max(3, Math.ceil(96 * Math.abs(sweep) / 360)), Math.abs(sweep)), sweep);
    return solid.transform(frame.elements);
  } finally {
    solid?.delete();
    section.delete();
  }
}

export function savedSweepPath(profilePlacement, center, path, pathPlacement) {
  if (path?.closed !== false || !path.segments.length) return;
  const relative = profilePlacement.clone().invert().multiply(pathPlacement);
  const offset = new Vector3(...center, 0);
  const local = ([x, y]) => new Vector3(x, y, 0).applyMatrix4(relative).sub(offset).toArray();
  const tolerance = .08;
  if (local(path.start).some(value => Math.abs(value) > tolerance)) return;
  const segments = path.segments.map(({ kind, points }) => ({ kind, points: points.map(local) }));
  const [firstAcrossU, firstAcrossV, firstUp] = segments[0].points[0];
  if (Math.abs(firstAcrossU) > tolerance || Math.abs(firstAcrossV) > tolerance || Math.abs(firstUp) < .001) return;
  for (const [plane, across, sideways] of [['u', 0, 1], ['v', 1, 0]]) {
    if (segments.some(({ points }) => points.some(point => Math.abs(point[sideways]) > tolerance))) continue;
    const converted = segments.map(({ kind, points }) => ({ kind, points: points.map(point => [
      Math.abs(point[across]) < 1e-8 ? 0 : point[across], Math.abs(point[2]) < 1e-8 ? 0 : point[2]
    ]) }));
    converted[0].points[0][0] = 0;
    return { plane, path: { start: [0, 0], segments: converted, closed: false } };
  }
}

function sweepSolid(kernel, feature) {
  const { path, plane } = feature.sweep;
  const { origin, size } = feature.sketch;
  const points = sketchPathPoints(path).map(([across, up]) => new Vector3(
    origin[0] + (plane === 'u' ? across : 0), origin[1] + (plane === 'v' ? across : 0), up
  ));
  if (points.length < 2 || path.closed) throw new Error('The sweep needs an open path with at least one segment.');
  const segments = points.slice(1).map((point, i) => point.clone().sub(points[i]).normalize());
  const up = new Vector3(0, 0, Math.sign(segments[0].z));
  const side = new Vector3(plane === 'v' ? 1 : 0, plane === 'u' ? 1 : 0, 0);
  const sides = 64, radius = size[0] / 2;
  const vertices = [], faces = [];
  for (const [index, point] of points.entries()) {
    const before = segments[index - 1], after = segments[index];
    const tangent = index === 0 ? up.clone() : after ? before.clone().add(after).normalize() : before;
    const cosine = tangent.dot(after ?? before);
    if (cosine <= .1) throw new Error('The path must leave the circle perpendicularly and cannot turn back on itself.');
    const across = side.clone().cross(tangent).multiplyScalar(index === 0 ? radius : radius / cosine);
    const perpendicular = side.clone().multiplyScalar(radius);
    for (let i = 0; i < sides; i++) {
      const angle = i * Math.PI * 2 / sides;
      vertices.push(...point.clone().addScaledVector(across, Math.cos(angle)).addScaledVector(perpendicular, Math.sin(angle)).toArray());
      if (index === points.length - 1) continue;
      const a = index * sides + i, b = index * sides + (i + 1) % sides;
      faces.push(a, b, a + sides, b, b + sides, a + sides);
    }
  }
  const first = vertices.length / 3, last = first + 1, endRing = (points.length - 1) * sides;
  vertices.push(...points[0].toArray(), ...points.at(-1).toArray());
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    faces.push(first, next, i, last, endRing + i, endRing + next);
  }
  return new kernel.Manifold(new kernel.Mesh({
    numProp: 3, vertProperties: new Float32Array(vertices), triVerts: new Uint32Array(faces)
  }));
}

function primitive(kernel, feature) {
  const { Manifold, forDivisions } = kernel;
  const [a, b] = feature.size;
  switch (feature.kind) {
    case 'box': return Manifold.cube(feature.size, true);
    case 'sphere': return Manifold.sphere(a, forDivisions(48, 360));
    case 'cylinder': return Manifold.cylinder(b, a, a, forDivisions(48, 360), true);
    case 'cone': return Manifold.cylinder(b, a, 0, forDivisions(48, 360), true);
    case 'pyramid': {
      const r = a / 2;
      const section = new kernel.CrossSection([[[-r, -r], [r, -r], [r, r], [-r, r]]]);
      try {
        return section.extrude(b, 0, 0, 0, true);
      } finally {
        section.delete();
      }
    }
    case 'extrusion':
      if (feature.revolve) return revolveSolid(kernel, feature);
      if (feature.sweep) return sweepSolid(kernel, feature);
      return extrusionSolid(kernel, feature);
    default: throw new Error('Unknown 3D shape.');
  }
}

export function rotationQuaternion(rotation) {
  return new Quaternion().setFromEuler(new Euler(...rotation.map(MathUtils.degToRad), 'XYZ'));
}

export function modelOrbitFrame(parts) {
  const bounds = new Box3();
  const point = new Vector3();
  for (const { geometry } of parts) {
    geometry.computeBoundingBox();
    bounds.union(geometry.boundingBox);
  }
  const origin = bounds.getCenter(new Vector3());
  const solidMoment = new Vector3(), surfaceMoment = new Vector3();
  let solidWeight = 0, surfaceWeight = 0;
  const a = new Vector3(), b = new Vector3(), c = new Vector3();
  const normal = new Vector3(), edge = new Vector3();
  for (const { geometry, volume, sketch } of parts) {
    if (sketch) continue;
    const vertices = geometry.getAttribute('position');
    const index = geometry.getIndex();
    const count = index ? index.count : vertices.count;
    const read = (target, i) => target.fromBufferAttribute(vertices, index ? index.getX(i) : i).sub(origin);
    for (let i = 0; i < count; i += 3) {
      read(a, i);
      read(b, i + 1);
      read(c, i + 2);
      if (volume > 0) {
        // Each outward triangle and the origin form a signed tetrahedron.
        const weight = a.dot(normal.crossVectors(b, c));
        solidMoment.addScaledVector(a.add(b).add(c), weight / 4);
        solidWeight += weight;
      } else {
        const weight = normal.subVectors(b, a).cross(edge.subVectors(c, a)).length();
        surfaceMoment.addScaledVector(a.add(b).add(c), weight / 3);
        surfaceWeight += weight;
      }
    }
  }
  const center = origin.clone();
  if (solidWeight > 0) center.addScaledVector(solidMoment, 1 / solidWeight);
  else if (surfaceWeight > 0) center.addScaledVector(surfaceMoment, 1 / surfaceWeight);
  let squaredRadius = 0;
  for (const { geometry } of parts) {
    const vertices = geometry.getAttribute('position');
    for (let i = 0; i < vertices.count; i++) {
      squaredRadius = Math.max(squaredRadius, point.fromBufferAttribute(vertices, i).distanceToSquared(center));
    }
  }
  return { center, radius: Math.max(0.00001, Math.sqrt(squaredRadius)) };
}

export function anglesNear(orientation, previous) {
  const m = new Matrix4().makeRotationFromQuaternion(orientation).elements;
  const cosY = Math.hypot(m[0], m[4]);
  const y = MathUtils.radToDeg(Math.atan2(m[8], cosY));
  // Near a quarter turn around Y, keep the previous Z when X and Z coincide.
  const z = cosY > 1e-10 ? MathUtils.radToDeg(Math.atan2(-m[4], m[0])) : previous[2];
  const x = cosY > 1e-10 ? MathUtils.radToDeg(Math.atan2(-m[9], m[10]))
    : MathUtils.radToDeg(Math.atan2(m[6], m[5])) - Math.sign(m[8]) * z;
  const alternatives = [[x, y, z], [x + 180, 180 - y, z + 180]].map(angles =>
    angles.map((value, i) => value + 360 * Math.round((previous[i] - value) / 360)));
  const distance = angles => angles.reduce((sum, angle, i) => sum + (angle - previous[i]) ** 2, 0);
  const closest = distance(alternatives[0]) <= distance(alternatives[1]) ? alternatives[0] : alternatives[1];
  return closest.map(value => Number((Math.abs(value) <= 36000 ? value : value % 360).toFixed(5)));
}

export function rotateAssembly(model, results, rotation) {
  const roots = new Set([...rootFeatures(model), ...model.solids.filter(feature => feature.cutTarget)].map(feature => feature.id));
  const bounds = new Box3();
  for (const id of roots) {
    const geometry = results.get(id)?.geometry;
    if (!geometry?.getAttribute('position').count) continue;
    geometry.computeBoundingBox();
    bounds.union(geometry.boundingBox);
  }
  if (bounds.isEmpty()) throw new Error('Add geometry before rotating the model.');
  const center = bounds.getCenter(new Vector3());
  const delta = rotationQuaternion(rotation);
  const rotatePoint = point => point.sub(center).applyQuaternion(delta).add(center);
  const change = new Matrix4().makeRotationFromQuaternion(delta).setPosition(rotatePoint(new Vector3()));
  const inverse = change.clone().invert();
  const byId = new Map(model.solids.map(feature => [feature.id, feature]));
  function carried(id) {
    for (let feature = byId.get(id); feature; feature = byId.get(feature.anchor?.id)) {
      if (roots.has(feature.id)) return true;
    }
    return false;
  }
  function rotated(feature, pose) {
    if (!feature.expressions) return { ...feature, ...pose };
    const expressions = { ...feature.expressions };
    for (const key of ['position', 'rotation', 'scale']) {
      if (pose[key] && expressions[key]) {
        expressions[key] = expressions[key].map((value, i) =>
          Math.abs(feature[key][i] - pose[key][i]) < 1e-6 ? value : '');
      }
    }
    return { ...feature, ...pose, expressions };
  }
  return { solids: model.solids.map(feature => {
    if (!roots.has(feature.id) || roots.has(feature.anchor?.id) || roots.has(results.get(feature.id)?.inheritedAnchor)) return feature;
    if (feature.kind === 'mirror' && carried(feature.source)) {
      const ref = feature.reference;
      let reference = ref;
      if (ref.id == null) {
        reference = { point: rotatePoint(new Vector3(...ref.point)).toArray(),
          normal: new Vector3(...ref.normal).applyQuaternion(delta).toArray() };
      } else if (!carried(ref.id) && ref.line == null) {
        const placement = results.get(ref.id)?.placement;
        if (placement) {
          const local = placement.clone().invert().multiply(change).multiply(placement);
          reference = { id: ref.id, point: new Vector3(...ref.point).applyMatrix4(local).toArray(),
            normal: new Vector3(...ref.normal).applyNormalMatrix(new Matrix3().getNormalMatrix(local)).toArray() };
        }
      }
      return { ...rotated(feature, placementFields(transform(feature).premultiply(change).multiply(inverse), feature.rotation)), reference };
    }
    if (feature.kind === 'linear' && carried(feature.source)) {
      const axes = new Matrix4().fromArray(feature.axes).premultiply(new Matrix4().makeRotationFromQuaternion(delta));
      return { ...rotated(feature, placementFields(transform(feature).premultiply(change).multiply(inverse), feature.rotation)),
        axes: axes.toArray() };
    }
    const position = rotatePoint(new Vector3(...feature.position));
    const orientation = delta.clone().multiply(rotationQuaternion(feature.rotation));
    return rotated(feature, { position: position.toArray(), rotation: anglesNear(orientation, feature.rotation) });
  }) };
}

function transform(feature) {
  return new Matrix4().compose(
    new Vector3(...feature.position),
    rotationQuaternion(feature.rotation),
    new Vector3(...feature.scale)
  );
}

export function rigidFrame(matrix) {
  const position = new Vector3(), orientation = new Quaternion();
  matrix.decompose(position, orientation, new Vector3());
  return new Matrix4().compose(position, orientation, new Vector3(1, 1, 1));
}

function anchorDelta(anchor, parent) {
  return (anchor.rigid ? rigidFrame(parent) : parent.clone()).multiply(new Matrix4().fromArray(anchor.frame).invert());
}

export function placementFields(matrix, rotation) {
  const position = new Vector3(), orientation = new Quaternion(), scale = new Vector3();
  matrix.decompose(position, orientation, scale);
  return { position: position.toArray(), rotation: anglesNear(orientation, rotation), scale: scale.toArray() };
}

export function placementInFrame(feature, worldPose, frame) {
  const matrix = transform({ ...feature, ...worldPose });
  return placementFields(frame ? matrix.premultiply(frame.clone().invert()) : matrix, feature.rotation);
}

export function motionFrame(frame, axis, center) {
  if (!frame) return { axis: axis.toArray(), center: center.toArray() };
  const inverse = frame.clone().invert();
  return { axis: axis.clone().transformDirection(inverse).toArray(), center: center.clone().applyMatrix4(inverse).toArray() };
}

export function motionInWorld(frame, motion) {
  if (!frame) return motion;
  return { ...motion, axis: new Vector3(...motion.axis).transformDirection(frame).toArray(),
    center: new Vector3(...motion.center).applyMatrix4(frame).toArray() };
}

export function moveOrRotate(feature, center, axis, value, mode) {
  const position = new Vector3(...feature.position);
  if (mode === 'move') return { position: position.addScaledVector(axis, value).toArray(), rotation: feature.rotation };
  const delta = new Quaternion().setFromAxisAngle(axis, MathUtils.degToRad(value));
  const orientation = delta.clone().multiply(rotationQuaternion(feature.rotation));
  return { position: position.sub(center).applyQuaternion(delta).add(center).toArray(),
    rotation: anglesNear(orientation, feature.rotation) };
}

function displayGeometry(solid, triangleLimit = MAX_TRIANGLES) {
  const { numProp, vertProperties, triVerts } = solid.getMesh();
  if (triVerts.length / 3 > triangleLimit) throw new Error('This operation exceeds the triangle limit.');
  const positions = new Float32Array((vertProperties.length / numProp) * 3);
  for (let i = 0; i < positions.length / 3; i++) {
    positions.set(vertProperties.subarray(i * numProp, i * numProp + 3), i * 3);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(positions, 3));
  geometry.setIndex(new BufferAttribute(triVerts.slice(), 1));
  geometry.computeVertexNormals();
  return geometry;
}

export function mergeStlSolids(kernel, geometries, triangleLimit) {
  const parts = [];
  let joined;
  try {
    for (const geometry of geometries) {
      const solid = meshSolid(kernel, geometry);
      if (!solid) throw new Error('Could not merge the closed solids for STL export.');
      parts.push(solid);
    }
    joined = kernel.Manifold.union(parts);
    if (joined.status() !== 'NoError' || joined.isEmpty()) throw new Error('Could not merge the closed solids for STL export.');
    return displayGeometry(joined, triangleLimit);
  } finally {
    joined?.delete();
    parts.forEach(part => part.delete());
  }
}

function applyBoolean(feature, results) {
  const [a, b] = feature.operands.map(id => results.get(id)?.solid);
  if (!a || !b) throw new Error('Combine and Subtract require two closed solids.');
  return feature.operation === 'subtract' ? a.subtract(b) : a.add(b);
}

function unresolved(reason) {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(), 3));
  return { geometry, volume: null, invalid: reason };
}

function linkedShape(kernel, feature, source, reference, referenceFeature, matrix, frame) {
  if (!source || source.invalid) return unresolved('The linked source is unavailable.');
  const appearance = feature.appearance ?? source.appearance;
  if (feature.kind === 'mirror') {
    const { point, normal } = reflectionPlane(feature.reference, reference, referenceFeature);
    const reflection = reflectionMatrix(point, normal);
    if (source.sketch) {
      return { ...source, appearance, geometry: source.geometry.clone().applyMatrix4(reflection).applyMatrix4(matrix),
        placement: matrix.clone().multiply(reflection).multiply(source.placement), frame };
    }
    if (!source.solid) return unresolved('Close the source mesh before mirroring it.');
    const reflected = source.solid.transform(reflection.elements);
    return { solid: reflected, appearance };
  }
  const offsets = linearOffsets(feature.counts, feature.spacing, new Matrix4().fromArray(feature.axes));
  if (!offsets.length) return unresolved('Enter a repeat count greater than one.');
  const vertices = source.geometry.getIndex()?.count ?? source.geometry.getAttribute('position').count;
  if (offsets.length * vertices * (source.sketch ? 2 : 1) > MAX_TRIANGLES * 3) {
    return unresolved('This pattern exceeds the geometry limit. Use fewer repeats.');
  }
  if (source.sketch) {
    return { ...source, appearance, geometry: repeatedSketch(source.geometry, offsets, source.segments).applyMatrix4(matrix),
      placement: matrix, frame, segments: true };
  }
  if (!source.solid) return unresolved('Close the source mesh before creating a pattern.');
  const copies = offsets.map(offset => source.solid.translate(offset.toArray()));
  try {
    return { solid: kernel.Manifold.union(copies), appearance };
  } finally {
    copies.forEach(copy => copy.delete());
  }
}

function generateShape(kernel, feature, results, parent, decodeAsset, features) {
  const matrix = transform(feature);
  let frame;
  if (feature.anchor) {
    if (!parent?.placement || parent.invalid || !parent.geometry.getAttribute('position').count) {
      return unresolved('The sketch anchor is unavailable.');
    }
    if (new Matrix4().fromArray(feature.anchor.frame).determinant() === 0) return unresolved('The sketch anchor is unavailable.');
    frame = anchorDelta(feature.anchor, parent.placement);
    matrix.premultiply(frame);
  }
  if (feature.operands?.some(id => results.get(id)?.invalid)) return unresolved('An input solid is unavailable.');
  let solid, geometry, appearance = feature.appearance;
  try {
    if (feature.kind === 'sketch') {
      if (feature.sketch.tool === 'text') {
        const segments = textContours(feature.sketch).flatMap(ring => ring.flatMap(([x, y], i) =>
          [new Vector3(x, y, 0), new Vector3(...ring[(i + 1) % ring.length], 0)]));
        geometry = new BufferGeometry().setFromPoints(segments).applyMatrix4(matrix);
        return { geometry, volume: null, placement: matrix, frame, sketch: true, segments: true, appearance };
      }
      const points = feature.profile.map(([u, v]) => new Vector3(u, v, 0));
      if (feature.sketch.path?.closed !== false) points.push(points[0]);
      geometry = new BufferGeometry().setFromPoints(points);
      return { geometry: geometry.applyMatrix4(matrix), volume: null, placement: matrix, frame, sketch: true,
        construction: feature.construction, appearance };
    } else if (feature.kind === 'mirror' || feature.kind === 'linear') {
      let result;
      try {
        result = linkedShape(kernel, feature, results.get(feature.source), results.get(feature.reference?.id),
          features.get(feature.reference?.id), matrix, frame);
      } catch (error) {
        return unresolved(error.message);
      }
      if (!result.solid) return result;
      ({ solid, appearance } = result);
    } else if (feature.kind === 'edgeFinish') {
      const source = results.get(feature.source);
      try { solid = finishEdge(kernel, source, features.get(feature.source), feature.finish); }
      catch (error) { return unresolved(error.message); }
      appearance ??= source?.appearance;
    } else if (feature.kind === 'slicer') {
      const source = results.get(feature.source);
      if (!source?.solid || source.invalid) return unresolved('The slicer needs a closed solid.');
      try {
        const frame = feature.slice.axes === 'object' ? rigidFrame(source.placement) : null;
        solid = feature.slice.mode
          ? sliceFromSource(kernel, source, feature.slice, frame)
          : sliceSolid(kernel, source.solid, feature.slice, frame);
        if (solid.status() !== 'NoError') throw new Error('The slices could not be assembled.');
      } catch (error) {
        solid?.delete();
        return unresolved(error.message);
      }
      appearance ??= source.appearance;
    } else if (feature.kind === 'stl') {
      geometry = readSTL(decodeAsset(feature.attachment.content));
      solid = meshSolid(kernel, geometry);
    } else if (feature.kind === 'boolean') {
      solid = applyBoolean(feature, results);
    } else {
      solid = primitive(kernel, feature);
    }
    if (!solid) {
      return { solid: null, geometry: geometry.applyMatrix4(matrix), volume: null, placement: matrix, frame };
    }
    const transformed = solid.transform(matrix.elements);
    solid.delete();
    solid = transformed;
    if (solid.status() !== 'NoError') throw new Error('This geometry could not be evaluated.');
    const volume = solid.volume();
    const display = displayGeometry(solid);
    geometry?.dispose();
    return { solid, geometry: display, volume, placement: matrix, frame, appearance };
  } catch (error) {
    solid?.delete();
    geometry?.dispose();
    if (feature.kind === 'slicer' || feature.sketch?.tool === 'text') return unresolved(error.message);
    throw error;
  }
}

function geometryBounds(geometry) {
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  return geometry.boundingBox;
}

function throughAllDepth(feature, placement, solids) {
  const inverse = placement.clone().invert();
  const footprint = new Box3();
  const vertex = new Vector3();
  for (const [u, v] of feature.profile) footprint.expandByPoint(vertex.set(u, v, 0));
  const start = feature.start ?? 0;
  let depth = 0;
  for (const { geometry } of solids) {
    const local = geometryBounds(geometry).clone().applyMatrix4(inverse);
    if (local.min.x > footprint.max.x || local.max.x < footprint.min.x
        || local.min.y > footprint.max.y || local.max.y < footprint.min.y) continue;
    depth = Math.max(depth, feature.reverse ? start - local.min.z : local.max.z - start);
  }
  // Clear the far face despite the rounding in mesh positions and Boolean transforms.
  return Number.isFinite(depth) && depth > 0 ? depth + Math.max(.001, (Math.abs(start) + depth) * 1e-6) : null;
}

function castThroughAll(kernel, feature, placement, depth) {
  const local = extrusionSolid(kernel, feature, depth);
  try {
    return local.transform(placement.elements);
  } finally {
    local.delete();
  }
}

export function evaluateModel(kernel, model, decodeAsset) {
  const features = new Map(model.solids.map(feature => [feature.id, feature]));
  const order = new Map(model.solids.map((feature, i) => [feature.id, i]));
  const results = new Map(), visiting = new Set(), resources = new Set();
  function evaluateSweep(feature) {
    const { profileId, pathId } = feature.sweep;
    const profile = features.get(profileId), path = features.get(pathId);
    if (profile?.kind !== 'sketch' || profile.sketch.tool !== 'circle') return unresolved('The sweep needs its saved circle.');
    if (path?.kind !== 'sketch' || path.sketch.path?.closed !== false) return unresolved('The sweep needs its saved open path.');
    const profilePlacement = evaluate(profileId)?.placement, pathPlacement = evaluate(pathId)?.placement;
    if (!profilePlacement || !pathPlacement) return unresolved('A sweep sketch is unavailable.');
    const sweep = savedSweepPath(profilePlacement, profile.sketch.origin, path.sketch.path, pathPlacement);
    if (!sweep) return unresolved('The path must start at the circle center and leave it perpendicularly.');
    const parent = feature.anchor ? evaluate(feature.anchor.id) : null;
    try {
      return generateShape(kernel, { ...feature, sketch: profile.sketch, sweep }, { get: evaluate }, parent, decodeAsset);
    } catch (error) {
      return unresolved(error.message || 'The sweep could not be rebuilt.');
    }
  }
  function evaluate(id) {
    if (!features.has(id)) return;
    if (results.has(id)) return results.get(id);
    if (visiting.has(id)) throw new Error('This anchor would create a circular dependency.');
    visiting.add(id);
    const feature = features.get(id);
    const linkedSweep = feature.sweep?.profileId;
    const parent = !linkedSweep && feature.anchor ? evaluate(feature.anchor.id) : null;
    const result = linkedSweep ? evaluateSweep(feature) : generateShape(kernel, feature, { get: evaluate }, parent, decodeAsset, features);
    resources.add(result);
    results.set(id, result);
    visiting.delete(id);
    return result;
  }
  function replace(id, result) {
    resources.add(result);
    results.set(id, result);
  }
  try {
    for (const feature of model.solids) evaluate(feature.id);
    const solids = rootFeatures(model).map(feature => results.get(feature.id))
      .filter(result => result.solid && !result.solid.isEmpty());
    const unions = new Map(), consumers = new Map();
    for (const feature of model.solids) {
      if (feature.kind === 'boolean' && feature.operation === 'union') {
        for (const operand of feature.operands) unions.set(operand, feature.id);
      }
      for (const input of consumedFeatures(feature)) {
        consumers.set(input, feature.id);
      }
    }
    const cutters = [];
    for (const feature of model.solids) {
      if (!feature.cutTarget) continue;
      let cutter = results.get(feature.id);
      const throughAll = feature.kind === 'extrusion' && !feature.revolve && !feature.sweep && feature.throughAll;
      if (!cutter.solid || (!throughAll && cutter.solid.isEmpty())) continue;
      const carry = new Matrix4();
      // When the anchor was used in a join, the cutter follows that result in model space.
      for (let id = unions.get(feature.anchor?.id); id != null; id = unions.get(id)) {
        const placement = results.get(id).placement;
        if (!placement) break;
        carry.premultiply(placement);
        cutter.inheritedAnchor = id;
      }
      const inherited = !carry.equals(new Matrix4());
      const placement = inherited ? cutter.placement.clone().premultiply(carry) : cutter.placement;
      const frame = inherited ? carry.clone().multiply(cutter.frame) : cutter.frame;
      const depth = throughAll ? throughAllDepth(feature, placement, solids) : null;
      if (depth !== null) {
        const solid = castThroughAll(kernel, feature, placement, depth);
        try {
          if (solid.status() !== 'NoError') throw new Error('The Through all cutter could not be evaluated.');
          cutter = { ...cutter, solid, placement, frame, geometry: displayGeometry(solid), volume: solid.volume() };
          replace(feature.id, cutter);
        } catch (error) {
          solid.delete();
          throw error;
        }
      } else if (inherited) {
        const solid = cutter.solid.transform(carry.elements);
        cutter = { ...cutter, solid, placement, frame, geometry: cutter.geometry.clone().applyMatrix4(carry), volume: solid.volume() };
        replace(feature.id, cutter);
      }
      cutters.push({ solid: cutter.solid, bounds: geometryBounds(cutter.geometry), throughAll,
        order: Math.max(order.get(feature.id), order.get(feature.cutTarget) ?? -1) });
    }
    const cut = new Set();
    const changedByCut = new Set();
    function applyCuts(id) {
      if (cut.has(id)) return results.get(id);
      cut.add(id);
      const feature = features.get(id);
      let result = results.get(id);
      const inputs = feature.operands ??
        (['mirror', 'linear', 'edgeFinish', 'slicer'].includes(feature.kind) ? [feature.source] : []);
      if (inputs.length) {
        inputs.forEach(applyCuts);
        if (inputs.some(input => changedByCut.has(input))) {
          result = generateShape(kernel, feature, results, results.get(feature.anchor?.id), decodeAsset, features);
          replace(id, result);
          changedByCut.add(id);
        }
      }
      if (!result?.solid || result.solid.isEmpty()) return result;
      const consumedAt = order.get(consumers.get(id)) ?? Infinity;
      const toAssembly = new Matrix4();
      for (let parent = consumers.get(id); parent != null; parent = consumers.get(parent)) {
        const placement = results.get(parent).placement;
        if (placement) toAssembly.premultiply(placement);
      }
      const fromAssembly = toAssembly.equals(new Matrix4()) ? null : toAssembly.invert();
      const bounds = geometryBounds(result.geometry);
      let solid = result.solid;
      try {
        // Before a join, cut its existing inputs. After a join, cut the joined result.
        for (const cutter of cutters) {
          if (cutter.throughAll ? consumedAt !== Infinity : cutter.order < order.get(id) || cutter.order >= consumedAt) continue;
          const cutterBounds = fromAssembly ? cutter.bounds.clone().applyMatrix4(fromAssembly) : cutter.bounds;
          if (!bounds.intersectsBox(cutterBounds)) continue;
          const localCutter = fromAssembly ? cutter.solid.transform(fromAssembly.elements) : cutter.solid;
          try {
            const next = solid.subtract(localCutter);
            if (solid !== result.solid) solid.delete();
            solid = next;
          } finally {
            if (fromAssembly) localCutter.delete();
          }
        }
        if (solid !== result.solid) {
          result = { ...result, solid, geometry: displayGeometry(solid), volume: solid.volume() };
          replace(id, result);
          changedByCut.add(id);
        }
      } catch (error) {
        if (solid !== result.solid) solid.delete();
        throw error;
      }
      return result;
    }
    if (cutters.length) for (const feature of rootFeatures(model)) applyCuts(feature.id);
    const visible = new Set(results.values());
    for (const result of resources) if (!visible.has(result)) result.geometry.dispose();
    return results;
  } catch (error) {
    for (const result of resources) result.geometry.dispose();
    throw error;
  } finally {
    for (const result of resources) {
      result.solid?.delete();
      delete result.solid;
    }
  }
}
