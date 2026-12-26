/**
 * Where each object sits on the bed. Every object has one extra transform
 * (a 3MF 12-value matrix, row-vector form) applied on top of the positions
 * the loader produced. Orientation changes only ever touch this transform,
 * so the mesh, its paint and every other 3MF entry stay exactly as loaded.
 */
import { IDENTITY12, mul12, translation12, rotationBetween, axisAngle, apply12, transformPositions } from '../../mesh-kit/v0.7.1/src/transform.js';

/** @typedef {import('../../mesh-kit/v0.7.1/src/model-data.js').ModelData} ModelData */
/** @typedef {number[]} Mat12 */

/**
 * @typedef {object} ObjectRange
 * @property {number} v0
 * @property {number} v1
 * @property {number} f0
 * @property {number} f1
 */

/**
 * Vertex and face ranges of every object (parts of an object are contiguous).
 * @param {ModelData} model
 * @returns {ObjectRange[]}
 */
export function objectRanges(model) {
  return model.objects.map((o) => {
    const first = model.parts[o.firstPart];
    const last = model.parts[o.firstPart + o.partCount - 1];
    return { v0: first.firstVertex, v1: last.firstVertex + last.vertexCount, f0: first.firstFace, f1: last.firstFace + last.faceCount };
  });
}

/**
 * @param {ArrayLike<number>} m
 * @returns {boolean}
 */
export function isIdentity12(m) {
  for (let i = 0; i < 12; i++) if (Math.abs(m[i] - IDENTITY12[i]) > 1e-9) return false;
  return true;
}

/**
 * Bounding box of one object's vertices under a transform.
 * @param {Float32Array} positions
 * @param {ObjectRange} r
 * @param {ArrayLike<number>} m
 * @returns {{ min: number[], max: number[] }}
 */
export function boundsOf(positions, r, m) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const p = [0, 0, 0];
  for (let v = r.v0; v < r.v1; v++) {
    apply12(m, positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2], p);
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max };
}

export class Placement {
  /**
   * @param {ModelData} model
   * @param {{ bedX: number, bedY: number }} bed bed size in mm
   */
  constructor(model, bed) {
    this.model = model;
    this.ranges = objectRanges(model);
    /** @type {Mat12[]} */
    this.mats = this.ranges.map(() => [...IDENTITY12]);
    if (model.format === '3mf') {
      // Slicers set every object down on the bed when they open a project, so do the same here.
      this.ranges.forEach((r, i) => {
        const b = boundsOf(model.positions, r, IDENTITY12);
        if (Math.abs(b.min[2]) > 1e-4) this.mats[i] = translation12(0, 0, -b.min[2]);
      });
    }
    if (model.format === 'stl') {
      // An STL has no placement of its own: center it on the bed and set it down.
      this.ranges.forEach((r, i) => {
        const b = boundsOf(model.positions, r, IDENTITY12);
        this.mats[i] = translation12(bed.bedX / 2 - (b.min[0] + b.max[0]) / 2, bed.bedY / 2 - (b.min[1] + b.max[1]) / 2, -b.min[2]);
      });
    }
    /** @type {Mat12[]} */
    this.initial = this.mats.map((m) => [...m]);
  }

  /**
   * The same placement for an edited copy of the model (same objects, new
   * meshes), so a part keeps its orientation when its holes are reshaped.
   * @param {ModelData} model
   * @returns {Placement}
   */
  withModel(model) {
    const next = Object.create(Placement.prototype);
    next.model = model;
    next.ranges = objectRanges(model);
    next.mats = this.mats.map((m) => [...m]);
    next.initial = this.initial.map((m) => [...m]);
    return next;
  }

  /** @param {number} i @returns {{ min: number[], max: number[] }} */
  bounds(i) {
    return boundsOf(this.model.positions, this.ranges[i], this.mats[i]);
  }

  /**
   * Apply a rotation (row-vector Mat12, no translation) to object i about its
   * own center, then set it back down on the bed.
   * @param {number} i
   * @param {Mat12} rot
   */
  rotate(i, rot) {
    const b = this.bounds(i);
    const c = [0, 1, 2].map((k) => (b.min[k] + b.max[k]) / 2);
    let m = mul12(this.mats[i], mul12(translation12(-c[0], -c[1], -c[2]), mul12(rot, translation12(c[0], c[1], c[2]))));
    const nb = boundsOf(this.model.positions, this.ranges[i], m);
    m = mul12(m, translation12(0, 0, -nb.min[2]));
    this.mats[i] = m;
  }

  /**
   * Turn object i so that a direction (in current world space) points at the bed.
   * @param {number} i
   * @param {number[]} down unit vector
   */
  layFlat(i, down) {
    this.rotate(i, rotationBetween(down, [0, 0, -1]));
  }

  /**
   * Turn a direction given in the object's loaded coordinates (as orientation
   * suggestions are) so it points at the bed.
   * @param {number} i
   * @param {number[]} down unit vector in loaded coordinates
   */
  layFlatLoaded(i, down) {
    // Reset rotation but keep the object's center where it is now.
    const before = this.bounds(i);
    const cx = (before.min[0] + before.max[0]) / 2;
    const cy = (before.min[1] + before.max[1]) / 2;
    this.mats[i] = [...this.initial[i]];
    // Initial transforms are translations only, so the direction is unchanged by them.
    this.rotate(i, rotationBetween(down, [0, 0, -1]));
    const after = this.bounds(i);
    this.mats[i] = mul12(this.mats[i], translation12(cx - (after.min[0] + after.max[0]) / 2, cy - (after.min[1] + after.max[1]) / 2, 0));
  }

  /**
   * Set object i to a rotation of its loaded pose (3MF row-vector form, no
   * translation), keeping it where it is on the bed and setting it down.
   * @param {number} i
   * @param {Mat12} rot
   */
  setRotation(i, rot) {
    const before = this.bounds(i);
    const cx = (before.min[0] + before.max[0]) / 2;
    const cy = (before.min[1] + before.max[1]) / 2;
    this.mats[i] = [...this.initial[i]];
    this.rotate(i, rot);
    const after = this.bounds(i);
    this.mats[i] = mul12(this.mats[i], translation12(cx - (after.min[0] + after.max[0]) / 2, cy - (after.min[1] + after.max[1]) / 2, 0));
  }

  /**
   * @param {number} i
   * @param {number[]} axis unit vector
   * @param {number} degrees
   */
  turn(i, axis, degrees) {
    this.rotate(i, axisAngle(axis, (degrees * Math.PI) / 180));
  }

  /** @param {number} i */
  reset(i) {
    this.mats[i] = [...this.initial[i]];
  }

  /** @param {number} i @returns {boolean} */
  changed(i) {
    const a = this.mats[i];
    const b = this.initial[i];
    for (let k = 0; k < 12; k++) if (Math.abs(a[k] - b[k]) > 1e-9) return true;
    return false;
  }

  /** @returns {boolean} */
  anyChanged() {
    return this.mats.some((_, i) => this.changed(i));
  }

  /**
   * All positions with each object's placement applied.
   * @returns {Float32Array}
   */
  worldPositions() {
    const out = new Float32Array(this.model.positions.length);
    this.ranges.forEach((r, i) => {
      out.set(transformPositions(this.mats[i], this.model.positions, r.v0, r.v1), r.v0 * 3);
    });
    return out;
  }

  /**
   * Positions as a 3MF export will hold them: objects that weren't turned keep
   * the file's own placement, so a 3MF that wasn't changed comes back as it was.
   * @returns {Float32Array}
   */
  exportPositions() {
    if (this.model.format !== '3mf') return this.worldPositions();
    const out = new Float32Array(this.model.positions);
    this.ranges.forEach((r, i) => {
      if (this.changed(i)) out.set(transformPositions(this.mats[i], this.model.positions, r.v0, r.v1), r.v0 * 3);
    });
    return out;
  }

  /**
   * New build-item transforms for the objects that moved, for a 3MF export.
   * The loaded positions are local * itemTransform, so the new item transform
   * is itemTransform followed by the placement.
   * @returns {Map<number, Mat12>}
   */
  buildTransforms() {
    /** @type {Map<number, Mat12>} */
    const out = new Map();
    this.model.objects.forEach((o, i) => {
      if (!this.changed(i) || o.buildItem === undefined || !o.transform) return;
      out.set(o.buildItem, mul12(o.transform, this.mats[i]));
    });
    return out;
  }
}
