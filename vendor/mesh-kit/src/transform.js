/**
 * Affine transforms in 3MF's 12-value form (row-vector convention):
 *   [m00 m01 m02  m10 m11 m12  m20 m21 m22  m30 m31 m32]
 * A point p transforms as p' = p * M, so the first three rows are the
 * rotation/scale and the last row is the translation.
 *
 * "Column" matrices below are 4x4 arrays in three.js Matrix4.elements order
 * (column-major storage, p' = M * p). The two forms are linked simply:
 * the 12 values are elements 0,1,2, 4,5,6, 8,9,10, 12,13,14.
 */

/** @typedef {number[]} Mat12 */

export const IDENTITY12 = Object.freeze([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);

/**
 * Apply a first, then b.
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {Mat12}
 */
export function mul12(a, b) {
  /** @type {Mat12} */
  const r = new Array(12);
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 3; j++) {
      let s = i === 3 ? b[9 + j] : 0;
      for (let k = 0; k < 3; k++) s += a[i * 3 + k] * b[k * 3 + j];
      r[i * 3 + j] = s;
    }
  }
  return r;
}

/**
 * @param {ArrayLike<number>} e three.js Matrix4.elements
 * @returns {Mat12}
 */
export function fromColumn4(e) {
  return [e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10], e[12], e[13], e[14]];
}

/**
 * @param {ArrayLike<number>} m
 * @returns {number[]} three.js Matrix4.elements
 */
export function toColumn4(m) {
  return [m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0, m[9], m[10], m[11], 1];
}

/**
 * Transform one point.
 * @param {ArrayLike<number>} m
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @param {number[] | Float32Array} out
 * @param {number} [o]
 */
export function apply12(m, x, y, z, out, o = 0) {
  out[o] = x * m[0] + y * m[3] + z * m[6] + m[9];
  out[o + 1] = x * m[1] + y * m[4] + z * m[7] + m[10];
  out[o + 2] = x * m[2] + y * m[5] + z * m[8] + m[11];
}

/**
 * Transform a packed xyz array into a new Float32Array.
 * @param {ArrayLike<number>} m
 * @param {Float32Array} positions
 * @param {number} [start] first vertex
 * @param {number} [end] one past the last vertex
 * @returns {Float32Array}
 */
export function transformPositions(m, positions, start = 0, end = positions.length / 3) {
  const out = new Float32Array((end - start) * 3);
  for (let v = start, o = 0; v < end; v++, o += 3) apply12(m, positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2], out, o);
  return out;
}

/**
 * Format for a 3MF transform attribute (shortest exact-ish decimals).
 * @param {ArrayLike<number>} m
 * @returns {string}
 */
export function format12(m) {
  return Array.from(m, (v) => {
    if (Math.abs(v) < 1e-12) return '0';
    const s = Number(v.toPrecision(10)).toString();
    return s === '-0' ? '0' : s;
  }).join(' ');
}

/**
 * Rotation (3x3, row-vector Mat12 with zero translation) that turns
 * direction n onto direction t. Both must be unit length.
 * @param {number[]} n
 * @param {number[]} t
 * @returns {Mat12}
 */
export function rotationBetween(n, t) {
  const [ax, ay, az] = n;
  const [bx, by, bz] = t;
  const c = ax * bx + ay * by + az * bz;
  let kx = ay * bz - az * by;
  let ky = az * bx - ax * bz;
  let kz = ax * by - ay * bx;
  const s = Math.hypot(kx, ky, kz);
  if (s < 1e-9) {
    if (c > 0) return [...IDENTITY12];
    // 180 degrees: rotate about any axis perpendicular to n
    const p = Math.abs(ax) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    kx = ay * p[2] - az * p[1];
    ky = az * p[0] - ax * p[2];
    kz = ax * p[1] - ay * p[0];
    const l = Math.hypot(kx, ky, kz);
    return axisAngle([kx / l, ky / l, kz / l], Math.PI);
  }
  return axisAngle([kx / s, ky / s, kz / s], Math.atan2(s, c));
}

/**
 * Rotation about a unit axis by an angle (radians), as a row-vector Mat12.
 * @param {number[]} axis
 * @param {number} angle
 * @returns {Mat12}
 */
export function axisAngle(axis, angle) {
  const [x, y, z] = axis;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  // Column-vector rotation matrix R; row-vector form is its transpose.
  const r00 = t * x * x + c, r01 = t * x * y - s * z, r02 = t * x * z + s * y;
  const r10 = t * x * y + s * z, r11 = t * y * y + c, r12 = t * y * z - s * x;
  const r20 = t * x * z - s * y, r21 = t * y * z + s * x, r22 = t * z * z + c;
  return [r00, r10, r20, r01, r11, r21, r02, r12, r22, 0, 0, 0];
}

/**
 * Translation as a Mat12.
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @returns {Mat12}
 */
export function translation12(x, y, z) {
  return [1, 0, 0, 0, 1, 0, 0, 0, 1, x, y, z];
}

/**
 * Inverse of an affine Mat12.
 * @param {ArrayLike<number>} m
 * @returns {Mat12}
 */
export function invert12(m) {
  const [a, b, c, d, e, f, g, h, i] = [m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]];
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-15) throw new Error('Transform cannot be inverted.');
  const k = 1 / det;
  const r = [
    A * k, -(b * i - c * h) * k, (b * f - c * e) * k,
    B * k, (a * i - c * g) * k, -(a * f - c * d) * k,
    C * k, -(a * h - b * g) * k, (a * e - b * d) * k,
  ];
  const tx = m[9], ty = m[10], tz = m[11];
  return [...r, -(tx * r[0] + ty * r[3] + tz * r[6]), -(tx * r[1] + ty * r[4] + tz * r[7]), -(tx * r[2] + ty * r[5] + tz * r[8])];
}
