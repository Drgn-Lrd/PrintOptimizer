/**
 * Fin supports, bed pads and the strength check, from the support-fins engine
 * by gittrahan (MIT, vendored unchanged in vendor/support-fins). This module
 * turns PrintOptimizer's data into what that engine expects and back.
 *
 * Fins are built for one object in the pose it has now, in bed coordinates.
 * The engine centers the part on the origin and sets it down; its `offset`
 * says by how much, so subtracting it puts the fins back under our part.
 */
import { buildTopology, analyze } from '../vendor/support-fins/web/overhangs.js';
import { buildFins } from '../vendor/support-fins/web/fins.js';
import { loadAlignment, suggestStrengthPose } from '../vendor/support-fins/web/orient.js';

/**
 * @typedef {object} FinResult
 * @property {Float32Array} fins triangle soup in bed coordinates
 * @property {Float32Array} pad triangle soup in bed coordinates
 * @property {number} count fins and walls built
 * @property {number} tines
 * @property {number} regions overhang areas the engine found
 * @property {number} unserved overhang areas left without support
 * @property {{ kind: string, span: number, bedArea: number } | null} seating how the part meets the bed
 */

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** @param {Float32Array} soup */
function topologyOf(soup) {
  return buildTopology({ getAttribute: (/** @type {string} */ k) => (k === 'position' ? { array: soup } : null) });
}

/**
 * Flatten the engine's triangles (a list of [x, y, z] vertices, or already
 * flat) and move them from its frame back to ours.
 * @param {any} tris
 * @param {{ x: number, y: number, z: number }} off
 */
function backToBed(tris, off) {
  if (!tris || !tris.length) return new Float32Array(0);
  const flat = typeof tris[0] === 'number' ? Float32Array.from(tris) : Float32Array.from(tris.flat());
  for (let i = 0; i < flat.length; i += 3) {
    flat[i] -= off.x;
    flat[i + 1] -= off.y;
    flat[i + 2] -= off.z;
  }
  return flat;
}

/**
 * Build fins (and a bed pad if asked) for a part as it sits on the bed.
 * @param {Float32Array} soup the part's triangles in bed coordinates, three vertices each
 * @param {{ limit: number, layer: number, nozzle: number, pad: 'off' | 'auto' | 'light' | 'sure' }} o
 * @returns {FinResult}
 */
export function buildFinsFor(soup, o) {
  const topo = topologyOf(soup);
  const res = analyze(topo, o.limit, IDENTITY);
  const built = buildFins(topo, res, IDENTITY, {
    mode: 'auto',
    bedPad: o.pad !== 'off',
    tines: true,
    tineDensity: 0,
    tallRibs: true,
    longWalls: true,
    plateOnly: false,
    coverage: 0.5,
    layerHeight: o.layer,
    tunables: o.pad !== 'off' ? { padStyle: o.pad, nozzle: o.nozzle } : { nozzle: o.nozzle },
  });
  const off = res.offset;
  return {
    fins: backToBed(built.triangles, off),
    pad: backToBed(built.padTriangles, off),
    count: built.fins?.length ?? 0,
    tines: built.tines ?? 0,
    regions: res.regions?.length ?? 0,
    unserved: built.unserved ?? 0,
    seating: built.seating ? { kind: built.seating.kind, span: built.seating.span, bedArea: built.seating.bedArea } : null,
  };
}

/**
 * How well the print's layers suit a pull in one direction, as the part sits now.
 * @param {number[]} dirWorld unit direction in bed coordinates
 * @returns {{ cross: number, quality: string } | null}
 */
export function strengthVerdict(dirWorld) {
  return loadAlignment(dirWorld);
}

/**
 * The strongest pose that still prints well, for a pull along a direction in
 * the part's own (as loaded) coordinates.
 * @param {Float32Array} soup the part's triangles in its loaded coordinates
 * @param {number[]} dirLocal
 * @param {number} limit
 * @returns {{ mat: number[], quality: string, height: number, over: number, bedArea: number } | null}
 *   mat is the rotation in 3MF row-vector form
 */
export function strongestPose(soup, dirLocal, limit) {
  const s = suggestStrengthPose(topologyOf(soup), dirLocal, { threshold: limit });
  if (!s) return null;
  // The engine's rotation is column-major (world = R * p); the 3MF row-vector
  // form (world = p * M) is its transpose, which has the same nine numbers in order.
  const r = s.rot;
  return { mat: [r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], 0, 0, 0], quality: s.quality, height: s.height, over: s.over, bedArea: s.bedArea };
}
