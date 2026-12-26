/**
 * Built-in sample: a shelf bracket made by extruding one outline, so the
 * overhang check has something to show without a file. The shelf's
 * underside overhangs; the 45-degree brace sits right at the limit.
 */

/** Outline in the XZ plane, counter-clockwise when seen from -Y. */
const OUTLINE = [
  [0, 0], [40, 0], [40, 4], [6, 4], [6, 34], [14, 42], [46, 42], [46, 48], [0, 48],
];
const DEPTH = 12;

/**
 * Ear-clipping triangulation of a simple polygon given counter-clockwise.
 * @param {number[][]} pts
 * @returns {number[]} index triples
 */
function triangulate(pts) {
  const idx = pts.map((_, i) => i);
  /** @type {number[]} */
  const out = [];
  const cross = (/** @type {number[]} */ a, /** @type {number[]} */ b, /** @type {number[]} */ c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (/** @type {number[]} */ p, /** @type {number[]} */ a, /** @type {number[]} */ b, /** @type {number[]} */ c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  let guard = 0;
  while (idx.length > 3 && guard++ < 1000) {
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = pts[ia], b = pts[ib], c = pts[ic];
      if (cross(a, b, c) <= 0) continue;
      if (idx.some((j) => j !== ia && j !== ib && j !== ic && inside(pts[j], a, b, c))) continue;
      out.push(ia, ib, ic);
      idx.splice(i, 1);
      break;
    }
  }
  out.push(idx[0], idx[1], idx[2]);
  return out;
}

/** @returns {import('../../mesh-kit/v0.7.1/src/model-data.js').ModelData} */
export function makeSample() {
  const n = OUTLINE.length;
  /** @type {number[]} */
  const pos = [];
  // Ring at y = 0 (indices 0..n-1) and y = DEPTH (n..2n-1). Outline x -> X, outline y -> Z.
  for (const y of [0, DEPTH]) for (const [x, z] of OUTLINE) pos.push(x, y, z);
  /** @type {number[]} */
  const idx = [];
  const tris = triangulate(OUTLINE);
  // Windings below give outward normals (checked by the signed volume in the tests).
  for (let t = 0; t < tris.length; t += 3) {
    idx.push(tris[t], tris[t + 1], tris[t + 2]); // y = 0 cap, normal -Y
    idx.push(n + tris[t], n + tris[t + 2], n + tris[t + 1]); // y = DEPTH cap, normal +Y
  }
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    idx.push(i, n + j, j, i, n + i, n + j);
  }
  const F = idx.length / 3;
  return {
    name: 'sample-bracket.stl',
    format: 'stl',
    positions: new Float32Array(pos),
    indices: new Uint32Array(idx),
    faceState: new Uint8Array(F),
    subdiv: new Map(),
    parts: [{ name: 'Sample bracket', objectIndex: 0, firstFace: 0, faceCount: F, firstVertex: 0, vertexCount: pos.length / 3, extruder: 1 }],
    objects: [{ name: 'Sample bracket', firstPart: 0, partCount: 1 }],
    filamentColors: [],
    warnings: [],
    stats: { faces: F, vertices: pos.length / 3, paintedFaces: 0, subdividedFaces: 0, maxState: 0, seconds: 0, sourceBytes: 0 },
  };
}

/**
 * The sample with two screw holes cut in: one through the upright plate
 * (lying on its side, so it needs fixing) and one through the base (upright,
 * so it prints round). Falls back to the plain bracket if the geometry
 * engine can't load.
 * @returns {Promise<import('../../mesh-kit/v0.7.1/src/model-data.js').ModelData>}
 */
export async function makeSampleWithHoles() {
  const m = makeSample();
  try {
    const { cutPart } = await import('../../mesh-kit/v0.7.1/src/csg.js');
    const { holeCutter } = await import('../../mesh-kit/v0.7.1/src/hole-fix.js');
    const holes = [
      { axis: [1, 0, 0], center: [3, DEPTH / 2, 22], length: 6 },
      { axis: [0, 0, 1], center: [28, DEPTH / 2, 2], length: 4 },
    ];
    const res = await cutPart(m.positions, m.indices, (w) =>
      holes.map((h) => holeCutter(w, /** @type {any} */ (h), { shape: 'round', radius: 1.7, up: [0, 0, 1], openEnds: [true, true] })),
    );
    const F = res.indices.length / 3, V = res.positions.length / 3;
    return {
      ...m,
      positions: res.positions,
      indices: res.indices,
      faceState: new Uint8Array(F),
      parts: [{ ...m.parts[0], faceCount: F, vertexCount: V }],
      stats: { ...m.stats, faces: F, vertices: V },
    };
  } catch {
    return m;
  }
}
