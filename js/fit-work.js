/**
 * Fits and clearances on the page: the gap table (kept in the browser for
 * each material), pins and the holes they sit in, parts printed close
 * together, and the fit test print.
 */
import { findHoles } from '../../mesh-kit/v0.7.1/src/holes.js';
import { buildVertexFaces, buildNeighbors } from '../../mesh-kit/v0.7.1/src/mesh-topology.js';
import { openEnds, holeCutter } from '../../mesh-kit/v0.7.1/src/hole-fix.js';
import { DEFAULT_GAPS, FITS, fitLabel, holeDiameterFor, findJoints, pinTipCutters, widenCutter, calibrationPlate, gapsFromTest, gapLabel } from '../../mesh-kit/v0.7.1/src/fits.js';
import { loadManifold, partGaps } from '../../mesh-kit/v0.7.1/src/csg.js';
import { transformPositions, apply12 } from '../../mesh-kit/v0.7.1/src/transform.js';
import { write3mf } from '../../mesh-kit/v0.7.1/src/threemf-writer.js';
import { partMesh, cutParts, tiltOf, upOf } from './hole-work.js';

export { FITS, fitLabel, holeDiameterFor, gapLabel, gapsFromTest };

/** @typedef {import('../../mesh-kit/v0.7.1/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../../mesh-kit/v0.7.1/src/fits.js').GapSet} GapSet */
/** @typedef {import('../../mesh-kit/v0.7.1/src/fits.js').FitKind} FitKind */
/** @typedef {import('./hole-work.js').FoundHole} FoundHole */

const KEY = 'printoptimizer.gaps.v1';

/**
 * The gap table for a material: the user's tuned values, or the starting ones.
 * @param {string} material
 * @returns {GapSet}
 */
export function loadGaps(material) {
  const base = DEFAULT_GAPS[material] ?? DEFAULT_GAPS.PLA;
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (all[material]) return { ...base, ...all[material] };
  } catch {
    /* storage can be blocked */
  }
  return { ...base };
}

/**
 * @param {string} material
 * @param {GapSet | null} gaps null to go back to the starting values
 */
export function saveGaps(material, gaps) {
  try {
    const all = JSON.parse(localStorage.getItem(KEY) || '{}');
    if (gaps) all[material] = gaps;
    else delete all[material];
    localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    /* ignore */
  }
}

/** @param {string} material */
export function isTuned(material) {
  try {
    return !!JSON.parse(localStorage.getItem(KEY) || '{}')[material];
  } catch {
    return false;
  }
}

/** The fit a hole's purpose usually wants. */
export const FIT_FOR_PURPOSE = /** @type {Record<string, FitKind>} */ ({ hinge: 'turn', align: 'slide', press: 'press' });

/**
 * A sensible pin size to start from for a hole: filament for small holes,
 * otherwise the hole less the gap, to 0.05 mm.
 * @param {number} holeDiameter
 * @param {number} gap
 */
export function guessPin(holeDiameter, gap) {
  if (holeDiameter <= 2.6) return 1.75;
  return Math.max(0.5, Math.round((holeDiameter - gap) * 20) / 20);
}

/** @type {WeakMap<ModelData, FoundHole[]>} */
const pinCache = new WeakMap();

/**
 * Round pins (posts) in every part, found once per version of the model.
 * @param {ModelData} m
 * @returns {FoundHole[]}
 */
export function findAllPins(m) {
  const hit = pinCache.get(m);
  if (hit) return hit;
  /** @type {FoundHole[]} */
  const out = [];
  for (let pi = 0; pi < m.parts.length; pi++) {
    const { pos, idx } = partMesh(m, pi);
    const nb = buildNeighbors(idx, buildVertexFaces(idx, pos.length / 3));
    findHoles(pos, idx, { neighbors: nb })
      .filter((h) => h.kind === 'pin')
      .forEach((h, k) => out.push({ id: `p${pi}:${k}:${h.radius.toFixed(3)}`, part: pi, object: m.parts[pi].objectIndex, hole: h }));
  }
  pinCache.set(m, out);
  return out;
}

/**
 * A hole or pin moved into print coordinates, so features in different
 * objects can be compared after each object has been turned.
 * @param {FoundHole} f
 * @param {number[][]} mats
 */
export function placed(f, mats) {
  const m = mats[f.object];
  const at = (/** @type {number[]} */ p) => { const out = [0, 0, 0]; apply12(m, p[0], p[1], p[2], out); return out; };
  const c = at(f.hole.center);
  const o = at([0, 0, 0]);
  const a1 = at(f.hole.axis);
  const axis = [a1[0] - o[0], a1[1] - o[1], a1[2] - o[2]];
  const l = Math.hypot(axis[0], axis[1], axis[2]) || 1;
  return { part: f.part, hole: { ...f.hole, center: c, axis: axis.map((x) => x / l) }, found: f };
}

/**
 * @typedef {object} FoundJoint
 * @property {FoundHole} pin
 * @property {FoundHole} hole
 * @property {number} gap diametral, mm
 * @property {number} radial mm
 */

/**
 * Pins sitting inside holes of another part on the same plate.
 * @param {FoundHole[]} pins
 * @param {FoundHole[]} holes
 * @param {number[][]} mats
 * @returns {FoundJoint[]}
 */
export function jointsOn(pins, holes, mats) {
  const P = pins.map((f) => placed(f, mats));
  const H = holes.map((f) => placed(f, mats));
  return findJoints(P, H).map((j) => ({
    pin: /** @type {any} */ (j.pin).found,
    hole: /** @type {any} */ (j.hole).found,
    gap: j.gap,
    radial: j.radial,
  }));
}

/**
 * Open holes to new diameters. A hole lying on its side gets a flat-top
 * teardrop at the new size, so the wider hole still prints without sagging;
 * an upright hole stays round.
 * @param {ModelData} model
 * @param {{ found: FoundHole, radius: number, keep?: number }[]} list keep: radius of a pin in the hole to leave alone
 * @param {number[][]} mats
 * @param {number} limit overhang limit, degrees
 * @param {Map<number, Int32Array>} origins
 */
export function widenHoles(model, list, mats, limit, origins) {
  /** @type {Map<number, { found: FoundHole, radius: number, keep?: number }[]>} */
  const byPart = new Map();
  for (const x of list) {
    if (!byPart.has(x.found.part)) byPart.set(x.found.part, []);
    /** @type {any[]} */ (byPart.get(x.found.part)).push(x);
  }
  return cutParts(
    model,
    [...byPart].map(([pi, items]) => ({
      part: pi,
      cutters: (w, _s, pos, idx) =>
        items.map((x) => {
          const ends = openEnds(pos, idx, x.found.hole);
          const up = upOf(mats[x.found.object]);
          return tiltOf(x.found.hole, up) > limit + 1
            ? holeCutter(w, x.found.hole, { shape: 'flatTop', radius: x.radius, up, openEnds: ends, keep: x.keep })
            : widenCutter(w, x.found.hole, x.radius, ends, x.keep);
        }),
    })),
    origins,
  );
}

/**
 * Chamfer the free ends of pins.
 * @param {ModelData} model
 * @param {FoundHole[]} pins
 * @param {number} size mm
 * @param {Map<number, Int32Array>} origins
 */
export function chamferPins(model, pins, size, origins) {
  /** @type {Map<number, FoundHole[]>} */
  const byPart = new Map();
  for (const p of pins) {
    if (!byPart.has(p.part)) byPart.set(p.part, []);
    /** @type {FoundHole[]} */ (byPart.get(p.part)).push(p);
  }
  return cutParts(
    model,
    [...byPart].map(([pi, list]) => ({
      part: pi,
      cutters: (w, _s, pos, idx) => list.flatMap((p) => pinTipCutters(w, p.hole, { size, freeEnds: openEnds(pos, idx, p.hole) })),
    })),
    origins,
  );
}

/**
 * Pins with at least one end standing in air (a tip that can be chamfered).
 * @param {ModelData} m
 * @param {FoundHole[]} pins
 */
export function freePins(m, pins) {
  /** @type {Map<number, { pos: Float32Array, idx: Uint32Array }>} */
  const meshes = new Map();
  return pins.filter((p) => {
    if (!meshes.has(p.part)) meshes.set(p.part, partMesh(m, p.part));
    const { pos, idx } = /** @type {{ pos: Float32Array, idx: Uint32Array }} */ (meshes.get(p.part));
    return openEnds(pos, idx, p.hole).some(Boolean);
  });
}

/**
 * Parts on a plate that come closer together than the print-in-place gap
 * without touching, so they may fuse while printing.
 * @param {ModelData} m
 * @param {number[]} objects objects on the plate
 * @param {number[][]} mats
 * @param {number} fuse mm
 * @returns {Promise<{ a: number, b: number, gap: number }[]>} part pairs and their gap
 */
export async function closeParts(m, objects, mats, fuse) {
  /** @type {number[]} */
  const parts = [];
  for (const oi of objects) {
    const o = m.objects[oi];
    for (let pi = o.firstPart; pi < o.firstPart + o.partCount; pi++) parts.push(pi);
  }
  if (parts.length < 2 || parts.length > 400) return [];
  const meshes = parts.map((pi) => {
    const { pos, idx } = partMesh(m, pi);
    const world = transformPositions(mats[m.parts[pi].objectIndex], pos);
    const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < world.length; v += 3) for (let k = 0; k < 3; k++) {
      if (world[v + k] < lo[k]) lo[k] = world[v + k];
      if (world[v + k] > hi[k]) hi[k] = world[v + k];
    }
    return { positions: world, indices: idx, lo, hi };
  });
  /** @type {[number, number][]} */
  const pairs = [];
  const pad = fuse + 0.05;
  for (let i = 0; i < meshes.length; i++) {
    for (let j = i + 1; j < meshes.length; j++) {
      const A = meshes[i], B = meshes[j];
      if ([0, 1, 2].every((k) => A.lo[k] <= B.hi[k] + pad && B.lo[k] <= A.hi[k] + pad)) pairs.push([i, j]);
    }
  }
  if (!pairs.length) return [];
  const gaps = await partGaps(meshes, pairs, pad);
  /** @type {{ a: number, b: number, gap: number }[]} */
  const out = [];
  pairs.forEach(([i, j], k) => {
    const g = gaps[k];
    if (Number.isFinite(g) && g > 0.01 && g < fuse - 0.005) out.push({ a: parts[i], b: parts[j], gap: g });
  });
  return out;
}

/**
 * Separate solids as a 3MF, one object each, centered on a 270 mm bed.
 * @param {{ name: string, positions: Float32Array, indices: Uint32Array }[]} list
 * @param {string} name
 * @returns {Promise<Blob>}
 */
export async function objectsTo3mf(list, name) {
  let V = 0, F = 0;
  for (const o of list) { V += o.positions.length / 3; F += o.indices.length / 3; }
  const positions = new Float32Array(V * 3);
  const indices = new Uint32Array(F * 3);
  /** @type {ModelData['parts']} */
  const parts = [];
  /** @type {ModelData['objects']} */
  const objects = [];
  let v = 0, f = 0;
  list.forEach((o, i) => {
    positions.set(o.positions, v * 3);
    for (let k = 0; k < o.indices.length; k++) indices[f * 3 + k] = o.indices[k] + v;
    parts.push({ name: o.name, objectIndex: i, firstFace: f, faceCount: o.indices.length / 3, firstVertex: v, vertexCount: o.positions.length / 3, extruder: 1 });
    objects.push({ name: o.name, firstPart: i, partCount: 1 });
    v += o.positions.length / 3;
    f += o.indices.length / 3;
  });
  const lo = [Infinity, Infinity], hi = [-Infinity, -Infinity];
  for (let k = 0; k < positions.length; k += 3) for (let a = 0; a < 2; a++) {
    if (positions[k + a] < lo[a]) lo[a] = positions[k + a];
    if (positions[k + a] > hi[a]) hi[a] = positions[k + a];
  }
  const sx = 135 - (lo[0] + hi[0]) / 2, sy = 135 - (lo[1] + hi[1]) / 2;
  for (let k = 0; k < positions.length; k += 3) { positions[k] += sx; positions[k + 1] += sy; }
  /** @type {ModelData} */
  const model = /** @type {any} */ ({
    name, format: '3mf', positions, indices, faceState: new Uint8Array(F), subdiv: new Map(),
    parts, objects, filamentColors: [], warnings: [], stats: {},
  });
  const res = await write3mf(model, { appName: 'PrintOptimizer' });
  return res.blob;
}

/**
 * The fit test print as a 3MF, one object per piece.
 * @param {string} material
 * @returns {Promise<{ blob: Blob, holeGaps: number[], ringGaps: number[], pinDiameter: number }>}
 */
export async function testPrint3mf(material) {
  const wasm = await loadManifold();
  const plate = calibrationPlate(wasm, { material, threadClearance: loadGaps(material).thread });
  const blob = await objectsTo3mf(plate.objects, `fit-test-${material}`);
  return { blob, holeGaps: plate.holeGaps, ringGaps: plate.ringGaps, pinDiameter: plate.pinDiameter };
}
