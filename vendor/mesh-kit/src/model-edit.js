/**
 * Replace one part's mesh inside a loaded model, carrying each surviving
 * triangle's paint across. Returns a new model; the old one is untouched,
 * which makes undo a matter of keeping the old one.
 */
import { SUBDIV } from './model-data.js';

/** @typedef {import('./model-data.js').ModelData} ModelData */

/**
 * @param {ModelData} model
 * @param {number} partIndex
 * @param {Float32Array} positions new vertices, in the model's loaded coordinates
 * @param {Uint32Array} indices new triangles, 0-based into positions
 * @param {Int32Array} source per new triangle: the part's old triangle (0-based within the part) or -1
 * @returns {ModelData}
 */
export function replacePart(model, partIndex, positions, indices, source) {
  const p = model.parts[partIndex];
  const oldF = p.faceCount, oldV = p.vertexCount;
  const newF = indices.length / 3, newV = positions.length / 3;
  const dF = newF - oldF, dV = newV - oldV;
  const F = model.indices.length / 3 + dF;
  const V = model.positions.length / 3 + dV;
  const pos = new Float32Array(V * 3);
  pos.set(model.positions.subarray(0, p.firstVertex * 3), 0);
  pos.set(positions, p.firstVertex * 3);
  pos.set(model.positions.subarray((p.firstVertex + oldV) * 3), (p.firstVertex + newV) * 3);
  const idx = new Uint32Array(F * 3);
  idx.set(model.indices.subarray(0, p.firstFace * 3), 0);
  for (let i = 0; i < indices.length; i++) idx[p.firstFace * 3 + i] = indices[i] + p.firstVertex;
  const tail = model.indices.subarray((p.firstFace + oldF) * 3);
  for (let i = 0; i < tail.length; i++) {
    const v = tail[i];
    idx[(p.firstFace + newF) * 3 + i] = v >= p.firstVertex + oldV ? v + dV : v;
  }
  const faceState = new Uint8Array(F);
  faceState.set(model.faceState.subarray(0, p.firstFace), 0);
  faceState.set(model.faceState.subarray(p.firstFace + oldF), p.firstFace + newF);
  /** @type {Map<number, string>} */
  const subdiv = new Map();
  for (const [f, s] of model.subdiv) {
    if (f < p.firstFace) subdiv.set(f, s);
    else if (f >= p.firstFace + oldF) subdiv.set(f + dF, s);
  }
  let painted = 0;
  for (let t = 0; t < newF; t++) {
    const s = source[t];
    if (s < 0) continue;
    const st = model.faceState[p.firstFace + s];
    faceState[p.firstFace + t] = st;
    if (st === SUBDIV) {
      const str = model.subdiv.get(p.firstFace + s);
      if (str) subdiv.set(p.firstFace + t, str);
    }
  }
  for (let f = 0; f < F; f++) if (faceState[f]) painted++;
  const parts = model.parts.map((q, i) => {
    if (i < partIndex) return q;
    if (i === partIndex) return { ...q, faceCount: newF, vertexCount: newV };
    return { ...q, firstFace: q.firstFace + dF, firstVertex: q.firstVertex + dV };
  });
  return {
    ...model,
    positions: pos,
    indices: idx,
    faceState,
    subdiv,
    parts,
    stats: { ...model.stats, faces: F, vertices: V, paintedFaces: painted, subdividedFaces: subdiv.size },
  };
}
