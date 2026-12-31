import { Matrix3, Vector3 } from 'three';

const MAX_SLICES = 128;
const normals = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

export function sliceSolid(kernel, source, { intervals, gaps }, frame) {
  if (source.isEmpty()) return source.translate([0, 0, 0]);
  const resources = new Set();
  function own(solid) {
    resources.add(solid);
    return solid;
  }
  function release(solid) {
    if (resources.delete(solid)) solid.delete();
  }

  try {
    const local = frame ? own(source.transform(frame.clone().invert().elements)) : source;
    const { min, max } = local.boundingBox();
    const counts = intervals.map((step, axis) => {
      if (!step) return 1;
      const ratio = (max[axis] - min[axis]) / step;
      return Math.max(1, Math.ceil(ratio - 1e-8));
    });
    if (counts.reduce((total, count) => total * count, 1) > MAX_SLICES) {
      throw new Error('Use longer intervals to keep the slicer within 128 cells.');
    }

    let pieces = [{ solid: local, offset: [0, 0, 0] }];
    for (const [axis, count] of counts.entries()) {
      // Slices with no gap rejoin at their shared faces.
      if (count === 1 || gaps[axis] === 0) continue;
      const next = [];
      for (const piece of pieces) {
        let remaining = piece.solid;
        function add(solid, index) {
          if (solid.isEmpty()) release(solid);
          else {
            const offset = [...piece.offset];
            offset[axis] = index * gaps[axis];
            next.push({ solid, offset });
          }
        }
        for (let index = 1; index < count && !remaining.isEmpty(); index++) {
          const [high, low] = remaining.splitByPlane(normals[axis], min[axis] + index * intervals[axis]);
          own(high);
          own(low);
          release(remaining);
          remaining = high;
          if (high.status() !== 'NoError' || low.status() !== 'NoError') {
            throw new Error('The solid could not be cut at this interval.');
          }
          add(low, index - 1);
        }
        add(remaining, count - 1);
      }
      pieces = next;
    }
    const displaced = pieces.map(({ solid, offset }) => own(solid.translate(offset)));
    const result = own(kernel.Manifold.union(displaced));
    if (frame) return result.transform(frame.elements);
    resources.delete(result);
    return result;
  } finally {
    resources.forEach(solid => solid.delete());
  }
}

export function sliceProjection(geometry, normal) {
  const positions = geometry.getAttribute('position');
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < positions.count; i++) {
    const value = positions.getX(i) * normal.x + positions.getY(i) * normal.y + positions.getZ(i) * normal.z;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return [min, max];
}

export function worldSliceFace(face, placement) {
  const point = new Vector3(...face.point).applyMatrix4(placement);
  const normal = new Vector3(...face.normal).applyNormalMatrix(new Matrix3().getNormalMatrix(placement));
  return { point, normal };
}

function sliceBands(stage, geometry, cutting) {
  const { normal } = stage;
  const [min, max] = sliceProjection(geometry, normal);
  const epsilon = Math.max(1e-8, (max - min) * 1e-7);
  const start = stage.start == null ? min : Math.max(min, stage.start);
  const length = max - start;
  if (length <= epsilon) throw new Error('Choose a face with material on the inside of its plane.');
  const gap = cutting ? stage.gap : 0;
  const width = stage.count == null ? stage.width : (length - (stage.count - 1) * gap) / stage.count;
  if (width <= epsilon) throw new Error('Use a smaller cut gap to leave material for every slice.');
  const step = width + gap;
  const count = stage.count ?? Math.ceil((length - epsilon) / step);
  if (count > MAX_SLICES) throw new Error('Use wider slices to stay within 128 pieces.');
  const bands = [];
  if (start - min > epsilon) bands.push({ end: start, offset: 0 });
  for (let i = 0; i < count; i++) {
    const from = start + i * step;
    bands.push({ from: cutting && i ? from : undefined, end: Math.min(max, from + width),
      offset: cutting ? 0 : i * stage.gap });
  }
  return { bands, max, epsilon };
}

export function sliceFromSource(kernel, source, slice, frame) {
  const cutting = slice.spacing === 'cut';
  const stages = slice.mode === 'count'
    ? slice.counts.flatMap((count, axis) => {
      if (count <= 1 || !slice.gaps[axis]) return [];
      const normal = new Vector3(...normals[axis]);
      if (frame) normal.transformDirection(frame);
      return [{ count, normal, gap: slice.gaps[axis] }];
    })
    : slice.planes.flatMap(plane => {
      if (!plane.gap) return [];
      const { point, normal } = worldSliceFace(plane, source.placement);
      normal.negate(); // The chosen face's outward normal points away from the material.
      return [{ normal, start: plane.boundary ? undefined : normal.dot(point), width: plane.width, gap: plane.gap }];
    });
  const owned = new Set();
  const own = solid => { owned.add(solid); return solid; };
  function release(solid) {
    if (owned.delete(solid)) solid.delete();
  }
  let pieces = [{ solid: source.solid, offset: new Vector3() }];
  let capacity = 1;
  try {
    for (const stage of stages) {
      const { bands, max, epsilon } = sliceBands(stage, source.geometry, cutting);
      capacity *= bands.length;
      if (capacity > MAX_SLICES) throw new Error('Use fewer slices to stay within 128 pieces.');
      const next = [];
      const normal = stage.normal.toArray();
      function split(solid, distance) {
        const halves = solid.splitByPlane(normal, distance).map(own);
        release(solid);
        if (halves.some(half => half.status() !== 'NoError')) throw new Error('The solid could not be sliced at this plane.');
        return halves;
      }
      for (const { solid, offset } of pieces) {
        let remainder = solid;
        for (const band of bands) {
          if (!remainder || remainder.isEmpty()) break;
          if (band.from != null) {
            const [high, gap] = split(remainder, band.from);
            release(gap);
            remainder = high;
          }
          let part;
          if (band.end < max - epsilon) [remainder, part] = split(remainder, band.end);
          else {
            part = remainder;
            remainder = null;
          }
          if (part.isEmpty()) release(part);
          else next.push({ solid: part, offset: offset.clone().addScaledVector(stage.normal, band.offset) });
        }
        release(remainder);
      }
      pieces = next;
    }
    if (!pieces.length) throw new Error('The selected cuts would remove the whole solid.');
    const result = kernel.Manifold.union(pieces.map(({ solid, offset }) => own(solid.translate(offset.toArray()))));
    owned.delete(result);
    return result;
  } finally {
    owned.forEach(solid => solid.delete());
  }
}
