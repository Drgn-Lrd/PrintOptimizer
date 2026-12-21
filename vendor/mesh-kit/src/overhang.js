/**
 * Overhang analysis. A face's overhang angle is measured from vertical:
 * a wall is 0 degrees, a flat ceiling is 90. Faces whose angle is past the
 * printer's limit need support (or a design change); faces flat on the bed
 * are bed contact, not overhangs.
 *
 * Not counted as overhangs:
 *  - faces within a degree of the limit (a 45-degree chamfer often reads as 45.01),
 *  - hidden faces where one part of an object sits on another (a lid's inlaid labels),
 *  - short flat ceilings the printer can bridge (narrower than the bridge limit).
 * Faces of sideways holes can be passed in, to be shown as holes instead.
 */

/** Face classes. */
export const OVERHANG = Object.freeze({ UP: 0, MILD: 1, NEAR: 2, OVER: 3, BED: 4, BRIDGE: 5, HIDDEN: 6, HOLE: 7 });

/**
 * @typedef {object} OverhangArea
 * @property {number} up
 * @property {number} mild
 * @property {number} near
 * @property {number} over
 * @property {number} bed
 * @property {number} bridge
 * @property {number} hidden
 * @property {number} hole
 */

/**
 * @typedef {object} OverhangResult
 * @property {Uint8Array} cls one OVERHANG class per face
 * @property {Float32Array} angle overhang angle per face in degrees (0 for faces that don't point down)
 * @property {OverhangArea} area square millimeters per class
 * @property {number} minZ
 * @property {number} maxZ
 */

/**
 * @param {Float32Array} positions world positions (Z up, bed at the lowest point)
 * @param {Uint32Array} indices
 * @param {object} [opts]
 * @param {number} [opts.limit] steepest printable overhang, degrees from vertical (default 45)
 * @param {number} [opts.nearBand] degrees under the limit that count as "near" (default 10)
 * @param {number} [opts.tolerance] degrees past the limit still counted as fine (default 1)
 * @param {number} [opts.bedTolerance] mm above the lowest point that still counts as on the bed (default 0.05)
 * @param {number} [opts.bridge] longest bridge in mm; flat ceilings no wider than this are fine (default 0 = off)
 * @param {Int32Array} [opts.neighbors] edge neighbors (mesh-topology buildNeighbors), needed for bridges
 * @param {Uint32Array | Uint16Array | Uint8Array} [opts.group] part number per face, to find hidden faces between parts
 * @param {Uint8Array} [opts.holeFaces] 1 for faces of sideways holes
 * @returns {OverhangResult}
 */
export function analyzeOverhangs(positions, indices, opts = {}) {
  const limit = opts.limit ?? 45;
  const tol = opts.tolerance ?? 1;
  const near = Math.max(0, limit - (opts.nearBand ?? 10));
  const bedTol = opts.bedTolerance ?? 0.05;
  const F = indices.length / 3;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 2; i < positions.length; i += 3) {
    const z = positions[i];
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const bedZ = minZ + bedTol;
  const cls = new Uint8Array(F);
  const angle = new Float32Array(F);
  const areaOf = new Float32Array(F);
  const nz = new Float32Array(F);
  /** @type {OverhangArea} */
  const area = { up: 0, mild: 0, near: 0, over: 0, bed: 0, bridge: 0, hidden: 0, hole: 0 };
  const RAD = 180 / Math.PI;
  for (let f = 0; f < F; f++) {
    const a = indices[f * 3] * 3;
    const b = indices[f * 3 + 1] * 3;
    const c = indices[f * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nzz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nzz);
    if (len === 0) continue;
    areaOf[f] = len / 2;
    nz[f] = nzz / len;
    const down = -nzz / len;
    if (down <= 1e-4) continue;
    const deg = Math.asin(Math.min(1, down)) * RAD;
    angle[f] = deg;
    if (down > 0.99 && positions[a + 2] <= bedZ && positions[b + 2] <= bedZ && positions[c + 2] <= bedZ) cls[f] = OVERHANG.BED;
    else if (opts.holeFaces?.[f]) cls[f] = deg > near ? OVERHANG.HOLE : OVERHANG.MILD;
    else if (deg > limit + tol) cls[f] = OVERHANG.OVER;
    else if (deg > near) cls[f] = OVERHANG.NEAR;
    else cls[f] = OVERHANG.MILD;
  }
  if (opts.group) markHidden(positions, indices, cls, nz, opts.group);
  if (opts.bridge && opts.neighbors) markBridges(positions, indices, cls, angle, opts.neighbors, opts.bridge);
  for (let f = 0; f < F; f++) {
    const k = cls[f];
    const ar = areaOf[f];
    if (k === OVERHANG.UP) area.up += ar;
    else if (k === OVERHANG.MILD) area.mild += ar;
    else if (k === OVERHANG.NEAR) area.near += ar;
    else if (k === OVERHANG.OVER) area.over += ar;
    else if (k === OVERHANG.BED) area.bed += ar;
    else if (k === OVERHANG.BRIDGE) area.bridge += ar;
    else if (k === OVERHANG.HIDDEN) area.hidden += ar;
    else area.hole += ar;
  }
  return { cls, angle, area, minZ, maxZ };
}

/**
 * A flat downward face that sits right on an upward face of another part of
 * the same object is inside the print, not an overhang.
 * @param {Float32Array} P
 * @param {Uint32Array} I
 * @param {Uint8Array} cls
 * @param {Float32Array} nz
 * @param {ArrayLike<number>} group
 */
function markHidden(P, I, cls, nz, group) {
  const F = I.length / 3;
  /** @type {Map<number, number[]>} */
  const ups = new Map();
  const key = (/** @type {number} */ z) => Math.round(z * 50);
  for (let f = 0; f < F; f++) {
    if (nz[f] < 0.99) continue;
    const z = (P[I[f * 3] * 3 + 2] + P[I[f * 3 + 1] * 3 + 2] + P[I[f * 3 + 2] * 3 + 2]) / 3;
    const k = key(z);
    if (!ups.has(k)) ups.set(k, []);
    /** @type {number[]} */ (ups.get(k)).push(f);
  }
  if (!ups.size) return;
  const inTri = (/** @type {number} */ f, /** @type {number} */ x, /** @type {number} */ y) => {
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    const d1 = (x - P[b]) * (P[a + 1] - P[b + 1]) - (P[a] - P[b]) * (y - P[b + 1]);
    const d2 = (x - P[c]) * (P[b + 1] - P[c + 1]) - (P[b] - P[c]) * (y - P[c + 1]);
    const d3 = (x - P[a]) * (P[c + 1] - P[a + 1]) - (P[c] - P[a]) * (y - P[a + 1]);
    const neg = d1 < -1e-9 || d2 < -1e-9 || d3 < -1e-9;
    const pos = d1 > 1e-9 || d2 > 1e-9 || d3 > 1e-9;
    return !(neg && pos);
  };
  for (let f = 0; f < F; f++) {
    if (cls[f] === OVERHANG.BED || nz[f] > -0.99) continue;
    const a = I[f * 3] * 3, b = I[f * 3 + 1] * 3, c = I[f * 3 + 2] * 3;
    const x = (P[a] + P[b] + P[c]) / 3, y = (P[a + 1] + P[b + 1] + P[c + 1]) / 3, z = (P[a + 2] + P[b + 2] + P[c + 2]) / 3;
    const k = key(z);
    for (const kk of [k - 1, k, k + 1]) {
      const list = ups.get(kk);
      if (!list) continue;
      if (list.some((g) => group[g] !== group[f] && inTri(g, x, y))) {
        cls[f] = OVERHANG.HIDDEN;
        break;
      }
    }
  }
}

/**
 * Join flat ceilings (more than 80 degrees from vertical) into patches and
 * call a patch a bridge when it is no wider than the bridge limit.
 * @param {Float32Array} P
 * @param {Uint32Array} I
 * @param {Uint8Array} cls
 * @param {Float32Array} angle
 * @param {Int32Array} nb
 * @param {number} limit mm
 */
function markBridges(P, I, cls, angle, nb, limit) {
  const F = I.length / 3;
  const seen = new Uint8Array(F);
  /** @type {number[]} */
  const stack = [];
  for (let s = 0; s < F; s++) {
    if (seen[s] || cls[s] !== OVERHANG.OVER || angle[s] < 80) continue;
    /** @type {number[]} */
    const patch = [];
    stack.push(s);
    seen[s] = 1;
    while (stack.length) {
      const f = /** @type {number} */ (stack.pop());
      patch.push(f);
      for (let k = 0; k < 3; k++) {
        const g = nb[f * 3 + k];
        if (g >= 0 && !seen[g] && cls[g] === OVERHANG.OVER && angle[g] >= 80) {
          seen[g] = 1;
          stack.push(g);
        }
      }
    }
    if (patchWidth(P, I, patch) <= limit) for (const f of patch) cls[f] = OVERHANG.BRIDGE;
  }
}

/**
 * Narrowest width of a patch seen from above (its smaller principal extent).
 * @param {Float32Array} P
 * @param {Uint32Array} I
 * @param {number[]} faces
 * @returns {number}
 */
function patchWidth(P, I, faces) {
  let n = 0, mx = 0, my = 0;
  for (const f of faces) for (let k = 0; k < 3; k++) { const v = I[f * 3 + k] * 3; mx += P[v]; my += P[v + 1]; n++; }
  mx /= n; my /= n;
  let sxx = 0, syy = 0, sxy = 0;
  for (const f of faces) for (let k = 0; k < 3; k++) {
    const v = I[f * 3 + k] * 3;
    const x = P[v] - mx, y = P[v + 1] - my;
    sxx += x * x; syy += y * y; sxy += x * y;
  }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  let best = Infinity;
  for (const t of [th, th + Math.PI / 2]) {
    const cx = Math.cos(t), cy = Math.sin(t);
    let lo = Infinity, hi = -Infinity;
    for (const f of faces) for (let k = 0; k < 3; k++) {
      const v = I[f * 3 + k] * 3;
      const d = P[v] * cx + P[v + 1] * cy;
      if (d < lo) lo = d;
      if (d > hi) hi = d;
    }
    best = Math.min(best, hi - lo);
  }
  return best;
}
