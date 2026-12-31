import { featureInputs } from './linked-features.js';

export function reorderFeatures(solids, id, index) {
  const from = solids.findIndex(feature => feature.id === id);
  if (from < 0 || index < 0 || index >= solids.length || from === index) return null;

  const next = solids.slice();
  const [moved] = next.splice(from, 1);
  next.splice(index, 0, moved);
  const before = new Map(solids.map((feature, i) => [feature.id, i]));
  const after = new Map(next.map((feature, i) => [feature.id, i]));
  for (const feature of next) {
    const inputs = featureInputs(feature);
    if (feature.cutTarget) inputs.push(feature.cutTarget);
    const crossed = inputs.find(input => before.get(input) < before.get(feature.id) && after.get(input) > after.get(feature.id));
    if (crossed != null) {
      throw new Error('Keep ' + feature.name + ' after ' + solids[before.get(crossed)].name + '.');
    }
  }
  return next;
}

export function bindFeatureOrder(list, panel, onMove) {
  let drag, frame;
  const entries = () => Array.from(list.children);
  const handleOf = event => event.target.closest('.modeling-feature-grip');
  const idOf = row => Number(row.dataset.featureId);
  const visiblePanel = () => panel.getBoundingClientRect();

  function cancel() {
    cancelAnimationFrame(frame);
    frame = null;
    if (!drag) return;
    const handle = drag.handle;
    const pointerId = drag.id;
    drag.row.classList.remove('modeling-feature-dragged');
    drag.marker?.removeAttribute('data-drop');
    drag = null;
    if (handle.hasPointerCapture(pointerId)) handle.releasePointerCapture(pointerId);
  }

  function markDrop() {
    const siblings = entries().filter(row => row !== drag.row);
    const before = siblings.findIndex(row => {
      const bounds = row.getBoundingClientRect();
      return drag.y < bounds.top + bounds.height / 2;
    });
    drag.index = before < 0 ? siblings.length : before;
    drag.marker?.removeAttribute('data-drop');
    drag.marker = siblings[before] ?? siblings.at(-1);
    drag.marker?.setAttribute('data-drop', before < 0 ? 'after' : 'before');
  }

  function scrollDrag() {
    frame = null;
    if (!drag?.moved) return;
    const bounds = visiblePanel();
    if (bounds.height === 0) { cancel(); return; }
    const edge = Math.min(36, bounds.height / 4);
    const delta = drag.y < bounds.top + edge ? Math.max(-16, (drag.y - bounds.top - edge) / 3)
      : drag.y > bounds.bottom - edge ? Math.min(16, (drag.y - bounds.bottom + edge) / 3) : 0;
    if (delta) {
      const before = panel.scrollTop;
      panel.scrollTop += delta;
      if (panel.scrollTop !== before) {
        markDrop();
        frame = requestAnimationFrame(scrollDrag);
      }
    }
  }

  list.addEventListener('pointerdown', event => {
    const handle = handleOf(event);
    if (!handle || drag || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    const row = handle.closest('.modeling-feature-row');
    drag = { id: event.pointerId, handle, row, y: event.clientY, start: event.clientY, moved: false };
    handle.setPointerCapture(event.pointerId);
  });
  list.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    drag.y = event.clientY;
    if (!drag.moved && Math.abs(drag.y - drag.start) < 4) return;
    drag.moved = true;
    drag.row.classList.add('modeling-feature-dragged');
    markDrop();
    if (frame == null) frame = requestAnimationFrame(scrollDrag);
  });
  list.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    const bounds = visiblePanel();
    const inside = event.clientX >= bounds.left && event.clientX <= bounds.right &&
      event.clientY >= bounds.top && event.clientY <= bounds.bottom;
    const { row, moved } = drag;
    if (moved && inside) {
      drag.y = event.clientY;
      markDrop();
    }
    const { index } = drag;
    cancel();
    if (moved && inside) onMove(idOf(row), index, false);
  });
  for (const eventName of ['pointercancel', 'lostpointercapture']) {
    list.addEventListener(eventName, event => { if (drag?.id === event.pointerId) cancel(); });
  }
  list.addEventListener('keydown', event => {
    if (drag && event.key === 'Escape') {
      event.preventDefault();
      cancel();
      return;
    }
    const handle = handleOf(event);
    if (!handle || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const row = handle.closest('.modeling-feature-row');
    const index = entries().indexOf(row) + (event.key === 'ArrowUp' ? -1 : 1);
    onMove(idOf(row), index, true);
  });
  return cancel;
}
