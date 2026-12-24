/**
 * Counterbores printed face down: a wide hole (a bolt head pocket) with a
 * narrow hole stacked on top of it, which leaves a ring of ceiling hanging in
 * the air. The fix is the stepped bridge: just above the ceiling, cut a strip
 * as wide as the narrow hole for one layer, then a square for the next. The
 * slicer then bridges the wide pocket in straight lines, and the next layer
 * bridges across the strip, so the narrow hole starts on solid layers.
 */

/** @typedef {import('./holes.js').Hole} Hole */

/**
 * @typedef {object} Counterbore
 * @property {Hole} wide
 * @property {Hole} narrow
 * @property {number[]} ceiling a point on the axis where the wide hole ends and the narrow one starts
 * @property {number[]} up unit direction of the print's top
 */

/**
 * @param {number[]} a
 * @param {number[]} b
 */
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/**
 * Find wide-under-narrow hole pairs in one part, as it sits (up = print's top).
 * @param {Hole[]} holes the part's holes (kind 'hole')
 * @param {number[]} up unit vector in the same coordinates
 * @param {{ tilt?: number }} [opts] largest angle from upright, degrees (default 5)
 * @returns {Counterbore[]}
 */
export function findCounterbores(holes, up, opts = {}) {
  const maxTilt = Math.cos(((opts.tilt ?? 5) * Math.PI) / 180);
  const upright = holes.filter((h) => h.kind === 'hole' && Math.abs(dot(h.axis, up)) >= maxTilt);
  /** @type {Counterbore[]} */
  const out = [];
  for (const w of upright) {
    for (const n of upright) {
      if (w === n || w.radius - n.radius < 0.3) continue;
      const d = n.center.map((v, k) => v - w.center[k]);
      const along = dot(d, up);
      const off = Math.hypot(d[0] - along * up[0], d[1] - along * up[1], d[2] - along * up[2]);
      if (off > Math.max(0.05, n.radius * 0.05)) continue;
      const wTop = dot(w.center, up) + w.length / 2;
      const nBottom = dot(n.center, up) - n.length / 2;
      if (Math.abs(wTop - nBottom) > 0.15) continue;
      const t = wTop - dot(w.center, up);
      out.push({ wide: w, narrow: n, ceiling: w.center.map((v, k) => v + t * up[k]), up });
    }
  }
  return out;
}

/**
 * The two cuts of a stepped bridge.
 * @param {any} wasm Manifold module
 * @param {Counterbore} cb
 * @param {number} layer layer height, mm
 * @returns {any[]}
 */
export function bridgeCutters(wasm, cb, layer) {
  const { Manifold } = wasm;
  const z = cb.up;
  const t = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  let x = [z[1] * t[2] - z[2] * t[1], z[2] * t[0] - z[0] * t[2], z[0] * t[1] - z[1] * t[0]];
  const xl = Math.hypot(x[0], x[1], x[2]);
  x = x.map((v) => v / xl);
  const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
  const rw = cb.wide.radius, rn = cb.narrow.radius;
  // the strip runs the width of the pocket, its corners just touching the pocket's wall
  const half = Math.sqrt(Math.max(0, rw * rw - rn * rn));
  const strip = Manifold.cube([2 * half, 2 * rn, layer + 0.01]).translate([-half, -rn, -0.01]);
  const square = Manifold.cube([2 * rn, 2 * rn, layer]).translate([-rn, -rn, layer]);
  const o = cb.ceiling;
  const m = [x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, o[0], o[1], o[2], 1];
  const a = strip.transform(m);
  const b = square.transform(m);
  strip.delete();
  square.delete();
  return [a, b];
}
