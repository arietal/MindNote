import { Matrix4, Quaternion, Vector3 } from 'three';
import { anglesNear, rotationQuaternion } from './geometry.js';
import { textBounds } from './sketch-text.js';

export const sketchPlanes = {
  xy: { label: 'XY · Top', rotation: [0, 0, 0], coordinates: 'X, Y', view: [0, -0.00001, 1] },
  xz: { label: 'XZ · Front', rotation: [90, 0, 0], coordinates: 'X, Z', view: [0, -1, 0] },
  yz: { label: 'YZ · Right', rotation: [90, 90, 0], coordinates: 'Y, Z', view: [1, 0, 0] }
};

const rectangle = (x, y, width, height) =>
  [[x, y], [x + width, y], [x + width, y + height], [x, y + height]];

function rectangleSize([x, y], [u, v], factor = 1) {
  return [Math.abs(u - x) * factor, Math.abs(v - y) * factor];
}

function radialPoints([x, y], rx, ry, count, start = 0) {
  return Array.from({ length: count }, (_, i) => {
    const angle = start + i * Math.PI * 2 / count;
    return [x + rx * Math.cos(angle), y + ry * Math.sin(angle)];
  });
}

export const radiusSketch = tool => ['circle', 'inscribed', 'circumscribed'].includes(tool);
export const rectangleSketch = tool => tool === 'center' || tool === 'corner';

function polygon(label, inscribed) {
  return {
    label, dimensions: [inscribed ? 'Circumdiameter' : 'Incircle diameter'], point: 'center', polygon: true,
    fromPoints: (a, b) => ({ origin: a, size: [2 * Math.hypot(b[0] - a[0], b[1] - a[1])],
      angle: Math.atan2(b[1] - a[1], b[0] - a[0]) * 180 / Math.PI }),
    outline: (origin, [diameter], { sides, angle }) => {
      const half = Math.PI / sides;
      const radius = diameter / 2 / (inscribed ? 1 : Math.cos(half));
      return radialPoints(origin, radius, radius, sides, angle * Math.PI / 180 + (inscribed ? 0 : half));
    }
  };
}

export const sketchTools = {
  center: {
    label: 'Centered rectangle', icon: '▣', dimensions: ['Width', 'Height'], point: 'center',
    fromPoints: (a, b) => ({ origin: a, size: rectangleSize(a, b, 2) }),
    outline: ([x, y], [w, h]) => rectangle(x - w / 2, y - h / 2, w, h)
  },
  corner: {
    label: 'Corner rectangle', icon: '□', dimensions: ['Width', 'Height'], point: 'first corner',
    fromPoints: (a, b) => ({ origin: a.map((value, i) => Math.min(value, b[i])), size: rectangleSize(a, b) }),
    outline: ([x, y], [w, h]) => rectangle(x, y, w, h)
  },
  circle: {
    label: 'Circle', icon: '○', dimensions: ['Diameter'], point: 'center',
    fromPoints: (a, b) => ({ origin: a, size: [2 * Math.hypot(b[0] - a[0], b[1] - a[1])] }),
    outline: (origin, [diameter]) => radialPoints(origin, diameter / 2, diameter / 2, 64)
  },
  ellipse: {
    label: 'Ellipse', dimensions: ['Width', 'Height'], point: 'center',
    fromPoints: (a, b) => ({ origin: a, size: rectangleSize(a, b, 2) }),
    outline: (origin, [w, h]) => radialPoints(origin, w / 2, h / 2, 64)
  },
  inscribed: polygon('Inscribed polygon', true),
  circumscribed: polygon('Circumscribed polygon', false),
  text: {
    label: 'Text label', dimensions: ['Letter height'], point: 'text baseline',
    outline: (origin, [height], sketch) => textBounds({ ...sketch, origin, size: [height] })
  }
};

export function sketchSettings(sketch) {
  if (sketch.tool === 'text') return { text: sketch.text, textInput: sketch.textInput, mirroredText: sketch.mirroredText };
  if (!sketchTools[sketch.tool]?.polygon) return {};
  return { sides: sketch.sides, angle: sketch.angle, sidesInput: sketch.sidesInput, angleInput: sketch.angleInput };
}

export function sketchOutline(sketch) {
  return sketchTools[sketch.tool].outline(sketch.origin, sketch.size, sketch);
}

export function sketchBasis(plane) {
  const { rotation, origin = [0, 0, 0], scale = [1, 1, 1] } = typeof plane === 'string' ? sketchPlanes[plane] : plane;
  const quaternion = rotationQuaternion(rotation);
  const u = new Vector3(1, 0, 0).applyQuaternion(quaternion);
  const v = new Vector3(0, 1, 0).applyQuaternion(quaternion);
  const normal = new Vector3(0, 0, 1).applyQuaternion(quaternion);
  return { u, v, normal, origin: new Vector3(...origin), rotation, scale };
}

export function planeAt(point, normal) {
  const reference = Math.abs(normal.z) > 0.95 ? new Vector3(0, 1, 0) : new Vector3(0, 0, 1);
  const u = reference.cross(normal).normalize();
  const v = normal.clone().cross(u).normalize();
  const orientation = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(u, v, normal));
  return { origin: point.toArray(), rotation: anglesNear(orientation, [0, 0, 0]) };
}

export function sweepSketchPlane(plane, center, coordinate) {
  const { origin, u, v, normal, scale } = sketchBasis(plane);
  origin.addScaledVector(u, center[0] * scale[0]).addScaledVector(v, center[1] * scale[1]);
  const horizontal = coordinate === 'u' ? u : v;
  const rotation = new Quaternion().setFromRotationMatrix(
    new Matrix4().makeBasis(horizontal, normal, horizontal.clone().cross(normal))
  );
  return { origin: origin.toArray(), rotation: anglesNear(rotation, [0, 0, 0]), scale: [scale[coordinate === 'u' ? 0 : 1], scale[2], 1] };
}

export function sketchPlacement(circlePlane) {
  const { origin, u, v, normal, scale } = sketchBasis(circlePlane);
  return new Matrix4().makeBasis(u, v, normal).scale(new Vector3(...scale)).setPosition(origin);
}
