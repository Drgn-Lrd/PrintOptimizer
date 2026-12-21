/**
 * Overhang analysis. A face's overhang angle is measured from vertical:
 * a wall is 0 degrees, a flat ceiling is 90. Faces whose angle is past the
 * printer's limit need support (or a design change); faces flat on the bed
 * are bed contact, not overhangs.
 */

/** Face classes, in order of severity. */
export const OVERHANG = Object.freeze({ UP: 0, MILD: 1, NEAR: 2, OVER: 3, BED: 4 });

/**
 * @typedef {object} OverhangResult
 * @property {Uint8Array} cls one OVERHANG class per face
 * @property {Float32Array} angle overhang angle per face in degrees (0 for faces that don't point down)
 * @property {{ up: number, mild: number, near: number, over: number, bed: number }} area square millimeters per class
 * @property {number} minZ
 * @property {number} maxZ
 */

/**
 * @param {Float32Array} positions world positions (Z up, bed at the lowest point)
 * @param {Uint32Array} indices
 * @param {object} [opts]
 * @param {number} [opts.limit] steepest printable overhang, degrees from vertical (default 45)
 * @param {number} [opts.nearBand] degrees under the limit that count as "near" (default 10)
 * @param {number} [opts.bedTolerance] mm above the lowest point that still counts as on the bed (default 0.05)
 * @returns {OverhangResult}
 */
export function analyzeOverhangs(positions, indices, opts = {}) {
  const limit = opts.limit ?? 45;
  const near = Math.max(0, limit - (opts.nearBand ?? 10));
  const tol = opts.bedTolerance ?? 0.05;
  const F = indices.length / 3;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 2; i < positions.length; i += 3) {
    const z = positions[i];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const bedZ = minZ + tol;
  const cls = new Uint8Array(F);
  const angle = new Float32Array(F);
  const area = { up: 0, mild: 0, near: 0, over: 0, bed: 0 };
  const RAD = 180 / Math.PI;
  for (let f = 0; f < F; f++) {
    const a = indices[f * 3] * 3;
    const b = indices[f * 3 + 1] * 3;
    const c = indices[f * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len === 0) continue;
    const ar = len / 2;
    const down = -nz / len;
    if (down <= 1e-4) {
      area.up += ar;
      continue;
    }
    const deg = Math.asin(Math.min(1, down)) * RAD;
    angle[f] = deg;
    if (down > 0.99 && positions[a + 2] <= bedZ && positions[b + 2] <= bedZ && positions[c + 2] <= bedZ) {
      cls[f] = OVERHANG.BED;
      area.bed += ar;
    } else if (deg > limit) {
      cls[f] = OVERHANG.OVER;
      area.over += ar;
    } else if (deg > near) {
      cls[f] = OVERHANG.NEAR;
      area.near += ar;
    } else {
      cls[f] = OVERHANG.MILD;
      area.mild += ar;
    }
  }
  return { cls, angle, area, minZ, maxZ };
}
