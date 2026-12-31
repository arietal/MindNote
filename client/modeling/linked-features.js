import { BufferGeometry, Float32BufferAttribute, Matrix3, Matrix4, Vector3 } from 'three';

export function featureInputs(feature) {
  return [feature.source, feature.reference?.id, feature.sweep?.profileId,
    feature.sweep?.pathId, ...(feature.operands ?? [])].filter(id => id != null);
}

export function consumedFeatures(feature) {
  return feature.operands ?? (['edgeFinish', 'slicer'].includes(feature.kind) ? [feature.source] : []);
}

export function featureDependencies(feature) {
  const inputs = featureInputs(feature);
  return feature.anchor?.id == null ? inputs : [feature.anchor.id, ...inputs];
}

export function reflectionPlane(reference, result, feature) {
  if (reference.line != null) {
    const index = reference.line;
    const path = feature?.sketch?.path;
    const profile = feature?.profile ?? [];
    const first = path ? index ? path.segments[index - 1]?.points.at(-1) : path.start : profile[index];
    const next = path ? path.segments[index]?.points.at(-1) : profile[(index + 1) % profile.length];
    if (!first || !next || !result?.placement) throw new Error('The mirror line is unavailable.');
    const point = new Vector3(...first, 0).applyMatrix4(result.placement);
    const direction = new Vector3(...next, 0).applyMatrix4(result.placement).sub(point);
    const up = new Vector3(0, 0, 1).applyNormalMatrix(new Matrix3().getNormalMatrix(result.placement));
    if (!direction.lengthSq()) throw new Error('The mirror line needs two distinct points.');
    return { point, normal: direction.cross(up).normalize() };
  }
  const point = new Vector3(...reference.point);
  const normal = new Vector3(...reference.normal).normalize();
  if (reference.id != null) {
    if (!result?.placement) throw new Error('The mirror face is unavailable.');
    point.applyMatrix4(result.placement);
    normal.applyNormalMatrix(new Matrix3().getNormalMatrix(result.placement));
  }
  return { point, normal };
}

export function reflectionMatrix(point, normal) {
  const { x, y, z } = normal;
  const translation = normal.clone().multiplyScalar(2 * point.dot(normal));
  return new Matrix4().set(
    1 - 2 * x * x, -2 * x * y, -2 * x * z, translation.x,
    -2 * y * x, 1 - 2 * y * y, -2 * y * z, translation.y,
    -2 * z * x, -2 * z * y, 1 - 2 * z * z, translation.z,
    0, 0, 0, 1
  );
}

export function linearOffsets(counts, spacing, frame) {
  const offsets = [];
  for (let z = 0; z < counts[2]; z++) {
    for (let y = 0; y < counts[1]; y++) {
      for (let x = 0; x < counts[0]; x++) {
        if (x || y || z) offsets.push(new Vector3(x * spacing[0], y * spacing[1], z * spacing[2]).applyMatrix4(frame));
      }
    }
  }
  return offsets;
}

export function repeatedSketch(geometry, offsets, segmented) {
  const points = geometry.getAttribute('position');
  const values = [];
  for (const offset of offsets) {
    for (let i = 1; i < points.count; i += segmented ? 2 : 1) {
      for (const index of [i - 1, i]) {
        values.push(points.getX(index) + offset.x, points.getY(index) + offset.y, points.getZ(index) + offset.z);
      }
    }
  }
  return new BufferGeometry().setAttribute('position', new Float32BufferAttribute(values, 3));
}
