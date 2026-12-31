import { DoubleSide, MeshStandardMaterial } from 'three';

export const DEFAULT_SOLID_COLOR = '#597a9d';
export const SOLID_MATERIALS = {
  matte: { label: 'Matte', roughness: 1, metalness: 0 },
  satin: { label: 'Satin', roughness: .55, metalness: 0 },
  glossy: { label: 'Glossy', roughness: .22, metalness: 0 },
  metal: { label: 'Metal', roughness: .32, metalness: .62 }
};

export function shadedMaterial(appearance, options) {
  const { roughness, metalness } = SOLID_MATERIALS[appearance?.material] ?? SOLID_MATERIALS.matte;
  return new MeshStandardMaterial({
    color: appearance?.color ?? DEFAULT_SOLID_COLOR, roughness, metalness,
    flatShading: true, side: DoubleSide, ...options
  });
}
