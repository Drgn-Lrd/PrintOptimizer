/**
 * Sideways holes: find them in each part, judge them against the way the
 * part sits on the bed, recommend a shape for what the hole is for, and cut
 * the new shape into the part.
 *
 * Shapes follow Slant 3D's hole videos (credited on the page) and nophead's
 * flat-topped teardrop. Everything here works in the model's loaded
 * coordinates, so it doesn't change when the part is turned.
 */
import { findHoles } from '../../mesh-kit/v0.7.1/src/holes.js';
import { buildVertexFaces, buildNeighbors } from '../../mesh-kit/v0.7.1/src/mesh-topology.js';
import { cutPart, withPart } from '../../mesh-kit/v0.7.1/src/csg.js';
import { holeCutter, openEnds, CLEARANCE, leadInCutters, leadInSize } from '../../mesh-kit/v0.7.1/src/hole-fix.js';
import { findCounterbores, bridgeCutters } from '../../mesh-kit/v0.7.1/src/counterbore.js';
import { measureBottomRound, bottomChamferCutters } from '../../mesh-kit/v0.7.1/src/bottom-edge.js';
import { transformPositions, invert12 } from '../../mesh-kit/v0.7.1/src/transform.js';
import { replacePart } from '../../mesh-kit/v0.7.1/src/model-edit.js';

/** @typedef {import('../../mesh-kit/v0.7.1/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../../mesh-kit/v0.7.1/src/holes.js').Hole} Hole */
/** @typedef {'teardrop' | 'flatTop' | 'diamond'} FixShape */

export { CLEARANCE, leadInSize };

/**
 * @typedef {object} FoundHole
 * @property {string} id stable while the part isn't edited
 * @property {number} part
 * @property {number} object
 * @property {Hole} hole in loaded coordinates
 */

/**
 * What a hole can be for, with the shape that suits it best and why.
 * @type {{ id: string, label: string, shape: FixShape, why: string }[]}
 */
export const PURPOSES = [
  { id: 'hinge', label: 'A pin or filament that turns (hinge, axle)', shape: 'flatTop', why: 'A flat top keeps the hole round around the pin, with only a short bridge at the top, so the hinge turns smoothly without slop.' },
  { id: 'bolt', label: 'A bolt or screw passes through', shape: 'teardrop', why: 'A teardrop prints with no support. The point above the bolt is empty space, which a clearance hole doesn\u2019t mind.' },
  { id: 'thread', label: 'A screw threads into it', shape: 'flatTop', why: 'The screw needs plastic all the way round to cut into. A flat top keeps the most of the circle.' },
  { id: 'align', label: 'An alignment pin slides in', shape: 'diamond', why: 'Four flat sides touch the pin at four points, which centers it, and a diamond prints with no bridge at all.' },
  { id: 'press', label: 'A press-fit pin, magnet or bearing', shape: 'diamond', why: 'The four flats grip the part and the corners leave room for the plastic that gets pushed aside.' },
  { id: 'insert', label: 'A heat-set insert', shape: 'flatTop', why: 'Inserts need a round wall to melt into. A flat top keeps it nearly round. Printing the hole upright is better still if the part allows it.' },
  { id: 'wire', label: 'A wire or cable runs through', shape: 'teardrop', why: 'Exact size doesn\u2019t matter here, so the simplest support-free shape is best.' },
  { id: 'looks', label: 'Just looks, nothing goes in it', shape: 'teardrop', why: 'The simplest shape that prints cleanly with no support.' },
];

/** Plain words for each shape, with its trade-off. */
export const SHAPE_INFO = /** @type {Record<FixShape | 'upright' | 'leave', { label: string, detail: string }>} */ ({
  teardrop: { label: 'Teardrop', detail: 'A 45\u00b0 roof on top of the circle. Prints with no support; the hole is taller at the top.' },
  flatTop: { label: 'Flat-top teardrop', detail: 'A teardrop with its point cut off level with the circle, leaving a short bridge. Stays close to round.' },
  diamond: { label: 'Diamond', detail: 'Four 45\u00b0 sides around the circle. No bridge at all; touches a pin at four points.' },
  upright: { label: 'Turn the part so this hole is upright', detail: 'Holes print perfectly round when they point straight up, but the whole part turns with it.' },
  leave: { label: 'Leave it round', detail: 'The top of the hole will sag. Fine for a hole that doesn\u2019t need an exact size.' },
});

/**
 * Part-local positions and triangles.
 * @param {ModelData} m
 * @param {number} pi
 */
export function partMesh(m, pi) {
  const p = m.parts[pi];
  const pos = m.positions.slice(p.firstVertex * 3, (p.firstVertex + p.vertexCount) * 3);
  const src = m.indices.subarray(p.firstFace * 3, (p.firstFace + p.faceCount) * 3);
  const idx = new Uint32Array(src.length);
  for (let i = 0; i < src.length; i++) idx[i] = src[i] - p.firstVertex;
  return { pos, idx };
}

/**
 * Holes (not pins) in one part.
 * @param {ModelData} m
 * @param {number} pi
 * @returns {FoundHole[]}
 */
export function holesInPart(m, pi) {
  const { pos, idx } = partMesh(m, pi);
  const nb = buildNeighbors(idx, buildVertexFaces(idx, pos.length / 3));
  return findHoles(pos, idx, { neighbors: nb })
    .filter((h) => h.kind === 'hole')
    .map((h, k) => ({ id: `${pi}:${k}:${h.radius.toFixed(3)}`, part: pi, object: m.parts[pi].objectIndex, hole: h }));
}

/**
 * @param {ModelData} m
 * @returns {FoundHole[]}
 */
export function findAllHoles(m) {
  /** @type {FoundHole[]} */
  const out = [];
  for (let pi = 0; pi < m.parts.length; pi++) out.push(...holesInPart(m, pi));
  return out;
}

/**
 * Which way is up for an object, in its loaded coordinates.
 * @param {ArrayLike<number>} mat placement, 3MF row-vector form, rotation part orthonormal
 * @returns {number[]}
 */
export function upOf(mat) {
  const u = [mat[2], mat[5], mat[8]];
  const l = Math.hypot(u[0], u[1], u[2]) || 1;
  return u.map((x) => x / l);
}

/**
 * Angle between a hole's axis and vertical, given the part's up direction.
 * @param {Hole} h
 * @param {number[]} up
 * @returns {number} degrees, 0 = upright, 90 = sideways
 */
export function tiltOf(h, up) {
  const d = Math.abs(h.axis[0] * up[0] + h.axis[1] * up[1] + h.axis[2] * up[2]);
  return (Math.acos(Math.min(1, d)) * 180) / Math.PI;
}

/**
 * How a hole will print as the part sits now. A hole tilted by an angle has a
 * roof that overhangs by the same angle, so it prints fine up to the
 * printer's overhang limit.
 * @param {Hole} h
 * @param {number[]} up
 * @param {number} limit overhang limit, degrees from vertical
 * @returns {'fine' | 'shaped' | 'needs'}
 */
export function holeStatus(h, up, limit) {
  if (tiltOf(h, up) <= limit + 1) return 'fine';
  return h.shaped ? 'shaped' : 'needs';
}

/**
 * Holes alike enough to share a fix: same size within 0.15 mm, still round,
 * and sideways in their own part.
 * @param {FoundHole} a
 * @param {FoundHole[]} all
 * @param {(f: FoundHole) => string} status
 * @returns {FoundHole[]}
 */
export function matchingHoles(a, all, status) {
  return all.filter((f) => status(f) === 'needs' && Math.abs(f.hole.radius - a.hole.radius) <= 0.15);
}

/**
 * @typedef {object} HoleFix
 * @property {FoundHole} found
 * @property {FixShape | null} shape null to leave the shape as it is (a lead-in chamfer only)
 * @property {number} radius new round radius, mm (never smaller than the hole)
 * @property {number[]} up print's up direction in loaded coordinates
 * @property {number} [leadIn] lead-in chamfer size on the open ends, mm (0 or missing for none)
 */

/**
 * @typedef {object} CutJob
 * @property {number} part
 * @property {(wasm: any, solid: any, pos: Float32Array, idx: Uint32Array) => any[]} cutters
 * @property {number[]} [world] cut in print coordinates: this placement is applied first and undone after
 */

/**
 * Cut solids out of parts. Returns a new model; the old one is untouched, so
 * undo is keeping it.
 * @param {ModelData} model
 * @param {CutJob[]} jobs one per part
 * @param {Map<number, Int32Array>} origins per part: current triangle -> triangle in the original file (or -1)
 * @returns {Promise<{ model: ModelData, origins: Map<number, Int32Array>, parts: number[], removed: number }>}
 */
export async function cutParts(model, jobs, origins) {
  let m = model;
  const next = new Map(origins);
  let removed = 0;
  for (const job of jobs) {
    const pi = job.part;
    const { pos, idx } = partMesh(m, pi);
    const work = job.world ? transformPositions(job.world, pos) : pos;
    const res = await cutPart(work, idx, (w, solid) => job.cutters(w, solid, work, idx));
    const before = next.get(pi) ?? identity(m.parts[pi].faceCount);
    const orig = new Int32Array(res.source.length);
    for (let t = 0; t < orig.length; t++) orig[t] = res.source[t] >= 0 ? before[res.source[t]] : -1;
    next.set(pi, orig);
    const back = job.world ? transformPositions(invert12(job.world), res.positions) : res.positions;
    m = replacePart(m, pi, back, res.indices, res.source);
    removed += res.removedVolume;
  }
  return { model: m, origins: next, parts: jobs.map((j) => j.part), removed };
}

/**
 * Cut new hole shapes into the model. Returns a new model; the old one is
 * untouched, so undo is keeping it.
 * @param {ModelData} model
 * @param {HoleFix[]} fixes
 * @param {Map<number, Int32Array>} origins per part: current triangle -> triangle in the original file (or -1)
 * @returns {Promise<{ model: ModelData, origins: Map<number, Int32Array>, parts: number[], removed: number }>}
 */
export async function applyHoleFixes(model, fixes, origins) {
  /** @type {Map<number, HoleFix[]>} */
  const byPart = new Map();
  for (const f of fixes) {
    if (!byPart.has(f.found.part)) byPart.set(f.found.part, []);
    /** @type {HoleFix[]} */ (byPart.get(f.found.part)).push(f);
  }
  /** @type {CutJob[]} */
  const jobs = [...byPart].map(([pi, list]) => ({
    part: pi,
    cutters: (w, _solid, pos, idx) =>
      list.flatMap((f) => {
        const ends = openEnds(pos, idx, f.found.hole);
        const out = f.shape ? [holeCutter(w, f.found.hole, { shape: f.shape, radius: f.radius, up: f.up, openEnds: ends })] : [];
        if (f.leadIn && f.leadIn > 0) out.push(...leadInCutters(w, f.found.hole, { size: f.leadIn, openEnds: ends, radius: f.radius }));
        return out;
      }),
  }));
  return cutParts(model, jobs, origins);
}

/**
 * @typedef {object} FoundCounterbore
 * @property {number} part
 * @property {number} object
 * @property {import('../../mesh-kit/v0.7.1/src/counterbore.js').Counterbore} cb
 */

/**
 * Wide pockets printed under narrow holes, for each part as it sits.
 * @param {ModelData} m
 * @param {FoundHole[]} holes
 * @param {(object: number) => number[]} upFor print's up in each object's loaded coordinates
 * @returns {FoundCounterbore[]}
 */
export function findAllCounterbores(m, holes, upFor) {
  /** @type {Map<number, FoundHole[]>} */
  const byPart = new Map();
  for (const f of holes) {
    if (!byPart.has(f.part)) byPart.set(f.part, []);
    /** @type {FoundHole[]} */ (byPart.get(f.part)).push(f);
  }
  /** @type {FoundCounterbore[]} */
  const out = [];
  for (const [pi, list] of byPart) {
    const object = m.parts[pi].objectIndex;
    for (const cb of findCounterbores(list.map((f) => f.hole), upFor(object))) out.push({ part: pi, object, cb });
  }
  return out;
}

/**
 * Stepped bridges for counterbores.
 * @param {ModelData} model
 * @param {FoundCounterbore[]} list
 * @param {number} layer
 * @param {Map<number, Int32Array>} origins
 */
export function bridgeCounterbores(model, list, layer, origins) {
  /** @type {Map<number, FoundCounterbore[]>} */
  const byPart = new Map();
  for (const c of list) {
    if (!byPart.has(c.part)) byPart.set(c.part, []);
    /** @type {FoundCounterbore[]} */ (byPart.get(c.part)).push(c);
  }
  return cutParts(model, [...byPart].map(([part, cs]) => ({ part, cutters: (w) => cs.flatMap((c) => bridgeCutters(w, c.cb, layer)) })), origins);
}

/**
 * The parts of an object that touch the bed, with how far a rounded bottom
 * edge goes up on each.
 * @param {ModelData} m
 * @param {number} object
 * @param {number[]} mat the object's placement
 * @returns {Promise<{ part: number, zmin: number, round: number, growth: number, isRound: boolean, area: number }[]>}
 */
export async function bottomEdges(m, object, mat) {
  const o = m.objects[object];
  /** @type {{ part: number, zmin: number, round: number, growth: number, isRound: boolean, area: number }[]} */
  const out = [];
  let objMin = Infinity;
  const parts = [];
  for (let k = 0; k < o.partCount; k++) {
    const pi = o.firstPart + k;
    const { pos, idx } = partMesh(m, pi);
    const world = transformPositions(mat, pos);
    let zmin = Infinity;
    for (let i = 2; i < world.length; i += 3) if (world[i] < zmin) zmin = world[i];
    objMin = Math.min(objMin, zmin);
    parts.push({ pi, world, idx, zmin });
  }
  for (const p of parts) {
    if (p.zmin > objMin + 0.05) continue;
    const r = await withPart(p.world, p.idx, (_w, solid) => measureBottomRound(solid, p.zmin));
    out.push({ part: p.pi, zmin: p.zmin, round: r.height, growth: r.growth, isRound: r.round, area: r.area });
  }
  return out;
}

/**
 * Turn the bottom of some parts into a 45 degree chamfer of a given height.
 * @param {ModelData} model
 * @param {{ part: number, zmin: number }[]} parts
 * @param {number[]} mat the object's placement (the cut happens as it sits on the bed)
 * @param {number} height
 * @param {number} layer
 * @param {Map<number, Int32Array>} origins
 */
export function chamferBottoms(model, parts, mat, height, layer, origins) {
  return cutParts(
    model,
    parts.map((p) => ({ part: p.part, world: mat, cutters: (w, solid) => bottomChamferCutters(w, solid, { height, layer, zmin: p.zmin }) })),
    origins,
  );
}

/** @param {number} n */
function identity(n) {
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) a[i] = i;
  return a;
}

/**
 * Hole sizes offered for a purpose. Bolt clearance sizes only make sense for
 * a bolt passing through; pin fits come from the gap table.
 * @param {string} purpose
 * @param {number} diameter current hole diameter, mm
 * @returns {{ value: string, label: string, d: number, ok: boolean }[]}
 */
export function sizeOptions(purpose, diameter) {
  const out = [{ value: 'keep', label: `Keep \u00d8${diameter.toFixed(2)} mm`, d: diameter, ok: true }];
  if (purpose === 'bolt') {
    for (const [k, d] of Object.entries(CLEARANCE)) out.push({ value: k, label: `${k} clearance (\u00d8${d} mm)`, d, ok: d >= diameter - 0.02 });
  }
  if (purpose === 'hinge' || purpose === 'align' || purpose === 'press') {
    out.push({ value: 'fit', label: 'Fit a pin or filament (from the gap table)', d: diameter, ok: true });
  }
  out.push({ value: 'custom', label: 'Custom size', d: diameter, ok: true });
  return out;
}
