/**
 * Hole finder for triangle meshes (STL / 3MF have no true circles).
 *
 * A round hole is tessellated as a ring of long thin facets whose shared
 * edges all run parallel to the hole's axis. So: start from an edge with a
 * small bend, grow across neighbors whose shared edges are parallel to it
 * (or flat, inside one facet), fit a circle to the result in the plane
 * across the axis, and keep it if it is round enough and wraps far enough.
 * Faces whose normals point at the axis make a hole; outward ones a pin.
 */
import { buildVertexFaces, buildNeighbors } from './mesh-topology.js';

/**
 * @typedef {object} Hole
 * @property {'hole' | 'pin'} kind
 * @property {number[]} axis unit vector (in the coordinates given)
 * @property {number[]} center a point on the axis, at the middle of its length
 * @property {number} radius mm
 * @property {number} length mm along the axis
 * @property {number} coverage degrees of the circle the surface wraps (360 = full)
 * @property {number} fitError rms distance of the vertices from the circle, mm
 * @property {number[]} faces face indices
 * @property {number} tilt angle between the axis and vertical, degrees (90 = sideways)
 * @property {boolean} shaped the outline has corners outside the circle (already a teardrop, flat top or diamond)
 * @property {number[] | null} pointsTo direction of the farthest corner, when shaped
 * @property {number} [line] holes with the same number sit on one axis line (hinge knuckles)
 * @property {number} [segment] this hole's place along its line, from 0
 * @property {number} [segments] how many separate holes share the line
 */

const DEG = 180 / Math.PI;

/**
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {object} [opts]
 * @param {number} [opts.minRadius] mm (default 0.4)
 * @param {number} [opts.maxRadius] mm (default 40)
 * @param {number} [opts.minCoverage] degrees (default 300)
 * @param {number} [opts.minLength] mm along the axis (default 0.6; shallower rings are engraved text or chamfers)
 * @param {Int32Array} [opts.neighbors] precomputed buildNeighbors result
 * @returns {Hole[]}
 */
export function findHoles(positions, indices, opts = {}) {
  const minR = opts.minRadius ?? 0.4;
  const maxR = opts.maxRadius ?? 40;
  const minCov = opts.minCoverage ?? 300;
  const minLen = opts.minLength ?? 0.6;
  const F = indices.length / 3;
  const V = positions.length / 3;
  const nb = opts.neighbors ?? buildNeighbors(indices, buildVertexFaces(indices, V));
  const N = new Float32Array(F * 3);
  for (let f = 0; f < F; f++) {
    const a = indices[f * 3] * 3, b = indices[f * 3 + 1] * 3, c = indices[f * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    N[f * 3] = nx / l; N[f * 3 + 1] = ny / l; N[f * 3 + 2] = nz / l;
  }
  const FLAT = Math.cos((2 * Math.PI) / 180); // normals this close: same facet
  const BENT = Math.cos((50 * Math.PI) / 180); // more than this: a real edge
  const PAR = 0.995; // edge parallel to the axis
  const used = new Uint8Array(F);
  const mark = new Uint32Array(F);
  let stamp = 0;
  /** @type {Hole[]} */
  const out = [];
  /** @type {{ hole: Hole, faces: number[], axis: number[] }[]} */
  const partials = [];
  const edgeDir = (/** @type {number} */ f, /** @type {number} */ k, /** @type {number[]} */ d) => {
    const a = indices[f * 3 + k] * 3, b = indices[f * 3 + ((k + 1) % 3)] * 3;
    d[0] = positions[b] - positions[a]; d[1] = positions[b + 1] - positions[a + 1]; d[2] = positions[b + 2] - positions[a + 2];
    const l = Math.hypot(d[0], d[1], d[2]);
    if (l > 0) { d[0] /= l; d[1] /= l; d[2] /= l; }
    return l;
  };
  const d = [0, 0, 0];
  /** @type {number[]} */
  const stack = [];
  // Seeds: faces with an edge that bends a little. Longest edges first, so a
  // hole's long wall facets start their region before the short facets of a
  // chamfer or lead-in at its ends can claim the wall with the wrong axis.
  const seedEdge = new Int8Array(F).fill(-1);
  const seedLen = new Float32Array(F);
  for (let f = 0; f < F; f++) {
    for (let k = 0; k < 3; k++) {
      const g = nb[f * 3 + k];
      if (g < 0) continue;
      const dot = N[f * 3] * N[g * 3] + N[f * 3 + 1] * N[g * 3 + 1] + N[f * 3 + 2] * N[g * 3 + 2];
      if (!(dot < FLAT && dot > BENT)) continue;
      const len = edgeDir(f, k, d);
      if (len > seedLen[f]) { seedLen[f] = len; seedEdge[f] = k; }
    }
  }
  const seeds = [];
  for (let f = 0; f < F; f++) if (seedEdge[f] >= 0) seeds.push(f);
  seeds.sort((x, y) => seedLen[y] - seedLen[x]);
  for (const seed of seeds) {
    if (used[seed]) continue;
    edgeDir(seed, seedEdge[seed], d);
    const axis = [d[0], d[1], d[2]];
    // grow
    /** @type {number[]} */
    const region = [seed];
    stamp++;
    mark[seed] = stamp;
    stack.length = 0;
    stack.push(seed);
    let bentEdges = 0;
    while (stack.length) {
      const f = stack.pop();
      // the face must lie along the axis: its normal across the axis
      for (let k = 0; k < 3; k++) {
        const g = nb[f * 3 + k];
        if (g < 0 || mark[g] === stamp || used[g]) continue;
        const ng = N[g * 3] * axis[0] + N[g * 3 + 1] * axis[1] + N[g * 3 + 2] * axis[2];
        if (Math.abs(ng) > 0.08) continue;
        const dot = N[f * 3] * N[g * 3] + N[f * 3 + 1] * N[g * 3 + 1] + N[f * 3 + 2] * N[g * 3 + 2];
        if (dot <= BENT) continue;
        if (dot < FLAT) {
          if (edgeDir(f, k, d) <= 0) continue;
          if (Math.abs(d[0] * axis[0] + d[1] * axis[1] + d[2] * axis[2]) < PAR) continue;
          bentEdges++;
        }
        mark[g] = stamp;
        region.push(g);
        stack.push(g);
      }
    }
    // Whatever the region turns out to be, don't grow it again from its other faces.
    for (const f of region) used[f] = 1;
    if (bentEdges < 3 || region.length < 4) continue;
    const hole = fitCylinder(positions, indices, N, region, axis);
    if (!hole || hole.radius < minR || hole.radius > maxR) continue;
    if (hole.length < minLen || hole.fitError > Math.max(0.02, hole.radius * 0.01)) continue;
    if (hole.coverage < minCov) {
      // Part of a circle. A cut can leave a hole's wall in two pieces that
      // don't join across one seam; keep the piece to join it with its other half.
      partials.push({ hole, faces: region, axis });
      continue;
    }
    out.push(hole);
  }
  out.push(...joinPartials(positions, indices, N, partials, { minR, maxR, minCov, minLen }));
  return mergeCoaxial(out);
}

/**
 * Join pieces of one cylinder wall (same axis, same circle, overlapping along
 * the axis) and keep the joined wall if it now wraps far enough.
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {Float32Array} N
 * @param {{ hole: Hole, faces: number[], axis: number[] }[]} parts
 * @param {{ minR: number, maxR: number, minCov: number, minLen: number }} lim
 * @returns {Hole[]}
 */
function joinPartials(positions, indices, N, parts, lim) {
  /** @type {Hole[]} */
  const out = [];
  const done = new Uint8Array(parts.length);
  for (let i = 0; i < parts.length; i++) {
    if (done[i]) continue;
    const group = [i];
    for (let j = i + 1; j < parts.length; j++) {
      if (done[j]) continue;
      const a = parts[i].hole, b = parts[j].hole;
      if (a.kind !== b.kind) continue;
      const ax = a.axis;
      if (Math.abs(ax[0] * b.axis[0] + ax[1] * b.axis[1] + ax[2] * b.axis[2]) < 0.999) continue;
      // a half circle fits less tightly than a whole one, so allow a little more
      if (Math.abs(a.radius - b.radius) > Math.max(0.08, a.radius * 0.08)) continue;
      const dx = b.center[0] - a.center[0], dy = b.center[1] - a.center[1], dz = b.center[2] - a.center[2];
      const along = dx * ax[0] + dy * ax[1] + dz * ax[2];
      const off = Math.hypot(dx - along * ax[0], dy - along * ax[1], dz - along * ax[2]);
      if (off > Math.max(0.15, a.radius * 0.15)) continue;
      if (Math.abs(along) > (a.length + b.length) / 2 - 0.2) continue;
      group.push(j);
    }
    if (group.length < 2) continue;
    const faces = group.flatMap((k) => parts[k].faces);
    const hole = fitCylinder(positions, indices, N, faces, parts[i].axis);
    if (!hole || hole.radius < lim.minR || hole.radius > lim.maxR || hole.coverage < lim.minCov) continue;
    if (hole.length < lim.minLen || hole.fitError > Math.max(0.02, hole.radius * 0.01)) continue;
    for (const k of group) done[k] = 1;
    out.push(hole);
  }
  return out;
}

/**
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {Float32Array} N
 * @param {number[]} faces
 * @param {number[]} axis
 * @returns {Hole | null}
 */
function fitCylinder(positions, indices, N, faces, axis) {
  // refine the axis: average of the region's normal cross products would be noisy; keep the edge direction
  const [ax, ay, az] = axis;
  // basis across the axis
  const t = Math.abs(ax) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let ux = ay * t[2] - az * t[1], uy = az * t[0] - ax * t[2], uz = ax * t[1] - ay * t[0];
  const ul = Math.hypot(ux, uy, uz);
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ay * uz - az * uy, vy = az * ux - ax * uz, vz = ax * uy - ay * ux;
  const verts = new Set();
  for (const f of faces) for (let k = 0; k < 3; k++) verts.add(indices[f * 3 + k]);
  const pts = [];
  let tmin = Infinity, tmax = -Infinity;
  for (const v of verts) {
    const x = positions[v * 3], y = positions[v * 3 + 1], z = positions[v * 3 + 2];
    pts.push(x * ux + y * uy + z * uz, x * vx + y * vy + z * vz);
    const s = x * ax + y * ay + z * az;
    if (s < tmin) tmin = s;
    if (s > tmax) tmax = s;
  }
  const n = pts.length / 2;
  if (n < 6) return null;
  const mx = pts.reduce((s, _, i) => (i % 2 ? s : s + pts[i]), 0) / n;
  const my = pts.reduce((s, _, i) => (i % 2 ? s + pts[i] : s), 0) / n;
  let fit = circleFit(pts, mx, my, null);
  if (!fit) return null;
  // Refit on the points that sit on the circle, so a teardrop's point or a
  // diamond's corners don't pull the circle off.
  const keep = new Uint8Array(n);
  let kept = 0;
  for (let i = 0; i < n; i++) {
    const dr = Math.hypot(pts[i * 2] - mx - fit.cx, pts[i * 2 + 1] - my - fit.cy) - fit.r;
    if (Math.abs(dr) < Math.max(0.05, fit.r * 0.05)) { keep[i] = 1; kept++; }
  }
  if (kept >= 6 && kept < n) fit = circleFit(pts, mx, my, keep) ?? fit;
  const { cx, cy, r } = fit;
  let err = 0;
  let inliers = 0;
  let maxOut = 0, outX = 0, outY = 0;
  const bins = new Uint8Array(72);
  for (let i = 0; i < n; i++) {
    const x = pts[i * 2] - mx - cx, y = pts[i * 2 + 1] - my - cy;
    const dr = Math.hypot(x, y) - r;
    if (dr > maxOut) { maxOut = dr; outX = x; outY = y; }
    if (Math.abs(dr) < Math.max(0.05, r * 0.05)) { err += dr * dr; inliers++; }
    bins[Math.min(71, Math.floor(((Math.atan2(y, x) + Math.PI) / (2 * Math.PI)) * 72))] = 1;
  }
  if (inliers < Math.max(6, n * 0.6)) return null;
  err = Math.sqrt(err / inliers);
  if (err > Math.max(0.03, r * 0.06)) return null;
  // coverage: longest run of empty bins tells the gap
  let gap = 0, run = 0;
  for (let i = 0; i < 144; i++) {
    if (!bins[i % 72]) { run++; gap = Math.max(gap, run); } else run = 0;
  }
  // a polygon with few sides leaves empty bins between corners; count gaps over 30 degrees only
  const coverage = gap * 5 > 30 ? 360 - gap * 5 : 360;
  const ccx = (cx + mx), ccy = (cy + my);
  const tm = (tmin + tmax) / 2;
  const center = [ccx * ux + ccy * vx + tm * ax, ccx * uy + ccy * vy + tm * ay, ccx * uz + ccy * vz + tm * az];
  // inward or outward normals
  let inward = 0;
  for (const f of faces) {
    const a = indices[f * 3] * 3;
    const px = positions[a] - center[0], py = positions[a + 1] - center[1], pz = positions[a + 2] - center[2];
    const along = px * ax + py * ay + pz * az;
    const rx = px - along * ax, ry = py - along * ay, rz = pz - along * az;
    inward += N[f * 3] * rx + N[f * 3 + 1] * ry + N[f * 3 + 2] * rz < 0 ? 1 : -1;
  }
  const tilt = Math.acos(Math.min(1, Math.abs(az))) * DEG;
  // A teardrop, flat top or diamond reads as a circle with a few corners sticking out.
  const shaped = maxOut > Math.max(0.03, r * 0.04);
  const ol = Math.hypot(outX, outY) || 1;
  const pointsTo = shaped ? [(outX * ux + outY * vx) / ol, (outX * uy + outY * vy) / ol, (outX * uz + outY * vz) / ol] : null;
  return { kind: inward > 0 ? 'hole' : 'pin', axis: [ax, ay, az], center, radius: r, length: tmax - tmin, coverage, fitError: err, faces: faces.slice(), tilt, shaped, pointsTo };
}

/**
 * Kasa circle fit: minimize sum (x^2 + y^2 + D x + E y + F)^2 over the chosen points.
 * @param {number[]} pts x, y pairs
 * @param {number} mx offset subtracted from x
 * @param {number} my offset subtracted from y
 * @param {Uint8Array | null} use which points to use (all when null)
 * @returns {{ cx: number, cy: number, r: number } | null} center relative to (mx, my)
 */
function circleFit(pts, mx, my, use) {
  let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  for (let i = 0; i < pts.length / 2; i++) {
    if (use && !use[i]) continue;
    const x = pts[i * 2] - mx, y = pts[i * 2 + 1] - my, z = x * x + y * y;
    n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z;
  }
  const sol = solve3([[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]], [-sxz, -syz, -sz]);
  if (!sol) return null;
  const cx = -sol[0] / 2, cy = -sol[1] / 2;
  const r2 = cx * cx + cy * cy - sol[2];
  return r2 > 0 ? { cx, cy, r: Math.sqrt(r2) } : null;
}

/** @param {number[][]} A @param {number[]} b @returns {number[] | null} */
function solve3(A, b) {
  const m = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 3; c++) {
    let p = c;
    for (let r = c + 1; r < 3; r++) if (Math.abs(m[r][c]) > Math.abs(m[p][c])) p = r;
    if (Math.abs(m[p][c]) < 1e-12) return null;
    [m[c], m[p]] = [m[p], m[c]];
    for (let r = 0; r < 3; r++) {
      if (r === c) continue;
      const k = m[r][c] / m[c][c];
      for (let j = c; j < 4; j++) m[r][j] -= k * m[c][j];
    }
  }
  return [m[0][3] / m[0][0], m[1][3] / m[1][1], m[2][3] / m[2][2]];
}

/**
 * Join pieces of one hole that other features cut apart (same axis line, same
 * radius, touching or overlapping along the axis). Holes on one line with a
 * gap between them, like hinge knuckles, stay separate holes and share a line
 * number, so they can be shown and fixed as a group.
 * @param {Hole[]} holes
 * @returns {Hole[]}
 */
function mergeCoaxial(holes) {
  /** @type {Hole[][]} */
  const lines = [];
  for (const h of holes) {
    const line = lines.find((l) => coaxial(l[0], h));
    if (line) line.push(h);
    else lines.push([h]);
  }
  /** @type {Hole[]} */
  const out = [];
  lines.forEach((line, li) => {
    const a = line[0].axis;
    const along = (/** @type {number[]} */ p) => p[0] * a[0] + p[1] * a[1] + p[2] * a[2];
    const segs = line
      .map((h) => ({ h, lo: along(h.center) - h.length / 2, hi: along(h.center) + h.length / 2 }))
      .sort((p, q) => p.lo - q.lo);
    /** @type {typeof segs} */
    const merged = [];
    for (const s of segs) {
      const last = merged[merged.length - 1];
      if (last && s.lo <= last.hi + 0.1) {
        last.hi = Math.max(last.hi, s.hi);
        last.h.coverage = Math.max(last.h.coverage, s.h.coverage);
        last.h.faces = last.h.faces.concat(s.h.faces);
        last.h.shaped = last.h.shaped || s.h.shaped;
        last.h.pointsTo ??= s.h.pointsTo;
      } else merged.push({ ...s });
    }
    merged.forEach((m, k) => {
      const h = m.h;
      const mid = (m.lo + m.hi) / 2;
      const c0 = along(h.center);
      h.center = [h.center[0] + (mid - c0) * a[0], h.center[1] + (mid - c0) * a[1], h.center[2] + (mid - c0) * a[2]];
      h.length = m.hi - m.lo;
      h.line = li;
      h.segment = k;
      h.segments = merged.length;
      out.push(h);
    });
  });
  return out;
}

/**
 * Same axis line and radius.
 * @param {Hole} o
 * @param {Hole} h
 */
function coaxial(o, h) {
  if (o.kind !== h.kind) return false;
  const dot = Math.abs(o.axis[0] * h.axis[0] + o.axis[1] * h.axis[1] + o.axis[2] * h.axis[2]);
  if (dot < 0.999) return false;
  if (Math.abs(o.radius - h.radius) > Math.max(0.05, o.radius * 0.03)) return false;
  const dx = h.center[0] - o.center[0], dy = h.center[1] - o.center[1], dz = h.center[2] - o.center[2];
  const along = dx * o.axis[0] + dy * o.axis[1] + dz * o.axis[2];
  const off = Math.hypot(dx - along * o.axis[0], dy - along * o.axis[1], dz - along * o.axis[2]);
  return off < Math.max(0.05, o.radius * 0.05);
}
