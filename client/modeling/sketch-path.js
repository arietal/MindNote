export const pathTools = {
  line: { label: 'Line', points: 1, hints: ['Tap the end of the line.'] },
  arc: { label: 'Arc', points: 2, hints: ['Tap a point the arc passes through.', 'Tap the end of the arc.'] },
  centerArc: { label: 'Center point arc', points: 2, hints: ['Tap the center of the arc.', 'Tap the end of the arc.'] },
  spline: { label: 'Spline', points: 3, hints: [
    'Tap the first spline control point.', 'Tap the second spline control point.', 'Tap the end of the spline.'
  ] }
};

export const MAX_PATH_SEGMENTS = 24;

export function samePoint(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

export function arcEnd(start, center, end) {
  const radius = Math.hypot(start[0] - center[0], start[1] - center[1]);
  const dx = end[0] - center[0], dy = end[1] - center[1];
  const length = Math.hypot(dx, dy);
  if (radius < 1e-6 || length < 1e-6) throw new Error('Choose arc points away from the center.');
  return [center[0] + dx * radius / length, center[1] + dy * radius / length];
}

function arcCenter(start, end, guide) {
  // Keep both endpoints joined when a neighboring segment moves.
  const half = start.map((value, i) => (value + end[i]) / 2);
  const perpendicular = [start[1] - end[1], end[0] - start[0]];
  const offset = perpendicular.reduce((sum, value, i) => sum + value * (guide[i] - half[i]), 0) /
    (perpendicular[0] ** 2 + perpendicular[1] ** 2);
  return half.map((value, i) => value + offset * perpendicular[i]);
}

function centeredArcPoints(start, [guide, end], steps, clockwise) {
  const center = arcCenter(start, end, guide);
  const radius = Math.hypot(start[0] - center[0], start[1] - center[1]);
  const angle = point => Math.atan2(point[1] - center[1], point[0] - center[0]);
  const from = angle(start), turn = 2 * Math.PI;
  const sweep = (angle(end) - from + turn) % turn - (clockwise ? turn : 0);
  return Array.from({ length: steps }, (_, i) => {
    if (i === steps - 1) return end;
    const at = from + sweep * (i + 1) / steps;
    return [center[0] + radius * Math.cos(at), center[1] + radius * Math.sin(at)];
  });
}

function arcPoints(start, [middle, end], steps) {
  const x = middle[0] - start[0], y = middle[1] - start[1];
  const u = end[0] - start[0], v = end[1] - start[1];
  const area = 2 * (x * v - y * u);
  if (Math.abs(area) < 1e-8) throw new Error('Choose three distinct, non-collinear points for an arc.');
  const m = x * x + y * y, n = u * u + v * v;
  const cx = (m * v - n * y) / area, cy = (n * x - m * u) / area;
  const center = [start[0] + cx, start[1] + cy];
  const radius = Math.hypot(cx, cy);
  const turn = 2 * Math.PI;
  const radians = Math.atan2(-cy, -cx);
  const angle = (a, b) => (Math.atan2(b - cy, a - cx) - radians + turn) % turn;
  const limit = angle(u, v);
  const sweep = angle(x, y) > limit ? limit - turn : limit;
  return Array.from({ length: steps }, (_, i) => {
    if (i === steps - 1) return end;
    const at = radians + sweep * (i + 1) / steps;
    return [center[0] + radius * Math.cos(at), center[1] + radius * Math.sin(at)];
  });
}

function splinePoints(start, [first, second, end], steps) {
  return Array.from({ length: steps }, (_, i) => {
    if (i === steps - 1) return end;
    const t = (i + 1) / steps, s = 1 - t;
    return start.map((value, axis) => s ** 3 * value + 3 * s * s * t * first[axis]
      + 3 * s * t * t * second[axis] + t ** 3 * end[axis]);
  });
}

export function sketchPathPoints(path) {
  if (!path.start) return [];
  const curves = path.segments.filter(segment => segment.kind !== 'line').length;
  // Leave space for the endpoints within the model's existing 128-point profile limit.
  const steps = Math.min(48, Math.floor((127 - path.segments.length + curves) / (curves || 1)));
  const points = [path.start];
  for (const { kind, points: controls, clockwise } of path.segments) {
    const from = points.at(-1);
    const to = controls.at(-1);
    if (samePoint(from, to)) throw new Error('Choose a different endpoint for this segment.');
    if (kind === 'arc') points.push(...arcPoints(from, controls, steps));
    else if (kind === 'centerArc') points.push(...centeredArcPoints(from, controls, steps, clockwise));
    else if (kind === 'spline') points.push(...splinePoints(from, controls, steps));
    else points.push(to);
  }
  if (path.closed) points.pop();
  return points;
}

export function sketchPathControls(path, pending = []) {
  const controls = path.start ? [{ segment: -1, index: 0, point: path.start }] : [];
  path.segments.forEach(({ points, kind }, segment) => points.forEach((point, index) => {
    if (path.closed && segment === path.segments.length - 1 && index === points.length - 1) return;
    const start = segment ? path.segments[segment - 1].points.at(-1) : path.start;
    controls.push({ segment, index, point: kind === 'centerArc' && index === 0 ? arcCenter(start, points[1], point) : point,
      handle: index < points.length - 1 });
  }));
  pending.forEach((point, index) => controls.push({ segment: path.segments.length, index, point, handle: true }));
  return controls;
}

export function revolutionAxes(sketch, profile) {
  const axes = [];
  if (sketch?.path) {
    let start = sketch.path.start;
    sketch.path.segments.forEach(({ kind, points }, index) => {
      const end = points.at(-1);
      if (kind === 'line') axes.push({ key: 'edge:' + index, label: 'Line ' + (index + 1), points: [start, end] });
      start = end;
    });
  } else if (!['circle', 'ellipse', 'text'].includes(sketch?.tool)) {
    profile.forEach((start, index) => axes.push({
      key: 'edge:' + index, label: 'Edge ' + (index + 1), points: [start, profile[(index + 1) % profile.length]]
    }));
  }
  axes.push({ key: 'x', label: 'Sketch X axis', points: [[0, 0], [1, 0]] },
    { key: 'y', label: 'Sketch Y axis', points: [[0, 0], [0, 1]] });
  return axes;
}
