/**
 * Deeper checks on a loaded model: thin walls, small posts, sharp inside
 * corners, long bridges and latch arms, each object checked as it sits on
 * the bed, and the fixes that go with them.
 */
import { loadManifold } from '../../mesh-kit/v0.9.1/src/csg.js';
import { checkObject, ownerOf, thickenSolid, cornerFiller, underCeiling, leadInCutter, rootCorner, armStrain } from '../../mesh-kit/v0.9.1/src/checks.js';
import { LATCH_STRAIN } from '../../mesh-kit/v0.9.1/src/features.js';
import { partInPrint, editInPrint } from './feature-work.js';

export { underCeiling, rootCorner, ownerOf };

/** @typedef {import('../../mesh-kit/v0.9.1/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../../mesh-kit/v0.9.1/src/checks.js').CheckResult} CheckResult */
/** @typedef {import('../../mesh-kit/v0.9.1/src/checks.js').ThinSpot} ThinSpot */
/** @typedef {import('../../mesh-kit/v0.9.1/src/checks.js').Corner} Corner */
/** @typedef {import('../../mesh-kit/v0.9.1/src/checks.js').LatchArm} LatchArm */

/**
 * @typedef {object} ObjectChecks
 * @property {number} object
 * @property {number} bedZ
 * @property {CheckResult} r
 */

/**
 * Check one object as it sits.
 * @param {ModelData} m
 * @param {number} oi
 * @param {ArrayLike<number>} mat
 * @param {{ nozzle: number, layer: number, bridge: number }} profile
 * @returns {Promise<ObjectChecks>}
 */
export async function checkInPrint(m, oi, mat, profile) {
  const wasm = await loadManifold();
  const ob = m.objects[oi];
  const parts = [];
  let bedZ = Infinity;
  for (let pi = ob.firstPart; pi < ob.firstPart + ob.partCount; pi++) {
    const { pos, idx } = partInPrint(m, pi, mat);
    for (let i = 2; i < pos.length; i += 3) if (pos[i] < bedZ) bedZ = pos[i];
    parts.push({ positions: pos, indices: idx });
  }
  const r = checkObject(wasm, parts, { nozzle: profile.nozzle, layer: profile.layer, bridge: profile.bridge, bedZ });
  return { object: oi, bedZ, r };
}

/**
 * The model's own faces (counted from the object's first face) behind some
 * of the checked triangles, for showing them on the model.
 * @param {ModelData} m
 * @param {ObjectChecks} c
 * @param {number[]} faces triangles of the checked solid
 */
export function modelFaces(m, c, faces) {
  const ob = m.objects[c.object];
  const f0 = m.parts[ob.firstPart].firstFace;
  /** @type {number[]} */
  const out = [];
  for (const f of faces) {
    const k = c.r.owner[f], s = c.r.source[f];
    if (k < 0 || s < 0) continue;
    out.push(m.parts[ob.firstPart + k].firstFace - f0 + s);
  }
  return out;
}

/** The part a set of checked triangles belongs to, as a model part number. */
function partOf(/** @type {ModelData} */ m, /** @type {ObjectChecks} */ c, /** @type {number[]} */ faces) {
  const k = ownerOf(c.r, faces);
  return m.objects[c.object].firstPart + Math.max(0, k);
}

/**
 * How much a thin wall can grow, or why it can't.
 * @param {ThinSpot} s
 */
export function thickenPlan(s) {
  const need = Math.max(0, s.target - s.thinnest);
  const room = s.room.filter((r) => r >= need / 2 + 0.4);
  return { need, ok: room.length === 2 || s.room.some((r) => r >= need + 0.4) };
}

/**
 * Thicken thin walls.
 * @param {ModelData} model
 * @param {ObjectChecks} c
 * @param {ThinSpot[]} spots
 * @param {ArrayLike<number>} mat
 * @param {Map<number, Int32Array>} origins
 * @param {(part: number) => boolean} [canEdit] parts that can be changed
 */
export async function thickenInPrint(model, c, spots, mat, origins, canEdit = () => true) {
  return applyByPart(model, c, spots.map((s) => ({ faces: s.sides[0], add: (/** @type {any} */ wasm) => thickenSolid(wasm, c.r.positions, c.r.indices, s, { bedZ: c.bedZ }) })), mat, origins, canEdit);
}

/**
 * Round (or, under a ceiling, fill at 45 degrees) inside corners. A corner
 * whose fill would mostly land in solid part is left alone.
 * @param {ModelData} model
 * @param {ObjectChecks} c
 * @param {Corner[]} corners
 * @param {number} radius
 * @param {ArrayLike<number>} mat
 * @param {Map<number, Int32Array>} origins
 * @param {(part: number) => boolean} [canEdit] parts that can be changed
 */
export async function roundInPrint(model, c, corners, radius, mat, origins, canEdit = () => true) {
  return applyByPart(model, c, corners.map((k) => ({ faces: k.faces, add: (/** @type {any} */ wasm) => cornerFiller(wasm, k, radius, { chamfer: underCeiling(k) }), checkOpen: true })), mat, origins, canEdit);
}

/**
 * Cut a lead-in on a latch hook.
 * @param {ModelData} model
 * @param {ObjectChecks} c
 * @param {LatchArm} arm
 * @param {ArrayLike<number>} mat
 * @param {Map<number, Int32Array>} origins
 * @param {(part: number) => boolean} [canEdit] parts that can be changed
 */
export async function leadInInPrint(model, c, arm, mat, origins, canEdit = () => true) {
  return applyByPart(model, c, [{ faces: arm.faces, cut: (/** @type {any} */ wasm) => leadInCutter(wasm, c.r.positions, c.r.indices, arm) }], mat, origins, canEdit);
}

/**
 * Apply fills and cuts, grouped by the part they belong to, one edit per part.
 * @param {ModelData} model
 * @param {ObjectChecks} c
 * @param {{ faces: number[], add?: (wasm: any) => any, cut?: (wasm: any) => any, checkOpen?: boolean }[]} jobs
 * @param {ArrayLike<number>} mat
 * @param {Map<number, Int32Array>} origins
 * @param {(part: number) => boolean} canEdit
 */
async function applyByPart(model, c, jobs, mat, origins, canEdit) {
  /** @type {Map<number, typeof jobs>} */
  const by = new Map();
  let locked = 0;
  for (const j of jobs) {
    const pi = partOf(model, c, j.faces);
    if (!canEdit(pi)) { locked++; continue; }
    if (!by.has(pi)) by.set(pi, []);
    /** @type {typeof jobs} */ (by.get(pi)).push(j);
  }
  let m = model, o = origins, done = 0, skipped = 0, volumeChange = 0;
  /** @type {number[]} */
  const parts = [];
  for (const [pi, list] of by) {
    const res = await editInPrint(m, pi, mat, o, (wasm, solid) => {
      /** @type {any[]} */
      const adds = [], cuts = [];
      for (const j of list) {
        const s = j.add ? j.add(wasm) : j.cut ? j.cut(wasm) : null;
        if (!s) { skipped++; continue; }
        if (j.checkOpen) {
          const v = s.volume();
          const inside = s.intersect(solid);
          const iv = inside.volume();
          inside.delete();
          if (v <= 0 || iv > 0.35 * v) { s.delete(); skipped++; continue; }
        }
        (j.add ? adds : cuts).push(s);
        done++;
      }
      let out = solid;
      if (adds.length) out = wasm.Manifold.union([out, ...adds]);
      if (cuts.length) {
        const cut = wasm.Manifold.union(cuts);
        const next = out.subtract(cut);
        cut.delete();
        if (out !== solid) out.delete();
        out = next;
      }
      for (const s of [...adds, ...cuts]) s.delete();
      return { solid: out === solid ? solid.translate([0, 0, 0]) : out, info: null };
    });
    m = res.model;
    o = res.origins;
    volumeChange += res.volumeChange;
    parts.push(pi);
  }
  if (!done) throw new Error(locked ? 'this part shares its mesh with other parts in the 3MF, so it can\u2019t be changed here yet.' : 'something sits too close to each spot, so nothing was changed.');
  skipped += locked;
  return { model: m, origins: o, parts, info: { done, skipped }, volumeChange };
}

/**
 * Stretch at a latch arm's root, against the material.
 * @param {LatchArm} arm
 * @param {string} material
 * @param {'once' | 'sometimes' | 'often'} often
 */
export function strainOf(arm, material, often) {
  return armStrain(arm, { material, often, strainTable: LATCH_STRAIN });
}
