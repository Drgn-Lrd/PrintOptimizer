/**
 * Solid edits with Manifold (WebAssembly, Apache-2.0): cut a shape out of
 * one part. Manifold always returns a watertight mesh, and it reports which
 * input triangle each output triangle came from, so paint on the untouched
 * surface can be carried over.
 */

/** @type {Promise<any> | null} */
let loading = null;

/** Load the WebAssembly module once. */
export function loadManifold() {
  loading ??= import('../lib/manifold.js').then(async (mod) => {
    const wasm = await mod.default();
    wasm.setup();
    return wasm;
  });
  return loading;
}

/**
 * @typedef {object} CutResult
 * @property {Float32Array} positions
 * @property {Uint32Array} indices
 * @property {Int32Array} source for each new triangle, the input triangle it came from, or -1 for new surface
 * @property {number} removedVolume mm3
 */

/**
 * Subtract solids from a part.
 * @param {Float32Array} positions the part's vertices
 * @param {Uint32Array} indices the part's triangles (0-based into positions)
 * @param {(wasm: any, part: any) => any[]} makeCutters builds the Manifold solids to remove (it gets the part too, to slice or measure)
 * @returns {Promise<CutResult>}
 */
export async function cutPart(positions, indices, makeCutters) {
  const wasm = await loadManifold();
  const { Manifold, Mesh } = wasm;
  const F = indices.length / 3;
  const faceID = new Uint32Array(F);
  for (let f = 0; f < F; f++) faceID[f] = f;
  const mesh = new Mesh({ numProp: 3, vertProperties: new Float32Array(positions), triVerts: new Uint32Array(indices), faceID });
  mesh.merge();
  /** @type {any[]} */
  const trash = [];
  try {
    const part = new Manifold(mesh).asOriginal();
    trash.push(part);
    const partId = part.originalID();
    const before = part.volume();
    let result = part;
    for (const c of makeCutters(wasm, part)) {
      trash.push(c);
      result = result.subtract(c);
      trash.push(result);
    }
    const out = result.getMesh();
    const n = out.triVerts.length / 3;
    const source = new Int32Array(n).fill(-1);
    for (let r = 0; r < out.runOriginalID.length; r++) {
      if (out.runOriginalID[r] !== partId) continue;
      for (let t = out.runIndex[r] / 3; t < out.runIndex[r + 1] / 3; t++) source[t] = out.faceID[t];
    }
    // Manifold splits vertices where surfaces from different inputs meet; join them
    // again (mergeFromVert -> mergeToVert) so the mesh is connected, then drop unused ones.
    const np = out.numProp;
    const V0 = out.vertProperties.length / np;
    const remap = new Int32Array(V0);
    for (let v = 0; v < V0; v++) remap[v] = v;
    for (let i = 0; i < out.mergeFromVert.length; i++) remap[out.mergeFromVert[i]] = out.mergeToVert[i];
    const tri = new Uint32Array(out.triVerts.length);
    for (let i = 0; i < tri.length; i++) tri[i] = remap[out.triVerts[i]];
    const newIndex = new Int32Array(V0).fill(-1);
    let V = 0;
    for (let i = 0; i < tri.length; i++) {
      const v = tri[i];
      if (newIndex[v] < 0) newIndex[v] = V++;
      tri[i] = newIndex[v];
    }
    const pos = new Float32Array(V * 3);
    for (let v = 0; v < V0; v++) {
      const n = newIndex[v];
      if (n < 0) continue;
      pos[n * 3] = out.vertProperties[v * np];
      pos[n * 3 + 1] = out.vertProperties[v * np + 1];
      pos[n * 3 + 2] = out.vertProperties[v * np + 2];
    }
    return { positions: pos, indices: tri, source, removedVolume: before - result.volume() };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(/not\s*manifold|NotManifold/i.test(msg) ? 'This part has gaps in its mesh, so it can\'t be edited yet.' : msg);
  } finally {
    for (const t of trash) {
      try {
        t.delete();
      } catch {
        /* already freed */
      }
    }
  }
}

/**
 * Run a measurement on a part as a Manifold solid, then free it.
 * @template T
 * @param {Float32Array} positions
 * @param {Uint32Array} indices
 * @param {(wasm: any, part: any) => T} fn
 * @returns {Promise<T>}
 */
export async function withPart(positions, indices, fn) {
  const wasm = await loadManifold();
  const mesh = new wasm.Mesh({ numProp: 3, vertProperties: new Float32Array(positions), triVerts: new Uint32Array(indices) });
  mesh.merge();
  const part = new wasm.Manifold(mesh);
  try {
    return fn(wasm, part);
  } finally {
    part.delete();
  }
}

/**
 * Smallest distance between pairs of parts, for the print-in-place check.
 * Each part is built once. A pair that overlaps or touches reads 0; a pair
 * farther apart than the search length reads the search length.
 * @param {{ positions: Float32Array, indices: Uint32Array }[]} parts
 * @param {[number, number][]} pairs indices into parts
 * @param {number} search mm
 * @returns {Promise<number[]>} one distance per pair; NaN where a part isn't a closed solid
 */
export async function partGaps(parts, pairs, search) {
  const wasm = await loadManifold();
  /** @type {Map<number, any>} */
  const built = new Map();
  const get = (/** @type {number} */ i) => {
    if (built.has(i)) return built.get(i);
    let man = null;
    try {
      const mesh = new wasm.Mesh({ numProp: 3, vertProperties: new Float32Array(parts[i].positions), triVerts: new Uint32Array(parts[i].indices) });
      mesh.merge();
      man = new wasm.Manifold(mesh);
      if (man.status() !== 'NoError' || man.isEmpty()) { man.delete(); man = null; }
    } catch {
      man = null;
    }
    built.set(i, man);
    return man;
  };
  try {
    return pairs.map(([a, b]) => {
      const ma = get(a), mb = get(b);
      return ma && mb ? ma.minGap(mb, search) : NaN;
    });
  } finally {
    for (const m of built.values()) m?.delete();
  }
}
