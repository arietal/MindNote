import {
  AmbientLight, Box3, Color, DirectionalLight, DoubleSide, Group, Line, LineSegments, LineBasicMaterial, MathUtils, Matrix4, Mesh,
  MeshBasicMaterial, OrthographicCamera, Quaternion, Scene, Vector3,
  WebGLRenderer, WebGLRenderTarget
} from 'three';
import {
  DEFAULT_VIEW_DIRECTION, evaluateModel, modelOrbitFrame, rootFeatures, rotateAssembly, rotationQuaternion
} from './geometry.js';
import { createWireframe } from './wireframe.js';
import { shadedMaterial } from './appearance.js';

const width = 512;
const height = 384;
const origin = new Vector3();
const zAxis = new Vector3(0, 0, 1);

function uprightView(direction) {
  return new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(direction, origin, zAxis));
}

export function orbitModelView(direction, roll, dx, dy) {
  const camera = uprightView(new Vector3(...direction))
    .multiply(new Quaternion().setFromAxisAngle(zAxis, MathUtils.degToRad(roll)));
  // Rotating the camera in the opposite direction makes the model follow the drag.
  const axis = new Vector3(dy, dx, 0);
  const angle = -axis.length() * .012;
  camera.multiply(new Quaternion().setFromAxisAngle(axis.normalize(), angle)).normalize();
  const nextDirection = zAxis.clone().applyQuaternion(camera);
  const twist = uprightView(nextDirection).invert().multiply(camera);
  return { direction: nextDirection.toArray(), roll: MathUtils.radToDeg(2 * Math.atan2(twist.z, twist.w)) };
}

export function createModelPreview(kernel) {
  const renderer = new WebGLRenderer({ alpha: true, antialias: true });
  renderer.setSize(width, height, false);
  const target = new WebGLRenderTarget(width, height);
  const pixels = new Uint8Array(width * height * 4);
  const scene = new Scene();
  const light = new DirectionalLight('#fcfaf5', 2.6);
  light.position.fromArray(DEFAULT_VIEW_DIRECTION);
  scene.add(new AmbientLight('#f6f8ff', 1.5), light);
  const material = shadedMaterial();
  const sketchMaterial = new LineBasicMaterial({ color: '#064c75' });
  const wireframe = createWireframe();
  wireframe.resize(renderer);
  const pickMaterials = Array.from({ length: 64 }, (_, i) =>
    new MeshBasicMaterial({ color: new Color((i + 1) * 3 / 255, 0, 0), side: DoubleSide, toneMapped: false }));
  const sketchPickMaterials = pickMaterials.map(({ color }) => new LineBasicMaterial({ color, toneMapped: false }));

  function prepare(model, decodeAsset, centeredOrbit, showWireframe, hideHiddenLines) {
    const results = evaluateModel(kernel, model, decodeAsset);
    const objects = new Group();
    const customMaterials = [];
    const roots = rootFeatures(model).filter(feature => {
      const result = results.get(feature.id);
      return !result?.construction && result?.geometry.getAttribute('position').count;
    });
    for (const feature of roots) {
      const { geometry, sketch, segments, appearance } = results.get(feature.id);
      if (sketch) objects.add(segments ? new LineSegments(geometry, sketchMaterial) : new Line(geometry, sketchMaterial));
      else {
        const surface = appearance ? shadedMaterial(appearance) : material;
        if (surface !== material) customMaterials.push(surface);
        const mesh = new Mesh(geometry, surface);
        mesh.userData.shadedMaterial = surface;
        if (showWireframe) {
          const lines = wireframe.lines(geometry);
          wireframe.showHiddenLines(lines, !hideHiddenLines);
          mesh.add(lines);
        }
        objects.add(mesh);
      }
    }
    const orbit = centeredOrbit && roots.length ? modelOrbitFrame(roots.map(feature => results.get(feature.id))) : null;
    return { objects, roots, results, orbit, dispose() {
      results.forEach(result => result.geometry.dispose());
      customMaterials.forEach(surface => surface.dispose());
    } };
  }

  function fitView(bounds, camera) {
    const projected = new Box3();
    for (const x of [bounds.min.x, bounds.max.x]) {
      for (const y of [bounds.min.y, bounds.max.y]) {
        for (const z of [bounds.min.z, bounds.max.z]) {
          projected.expandByPoint(new Vector3(x, y, z).applyMatrix4(camera.matrixWorldInverse));
        }
      }
    }
    const extent = projected.getSize(new Vector3());
    return Math.max(extent.x * height / width, extent.y, 0.00001) * 0.57;
  }

  function silhouette() {
    let left = width, right = -1, top = height, bottom = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!pixels[((height - 1 - y) * width + x) * 4 + 3]) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    if (right < left) return null;
    left = Math.max(0, left - 2);
    top = Math.max(0, top - 2);
    return { left, top, width: Math.min(width, right + 3) - left, height: Math.min(height, bottom + 3) - top };
  }

  function render(objects, direction, frame, pick = false, roll = 0, orbit = null) {
    if (!objects.children.length) return null;
    scene.add(objects);
    try {
      const bounds = orbit ? null : new Box3().setFromObject(objects);
      const center = orbit?.center ?? bounds.getCenter(new Vector3());
      const distance = Math.max(1, orbit ? orbit.radius * 2 : bounds.getSize(new Vector3()).length());
      const camera = new OrthographicCamera(-1, 1, 1, -1, distance * 0.01, distance * 4);
      const forward = new Vector3(...direction);
      camera.position.copy(center).addScaledVector(forward, distance * 2);
      camera.quaternion.copy(uprightView(forward)).multiply(new Quaternion().setFromAxisAngle(zAxis, MathUtils.degToRad(roll)));
      camera.updateMatrixWorld();

      const halfHeight = orbit ? orbit.radius * 1.04 : fitView(bounds, camera);
      const halfWidth = halfHeight * width / height;
      camera.left = -halfWidth;
      camera.right = halfWidth;
      camera.top = halfHeight;
      camera.bottom = -halfHeight;
      camera.updateProjectionMatrix();

      if (pick || !orbit) {
        objects.children.forEach((mesh, index) => {
          mesh.material = mesh.isLine ? sketchPickMaterials[index] : pickMaterials[index];
          if (mesh.children.length) mesh.children[0].visible = false;
        });
        renderer.setRenderTarget(target);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(target, 0, 0, width, height, pixels);
        renderer.setRenderTarget(null);
      }
      // A fixed crop keeps the pivot centered and scale constant while orbiting.
      const crop = orbit ? { left: (width - height) / 2, top: 0, width: height, height } : silhouette();
      if (!crop) return null;
      const { left, top, width: frameWidth, height: frameHeight } = crop;
      let pickIds;
      if (pick) {
        pickIds = new Uint8Array(frameWidth * frameHeight);
        for (let y = 0; y < frameHeight; y++) {
          for (let x = 0; x < frameWidth; x++) {
            const value = pixels[((height - 1 - top - y) * width + left + x) * 4];
            pickIds[y * frameWidth + x] = Math.round(value / 3);
          }
        }
      }

      objects.children.forEach(mesh => {
        const [lines] = mesh.children;
        mesh.material = mesh.isLine ? sketchMaterial : lines ? wireframe.depth : mesh.userData.shadedMaterial;
        if (lines) lines.visible = true;
      });
      renderer.render(scene, camera);
      frame.width = frameWidth;
      frame.height = frameHeight;
      frame.getContext('2d').drawImage(renderer.domElement, left, top, frameWidth, frameHeight, 0, 0, frameWidth, frameHeight);
      return { width: frameWidth, height: frameHeight, pickIds };
    } finally {
      renderer.setRenderTarget(null);
      scene.remove(objects);
    }
  }

  return {
    snapshot(model, decodeAsset, direction = DEFAULT_VIEW_DIRECTION, roll = 0, centeredOrbit = false, showWireframe = false, hideHiddenLines = false) {
      const { objects, roots, orbit, dispose } = prepare(model, decodeAsset, centeredOrbit, showWireframe, hideHiddenLines);
      try {
        const frame = document.createElement('canvas');
        const result = render(objects, direction, frame, true, roll, orbit);
        if (!result) return null;
        const { width, height, pickIds } = result;
        return {
          src: frame.toDataURL('image/png'), width, height,
          pick(x, y) {
            if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;
            const index = Math.floor(y * height) * width + Math.floor(x * width);
            return roots[pickIds[index] - 1]?.id ?? null;
          }
        };
      } finally {
        dispose();
      }
    },

    beginView(model, decodeAsset, showWireframe, hideHiddenLines) {
      const { objects, orbit, dispose } = prepare(model, decodeAsset, true, showWireframe, hideHiddenLines);
      return { draw: (direction, roll, frame) => render(objects, direction, frame, false, roll, orbit), dispose };
    },

    beginRotation(model, decodeAsset, direction = DEFAULT_VIEW_DIRECTION, showWireframe = false, hideHiddenLines = false) {
      const { objects, results, dispose } = prepare(model, decodeAsset, false, showWireframe, hideHiddenLines);
      const bounds = new Box3().setFromObject(objects);
      if (bounds.isEmpty()) {
        dispose();
        throw new Error('Add geometry before rotating the model.');
      }
      const center = bounds.getCenter(new Vector3());
      return {
        draw(rotation, frame) {
          // Dragging reuses the evaluated meshes. The feature graph changes only on release.
          objects.quaternion.copy(rotationQuaternion(rotation));
          objects.position.copy(center).sub(center.clone().applyQuaternion(objects.quaternion));
          return render(objects, direction, frame);
        },
        rotate: rotation => rotateAssembly(model, results, rotation),
        dispose
      };
    }
  };
}
