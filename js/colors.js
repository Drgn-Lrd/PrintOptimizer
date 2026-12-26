/**
 * Face colors for the three view modes: overhang heat map, the file's own
 * filament paint, and plain. Theme colors come from the CSS variables, so
 * the view follows light and dark mode.
 */
import { SUBDIV, buildFaceDefaults } from '../../mesh-kit/v0.7.1/src/model-data.js';
import { decodePaint, collectStates } from '../../mesh-kit/v0.7.1/src/paint-codec.js';
import { OVERHANG } from '../../mesh-kit/v0.7.1/src/overhang.js';

/** @typedef {import('../../mesh-kit/v0.7.1/src/model-data.js').ModelData} ModelData */

/** Used when a file carries no filament colors of its own. */
export const FALLBACK_FILAMENTS = ['#D8D2C4', '#A24E33', '#426A2F', '#E3B25E', '#66717A', '#2B2418', '#F4EFE4', '#8F5A12'];

/** @param {string} hex @returns {number[]} rgb 0..1 */
export function hexRgb(hex) {
  const h = hex.replace('#', '').trim();
  const v = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.slice(0, 6);
  const n = parseInt(v, 16);
  if (!Number.isFinite(n)) return [0.6, 0.6, 0.6];
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/** @param {string} name @returns {number[]} */
export function cssRgb(name) {
  return hexRgb(getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#999999');
}

/**
 * @param {Uint8Array} cls overhang class per face (whole model)
 * @param {number} f0
 * @param {number} f1
 * @returns {Float32Array}
 */
export function overhangColors(cls, f0, f1) {
  const model = cssRgb('--model');
  const ok = cssRgb('--ok');
  const near = cssRgb('--wip');
  const over = cssRgb('--warn');
  const bed = cssRgb('--steel');
  const hole = cssRgb('--hole');
  const out = new Float32Array((f1 - f0) * 3);
  for (let f = f0; f < f1; f++) {
    const c = cls[f];
    const rgb =
      c === OVERHANG.OVER ? over
      : c === OVERHANG.NEAR ? near
      : c === OVERHANG.MILD || c === OVERHANG.BRIDGE ? ok
      : c === OVERHANG.BED ? bed
      : c === OVERHANG.HOLE ? hole
      : model;
    out.set(rgb, (f - f0) * 3);
  }
  return out;
}

/**
 * The filament each face prints with, shown in the file's filament colors.
 * Faces with brush paint show their most common filament.
 * @param {ModelData} m
 * @param {number} f0
 * @param {number} f1
 * @returns {Float32Array}
 */
export function paintColors(m, f0, f1) {
  const colors = (m.filamentColors.length ? m.filamentColors : FALLBACK_FILAMENTS).map(hexRgb);
  const fallback = FALLBACK_FILAMENTS.map(hexRgb);
  const defaults = buildFaceDefaults(m.parts, m.indices.length / 3);
  /** @type {Map<string, number>} */
  const cache = new Map();
  const out = new Float32Array((f1 - f0) * 3);
  for (let f = f0; f < f1; f++) {
    let s = m.faceState[f];
    if (s === SUBDIV) {
      const str = m.subdiv.get(f) ?? '';
      let st = cache.get(str);
      if (st === undefined) {
        st = 0;
        try {
          /** @type {Set<number>} */
          const set = new Set();
          collectStates(decodePaint(str), set);
          set.delete(0);
          st = set.size ? Math.min(...set) : 0;
        } catch {
          st = 0;
        }
        cache.set(str, st);
      }
      s = st;
    }
    if (s === 0) s = defaults[f];
    const rgb = colors[s - 1] ?? fallback[(s - 1) % fallback.length];
    out.set(rgb, (f - f0) * 3);
  }
  return out;
}

/**
 * @param {number} f0
 * @param {number} f1
 * @returns {Float32Array}
 */
export function plainColors(f0, f1) {
  const rgb = cssRgb('--model');
  const out = new Float32Array((f1 - f0) * 3);
  for (let i = 0; i < out.length; i += 3) out.set(rgb, i);
  return out;
}

/**
 * Paint the faces of the selected hole over any view.
 * @param {Float32Array} colors one object's face colors (changed in place)
 * @param {Iterable<number>} faces object-local face indices
 */
export function markFaces(colors, faces) {
  const rgb = cssRgb('--accent');
  for (const f of faces) colors.set(rgb, f * 3);
  return colors;
}
