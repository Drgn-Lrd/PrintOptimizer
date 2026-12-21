/**
 * Orientation suggestions: which face should sit on the bed. Candidates are
 * the directions of the model's largest flat areas plus the six axis
 * directions; each is scored on overhang area, bed contact and height.
 * The scores are estimates to guide a choice, not a strength simulation.
 */

/**
 * @typedef {object} OrientationCandidate
 * @property {number[]} down model-space unit direction that will point at the bed
 * @property {number} overArea mm2 of overhang past the limit
 * @property {number} bedArea mm2 flat on the bed
 * @property {number} height mm
 * @property {boolean} axis true for one of the six axis directions
 */

/**
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {object} [opts]
 * @param {number} [opts.limit] overhang limit in degrees from vertical (default 45)
 * @param {number} [opts.max] how many candidates to return (default 6)
 * @param {number} [opts.bedTolerance] mm (default 0.05)
 * @returns {OrientationCandidate[]}
 */
export function suggestOrientations(positions, indices, opts = {}) {
  const limit = opts.limit ?? 45;
  const max = opts.max ?? 6;
  const tol = opts.bedTolerance ?? 0.05;
  const F = indices.length / 3;
  const N = new Float32Array(F * 3);
  const A = new Float32Array(F);
  // Normal bins: 10-degree latitude bands, longitude steps scaled to keep bins similar in size.
  const BANDS = 18;
  /** @type {number[]} */
  const bandStart = [];
  let bins = 0;
  for (let i = 0; i < BANDS; i++) {
    bandStart.push(bins);
    const lat = ((i + 0.5) / BANDS) * Math.PI;
    bins += Math.max(1, Math.round(36 * Math.sin(lat)));
  }
  bandStart.push(bins);
  const binArea = new Float64Array(bins);
  const binSum = new Float64Array(bins * 3);
  for (let f = 0; f < F; f++) {
    const a = indices[f * 3] * 3, b = indices[f * 3 + 1] * 3, c = indices[f * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz);
    if (len === 0) continue;
    nx /= len; ny /= len; nz /= len;
    N[f * 3] = nx; N[f * 3 + 1] = ny; N[f * 3 + 2] = nz;
    const ar = len / 2;
    A[f] = ar;
    const band = Math.min(BANDS - 1, Math.floor((Math.acos(Math.max(-1, Math.min(1, nz))) / Math.PI) * BANDS));
    const count = bandStart[band + 1] - bandStart[band];
    const lon = (Math.atan2(ny, nx) + Math.PI) / (2 * Math.PI);
    const bin = bandStart[band] + Math.min(count - 1, Math.floor(lon * count));
    binArea[bin] += ar;
    binSum[bin * 3] += nx * ar; binSum[bin * 3 + 1] += ny * ar; binSum[bin * 3 + 2] += nz * ar;
  }
  /** @type {{ d: number[], axis: boolean }[]} */
  const dirs = [];
  const add = (/** @type {number[]} */ d, /** @type {boolean} */ axis) => {
    const l = Math.hypot(d[0], d[1], d[2]);
    if (!(l > 0)) return;
    const u = [d[0] / l, d[1] / l, d[2] / l];
    for (const e of dirs) if (e.d[0] * u[0] + e.d[1] * u[1] + e.d[2] * u[2] > Math.cos((5 * Math.PI) / 180)) return;
    dirs.push({ d: u, axis });
  };
  const order = Array.from({ length: bins }, (_, i) => i).sort((p, q) => binArea[q] - binArea[p]);
  for (const i of order.slice(0, 12)) if (binArea[i] > 0) add([binSum[i * 3], binSum[i * 3 + 1], binSum[i * 3 + 2]], false);
  for (const d of [[0, 0, -1], [0, 0, 1], [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0]]) add(d, true);

  const sinLimit = Math.sin((limit * Math.PI) / 180);
  const V = positions.length / 3;
  const h = new Float32Array(V);
  /** @type {OrientationCandidate[]} */
  const out = [];
  for (const { d, axis } of dirs) {
    let hmin = Infinity, hmax = -Infinity;
    for (let v = 0; v < V; v++) {
      const x = positions[v * 3] * d[0] + positions[v * 3 + 1] * d[1] + positions[v * 3 + 2] * d[2];
      h[v] = x;
      if (x < hmin) hmin = x;
      if (x > hmax) hmax = x;
    }
    const bed = hmax - tol;
    let overArea = 0, bedArea = 0;
    for (let f = 0; f < F; f++) {
      const down = N[f * 3] * d[0] + N[f * 3 + 1] * d[1] + N[f * 3 + 2] * d[2];
      if (down <= sinLimit && down <= 0.99) continue;
      const ia = indices[f * 3], ib = indices[f * 3 + 1], ic = indices[f * 3 + 2];
      if (down > 0.99 && h[ia] >= bed && h[ib] >= bed && h[ic] >= bed) bedArea += A[f];
      else if (down > sinLimit) overArea += A[f];
    }
    out.push({ down: d, overArea, bedArea, height: hmax - hmin, axis });
  }
  // A part balanced on an edge or a point has almost no bed contact; rank those last.
  const unstable = (/** @type {OrientationCandidate} */ c) => (c.bedArea < 1 ? 1 : 0);
  out.sort((p, q) => unstable(p) - unstable(q) || p.overArea - q.overArea || q.bedArea - p.bedArea || p.height - q.height);
  return out.slice(0, max);
}
