/**
 * Hole reshaping (milestone 2): the shapes that print a sideways hole
 * cleanly, built as cutters for csg.js. All shapes are drawn in the plane
 * across the hole with "up" pointing at the top of the print.
 *
 *  - teardrop: the circle plus a 45-degree point on top, so nothing overhangs
 *    more than 45 degrees. Strong and clean; the point leaves a small gap.
 *  - flatTop: the teardrop with its point cut off at the circle's top: looks
 *    round, needs a short bridge.
 *  - diamond: a square on its corner around the circle; its four flat sides
 *    touch a pin all round, which centers it.
 * Techniques credited to Slant 3D (hole videos) and nophead (teardrops).
 */

/** @typedef {import('./holes.js').Hole} Hole */
/** @typedef {'teardrop' | 'flatTop' | 'diamond' | 'round'} HoleShape */

export const SHAPES = /** @type {const} */ (['teardrop', 'flatTop', 'diamond', 'round']);

/**
 * Outline of a hole shape, counter-clockwise, x across and y up.
 * @param {HoleShape} shape
 * @param {number} r radius of the round hole the shape is built around
 * @param {number} [segments] points on a full circle
 * @returns {number[][]}
 */
export function holeOutline(shape, r, segments = 96) {
  const S2 = Math.SQRT2;
  if (shape === 'diamond') return [[r * S2, 0], [0, r * S2], [-r * S2, 0], [0, -r * S2]];
  /** @type {number[][]} */
  const pts = [];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    if (shape !== 'round' && a > Math.PI / 4 + 1e-9 && a < (3 * Math.PI) / 4 - 1e-9) continue;
    pts.push([r * Math.cos(a), r * Math.sin(a)]);
  }
  if (shape === 'round') return pts;
  // insert the top between 45 and 135 degrees (after the last point below 45 degrees)
  const k = pts.findIndex(([x, y]) => x < 0 && y > 0) ;
  const c = r * Math.SQRT1_2;
  /** @type {number[][]} */
  const top = shape === 'teardrop' ? [[c, c], [0, r * S2], [-c, c]] : [[c, c], [r * (S2 - 1), r], [-r * (S2 - 1), r], [-c, c]];
  const at = k < 0 ? pts.length : k;
  pts.splice(at, 0, ...top);
  // drop duplicates of the tangent points
  return pts.filter((p, i) => i === 0 || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 1e-7);
}

/**
 * Point-in-solid test by counting ray crossings (odd = inside).
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {number[]} p
 * @returns {boolean}
 */
export function insideSolid(positions, indices, p) {
  const d = [0.5773, 0.5774, 0.5775];
  let hits = 0;
  for (let f = 0; f < indices.length / 3; f++) {
    const a = indices[f * 3] * 3, b = indices[f * 3 + 1] * 3, c = indices[f * 3 + 2] * 3;
    const e1 = [positions[b] - positions[a], positions[b + 1] - positions[a + 1], positions[b + 2] - positions[a + 2]];
    const e2 = [positions[c] - positions[a], positions[c + 1] - positions[a + 1], positions[c + 2] - positions[a + 2]];
    const h = [d[1] * e2[2] - d[2] * e2[1], d[2] * e2[0] - d[0] * e2[2], d[0] * e2[1] - d[1] * e2[0]];
    const det = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det;
    const s = [p[0] - positions[a], p[1] - positions[a + 1], p[2] - positions[a + 2]];
    const u = (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) * inv;
    if (u < 0 || u > 1) continue;
    const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]];
    const v = (d[0] * q[0] + d[1] * q[1] + d[2] * q[2]) * inv;
    if (v < 0 || u + v > 1) continue;
    const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) * inv;
    if (t > 1e-9) hits++;
  }
  return hits % 2 === 1;
}

/**
 * Build the cutter for one hole.
 * @param {any} wasm Manifold module
 * @param {Hole} hole in the part's coordinates
 * @param {object} o
 * @param {HoleShape} o.shape
 * @param {number} o.radius radius of the new round part of the hole
 * @param {number[]} o.up direction of the print's top, in the same coordinates
 * @param {boolean[]} o.openEnds [start, end] along the axis: extend the cutter past ends that open to air
 * @param {number} [o.keep] radius left uncut in the middle, for a pin printed inside the hole
 * @returns {any} Manifold
 */
export function holeCutter(wasm, hole, o) {
  const { CrossSection } = wasm;
  const a = hole.axis;
  // up, made square to the axis
  const dot = o.up[0] * a[0] + o.up[1] * a[1] + o.up[2] * a[2];
  let u = [o.up[0] - dot * a[0], o.up[1] - dot * a[1], o.up[2] - dot * a[2]];
  let ul = Math.hypot(u[0], u[1], u[2]);
  if (ul < 1e-6) {
    // vertical hole: no up; any direction across works (only round really makes sense)
    u = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const d2 = u[0] * a[0] + u[1] * a[1] + u[2] * a[2];
    u = [u[0] - d2 * a[0], u[1] - d2 * a[1], u[2] - d2 * a[2]];
    ul = Math.hypot(u[0], u[1], u[2]);
  }
  u = u.map((x) => x / ul);
  const x = [u[1] * a[2] - u[2] * a[1], u[2] * a[0] - u[0] * a[2], u[0] * a[1] - u[1] * a[0]];
  const ext = 0.6;
  const e0 = o.openEnds[0] ? ext : 0;
  const e1 = o.openEnds[1] ? ext : 0;
  const len = hole.length + e0 + e1;
  const start = [hole.center[0] - (hole.length / 2 + e0) * a[0], hole.center[1] - (hole.length / 2 + e0) * a[1], hole.center[2] - (hole.length / 2 + e0) * a[2]];
  const outline = holeOutline(o.shape, o.radius);
  const cs = new CrossSection([outline]);
  let prism = cs.extrude(len);
  cs.delete();
  if (o.keep && o.keep > 0) {
    const core = wasm.Manifold.cylinder(len + 40, o.keep, o.keep, 128).translate([0, 0, -20]);
    const cut = prism.subtract(core);
    core.delete();
    prism.delete();
    prism = cut;
  }
  // columns: local x -> x, local y -> up, local z -> axis, then move to start (column-major 4x4)
  const m = [x[0], x[1], x[2], 0, u[0], u[1], u[2], 0, a[0], a[1], a[2], 0, start[0], start[1], start[2], 1];
  const placed = prism.transform(m);
  prism.delete();
  return placed;
}

/**
 * Which ends of a hole open to air (so the cutter may run past them).
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {Hole} hole
 * @returns {boolean[]}
 */
export function openEnds(positions, indices, hole) {
  const probe = (/** @type {number} */ sign) => {
    const t = hole.length / 2 + 0.3;
    return [hole.center[0] + sign * t * hole.axis[0], hole.center[1] + sign * t * hole.axis[1], hole.center[2] + sign * t * hole.axis[2]];
  };
  return [!insideSolid(positions, indices, probe(-1)), !insideSolid(positions, indices, probe(1))];
}

/** Clearance hole diameters (ISO 273 normal fit), mm. */
export const CLEARANCE = /** @type {Record<string, number>} */ ({ M2: 2.4, 'M2.5': 2.9, M3: 3.4, M4: 4.5, M5: 5.5, M6: 6.6, M8: 9 });

/**
 * Lead-in chamfers: a 45 degree cone cut into each open end of a hole, so a
 * pin, bolt or length of filament finds the hole and slides in without
 * catching on the first layers.
 * @param {any} wasm Manifold module
 * @param {Hole} hole in the part's coordinates
 * @param {object} o
 * @param {number} o.size chamfer depth and widening, mm
 * @param {boolean[]} o.openEnds [start, end] along the axis
 * @param {number} [o.radius] radius of the hole's round part (default the hole's)
 * @returns {any[]} Manifold solids to cut
 */
export function leadInCutters(wasm, hole, o) {
  const { CrossSection } = wasm;
  const r = o.radius ?? hole.radius;
  const c = o.size;
  const a = hole.axis;
  /** @type {any[]} */
  const out = [];
  for (const end of [0, 1]) {
    if (!o.openEnds[end]) continue;
    const sign = end === 1 ? 1 : -1;
    const z = a.map((v) => v * sign); // local z points out of the hole at this end
    const t = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    let x = [z[1] * t[2] - z[2] * t[1], z[2] * t[0] - z[0] * t[2], z[0] * t[1] - z[1] * t[0]];
    const xl = Math.hypot(x[0], x[1], x[2]);
    x = x.map((v) => v / xl);
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    const face = hole.center.map((p, k) => p + sign * (hole.length / 2) * a[k]);
    const origin = face.map((p, k) => p - c * z[k]);
    const base = CrossSection.circle(r, 96);
    const cone = base.extrude(c, 0, 0, [(r + c) / r, (r + c) / r]);
    const capCs = CrossSection.circle(r + c, 96);
    const cap = capCs.extrude(0.6).translate([0, 0, c]);
    const both = cone.add(cap);
    base.delete(); capCs.delete(); cone.delete(); cap.delete();
    const m = [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, origin[0], origin[1], origin[2], 1];
    out.push(both.transform(m));
    both.delete();
  }
  return out;
}

/** A sensible lead-in size for a hole: about a fifth of the diameter, 0.3 to 1 mm. */
export function leadInSize(radius) {
  return Math.round(Math.min(1, Math.max(0.3, radius * 0.4)) * 10) / 10;
}
