/**
 * Binary STL writer. Normals are computed from the triangle winding.
 */

/**
 * @param {Float32Array} positions packed xyz
 * @param {Uint32Array} indices three per triangle
 * @param {object} [opts]
 * @param {string} [opts.header] up to 80 ASCII characters
 * @param {number} [opts.firstFace]
 * @param {number} [opts.faceCount]
 * @returns {Uint8Array}
 */
export function writeStl(positions, indices, opts = {}) {
  const f0 = opts.firstFace ?? 0;
  const n = opts.faceCount ?? indices.length / 3 - f0;
  const out = new Uint8Array(84 + n * 50);
  const dv = new DataView(out.buffer);
  const header = (opts.header ?? 'binary STL').slice(0, 80);
  for (let i = 0; i < header.length; i++) out[i] = header.charCodeAt(i) & 0x7f;
  dv.setUint32(80, n, true);
  let o = 84;
  for (let f = f0; f < f0 + n; f++) {
    const a = indices[f * 3] * 3;
    const b = indices[f * 3 + 1] * 3;
    const c = indices[f * 3 + 2] * 3;
    const ux = positions[b] - positions[a], uy = positions[b + 1] - positions[a + 1], uz = positions[b + 2] - positions[a + 2];
    const vx = positions[c] - positions[a], vy = positions[c + 1] - positions[a + 1], vz = positions[c + 2] - positions[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    dv.setFloat32(o, nx, true); dv.setFloat32(o + 4, ny, true); dv.setFloat32(o + 8, nz, true);
    o += 12;
    for (const v of [a, b, c]) {
      dv.setFloat32(o, positions[v], true);
      dv.setFloat32(o + 4, positions[v + 1], true);
      dv.setFloat32(o + 8, positions[v + 2], true);
      o += 12;
    }
    o += 2; // attribute byte count stays 0
  }
  return out;
}
