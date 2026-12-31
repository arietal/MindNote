import { Vector3 } from 'three';
import { moveOrRotate, validateProfile } from './geometry.js';
import { sketchOutline, sketchTools } from './profiles.js';
import { evaluateLabel } from './sketch-text.js';

export const lengthUnits = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };

export function parseModelNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || !value.trim()) return NaN;
  const text = value.trim();
  const prefixed = /^([+-]?)(0[xob].*)$/i.exec(text);
  if (!prefixed) return Number(text);
  const number = Number(prefixed[2]);
  if (!Number.isSafeInteger(number)) return NaN;
  return prefixed[1] === '-' ? -number : number;
}

function splitModelValue(input, unit) {
  let text = String(input).trim();
  const suffix = text.match(/^[=$]/.test(text) ? /\s+(mm|cm|m|in|ft|deg|rad|°)$/i
    : /\s*(mm|cm|m|in|ft|deg|rad|°)$/i);
  if (suffix) {
    unit = suffix[1].toLowerCase();
    text = text.slice(0, suffix.index).trim();
  }
  return { text, unit };
}

export function readModelValue(input, evaluate, defaultUnit = 'mm', angle = false) {
  const { text, unit } = splitModelValue(input, defaultUnit);
  const factor = angle ? ({ deg: 1, '°': 1, rad: 180 / Math.PI })[unit]
    : defaultUnit === '' ? (unit === '' ? 1 : undefined) : lengthUnits[unit];
  if (!text || !factor) return NaN;
  const value = /^[=$]/.test(text) ? evaluate(text.startsWith('=') ? text.slice(1) : text) : text;
  return parseModelNumber(value) * factor;
}

export function scaleSketchLength(input, unit, factor) {
  const value = splitModelValue(input, unit);
  if (!/^[=$]/.test(value.text)) return parseModelNumber(value.text) * factor + ' ' + value.unit;
  const expression = value.text.replace(/^=/, '');
  const unscaled = factor === .5 && expression.match(/^2\*\((.*)\)$/)?.[1];
  const scaled = unscaled || (factor === 2 ? '2*(' + expression + ')' :
    factor === .5 ? '(' + expression + ')/2' : '(' + expression + ')*' + factor);
  return '=' + scaled + ' ' + value.unit;
}

export function withModelSize(feature, size, editedAxis, input = '') {
  if (!feature.expressions?.size && !/^[=$]/.test(input.trim())) return { ...feature, size };
  const values = size.map((value, i) => {
    if (i === editedAxis) return /^[=$]/.test(input.trim()) ? input.trim() : '';
    return Math.abs(value - feature.size[i]) < 1e-8 ? feature.expressions?.size?.[i] || '' : '';
  });
  return { ...feature, size, expressions: { ...feature.expressions, size: values } };
}

export function resolveModelDimensions(model, evaluate) {
  function numeric(text, previous, min, max, unit, angle = false) {
    if (text == null) return previous;
    const value = readModelValue(text, evaluate, unit, angle);
    return Number.isFinite(value) && value >= min && value <= max ? value : previous;
  }
  let changed = false;
  const solids = model.solids.map(feature => {
    const { sketch, expressions } = feature;
    let next = feature;
    for (const [key, unit, min, max] of [
      ['position', 'mm', -100000, 100000], ['rotation', 'deg', -36000, 36000],
      ['scale', '', .001, 1000], ['size', 'mm', .001, 100000]
    ]) {
      if (!expressions?.[key] || !feature[key]) continue;
      const values = feature[key].map((value, axis) => numeric(expressions[key][axis], value, min, max, unit, key === 'rotation'));
      if (values.some((value, axis) => value !== feature[key][axis])) next = { ...next, [key]: values };
    }
    for (const mode of ['rotate', 'move']) {
      const motion = feature.motions?.[mode];
      if (!motion) continue;
      const rotation = mode === 'rotate';
      const max = rotation ? 36000 : 100000;
      const value = numeric(motion.source, motion.value, -max, max, rotation ? 'deg' : 'mm', rotation);
      if (value !== motion.value) {
        const pose = moveOrRotate(next, new Vector3(...motion.center), new Vector3(...motion.axis), value - motion.value, mode);
        next = { ...next, ...pose, motions: { ...next.motions, [mode]: { ...motion, value } } };
      }
    }
    if (sketch) {
      const { unit, inputs } = sketch;
      const origin = sketch.origin?.map((value, i) => numeric(inputs.origin[i], value, -100000, 100000, unit));
      const size = sketch.size?.map((value, i) => numeric(inputs.size[i], value, .001, 100000, unit));
      const depth = numeric(inputs.depth, feature.size?.[0], .001, 100000, unit);
      const start = numeric(inputs.start, feature.start ?? 0, -100000, 100000, unit);
      const wall = feature.wall && numeric(inputs.wall, feature.wall, .001, 100000, unit);
      try {
        const resolved = { ...sketch, origin, size };
        if (sketchTools[sketch.tool]?.polygon) {
          const sides = numeric(sketch.sidesInput, sketch.sides, 3, 128, '');
          if (Number.isInteger(sides)) resolved.sides = sides;
          resolved.angle = numeric(sketch.angleInput, sketch.angle, -36000, 36000, 'deg', true);
        }
        if (sketch.textInput) {
          try { resolved.text = evaluateLabel(sketch.textInput, evaluate); } catch {}
        }
        const profile = sketch.path ? feature.profile : sketchOutline(resolved);
        validateProfile(profile);
        if (origin?.some((value, i) => value !== sketch.origin[i]) || size?.some((value, i) => value !== sketch.size[i])
            || resolved.text !== sketch.text || resolved.sides !== sketch.sides || resolved.angle !== sketch.angle
            || depth !== feature.size?.[0] || start !== (feature.start ?? 0) || wall !== feature.wall) {
          next = { ...next, profile, sketch: sketch.path ? sketch : resolved };
          if (feature.kind === 'extrusion') Object.assign(next, { size: [depth], start, wall });
        }
      } catch {}
    }
    if (feature.revolve) {
      const { revolve } = feature;
      const start = numeric(revolve.inputs.start, revolve.start, -36000, 36000, 'deg', true);
      const stop = numeric(revolve.inputs.stop, revolve.stop, -36000, 36000, 'deg', true);
      const sweep = Math.abs(stop - start);
      if (sweep >= .001 && sweep <= 360 && (start !== revolve.start || stop !== revolve.stop)) {
        next = { ...next, revolve: { ...revolve, start, stop } };
      }
    }
    if (feature.patternInputs) {
      const counts = feature.counts.map((value, i) =>
        Math.round(numeric(feature.patternInputs.counts[i], value, 1, 128, 'mm')));
      const spacing = feature.spacing.map((value, i) =>
        numeric(feature.patternInputs.spacing[i], value, -100000, 100000, 'mm'));
      const total = counts.reduce((product, value) => product * value, 1);
      if (total > 1 && total <= 128 && spacing.every((value, i) => counts[i] === 1 || Math.abs(value) >= .001) &&
          counts.some((value, i) => value !== feature.counts[i] || spacing[i] !== feature.spacing[i])) {
        next = { ...next, counts, spacing };
      }
    }
    const { slice } = feature;
    if (slice?.mode === 'count' && slice.inputs) {
      const counts = slice.counts.map((value, i) => {
        const result = numeric(slice.inputs.counts[i], value, 1, 128, '');
        return Number.isInteger(result) ? result : value;
      });
      const gaps = slice.gaps.map((value, i) => numeric(slice.inputs.gaps[i], value, 0, 100000, 'mm'));
      const usable = counts.reduce((total, value) => total * value, 1) <= 128 ? counts : slice.counts;
      if (usable.some((value, i) => value !== slice.counts[i] || gaps[i] !== slice.gaps[i])) {
        next = { ...next, slice: { ...slice, counts: usable, gaps } };
      }
    } else if (slice?.mode === 'face') {
      const planes = slice.planes.map(plane => {
        const width = numeric(plane.inputs?.width, plane.width, .001, 100000, 'mm');
        const gap = numeric(plane.inputs?.gap, plane.gap, 0, 100000, 'mm');
        return width !== plane.width || gap !== plane.gap ? { ...plane, width, gap } : plane;
      });
      if (planes.some((plane, i) => plane !== slice.planes[i])) next = { ...next, slice: { ...slice, planes } };
    } else if (slice?.inputs) {
      const intervals = slice.intervals.map((value, i) => {
        const length = numeric(slice.inputs.intervals[i], value, 0, 100000, 'mm');
        return length === 0 || length >= .001 ? length : value;
      });
      const gaps = slice.gaps.map((value, i) => numeric(slice.inputs.gaps[i], value, 0, 100000, 'mm'));
      if (intervals.some((value, i) => value !== slice.intervals[i] || gaps[i] !== slice.gaps[i])) {
        next = { ...next, slice: { ...slice, intervals, gaps } };
      }
    }
    if (feature.finish?.input) {
      const size = numeric(feature.finish.input, feature.finish.size, .001, 100000, 'mm');
      if (size !== feature.finish.size) next = { ...next, finish: { ...feature.finish, size } };
    }
    changed ||= next !== feature;
    return next;
  });
  return changed ? { solids } : model;
}
