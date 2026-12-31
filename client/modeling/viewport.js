import {
  AmbientLight, AxesHelper, Box3, BufferGeometry, Color, DirectionalLight, DoubleSide, EdgesGeometry, ExtrudeGeometry,
  Float32BufferAttribute, GridHelper, Group, Line, LineBasicMaterial, LineDashedMaterial, LineSegments, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial,
  OrthographicCamera, PerspectiveCamera, Plane, Points, PointsMaterial, Quaternion, Raycaster, Scene, Shape, Vector2,
  Vector3, WebGLRenderer
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { DEFAULT_VIEW_DIRECTION } from './geometry.js';
import { makeTransformHandles } from './rotation-handles.js';
import { planeAt, sketchBasis, sketchPlacement } from './profiles.js';
import { createWireframe, edgesFor } from './wireframe.js';
import { makeSketchInteraction } from './sketch-interaction.js';
import { makeDimensionInteraction } from './dimension-interaction.js';
import { segmentFraction, onSegment } from './dimension-geometry.js';
import { makeExtrusionInteraction } from './extrusion-interaction.js';
import { sketchPathControls } from './sketch-path.js';
import { DEFAULT_SOLID_COLOR, shadedMaterial } from './appearance.js';

const viewDirections = {
  orbit: DEFAULT_VIEW_DIRECTION,
  top: [0, -0.00001, 1],
  front: [0, -1, 0],
  right: [1, 0, 0]
};

export function makeViewport(element, { onPick, onPoint, onTransform, onTransformEnd, onSurface, onTransformControl, onEdge,
  sketchControls, dimensionControls, extrusionControls, onSketchViewChange, distinct = false }) {
  let renderer;
  try {
    renderer = new WebGLRenderer({ antialias: true });
  } catch {
    element.textContent = '3D preview requires WebGL 2. You can still edit dimensions and export STL.';
    return { update() {}, view() {}, viewDirection() { return null; }, isSketchTop() { return false; }, restoreView() {}, sketch() {},
      workPlane() {}, setWireframe() {}, pickMode() {}, dimensions() {}, hasSolidEdges() { return false; },
      cancelTransform() {}, cancelSketch() {}, extrusion() {}, sketchView() {}, transformMode() {}, clearPick() {}, markEdges() {}, markSliceFace() {}, close() {} };
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.domElement.setAttribute('aria-label', '3D model preview');
  element.append(renderer.domElement);
  const scene = new Scene();
  scene.background = new Color('#e6edf4');
  scene.add(new AmbientLight('#f6f8ff', 1.5));
  const light = new DirectionalLight('#fcfaf5', 2.6);
  light.position.set(25, -35, 55);
  scene.add(light);

  const grid = new GridHelper(200, 40, '#7690a9', '#aebfce');
  grid.rotateX(Math.PI / 2);
  grid.position.z = -0.015;
  const axes = new AxesHelper(18);
  scene.add(grid, axes);

  const camera = new PerspectiveCamera(43, 1, 0.05, 50000);
  camera.up.set(0, 0, 1);
  const sketchCamera = new OrthographicCamera();
  let renderCamera = camera;
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = false;
  controls.enableZoom = true;
  let fitted = true;
  let sketchFrame = 0, finishSketchTurn;
  controls.addEventListener('start', () => {
    finishSketchTurn?.();
    fitted = false;
  });
  renderer.domElement.addEventListener('pointerdown', () => finishSketchTurn?.(), { capture: true });

  const models = new Group();
  const outline = new Group();
  const extrusionPreview = new Mesh(new BufferGeometry(), shadedMaterial(undefined, {
    transparent: true, opacity: .76, depthWrite: false
  }));
  extrusionPreview.matrixAutoUpdate = false;
  extrusionPreview.visible = false;
  scene.add(models, outline, extrusionPreview);

  const standard = shadedMaterial();
  const highlighted = new MeshStandardMaterial({ color: '#0b76af', flatShading: true, side: DoubleSide });
  const operationInput = new MeshStandardMaterial({
    color: '#086f9d', flatShading: true, side: DoubleSide, wireframe: true
  });
  const cutter = new MeshStandardMaterial({ color: '#d63e41', flatShading: true, side: DoubleSide,
    transparent: true, opacity: .34, depthWrite: false });
  const selectedCutter = cutter.clone();
  selectedCutter.depthTest = false;
  const lineMaterial = new LineBasicMaterial({ color: '#064c75', depthTest: false });
  const savedSketchMaterial = new LineBasicMaterial({ color: '#406585', depthTest: false, depthWrite: false });
  const linkedSketchMaterial = new LineBasicMaterial({ color: '#8466a4', depthTest: false, depthWrite: false,
    transparent: true, opacity: .7 });
  const constructionMaterial = new LineDashedMaterial({ color: '#85748c', dashSize: 2, gapSize: 1.6 });
  const pointMaterial = new PointsMaterial({ color: '#064c75', size: 7, sizeAttenuation: false, depthTest: false });
  const edgeMaterial = new LineBasicMaterial({ color: '#ffb242', depthTest: false, depthWrite: false });
  const faceMarker = new Mesh(new BufferGeometry(), new MeshBasicMaterial({ color: '#1b98cf', side: DoubleSide,
    transparent: true, opacity: .29, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -2 }));
  const wallMarker = new Mesh(new BufferGeometry(), faceMarker.material);
  const edgeMarker = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ color: '#edbf35', depthTest: false }));
  faceMarker.visible = wallMarker.visible = edgeMarker.visible = false;
  faceMarker.renderOrder = wallMarker.renderOrder = edgeMarker.renderOrder = 24;
  scene.add(faceMarker, wallMarker, edgeMarker);
  const backgroundStyle = { transparent: true, opacity: .66, depthWrite: false };
  const backgroundSolid = shadedMaterial(undefined, backgroundStyle);
  const customMaterials = [];
  const wireframe = createWireframe();
  const pointer = new Vector2(), ray = new Raycaster();
  let activePlane = 'xy', referencePlane = 'xy', structuredSketch;
  let dimensionBasis, extrusionProfile, extrusionActive = false, sketchTop = false, topDirection, beforeTop;
  function screenPosition(world) {
    const projected = world.project(renderCamera);
    return [(projected.x + 1) * element.clientWidth / 2, (1 - projected.y) * element.clientHeight / 2];
  }
  const sketchInteraction = distinct && makeSketchInteraction(element, renderer.domElement, {
    ...sketchControls,
    project: point => screenPosition(sketchVertex(point, sketchBasis(activePlane))),
    pointOnPlane,
    blockOrbit: blocked => { controls.enableRotate = !blocked; }
  });
  const dimensionInteraction = dimensionControls && makeDimensionInteraction(element, renderer.domElement, {
    ...dimensionControls, visible: dimensionTargetVisible,
    project: point => screenPosition(point.length === 3 ? new Vector3(...point) : sketchVertex(point, dimensionBasis))
  });
  const extrusionInteraction = extrusionControls && makeExtrusionInteraction(element, {
    ...extrusionControls, project: world => screenPosition(world), settle: () => finishSketchTurn?.()
  });
  let showWireframe = false, hideHiddenLines = false;
  let selectedMesh, rotationFeature, movingMeshes = [];
  let selectedEdges, picking, occluders = [];
  let pickedEdges = [];
  let transformTool = 'pointer';
  const dimensionPicking = () => picking === 'dimensions' || picking === 'solid-dimensions';
  const facePicking = () => picking === 'sketch-face' || picking === 'extrude-face' || picking === 'mirror-face' || picking === 'slice-face';

  function isFeatureGuide(mesh) {
    const { surfaceMaterial } = mesh.userData;
    return surfaceMaterial === cutter || surfaceMaterial === selectedCutter || surfaceMaterial === operationInput;
  }

  const handles = makeTransformHandles(element, camera, {
    distinct, onControl: onTransformControl,
    onStart() { controls.enabled = false; },
    onChange(center, delta, transform, translation) {
      const position = center.clone().sub(center.clone().applyQuaternion(delta));
      if (translation) position.add(translation);
      for (const mesh of movingMeshes) {
        mesh.matrixAutoUpdate = false;
        mesh.matrix.makeRotationFromQuaternion(delta).setPosition(position);
        mesh.matrixWorldNeedsUpdate = true;
      }
      onTransform(transform, !!translation);
      draw();
    },
    onFinish(transform, moved) {
      controls.enabled = true;
      for (const mesh of movingMeshes) {
        mesh.matrix.identity();
        mesh.matrixAutoUpdate = true;
        mesh.matrixWorldNeedsUpdate = true;
      }
      onTransformEnd(transform, moved);
      draw();
    }
  });
  const draw = () => {
    const distance = controls.getDistance();
    const near = Math.max(1e-9, distance / 4000);
    const far = Math.max(50000, distance * 8);
    if (near !== camera.near || far !== camera.far) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
    renderCamera = distinct && sketching && sketchTop ? sketchCamera : camera;
    if (distinct && sketching) renderer.domElement.dataset.sketchView = sketchTop ? 'top' : 'orbit';
    if (renderCamera === sketchCamera) {
      const height = distance * Math.tan(camera.fov * Math.PI / 360);
      Object.assign(sketchCamera, { left: -height * camera.aspect, right: height * camera.aspect,
        top: height, bottom: -height, near, far });
      sketchCamera.position.copy(camera.position);
      sketchCamera.quaternion.copy(camera.quaternion);
      sketchCamera.updateProjectionMatrix();
    }
    const hideGuides = facePicking() || picking === 'edge-finish' || (!picking && (faceMarker.visible || wallMarker.visible || edgeMarker.visible));
    for (const mesh of models.children) {
      if (!mesh.isMesh) continue;
      const editingInput = extrusionActive && mesh === selectedMesh && structuredSketch?.feature?.id === mesh.userData.featureId;
      mesh.visible = !editingInput && !(hideGuides && isFeatureGuide(mesh));
    }
    renderer.render(scene, renderCamera);
    handles.draw();
    if (sketchInteraction) sketchInteraction.draw();
    if (dimensionInteraction) dimensionInteraction.draw();
    if (extrusionInteraction) extrusionInteraction.draw();
  };
  controls.addEventListener('change', () => {
    if (sketchTop && topDirection && !finishSketchTurn &&
        new Vector3(...cameraDirection()).dot(topDirection) < 1 - 1e-8) {
      setTopMode(false);
      beforeTop = null;
    }
    draw();
  });

  const sizeWatcher = new ResizeObserver(() => {
    const { clientWidth: width, clientHeight: height } = element;
    if (!width || !height) return;
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height, false);
    wireframe.resize(renderer);
    if (fitted && !sketching) orient(cameraDirection(), true);
    else draw();
  });
  sizeWatcher.observe(element);

  let beforeSketch;
  let sketching = false;
  const cameraDirection = () => camera.position.clone().sub(controls.target).normalize().toArray();
  function setTopMode(top, direction = null) {
    const changed = sketchTop !== top;
    sketchTop = top;
    topDirection = direction;
    if (changed) onSketchViewChange?.(top);
  }
  function orient(direction, fit = false) {
    cancelSketchTurn();
    let distance = controls.getDistance();
    if (fit || !(distance > 0)) {
      const { clientWidth: width, clientHeight: height } = element;
      if (width > 0 && height > 0) camera.aspect = width / height;
      const bounds = new Box3();
      if (!sketching) bounds.setFromObject(models);
      bounds.union(new Box3().setFromObject(outline));
      if (extrusionPreview.visible) bounds.union(new Box3().setFromObject(extrusionPreview));
      const extent = bounds.getSize(new Vector3());
      controls.target.copy(bounds.getCenter(new Vector3()));
      const halfAngle = camera.fov * Math.PI / 360;
      const angle = Math.min(halfAngle, Math.atan(Math.tan(halfAngle) * camera.aspect));
      // STL files are unitless. Fit even a meter-scale import without imposing a 35-unit viewing distance.
      distance = bounds.isEmpty() ? 35 : Math.max(1e-6, extent.length() * 0.58 / Math.sin(angle));
      camera.updateProjectionMatrix();
      fitted = true;
    }
    camera.position.copy(new Vector3(...direction).normalize().multiplyScalar(distance).add(controls.target));
    controls.update();
    draw();
  }
  orient(DEFAULT_VIEW_DIRECTION, true);

  function cancelSketchTurn() {
    cancelAnimationFrame(sketchFrame);
    sketchFrame = 0;
    finishSketchTurn = null;
  }

  function faceSketch(basis, target) {
    cancelSketchTurn();
    const direction = basis.normal.clone();
    if (Math.abs(direction.z) > .9999999) direction.y -= .00001;
    if (sketchTop) topDirection = direction.clone().normalize();
    const from = camera.quaternion.clone();
    const to = new Quaternion().setFromRotationMatrix(new Matrix4().lookAt(direction, new Vector3(), camera.up));
    const origin = controls.target.clone();
    // Keep the same orbit radius as the surface turns into view.
    const distance = controls.getDistance();
    const offset = new Vector3();
    function place(progress) {
      controls.target.lerpVectors(origin, target, progress);
      camera.quaternion.slerpQuaternions(from, to, progress);
      camera.position.copy(controls.target).add(offset.set(0, 0, distance).applyQuaternion(camera.quaternion));
    }
    function finish() {
      cancelSketchTurn();
      place(1);
      controls.update();
      draw();
    }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches ||
        (from.angleTo(to) < .005 && origin.distanceTo(target) < distance * .003)) {
      finish();
      return;
    }
    finishSketchTurn = finish;
    let elapsed = 0, previousFrame;
    function turn(time) {
      // Keep the turn visible on devices that draw only a few frames per second.
      if (previousFrame != null) elapsed += Math.min(time - previousFrame, 80);
      previousFrame = time;
      const progress = Math.min(1, elapsed / 320);
      if (progress === 1) {
        finish();
        return;
      }
      place(progress * progress * (3 - 2 * progress));
      draw();
      sketchFrame = requestAnimationFrame(turn);
    }
    sketchFrame = requestAnimationFrame(turn);
  }

  function clearOutline() {
    for (const child of [...outline.children]) {
      child.geometry.dispose();
      outline.remove(child);
    }
  }

  function updateGrid(plane, selected = false) {
    const { origin, u, v, normal } = sketchBasis(plane);
    grid.position.copy(origin).addScaledVector(normal, -0.015);
    grid.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(u, normal, v.negate()));
    grid.material.opacity = selected ? 1 : .72;
    grid.material.transparent = !showWireframe;
  }

  function workPlane(plane, selected = false) {
    referencePlane = plane;
    const { u, v, normal } = sketchBasis(plane);
    handles.frame([u, normal, v.negate()]);
    if (!sketching) updateGrid(plane, selected);
    draw();
  }
  function sketchVertex([x, y], basis) {
    return basis.origin.clone().addScaledVector(basis.u, x * basis.scale[0]).addScaledVector(basis.v, y * basis.scale[1]);
  }

  function sketch(points, plane = 'xy', draft = null) {
    const entering = !sketching && points !== null;
    const changing = plane !== activePlane;
    activePlane = plane;
    sketching = points !== null;
    structuredSketch = draft;
    if (sketchInteraction) sketchInteraction.update(dimensionPicking() || extrusionActive ? null : draft);
    handles.select(sketching || picking ? null : rotationFeature, selectedMesh);
    if (!distinct) controls.enableRotate = !sketching;
    models.visible = !sketching || distinct;
    for (const object of models.children) {
      if (object.isLine) object.visible = !draft || (object.userData.featureId !== draft.feature?.id &&
        object.userData.featureId !== draft.sweepOf?.feature?.id);
    }
    clearOutline();
    const basis = sketching ? sketchBasis(plane) : null;
    if (!sketching) delete renderer.domElement.dataset.sketchView;
    if (distinct && basis && (entering || changing) && sketchTop &&
        new Vector3(...cameraDirection()).dot(basis.normal) < 1 - 1e-8) {
      setTopMode(false);
      beforeTop = null;
    }
    updateGrid(sketching ? plane : referencePlane, sketching);
    if (draft?.contours) {
      for (const ring of draft.contours) {
        const vertices = [...ring, ring[0]].map(point => sketchVertex(point, basis));
        outline.add(new Line(new BufferGeometry().setFromPoints(vertices), lineMaterial));
      }
    } else if (points?.length) {
      const vertices = points.map(point => sketchVertex(point, basis));
      const line = points.length > 2 && (!draft?.path || draft.complete) ? [...vertices, vertices[0]] : vertices;
      if (line.length > 1) {
        const stroke = new Line(new BufferGeometry().setFromPoints(line), draft?.construction ? constructionMaterial : lineMaterial);
        if (draft?.construction) stroke.computeLineDistances();
        outline.add(stroke);
      }
      if (!draft || !sketchInteraction) outline.add(new Points(new BufferGeometry().setFromPoints(vertices), pointMaterial));
    }
    if (draft?.path && !sketchInteraction) {
      const points = sketchPathControls(draft.path, draft.pending).map(control => sketchVertex(control.point, basis));
      if (points.length) outline.add(new Points(new BufferGeometry().setFromPoints(points), pointMaterial));
    }
    if (!distinct && entering) {
      beforeSketch = {
        position: camera.position.clone(), target: controls.target.clone(), direction: cameraDirection()
      };
    }
    if (!distinct && basis && (entering || changing)) {
      const target = typeof plane === 'string'
        ? new Plane().setFromNormalAndCoplanarPoint(basis.normal, basis.origin).projectPoint(controls.target, new Vector3())
        : draft?.complete ? new Box3().setFromObject(outline).getCenter(new Vector3()) : basis.origin;
      faceSketch(basis, target);
    } else if (!sketching && beforeSketch) {
      cancelSketchTurn();
      camera.position.copy(beforeSketch.position);
      controls.target.copy(beforeSketch.target);
      beforeSketch = null;
      controls.update();
      draw();
    } else if (!sketching) beforeTop = null;
    if (basis && draft?.axisGuide) {
      const vertices = draft.axisGuide.map(point => sketchVertex(point, basis));
      const axis = new Line(new BufferGeometry().setFromPoints(vertices), edgeMaterial);
      axis.renderOrder = 4;
      outline.add(axis);
    }
    if (basis && draft?.reference) {
      const reference = sketchBasis(draft.reference.plane);
      const guide = new Line(new BufferGeometry().setFromPoints(
        draft.reference.points.map(point => sketchVertex(point, reference))), savedSketchMaterial);
      guide.renderOrder = 3;
      outline.add(guide);
    }
    draw();
  }

  function sketchView(top) {
    if (!sketching) return;
    if (top === sketchTop) return;
    if (!top) {
      cancelSketchTurn();
      const previous = beforeTop;
      beforeTop = null;
      setTopMode(false);
      if (previous) {
        const distance = controls.getDistance();
        controls.target.copy(previous.target);
        camera.position.copy(new Vector3(...previous.direction).multiplyScalar(distance).add(controls.target));
        controls.update();
      }
      draw();
      return;
    }
    beforeTop = { direction: cameraDirection(), target: controls.target.clone() };
    setTopMode(true);
    const basis = sketchBasis(activePlane);
    const target = new Plane().setFromNormalAndCoplanarPoint(basis.normal, basis.origin)
      .projectPoint(controls.target, new Vector3());
    faceSketch(basis, target);
  }

  function extrusion(frame) {
    if (!frame && !extrusionActive) return;
    extrusionActive = !!frame;
    if (frame?.wallSelection) {
      markWalls(frame.wallSelection);
      faceMarker.visible = false;
    } else if (wallMarker.visible) {
      wallMarker.visible = false;
      faceMarker.visible = !!faceMarker.geometry.getAttribute('position')?.count;
    }
    if (frame?.shaping) faceMarker.position.copy(frame.basis.normal).multiplyScalar(frame.depth - frame.initialDepth);
    else faceMarker.position.set(0, 0, 0);
    const showSolid = !!frame && !frame.shaping;
    if (showSolid && frame.profile !== extrusionProfile) {
      extrusionPreview.geometry.dispose();
      if (frame.geometry) extrusionPreview.geometry = frame.geometry;
      else {
        const shape = new Shape(frame.profile.map(point => new Vector2(...point)));
        extrusionPreview.geometry = new ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false });
      }
      extrusionProfile = frame.profile;
    }
    extrusionPreview.visible = showSolid;
    if (showSolid) {
      extrusionPreview.material.color.set(frame.cut ? '#d63e41' : DEFAULT_SOLID_COLOR);
      extrusionPreview.material.opacity = frame.cut ? .32 : .76;
      const start = frame.start + Math.min(0, frame.depth);
      const transform = new Matrix4().makeTranslation(0, 0, start).scale(new Vector3(1, 1, Math.abs(frame.depth)));
      extrusionPreview.matrix.copy(sketchPlacement(frame.plane)).multiply(transform);
      extrusionPreview.matrixWorldNeedsUpdate = true;
    }
    if (sketchInteraction) sketchInteraction.update(frame || dimensionPicking() ? null : structuredSketch);
    extrusionInteraction?.update(frame);
    draw();
  }

  function applyDisplayStyle(mesh) {
    if (mesh.isLine) return;
    const { surfaceMaterial, selectionOutline } = mesh.userData;
    const isCutter = surfaceMaterial === cutter || surfaceMaterial === selectedCutter;
    const guide = isFeatureGuide(mesh);
    if (showWireframe && !mesh.userData.wireframeLines) {
      mesh.userData.wireframeLines = wireframe.lines(mesh.geometry,
        isCutter ? 'cutter' : mesh.userData.generated ? 'generated' : mesh === selectedMesh ? 'selected' : 'normal');
      mesh.add(mesh.userData.wireframeLines);
    }
    if (mesh.userData.wireframeLines) {
      mesh.userData.wireframeLines.visible = showWireframe;
      wireframe.showHiddenLines(mesh.userData.wireframeLines, !hideHiddenLines);
    }
    if (selectionOutline) selectionOutline.visible = !showWireframe;
    mesh.material = showWireframe ? (guide ? wireframe.guide : wireframe.depth) : surfaceMaterial;
  }

  function setWireframe(enabled, hideLines = false) {
    if (showWireframe === enabled && hideHiddenLines === hideLines) return;
    showWireframe = enabled;
    hideHiddenLines = hideLines;
    grid.material.transparent = !enabled;
    // Editor guides sit behind the drawing and don't classify its hidden edges.
    for (const helper of [grid, axes]) {
      helper.material.depthWrite = !enabled;
      helper.material.depthTest = !enabled;
      helper.renderOrder = enabled ? -1 : 0;
    }
    models.children.forEach(applyDisplayStyle);
    draw();
  }

  function update(results, roots, selected, feature, cutters = [], moving = new Set([selected]), edgePreview = false) {
    handles.cancel();
    selectedMesh = null;
    rotationFeature = feature;
    models.clear();
    for (const material of customMaterials.splice(0)) material.dispose();
    selectedEdges?.dispose();
    selectedEdges = null;
    const cutterIds = new Set(cutters.map(({ id }) => id));
    const showThrough = distinct && (cutters.length ? cutterIds.has(selected) : selected != null);
    const material = showThrough ? backgroundSolid : standard;
    for (const { id, kind, appearance } of [...roots, ...cutters]) {
      const result = results.get(id);
      if (result) {
        const generated = kind === 'mirror' || kind === 'linear';
        if (result.sketch) {
          const LineType = result.segments ? LineSegments : Line;
          const line = new LineType(result.geometry, result.construction ? constructionMaterial :
            id === selected ? edgeMaterial : generated && distinct ? linkedSketchMaterial : savedSketchMaterial);
          if (result.construction) line.computeLineDistances();
          line.userData.featureId = id;
          line.renderOrder = 3;
          models.add(line);
          if (id === selected) selectedMesh = line;
          continue;
        }
        const isCutter = cutterIds.has(id);
        const active = id === selected;
        let surface = isCutter ? (active ? selectedCutter : cutter) : (active ? highlighted : material);
        if (!isCutter && (appearance || result.appearance || generated)) {
          surface = shadedMaterial(appearance ?? result.appearance, generated && distinct ?
            { transparent: true, opacity: .47, depthWrite: false } : showThrough && !active ? backgroundStyle : undefined);
          customMaterials.push(surface);
        }
        const mesh = new Mesh(result.geometry, surface);
        if (isCutter) mesh.renderOrder = 2;
        mesh.userData.featureId = id;
        mesh.userData.generated = generated;
        mesh.userData.surfaceMaterial = mesh.material;
        models.add(mesh);
        if (active) selectedMesh = mesh;
      }
    }
    if (selectedMesh?.isMesh && (distinct || customMaterials.includes(selectedMesh.material))
        && selectedMesh.geometry.getAttribute('position').count) {
      selectedEdges = new EdgesGeometry(selectedMesh.geometry, 23);
      const edges = new LineSegments(selectedEdges, edgeMaterial);
      edges.renderOrder = 3;
      selectedMesh.userData.selectionOutline = edges;
      selectedMesh.add(edges);
    }
    if (!selectedMesh && results.has(selected)) {
      selectedMesh = new Mesh(results.get(selected).geometry, operationInput);
      selectedMesh.userData.surfaceMaterial = operationInput;
      models.add(selectedMesh);
    }
    models.children.forEach(applyDisplayStyle);
    movingMeshes = models.children.filter(mesh => mesh === selectedMesh || moving.has(mesh.userData.featureId));
    // Keep picking the original edges while showing the result of treating them.
    if (!edgePreview && (picking === 'solid-dimensions' || picking === 'edge-finish')) setSolidDimensionTargets();
    handles.select(sketching || picking ? null : rotationFeature, selectedMesh);
    draw();
  }

  function setRay(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(2 * (event.clientX - rect.left) / rect.width - 1, 1 - 2 * (event.clientY - rect.top) / rect.height);
    ray.setFromCamera(pointer, renderCamera);
  }
  function pointOnPlane(event) {
    setRay(event);
    const { u, v, normal, origin, scale } = sketchBasis(activePlane);
    const point = ray.ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(normal, origin), new Vector3());
    if (!point) return null;
    point.sub(origin);
    const step = distinct ? 10 : 1;
    return [point.dot(u) / scale[0], point.dot(v) / scale[1]].map(value => Math.round(value * step) / step);
  }

  function solidMeshes() {
    return models.children.filter(mesh => mesh.isMesh && mesh.geometry.getAttribute('position')?.count);
  }

  function setSolidDimensionTargets() {
    const solids = solidMeshes();
    occluders = solids.filter(mesh => !isFeatureGuide(mesh));
    const targets = [];
    for (const mesh of picking === 'edge-finish' ? occluders : solids) {
      const { position, normalA } = edgesFor(mesh.geometry).attributes;
      const source = mesh.userData.featureId ?? 'input';
      const corners = new Map();
      for (let i = 0; i < position.count; i += 2) {
        // Skip silhouette tessellation along smooth surfaces.
        if (normalA.getX(i) || normalA.getY(i) || normalA.getZ(i)) continue;
        const a = new Vector3().fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld).toArray();
        const b = new Vector3().fromBufferAttribute(position, i + 1).applyMatrix4(mesh.matrixWorld).toArray();
        targets.push({ key: source + ':solid-edge-' + i, source, kind: 'edge', a, b });
        for (const point of [a, b]) corners.set(point.join(','), point);
      }
      let corner = 0;
      for (const point of corners.values()) targets.push({ key: source + ':solid-point-' + corner++, source, kind: 'point', point });
    }
    dimensionInteraction.setTargets(targets);
    pickedEdges = targets.filter(target => target.kind === 'edge');
  }

  function edgeAt(event) {
    const rect = renderer.domElement.getBoundingClientRect();
    const pointer = [event.clientX - rect.left, event.clientY - rect.top];
    let nearest, distance = event.pointerType === 'touch' ? 23 : 13;
    for (const edge of pickedEdges) {
      const a = screenPosition(new Vector3(...edge.a)), b = screenPosition(new Vector3(...edge.b));
      const t = segmentFraction(pointer, a, b);
      const point = onSegment(a, b, t);
      const gap = Math.hypot(pointer[0] - point[0], pointer[1] - point[1]);
      if (gap < distance && dimensionTargetVisible(edge, t)) {
        nearest = edge;
        distance = gap;
      }
    }
    return nearest;
  }

  function facePoints(mesh, includes) {
    if (!mesh) return [];
    const { position } = mesh.geometry.attributes;
    const indices = mesh.geometry.getIndex();
    const points = [];
    for (let i = 0; i < (indices?.count ?? position.count); i += 3) {
      const triangle = [i, i + 1, i + 2].map(index => new Vector3()
        .fromBufferAttribute(position, indices ? indices.getX(index) : index).applyMatrix4(mesh.matrixWorld));
      if (includes(triangle)) {
        for (const point of triangle) points.push(...point.toArray());
      }
    }
    return points;
  }

  function markFace(mesh, pointOnFace, normal) {
    const points = facePoints(mesh,
      triangle => triangle.every(point => Math.abs(normal.dot(point.clone().sub(pointOnFace))) < .0001));
    faceMarker.geometry.dispose();
    faceMarker.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
    faceMarker.visible = !!points.length;
    draw();
  }

  function markWalls({ host, axes, inverse, bounds }) {
    const mesh = models.children.find(object => object.userData.featureId === host);
    const tolerances = bounds.map(([low, high]) => Math.max(1e-5, Math.max(Math.abs(low), Math.abs(high)) * 1e-6));
    const points = facePoints(mesh, triangle => {
      const local = triangle.map(point => point.clone().applyMatrix4(inverse).toArray());
      return local.every(point => point.every((value, i) =>
        value >= bounds[i][0] - tolerances[i] && value <= bounds[i][1] + tolerances[i])) &&
        axes.some(axis => bounds[axis].some(edge => local.every(point => Math.abs(point[axis] - edge) < tolerances[axis])));
    });
    wallMarker.geometry.dispose();
    wallMarker.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
    wallMarker.visible = true;
  }

  function markEdges(edges = [], valid = true) {
    const points = [];
    for (const edge of edges) {
      const outline = edge.outline ?? [edge.a, edge.b];
      for (let i = 1; i < outline.length; i++) points.push(...outline[i - 1], ...outline[i]);
    }
    edgeMarker.geometry.dispose();
    edgeMarker.geometry = new BufferGeometry().setAttribute('position', new Float32BufferAttribute(points, 3));
    edgeMarker.material.color.set(valid ? '#e8b827' : '#cc2639');
    edgeMarker.visible = edges.length > 0;
    draw();
  }

  function dimensionTargetVisible(target, t) {
    if ((target.point ?? target.a)?.length !== 3) return true;
    const world = target.point ? new Vector3(...target.point)
      : new Vector3(...target.a).lerp(new Vector3(...target.b), t);
    const projected = world.clone().project(camera);
    if (projected.z < -1 || projected.z > 1) return false;
    if (showWireframe && !hideHiddenLines) return true;
    ray.setFromCamera(pointer.set(projected.x, projected.y), camera);
    const hit = ray.intersectObjects(occluders, false)[0];
    const distance = ray.ray.origin.distanceTo(world);
    return !hit || hit.distance >= distance * (1 - 1e-5);
  }

  let pressed;
  renderer.domElement.addEventListener('pointerdown', event => {
    pressed = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : null;
  });
  renderer.domElement.addEventListener('pointerup', event => {
    if (!event.isPrimary || !pressed || Math.hypot(event.clientX - pressed[0], event.clientY - pressed[1]) > 5) return;
    if (dimensionPicking()) return;
    if (picking === 'edge-finish') {
      const edge = edgeAt(event);
      if (edge) onEdge(edge);
      return;
    }
    if (sketching) {
      const point = !structuredSketch && pointOnPlane(event);
      if (point) onPoint(point);
    } else {
      setRay(event);
      ray.params.Line.threshold = 2 * controls.getDistance() * Math.tan(camera.fov * Math.PI / 360)
        * (event.pointerType === 'touch' ? 12 : 6) / element.clientHeight;
      const pickFace = facePicking();
      const objects = models.children.filter(object => object.visible && object.userData.featureId != null &&
        (!pickFace || (object.isMesh && !isFeatureGuide(object))));
      const hits = ray.intersectObjects(objects, false);
      // Give modeled surfaces priority over cutter overlays in Pointer.
      const preferred = distinct && transformTool === 'pointer'
        ? hits.find(result => !isFeatureGuide(result.object))
        : hits.find(result => result.object.userData.surfaceMaterial === selectedCutter);
      const hit = preferred ?? hits[0];
      if (!hit) {
        if (faceMarker.visible) {
          faceMarker.visible = false;
          draw();
        }
        if (distinct && (!picking || picking === 'sketch-face')) {
          const { normal, origin } = sketchBasis(referencePlane);
          if (ray.ray.intersectPlane(new Plane().setFromNormalAndCoplanarPoint(normal, origin), new Vector3())) {
            onSurface(referencePlane, null, picking === 'sketch-face');
          }
        }
        return;
      }
      const selectedFace = distinct && !picking && transformTool === 'pointer' && hit.object === selectedMesh;
      if (hit.face && (pickFace || (selectedFace && !isFeatureGuide(hit.object)))) {
        const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld);
        if (normal.dot(ray.ray.direction) > 0) normal.negate();
        markFace(hit.object, hit.point, normal);
        onSurface(planeAt(hit.point, normal), hit.object.userData.featureId, picking === 'sketch-face', picking);
      } else {
        faceMarker.visible = false;
        onPick(hit.object.userData.featureId);
      }
    }
  });

  return {
    update, sketch, workPlane, setWireframe, sketchView, extrusion,
    markEdges,
    markSliceFace(id, point, normal) {
      const mesh = models.children.find(object => object.isMesh && object.userData.featureId === id);
      if (mesh) markFace(mesh, point, normal);
    },
    clearPick() { faceMarker.visible = wallMarker.visible = edgeMarker.visible = false; draw(); },
    transformMode(mode) {
      transformTool = mode;
      handles.mode(mode);
      handles.select(sketching || picking ? null : rotationFeature, selectedMesh);
      draw();
    },
    hasSolidEdges: () => solidMeshes().length > 0,
    dimensions(basis, targets, align) {
      dimensionBasis = basis;
      dimensionInteraction?.setTargets(targets);
      if (align && !sketching) {
        const target = new Plane().setFromNormalAndCoplanarPoint(basis.normal, basis.origin)
          .projectPoint(controls.target, new Vector3());
        faceSketch(basis, target);
      }
    },
    cancelSketch: event => sketchInteraction && sketchInteraction.cancel(event),
    pickMode(mode) {
      picking = mode;
      if (mode === 'solid-dimensions' || mode === 'edge-finish') setSolidDimensionTargets();
      dimensionInteraction?.setActive(dimensionPicking());
      if (sketchInteraction) sketchInteraction.update(dimensionPicking() || extrusionActive ? null : structuredSketch);
      handles.select(sketching || picking ? null : rotationFeature, selectedMesh);
      draw();
    },
    cancelTransform: handles.cancel,
    view(which, fit) {
      handles.cancel();
      if (which) {
        beforeTop = null;
        setTopMode(which === 'top', which === 'top' ? new Vector3(...viewDirections.top).normalize() : null);
      }
      orient(viewDirections[which] || cameraDirection(), fit);
    },
    isSketchTop() { return sketchTop; },
    viewDirection() {
      return beforeSketch?.direction || cameraDirection();
    },
    restoreView(direction = DEFAULT_VIEW_DIRECTION) {
      orient(direction, true);
    },
    close() {
      cancelSketchTurn();
      handles.close();
      sizeWatcher.disconnect();
      controls.dispose();
      clearOutline();
      extrusionPreview.geometry.dispose();
      extrusionPreview.material.dispose();
      for (const marker of [faceMarker, edgeMarker]) {
        marker.geometry.dispose();
        marker.material.dispose();
      }
      wallMarker.geometry.dispose();
      selectedEdges?.dispose();
      for (const helper of [grid, axes]) helper.dispose();
      wireframe.dispose();
      for (const material of customMaterials) material.dispose();
      for (const material of [standard, highlighted, operationInput, cutter, selectedCutter, lineMaterial, savedSketchMaterial, pointMaterial,
        edgeMaterial, constructionMaterial, linkedSketchMaterial, backgroundSolid]) material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
  };
}
