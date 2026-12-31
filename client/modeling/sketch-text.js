import font from './text-glyphs.json';

export const MAX_LABEL_LENGTH = 64;

export function evaluateLabel(input, evaluate) {
  const source = input.trim().normalize('NFC');
  if (!/^[=$]/.test(source)) return source;
  const result = evaluate(source.replace(/^=/, ''));
  if (result == null || /^#(?:ERR|NULL|NUM|REF!|CYCLE!|AMBIG!)$/.test(result)) {
    throw new Error('The label expression could not be evaluated.');
  }
  return String(result).normalize('NFC').trim();
}

export function textContours({ text, origin, size: [height], mirroredText }) {
  const label = text.normalize('NFC').trim();
  if (!label || text.length > MAX_LABEL_LENGTH) throw new Error('Enter 1–64 characters for the label.');
  const contours = [];
  const scale = height / font.capHeight;
  let offset = 0, baseline = 0;
  for (const character of label) {
    if (character === '\n') {
      offset = 0;
      baseline -= height * 1.55;
      continue;
    }
    const glyph = font.glyphs[character];
    if (!glyph) throw new Error('The sketch font does not include “' + character + '”.');
    const [advance, rings] = glyph;
    const direction = mirroredText ? -1 : 1;
    for (const ring of rings) {
      const points = ring.map(([x, y]) => [origin[0] + direction * (offset + x) * scale, origin[1] + baseline + y * scale]);
      contours.push(mirroredText ? points : points.reverse());
    }
    offset += advance;
  }
  if (!contours.length) throw new Error('Enter text with visible characters.');
  return contours;
}

export function textBounds(sketch) {
  const min = [Infinity, Infinity], max = [-Infinity, -Infinity];
  for (const contour of textContours(sketch)) {
    for (const [x, y] of contour) {
      min[0] = Math.min(min[0], x);
      min[1] = Math.min(min[1], y);
      max[0] = Math.max(max[0], x);
      max[1] = Math.max(max[1], y);
    }
  }
  // The bounds are used for placement and the direct extrusion handle.
  return [min, [max[0], min[1]], max, [min[0], max[1]]];
}
