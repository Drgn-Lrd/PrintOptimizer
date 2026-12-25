/**
 * Fits and clearances: how much bigger a hole must be than the pin that goes
 * in it, for each kind of fit and each filament; pins already sitting inside
 * holes (print-in-place joints) and whether they have room to break free;
 * chamfered pin tips; and the calibration print that tunes the gap table to
 * one printer and one spool.
 *
 * Gaps are diametral (hole diameter minus pin diameter), measured on upright
 * holes, except `fuse`, which is the smallest distance between two surfaces
 * printed side by side that still come apart after printing.
 */

/** @typedef {import('./holes.js').Hole} Hole */
import { printedBolt, printedNut } from './hardware.js';

/** @typedef {'press' | 'snug' | 'slide' | 'turn'} FitKind */

/**
 * @typedef {object} GapSet
 * @property {number} press pushed in hard, holds without glue
 * @property {number} snug goes in by hand, stays put
 * @property {number} slide slides in and out with little play
 * @property {number} turn turns freely (hinges, axles)
 * @property {number} fuse distance between surfaces printed together that still separate
 * @property {number} thread diametral clearance between a printed bolt and nut, shared between them
 */

/** @type {{ id: FitKind, label: string, detail: string }[]} */
export const FITS = [
  { id: 'press', label: 'Press fit', detail: 'Pushed in hard; holds without glue.' },
  { id: 'snug', label: 'Snug', detail: 'Goes in by hand and stays where you put it.' },
  { id: 'slide', label: 'Sliding', detail: 'Slides in and out with little play.' },
  { id: 'turn', label: 'Turning', detail: 'Turns freely, for hinges and axles.' },
];

/**
 * Starting gaps for a 0.4 mm nozzle at 0.2 mm layers, mm. These are common
 * community starting points, not measurements of any one printer; the
 * calibration print replaces them. TPU stretches, so its tightest fit is a
 * stretch fit with the hole smaller than the pin.
 * @type {Record<string, GapSet>}
 */
export const DEFAULT_GAPS = {
  PLA: { press: 0.05, snug: 0.15, slide: 0.25, turn: 0.35, fuse: 0.3, thread: 0.4 },
  PETG: { press: 0.1, snug: 0.2, slide: 0.3, turn: 0.45, fuse: 0.4, thread: 0.5 },
  'ASA-CF': { press: 0.1, snug: 0.2, slide: 0.3, turn: 0.4, fuse: 0.35, thread: 0.45 },
  TPU: { press: -0.2, snug: 0, slide: 0.2, turn: 0.4, fuse: 0.5, thread: 0.5 },
};

/**
 * The name of a fit for one material.
 * @param {string} material
 * @param {FitKind} fit
 */
export function fitLabel(material, fit) {
  if (material === 'TPU' && fit === 'press') return 'Stretch fit';
  return FITS.find((f) => f.id === fit)?.label ?? fit;
}

/**
 * Hole diameter for a pin and a gap, to 0.01 mm.
 * @param {number} pinDiameter
 * @param {number} gap
 */
export function holeDiameterFor(pinDiameter, gap) {
  return Math.round((pinDiameter + gap) * 100) / 100;
}

/**
 * Which listed fit a measured gap is closest to.
 * @param {number} gap diametral
 * @param {GapSet} gaps
 * @returns {FitKind | 'tight' | 'loose'}
 */
export function fitOfGap(gap, gaps) {
  if (gap < gaps.press - 0.04) return 'tight';
  if (gap > gaps.turn + 0.25) return 'loose';
  /** @type {FitKind} */
  let best = 'press';
  for (const f of FITS) if (Math.abs(gap - gaps[f.id]) < Math.abs(gap - gaps[best])) best = f.id;
  return best;
}

/**
 * @typedef {object} PlacedFeature
 * @property {number} part
 * @property {Hole} hole kind 'hole' or 'pin', in one shared set of coordinates
 */

/**
 * @typedef {object} Joint
 * @property {PlacedFeature} pin
 * @property {PlacedFeature} hole
 * @property {number} gap diametral, mm
 * @property {number} radial distance between pin and hole wall, mm
 * @property {number} overlap length of pin inside the hole, mm
 */

/**
 * Pins that sit inside holes: the same axis, overlapping along it, and the
 * pin smaller than the hole. The pin may be another part or a separate shell
 * of the same mesh (a print-in-place model saved as one body). These print
 * together, so the gap between them decides whether the joint breaks free.
 * @param {PlacedFeature[]} pins
 * @param {PlacedFeature[]} holes
 * @returns {Joint[]}
 */
export function findJoints(pins, holes) {
  /** @type {Joint[]} */
  const out = [];
  for (const p of pins) {
    for (const h of holes) {
      const a = h.hole.axis, b = p.hole.axis;
      const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
      if (Math.abs(dot) < 0.995) continue;
      const rp = p.hole.radius, rh = h.hole.radius;
      if (rp >= rh + 0.02 || rh - rp > Math.max(1.5, rh * 0.5)) continue;
      // distance from the pin's center to the hole's axis line
      const d = [p.hole.center[0] - h.hole.center[0], p.hole.center[1] - h.hole.center[1], p.hole.center[2] - h.hole.center[2]];
      const along = d[0] * a[0] + d[1] * a[1] + d[2] * a[2];
      const off = Math.hypot(d[0] - along * a[0], d[1] - along * a[1], d[2] - along * a[2]);
      if (off > Math.max(0.15, rh * 0.15)) continue;
      const lo = Math.max(-h.hole.length / 2, along - p.hole.length / 2);
      const hi = Math.min(h.hole.length / 2, along + p.hole.length / 2);
      const overlap = hi - lo;
      if (overlap < 0.2) continue;
      out.push({ pin: p, hole: h, gap: Math.max(0, 2 * (rh - rp)), radial: Math.max(0, rh - rp), overlap });
    }
  }
  return out;
}

/**
 * A 45 degree chamfer on each free end of a pin, so it finds its hole.
 * @param {any} wasm Manifold module
 * @param {Hole} pin kind 'pin', in the part's coordinates
 * @param {object} o
 * @param {number} o.size chamfer depth, mm
 * @param {boolean[]} o.freeEnds [start, end] along the axis: ends that stand in air
 * @returns {any[]} Manifold solids to cut
 */
export function pinTipCutters(wasm, pin, o) {
  const { CrossSection, Manifold } = wasm;
  const r = pin.radius;
  const s = Math.min(o.size, r * 0.6, pin.length * 0.4);
  if (s <= 0) return [];
  /** @type {any[]} */
  const out = [];
  for (const end of [0, 1]) {
    if (!o.freeEnds[end]) continue;
    const sign = end === 1 ? 1 : -1;
    const z = pin.axis.map((v) => v * sign);
    const tip = pin.center.map((c, k) => c + (sign * pin.length) / 2 * pin.axis[k]);
    // profile in (radius, height), height 0 at the tip and negative into the pin
    const e = 0.3;
    const cs = new CrossSection([[[r - s - e, e], [r + e, -s - e], [r + e, e]]]);
    const ring = Manifold.revolve(cs, 96);
    cs.delete();
    const t = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    const tz = t[0] * z[0] + t[1] * z[1] + t[2] * z[2];
    const x = [t[0] - tz * z[0], t[1] - tz * z[1], t[2] - tz * z[2]];
    const xl = Math.hypot(x[0], x[1], x[2]);
    for (let k = 0; k < 3; k++) x[k] /= xl;
    const y = [z[1] * x[2] - z[2] * x[1], z[2] * x[0] - z[0] * x[2], z[0] * x[1] - z[1] * x[0]];
    out.push(ring.transform([x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, z[0], z[1], z[2], 0, tip[0], tip[1], tip[2], 1]));
    ring.delete();
  }
  return out;
}

/**
 * A round cutter that opens a hole to a new diameter along its whole length.
 * @param {any} wasm
 * @param {Hole} hole in the part's coordinates
 * @param {number} radius new radius
 * @param {boolean[]} openEnds ends that open to air (the cutter runs past them)
 * @param {number} [keep] radius left uncut in the middle (a pin sitting in the hole)
 * @returns {any}
 */
export function widenCutter(wasm, hole, radius, openEnds, keep = 0) {
  const { Manifold } = wasm;
  const ext = 0.6;
  const e0 = openEnds[0] ? ext : 0;
  const e1 = openEnds[1] ? ext : 0;
  const len = hole.length + e0 + e1;
  const a = hole.axis;
  const t = Math.abs(a[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const ta = t[0] * a[0] + t[1] * a[1] + t[2] * a[2];
  const x = [t[0] - ta * a[0], t[1] - ta * a[1], t[2] - ta * a[2]];
  const xl = Math.hypot(x[0], x[1], x[2]);
  for (let k = 0; k < 3; k++) x[k] /= xl;
  const y = [a[1] * x[2] - a[2] * x[1], a[2] * x[0] - a[0] * x[2], a[0] * x[1] - a[1] * x[0]];
  const start = hole.center.map((c, k) => c - (hole.length / 2 + e0) * a[k]);
  let cyl = Manifold.cylinder(len, radius, radius, 128);
  if (keep > 0) cyl = keepCore(wasm, cyl, keep, len);
  const placed = cyl.transform([x[0], x[1], x[2], 0, y[0], y[1], y[2], 0, a[0], a[1], a[2], 0, start[0], start[1], start[2], 1]);
  cyl.delete();
  return placed;
}

/**
 * Take a core out of a cutter (in its own frame, axis along z from 0 to len),
 * so a pin sitting in the hole is left alone.
 * @param {any} wasm
 * @param {any} cutter deleted
 * @param {number} keep core radius
 * @param {number} len
 */
export function keepCore(wasm, cutter, keep, len) {
  const core = wasm.Manifold.cylinder(len + 40, keep, keep, 128).translate([0, 0, -20]);
  const out = cutter.subtract(core);
  core.delete();
  cutter.delete();
  return out;
}

// ---------- calibration print ----------

/** Seven-segment strokes, as [x0, y0, x1, y1] in a 1 x 1 box scaled later. */
const SEGMENTS = {
  a: [0, 1, 1, 1], b: [1, 0.5, 1, 1], c: [1, 0, 1, 0.5], d: [0, 0, 1, 0], e: [0, 0, 0, 0.5], f: [0, 0.5, 0, 1], g: [0, 0.5, 1, 0.5],
};
/** @type {Record<string, string>} */
const DIGITS = { 0: 'abcdef', 1: 'bc', 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg', '-': 'g' };

/**
 * Outline polygons for a short label in seven-segment digits, centered on
 * (cx, cy). Only digits and a minus sign.
 * @param {string} text
 * @param {number} cx
 * @param {number} cy
 * @param {number} h character height, mm
 * @returns {number[][][]} counter-clockwise rectangles (overlaps union under the positive fill rule)
 */
export function labelPolygons(text, cx, cy, h) {
  const w = h * 0.55;
  const s = Math.max(0.45, h * 0.17);
  const gap = s * 1.2;
  const total = text.length * w + (text.length - 1) * gap;
  /** @type {number[][][]} */
  const polys = [];
  let x0 = cx - total / 2;
  for (const ch of text) {
    for (const seg of DIGITS[ch] ?? '') {
      const [a, b, c, d] = SEGMENTS[/** @type {keyof typeof SEGMENTS} */ (seg)];
      const xa = x0 + a * (w - s), ya = cy - h / 2 + b * (h - s);
      const xb = x0 + c * (w - s) + s, yb = cy - h / 2 + d * (h - s) + s;
      polys.push([[xa, ya], [xb, ya], [xb, yb], [xa, yb]]);
    }
    x0 += w + gap;
  }
  return polys;
}

/**
 * Engraving cutter for a label on a flat top face.
 * @param {any} wasm
 * @param {string} text
 * @param {number} cx
 * @param {number} cy
 * @param {number} top z of the face
 * @param {number} h character height
 * @param {number} depth
 */
function engrave(wasm, text, cx, cy, top, h, depth) {
  const cs = new wasm.CrossSection(labelPolygons(text, cx, cy, h), 'Positive');
  const m = cs.extrude(depth + 0.2);
  cs.delete();
  const out = m.translate([0, 0, top - depth]);
  m.delete();
  return out;
}

/** @param {any} man */
function soupOf(man) {
  const mesh = man.getMesh();
  const n = mesh.numProp;
  const V = mesh.vertProperties.length / n;
  const positions = new Float32Array(V * 3);
  for (let i = 0; i < V; i++) {
    positions[i * 3] = mesh.vertProperties[i * n];
    positions[i * 3 + 1] = mesh.vertProperties[i * n + 1];
    positions[i * 3 + 2] = mesh.vertProperties[i * n + 2];
  }
  return { positions, indices: new Uint32Array(mesh.triVerts) };
}

/**
 * Gaps the calibration bar tests, diametral mm.
 * @param {string} material
 * @returns {number[]}
 */
export function calibrationHoleGaps(material) {
  const out = [];
  if (material === 'TPU') for (let g = -30; g <= 40; g += 10) out.push(g / 100);
  else for (let g = -5; g <= 50; g += 5) out.push(g / 100);
  return out;
}

/** Gaps the turning rings test: distance across the 45 degree faces, mm. */
export const RING_GAPS = [0.2, 0.25, 0.3, 0.4, 0.5];

/** Label for a gap in hundredths of a millimeter. */
export function gapLabel(/** @type {number} */ g) {
  return String(Math.round(g * 100));
}

/**
 * @typedef {object} CalibrationPlate
 * @property {{ name: string, positions: Float32Array, indices: Uint32Array }[]} objects
 * @property {number[]} holeGaps diametral gap of each hole on the bar, left to right
 * @property {number[]} ringGaps gap of each turning ring, left to right
 * @property {number} pinDiameter
 * @property {string[]} threads sizes of the test bolts and nuts
 */

/**
 * The fit test print: a bar of upright holes, each a little bigger than the
 * test pin and labeled with its gap in hundredths of a millimeter; the test
 * pin; and a row of discs printed inside rings with a 45 degree groove, which
 * show the smallest gap that still breaks free after printing.
 * @param {any} wasm Manifold module
 * @param {object} [o]
 * @param {string} [o.material]
 * @param {number} [o.pinDiameter] mm (default 6)
 * @param {number[]} [o.holeGaps]
 * @param {number[]} [o.ringGaps]
 * @param {string[]} [o.threads] printed bolt and nut sizes to add (default M6 and M8; none for TPU)
 * @param {number} [o.threadClearance] diametral, mm (default 0.4)
 * @returns {CalibrationPlate}
 */
export function calibrationPlate(wasm, o = {}) {
  const { Manifold, CrossSection } = wasm;
  const pinD = o.pinDiameter ?? 6;
  const holeGaps = o.holeGaps ?? calibrationHoleGaps(o.material ?? 'PLA');
  const ringGaps = o.ringGaps ?? RING_GAPS;
  const pitch = pinD + 3.5;
  const barT = 4;
  const barW = pinD + 11;
  const barL = holeGaps.length * pitch + 4;
  const holeY = barW - pinD / 2 - 2.5;
  const labelY = 3.2;
  /** @type {CalibrationPlate['objects']} */
  const objects = [];

  // the hole bar
  let bar = Manifold.cube([barL, barW, barT]);
  holeGaps.forEach((g, i) => {
    const x = 2 + pitch * (i + 0.5);
    const r = (pinD + g) / 2;
    const cyl = Manifold.cylinder(barT + 1, r, r, 160).translate([x, holeY, -0.5]);
    const lab = engrave(wasm, gapLabel(g), x, labelY, barT, 3.2, 0.6);
    const next = bar.subtract(cyl).subtract(lab);
    cyl.delete(); lab.delete(); bar.delete();
    bar = next;
  });
  objects.push({ name: 'Fit test: hole bar', ...soupOf(bar) });
  bar.delete();

  // the test pin: a flange to stand on and grip, then the pin, chamfered at the tip
  {
    const r = pinD / 2;
    const tip = 0.5;
    const prof = [[0, 0], [r + 2.5, 0], [r + 2.5, 2], [r, 2], [r, 2 + 14 - tip], [r - tip, 2 + 14], [0, 2 + 14]];
    const cs = new CrossSection([prof]);
    const pin = Manifold.revolve(cs, 160);
    cs.delete();
    const placed = pin.translate([-(r + 6), barW / 2, 0]);
    pin.delete();
    objects.push({ name: 'Fit test: pin', ...soupOf(placed) });
    placed.delete();
  }

  // turning rings: each disc and its ring are one object, so they stay together
  {
    const R = 7;
    const t = 4;
    const ringPitch = 24;
    /** @type {any} */
    let all = null;
    ringGaps.forEach((g, i) => {
      const s = g * Math.SQRT2; // sideways offset that gives gap g across the 45 degree faces
      const Ro = R + s + 3;
      const cx = 12 + i * ringPitch;
      const cy = barW + 8 + Ro + 7;
      const discCs = new CrossSection([[[0, 0], [R - t / 2, 0], [R, t / 2], [R - t / 2, t], [0, t]]]);
      let disc = Manifold.revolve(discCs, 128);
      discCs.delete();
      // a cross slot on top to turn it with a fingernail or screwdriver
      const slotA = Manifold.cube([R * 1.2, 1.2, 1.4]).translate([-R * 0.6, -0.6, t - 1.2]);
      const slotB = Manifold.cube([1.2, R * 1.2, 1.4]).translate([-0.6, -R * 0.6, t - 1.2]);
      const d2 = disc.subtract(slotA).subtract(slotB);
      disc.delete(); slotA.delete(); slotB.delete();
      disc = d2;
      const ringCs = new CrossSection([[[R - t / 2 + s, 0], [Ro, 0], [Ro, t], [R - t / 2 + s, t], [R + s, t / 2]]]);
      let ring = Manifold.revolve(ringCs, 128);
      ringCs.delete();
      // a tab carrying the label
      const tab = Manifold.cube([9, 8, t]).translate([-4.5, -(Ro + 7), 0]);
      const withTab = ring.add(tab);
      ring.delete(); tab.delete();
      const lab = engrave(wasm, gapLabel(g), 0, -(Ro + 3), t, 3.2, 0.6);
      ring = withTab.subtract(lab);
      withTab.delete(); lab.delete();
      const pair = ring.add(disc);
      ring.delete(); disc.delete();
      const placed = pair.translate([cx, cy, 0]);
      pair.delete();
      if (all) { const n = all.add(placed); all.delete(); placed.delete(); all = n; } else all = placed;
    });
    objects.push({ name: 'Fit test: turning rings', ...soupOf(all) });
    all.delete();
  }

  // printed thread test: a short bolt and a nut in each size, beside the rings
  const threads = o.threads ?? (o.material === 'TPU' ? [] : ['M6', 'M8']);
  let tx = 12 + ringGaps.length * 24 + 4;
  for (const size of threads) {
    const b = printedBolt(wasm, { size, length: 12, clearance: o.threadClearance ?? 0.4 });
    const n = printedNut(wasm, { size, clearance: o.threadClearance ?? 0.4 });
    const bb = b.solid.boundingBox(), nb = n.solid.boundingBox();
    const y0 = barW + 8;
    const pb = b.solid.translate([tx - bb.min[0], y0 - bb.min[1], -bb.min[2]]);
    const pn = n.solid.translate([tx - nb.min[0], y0 + (bb.max[1] - bb.min[1]) + 4 - nb.min[1], -nb.min[2]]);
    b.solid.delete(); n.solid.delete();
    objects.push({ name: `Fit test: ${size} bolt`, ...soupOf(pb) });
    objects.push({ name: `Fit test: ${size} nut`, ...soupOf(pn) });
    pb.delete(); pn.delete();
    tx += Math.max(bb.max[0] - bb.min[0], nb.max[0] - nb.min[0]) + 6;
  }
  return { objects, holeGaps, ringGaps, pinDiameter: pinD, threads };
}

/**
 * Turn what the user saw on the test print into a gap set. Each answer is the
 * index of a hole on the bar (or ring), or -1 when unknown, which keeps the
 * old value.
 * @param {GapSet} old
 * @param {number[]} holeGaps
 * @param {number[]} ringGaps
 * @param {{ press: number, snug: number, slide: number, turn: number, fuse: number, thread?: number }} picks
 *   thread: -1 nuts were loose, 0 they turned on by hand (or not tried), 1 they were tight or wouldn't go on
 * @returns {GapSet}
 */
export function gapsFromTest(old, holeGaps, ringGaps, picks) {
  /** @type {GapSet} */
  const out = { ...old };
  for (const f of /** @type {FitKind[]} */ (['press', 'snug', 'slide', 'turn'])) {
    const i = picks[f];
    if (i >= 0 && i < holeGaps.length) out[f] = holeGaps[i];
  }
  if (picks.fuse >= 0 && picks.fuse < ringGaps.length) out.fuse = ringGaps[picks.fuse];
  if (picks.thread === 1) out.thread = Math.round((out.thread + 0.1) * 100) / 100;
  if (picks.thread === -1) out.thread = Math.max(0.1, Math.round((out.thread - 0.1) * 100) / 100);
  // keep the fits in order: each at least as loose as the one before
  out.snug = Math.max(out.snug, out.press);
  out.slide = Math.max(out.slide, out.snug);
  out.turn = Math.max(out.turn, out.slide);
  return out;
}
