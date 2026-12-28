/**
 * The feature library on a loaded model: split a part with a joint, or add
 * a feature at a point on a face. Both work in print coordinates (the part
 * as it sits on the bed), so they're shaped for the way it prints.
 */
import { editPart, withPart } from '../../mesh-kit/v0.9.1/src/csg.js';
import { splitPart, addFeature, surfaceHit, sectionAt, latchSize, INSERTS, JOINTS, FEATURES } from '../../mesh-kit/v0.9.1/src/features.js';
import { replacePart } from '../../mesh-kit/v0.9.1/src/model-edit.js';
import { transformPositions, invert12 } from '../../mesh-kit/v0.9.1/src/transform.js';
import { partMesh } from './hole-work.js';

export { latchSize, INSERTS, JOINTS, FEATURES };

/** @typedef {import('../../mesh-kit/v0.9.1/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../../mesh-kit/v0.9.1/src/features.js').SplitOptions} SplitOptions */
/** @typedef {import('../../mesh-kit/v0.9.1/src/features.js').FeatureOptions} FeatureOptions */

/**
 * One part's mesh as it sits on the bed.
 * @param {ModelData} m
 * @param {number} part
 * @param {ArrayLike<number>} mat the object's placement
 */
export function partInPrint(m, part, mat) {
  const { pos, idx } = partMesh(m, part);
  return { pos: transformPositions(mat, pos), idx };
}

/**
 * Bounding box of a part as it sits.
 * @param {ModelData} m
 * @param {number} part
 * @param {ArrayLike<number>} mat
 */
export function partBounds(m, part, mat) {
  const { pos } = partInPrint(m, part, mat);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pos.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (pos[i + k] < min[k]) min[k] = pos[i + k];
      if (pos[i + k] > max[k]) max[k] = pos[i + k];
    }
  }
  return { min, max };
}

/**
 * A point on one side of a part, for placing a feature without the 3D view:
 * look at the part from that side and take the first surface the line of
 * sight meets.
 * @param {ModelData} m
 * @param {number} part
 * @param {ArrayLike<number>} mat
 * @param {'+x' | '-x' | '+y' | '-y' | '+z' | '-z'} side the side faced, in print directions (+z is the top)
 * @param {number} u across the side, 0 to 1
 * @param {number} v up the side (or along it, for the top and bottom), 0 to 1
 * @returns {{ point: number[], normal: number[] } | null}
 */
export function pointOnSide(m, part, mat, side, u, v) {
  const { pos, idx } = partInPrint(m, part, mat);
  const b = partBounds(m, part, mat);
  const axis = side[1] === 'x' ? 0 : side[1] === 'y' ? 1 : 2;
  const sign = side[0] === '+' ? 1 : -1;
  // the two directions across the side
  const [a1, a2] = axis === 0 ? [1, 2] : axis === 1 ? [0, 2] : [0, 1];
  const d = [0, 0, 0];
  d[axis] = -sign;
  // if the line of sight goes through a hole or past an edge, try the nearest spots around it
  /** @type {number[][]} */
  const tries = [];
  for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) tries.push([i / 10, j / 10]);
  tries.sort((a, c) => Math.hypot(a[0] - u, a[1] - v) - Math.hypot(c[0] - u, c[1] - v));
  for (const [uu, vv] of [[u, v], ...tries]) {
    const o = [0, 0, 0];
    o[a1] = b.min[a1] + uu * (b.max[a1] - b.min[a1]);
    o[a2] = b.min[a2] + vv * (b.max[a2] - b.min[a2]);
    o[axis] = sign > 0 ? b.max[axis] + 10 : b.min[axis] - 10;
    const hit = surfaceHit(pos, idx, o, d);
    if (hit) return { point: hit.point, normal: hit.normal };
  }
  return null;
}

/**
 * The cut face where a split would go, for the readout before cutting.
 * @param {ModelData} m
 * @param {number} part
 * @param {ArrayLike<number>} mat
 * @param {'x' | 'y' | 'z'} axis
 * @param {number} at
 * @returns {Promise<{ long: number, short: number, area: number }>}
 */
export async function cutFace(m, part, mat, axis, at) {
  const { pos, idx } = partInPrint(m, part, mat);
  return withPart(pos, idx, (wasm, solid) => {
    const s = sectionAt(wasm, solid, axis, at);
    const b = s.bounds;
    const w = b.max[0] - b.min[0], h = b.max[1] - b.min[1];
    const out = { long: s.area > 0 ? Math.max(w, h) : 0, short: s.area > 0 ? Math.min(w, h) : 0, area: s.area };
    s.part.delete();
    s.cs.delete();
    return out;
  });
}

/**
 * Edit one part in print coordinates and put the result back in the model.
 * @param {ModelData} model
 * @param {number} pi
 * @param {ArrayLike<number>} mat
 * @param {Map<number, Int32Array>} origins
 * @param {(wasm: any, solid: any, pos: Float32Array, idx: Uint32Array) => { solid: any, info: any }} fn
 */
export async function editInPrint(model, pi, mat, origins, fn) {
  const { pos, idx } = partInPrint(model, pi, mat);
  /** @type {any} */
  let info = null;
  const res = await editPart(pos, idx, (wasm, solid) => {
    const r = fn(wasm, solid, pos, idx);
    info = r.info;
    return r.solid;
  });
  const before = origins.get(pi) ?? identity(model.parts[pi].faceCount);
  const orig = new Int32Array(res.source.length);
  for (let t = 0; t < orig.length; t++) orig[t] = res.source[t] >= 0 ? before[res.source[t]] : -1;
  const next = new Map(origins);
  next.set(pi, orig);
  const back = transformPositions(invert12(mat), res.positions);
  return { model: replacePart(model, pi, back, res.indices, res.source), origins: next, parts: [pi], info, volumeChange: res.volumeChange };
}

/** @param {number} n */
function identity(n) {
  const a = new Int32Array(n);
  for (let i = 0; i < n; i++) a[i] = i;
  return a;
}

/**
 * Split a part with a joint.
 * @param {ModelData} model
 * @param {number} part
 * @param {ArrayLike<number>} mat
 * @param {SplitOptions} o
 * @param {Map<number, Int32Array>} origins
 */
export function splitInPrint(model, part, mat, o, origins) {
  return editInPrint(model, part, mat, origins, (wasm, solid) => splitPart(wasm, solid, o));
}

/**
 * Add a feature at a point.
 * @param {ModelData} model
 * @param {number} part
 * @param {ArrayLike<number>} mat
 * @param {FeatureOptions} o
 * @param {Map<number, Int32Array>} origins
 */
export function featureInPrint(model, part, mat, o, origins) {
  return editInPrint(model, part, mat, origins, (wasm, solid, pos, idx) => addFeature(wasm, solid, pos, idx, o));
}

/** Name of a side of the part, in print terms. */
export const SIDES = /** @type {const} */ ({
  '+z': 'Top',
  '-z': 'Bottom',
  '-y': 'Front',
  '+y': 'Back',
  '-x': 'Left',
  '+x': 'Right',
});
