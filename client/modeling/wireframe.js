import {
  BufferGeometry, Color, DoubleSide, Float32BufferAttribute, GreaterDepth, Group,
  LessEqualDepth, LineSegments, MeshBasicMaterial, ShaderMaterial, Triangle, Vector2, Vector3
} from 'three';

const edgeGeometry = new WeakMap();
const creaseThreshold = Math.cos(23 * Math.PI / 180);

function buildEdges(geometry) {
  const points = geometry.getAttribute('position');
  const index = geometry.getIndex();
  const vertices = [], vertexIds = new Map(), edges = new Map();
  const ids = Array.from({ length: points.count }, (_, i) => {
    const point = new Vector3().fromBufferAttribute(points, i);
    const key = point.toArray().join(',');
    if (!vertexIds.has(key)) {
      vertexIds.set(key, vertices.length);
      vertices.push(point);
    }
    return vertexIds.get(key);
  });
  for (let i = 0; i < (index?.count ?? points.count); i += 3) {
    const face = [i, i + 1, i + 2].map(vertex => ids[index ? index.getX(vertex) : vertex]);
    const [a, b, c] = face.map(id => vertices[id]);
    const normal = Triangle.getNormal(a, b, c, new Vector3());
    if (!normal.lengthSq()) continue;
    for (let j = 0; j < 3; j++) {
      const a = face[j], b = face[(j + 1) % 3];
      const key = Math.min(a, b) + ':' + Math.max(a, b);
      const edge = edges.get(key);
      if (edge) {
        if (edge.neighbor) edge.boundary = true;
        edge.neighbor = normal;
      } else {
        edges.set(key, { a, b, normal });
      }
    }
  }

  const position = [], start = [], end = [], normalA = [], normalB = [];
  const crease = [0, 0, 0];
  for (const edge of edges.values()) {
    const { a, b, normal, neighbor, boundary } = edge;
    const angle = neighbor ? normal.dot(neighbor) : -1;
    // Coplanar edges are triangulation. Smooth edges only appear on the silhouette.
    if (!boundary && angle > 0.999999) continue;
    const from = vertices[a].toArray(), to = vertices[b].toArray();
    const smooth = !boundary && angle > creaseThreshold;
    const facingA = smooth ? normal.toArray() : crease;
    const facingB = smooth ? neighbor.toArray() : crease;
    position.push(...from, ...to);
    start.push(...from, ...from);
    end.push(...to, ...to);
    normalA.push(...facingA, ...facingA);
    normalB.push(...facingB, ...facingB);
  }
  return new BufferGeometry()
    .setAttribute('position', new Float32BufferAttribute(position, 3))
    .setAttribute('edgeStart', new Float32BufferAttribute(start, 3))
    .setAttribute('edgeEnd', new Float32BufferAttribute(end, 3))
    .setAttribute('normalA', new Float32BufferAttribute(normalA, 3))
    .setAttribute('normalB', new Float32BufferAttribute(normalB, 3));
}

export function edgesFor(geometry) {
  if (!edgeGeometry.has(geometry)) {
    const derived = buildEdges(geometry);
    edgeGeometry.set(geometry, derived);
    function dispose() {
      derived.dispose();
      edgeGeometry.delete(geometry);
      geometry.removeEventListener('dispose', dispose);
    }
    geometry.addEventListener('dispose', dispose);
  }
  return edgeGeometry.get(geometry);
}

const vertexShader = `
  uniform vec2 resolution;
  attribute vec3 edgeStart, edgeEnd, normalA, normalB;
  varying float dashAxis;
  void main() {
    vec4 startView = modelViewMatrix * vec4(edgeStart, 1.0);
    vec3 towardEye = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(-startView.xyz);
    bool smoothEdge = dot(normalA, normalA) > 0.0;
    float a = dot(normalMatrix * normalA, towardEye);
    float b = dot(normalMatrix * normalB, towardEye);
    if (smoothEdge && (a > 0.0) == (b > 0.0)) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }
    vec4 start = projectionMatrix * startView;
    vec4 end = projectionMatrix * modelViewMatrix * vec4(edgeEnd, 1.0);
    vec2 direction = abs(end.xy / max(end.w, 0.000001) - start.xy / max(start.w, 0.000001)) * resolution;
    dashAxis = step(direction.y, direction.x);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const fragmentShader = `
  uniform vec3 ink;
  uniform bool hidden;
  varying float dashAxis;
  void main() {
    float distance = mix(gl_FragCoord.y, gl_FragCoord.x, dashAxis);
    if (hidden && mod(distance, 9.0) >= 5.0) discard;
    gl_FragColor = vec4(ink, 1.0);
    #include <colorspace_fragment>
  }
`;

const colors = {
  normal: ['#738395', '#19364c'],
  generated: ['#947ab6', '#6c4395'],
  selected: ['#a47747', '#934713'],
  cutter: ['#ae7377', '#a8272d']
};

export function createWireframe() {
  const resolution = new Vector2(1, 1);
  // Surfaces write depth only. A small offset keeps edges on the front surface visible.
  const depth = new MeshBasicMaterial({ side: DoubleSide, colorWrite: false, polygonOffset: true,
    polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  const guide = new MeshBasicMaterial({ side: DoubleSide, colorWrite: false, depthWrite: false });
  const materials = new Map();
  return {
    depth, guide,
    resize: renderer => renderer.getDrawingBufferSize(resolution),
    showHiddenLines(group, visible) {
      group.children[0].visible = visible;
    },
    lines(geometry, style = 'normal') {
      if (!materials.has(style)) {
        materials.set(style, colors[style].map((ink, layer) => new ShaderMaterial({
          uniforms: { resolution: { value: resolution }, ink: { value: new Color(ink) }, hidden: { value: layer === 0 } },
          vertexShader, fragmentShader, depthFunc: layer === 0 ? GreaterDepth : LessEqualDepth, depthWrite: false
        })));
      }
      const group = new Group();
      const lines = edgesFor(geometry);
      materials.get(style).forEach((material, layer) => {
        const edges = new LineSegments(lines, material);
        edges.renderOrder = 10 + layer;
        group.add(edges);
      });
      return group;
    },
    dispose() {
      depth.dispose();
      guide.dispose();
      materials.forEach(pair => pair.forEach(material => material.dispose()));
    }
  };
}
