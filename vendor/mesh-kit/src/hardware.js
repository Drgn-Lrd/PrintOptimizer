/**
 * Printed hardware: bolts, nuts, snap pins and rivets that replace
 * store-bought screws and nuts in a joint.
 *
 * Threads follow the ISO metric coarse profile (60 degree flanks). A
 * single-start thread's cross-section at any height is the same outline,
 * turned, so the threaded rod is one outline extruded with a twist of one
 * turn per pitch. Bolts and pins are cut flat along one side and laid on it,
 * so the layers run the length of the shaft; a bolt printed standing up
 * snaps along a layer. Nuts print standing on a face.
 */

/**
 * @typedef {object} MetricSize
 * @property {number} d nominal diameter, mm
 * @property {number} pitch coarse pitch, mm
 * @property {number} af hex across flats (nut and bolt head), mm
 * @property {boolean} printable true when the thread is coarse enough to print with a 0.4 mm nozzle
 */

/** @type {Record<string, MetricSize>} */
export const METRIC = {
  M2: { d: 2, pitch: 0.4, af: 4, printable: false },
  'M2.5': { d: 2.5, pitch: 0.45, af: 5, printable: false },
  M3: { d: 3, pitch: 0.5, af: 5.5, printable: false },
  M4: { d: 4, pitch: 0.7, af: 7, printable: false },
  M5: { d: 5, pitch: 0.8, af: 8, printable: true },
  M6: { d: 6, pitch: 1, af: 10, printable: true },
  M8: { d: 8, pitch: 1.25, af: 13, printable: true },
};

/**
 * Radial outline of one pitch of an ISO thread, as the radius at a point
 * along the axis: flat crest p/8, flank, flat root p/4, flank.
 * @param {number} u position along one pitch, 0..p
 * @param {number} p pitch
 * @param {number} rMaj crest radius
 * @param {number} depth crest to root
 */
function isoRadius(u, p, rMaj, depth) {
  const crest = p / 8, flank = (5 * p) / 16, root = p / 4;
  if (u < crest) return rMaj;
  if (u < crest + flank) return rMaj - depth * ((u - crest) / flank);
  if (u < crest + flank + root) return rMaj - depth;
  return rMaj - depth + depth * ((u - crest - flank - root) / flank);
}

/**
 * A threaded rod along +z from 0 to length, right-handed.
 * @param {any} wasm Manifold module
 * @param {object} o
 * @param {number} o.d nominal diameter
 * @param {number} o.pitch
 * @param {number} o.length
 * @param {number} [o.offset] added to every radius (negative shrinks a bolt for clearance, positive grows a nut's cutter)
 * @param {number} [o.segments] outline points per turn (default 72)
 * @returns {any} Manifold
 */
export function threadedRod(wasm, o) {
  const { CrossSection } = wasm;
  const p = o.pitch;
  const depth = (5 / 8) * 0.8660254 * p; // basic profile depth, 5H/8
  const rMaj = o.d / 2 + (o.offset ?? 0);
  const n = o.segments ?? 72;
  /** @type {number[][]} */
  const pts = [];
  for (let i = 0; i < n; i++) {
    const th = (i / n) * 2 * Math.PI;
    // r(theta) = R(-theta p / 2pi) for a right-hand thread whose outline turns counter-clockwise going up
    let u = (-th / (2 * Math.PI)) * p;
    u = ((u % p) + p) % p;
    const r = isoRadius(u, p, rMaj, depth);
    pts.push([r * Math.cos(th), r * Math.sin(th)]);
  }
  const cs = new CrossSection([pts]);
  const turns = o.length / p;
  const rod = cs.extrude(o.length, Math.max(8, Math.ceil(turns * 24)), (turns * 360));
  cs.delete();
  return rod;
}

/**
 * Minor (root) diameter of a thread, mm.
 * @param {number} d
 * @param {number} pitch
 */
export function rootDiameter(d, pitch) {
  return d - 2 * (5 / 8) * 0.8660254 * pitch;
}

/**
 * Cut a solid lying along x flat at a plane below its axis, then sit that
 * flat on z = 0.
 * @param {any} wasm
 * @param {any} solid deleted
 * @param {number} drop distance of the flat below the axis (the axis is at z = 0)
 */
function sitOnFlat(wasm, solid, drop) {
  const big = wasm.Manifold.cube([1000, 1000, 1000]).translate([-500, -500, -1000 - drop]);
  const cut = solid.subtract(big);
  big.delete();
  solid.delete();
  const out = cut.translate([0, 0, drop]);
  cut.delete();
  return out;
}

/** A hex prism along z, across flats af, from 0 to h, corners on x. */
function hexPrism(wasm, af, h) {
  const r = af / Math.sqrt(3);
  /** @type {number[][]} */
  const pts = [];
  for (let i = 0; i < 6; i++) pts.push([r * Math.cos((i * Math.PI) / 3), r * Math.sin((i * Math.PI) / 3)]);
  const cs = new wasm.CrossSection([pts]);
  const m = cs.extrude(h);
  cs.delete();
  return m;
}

/** Rotate a solid built along +z to lie along +x. */
function alongX(wasm, solid) {
  // z -> x, x -> -z (column-major 4x4)
  const out = solid.transform([0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1]);
  solid.delete();
  return out;
}

/**
 * @typedef {object} PrintedPiece
 * @property {string} name
 * @property {any} solid Manifold, sitting on z = 0 in its own place (caller deletes)
 * @property {number[]} size bounding box size x, y, z
 */

/**
 * A printed hex bolt, laid on a flat along its length.
 * @param {any} wasm
 * @param {object} o
 * @param {string} o.size M5, M6 or M8 (smaller sizes print poorly)
 * @param {number} o.length threaded length under the head, mm
 * @param {number} o.clearance diametral clearance shared with the nut, mm (the bolt takes half)
 * @returns {PrintedPiece}
 */
export function printedBolt(wasm, o) {
  const s = METRIC[o.size];
  const k = Math.max(2.5, 0.7 * s.d); // head height
  const tip = s.pitch;
  let rod = threadedRod(wasm, { d: s.d, pitch: s.pitch, length: o.length, offset: -o.clearance / 4 });
  // chamfer the tip so it starts in the nut
  const rTip = s.d / 2;
  const cone = new wasm.CrossSection([[[0, -1], [rTip + 2, -1], [rTip + 2, o.length - tip - 0.01], [rTip - tip, o.length + 0.01], [0, o.length + 0.01]]]);
  const keep = wasm.Manifold.revolve(cone, 72);
  cone.delete();
  const r2 = rod.intersect(keep);
  rod.delete(); keep.delete();
  rod = r2.translate([0, 0, k]);
  r2.delete();
  const head = hexPrism(wasm, s.af, k);
  // chamfer the head's top edge a little
  const all = head.add(rod);
  head.delete(); rod.delete();
  // lie along x with one hex flat down: rotate the hex so a flat faces -z after laying down
  const turned = all.rotate([0, 0, 30]);
  all.delete();
  const flat = sitOnFlat(wasm, alongX(wasm, turned), 0.8 * (s.d / 2 - o.clearance / 4));
  const bb = flat.boundingBox();
  return { name: `Printed ${o.size} x ${Math.round(o.length)} bolt`, solid: flat, size: [0, 1, 2].map((i) => bb.max[i] - bb.min[i]) };
}

/**
 * A printed hex nut, standing on one face, with lead-in chamfers on both ends.
 * @param {any} wasm
 * @param {object} o
 * @param {string} o.size
 * @param {number} o.clearance diametral clearance shared with the bolt (the nut takes half)
 * @returns {PrintedPiece}
 */
export function printedNut(wasm, o) {
  const s = METRIC[o.size];
  const m = Math.max(3, 0.8 * s.d);
  const body = hexPrism(wasm, s.af, m);
  const cutter = threadedRod(wasm, { d: s.d, pitch: s.pitch, length: m + 2 * s.pitch, offset: o.clearance / 4 }).translate([0, 0, -s.pitch]);
  // a cone at each end, from just past the crest out by a pitch
  const r = s.d / 2 + o.clearance / 4;
  const cs = new wasm.CrossSection([[[0, -1], [r + s.pitch * 0.8 + 1, -1], [r - 0.05, s.pitch * 0.8], [0, s.pitch * 0.8]]]);
  const c0 = wasm.Manifold.revolve(cs, 72);
  cs.delete();
  const c1 = c0.rotate([180, 0, 0]).translate([0, 0, m]);
  let nut = body.subtract(cutter);
  for (const c of [c0, c1]) { const n2 = nut.subtract(c); nut.delete(); nut = n2; }
  body.delete(); cutter.delete(); c0.delete(); c1.delete();
  const bb = nut.boundingBox();
  return { name: `Printed ${o.size} nut`, solid: nut, size: [0, 1, 2].map((i) => bb.max[i] - bb.min[i]) };
}

/**
 * A snap pin: a head, a shaft as long as the joint, and a split end with a
 * barb that springs out behind the far face. Laid on a flat, with the split
 * standing upright so each prong is printed along its length.
 * @param {any} wasm
 * @param {object} o
 * @param {number} o.hole hole diameter, mm
 * @param {number} o.grip length of the hole(s) the pin passes through, mm
 * @param {number} o.gap diametral gap to the hole (the sliding fit)
 * @returns {PrintedPiece}
 */
export function snapPin(wasm, o) {
  const d = o.hole - o.gap;
  const r = d / 2;
  const headH = Math.max(1.2, 0.45 * d);
  const headR = r + Math.max(1.2, 0.45 * d);
  const barb = Math.max(0.3, 0.12 * d);
  const barbLen = Math.max(1.5, 1.2 * d);
  const L = o.grip + 0.15; // a hair of play so the barb clears the far face
  // profile in (radius, height): head, shaft, barb ledge, cone back in
  const prof = [[0, 0], [headR, 0], [headR, headH], [r, headH], [r, headH + L], [r + barb, headH + L + 0.01], [Math.max(r * 0.55, r - barb), headH + L + barbLen], [0, headH + L + barbLen]];
  const cs = new wasm.CrossSection([prof]);
  let pin = wasm.Manifold.revolve(cs, 72);
  cs.delete();
  // the split: a slot through the barb end, longer than the barb so the prongs can bend in
  const slotW = Math.max(0.6, 0.3 * d);
  const slotLen = barbLen + Math.max(1.5, 0.8 * d);
  const slot = wasm.Manifold.cube([slotW, 4 * headR, slotLen + 1]).translate([-slotW / 2, -2 * headR, headH + L + barbLen - slotLen]);
  const p2 = pin.subtract(slot);
  pin.delete(); slot.delete();
  pin = p2;
  // lay along x; the slot (cut across x) should stand upright, so turn it 90 degrees first
  const turned = pin.rotate([0, 0, 90]);
  pin.delete();
  const flat = sitOnFlat(wasm, alongX(wasm, turned), 0.75 * r);
  const bb = flat.boundingBox();
  return { name: `Snap pin \u00d8${d.toFixed(2)} x ${o.grip.toFixed(1)}`, solid: flat, size: [0, 1, 2].map((i) => bb.max[i] - bb.min[i]) };
}

/**
 * A rivet: a head and a shaft with a tail long enough to flare over with a
 * soldering iron or a hot nail head.
 * @param {any} wasm
 * @param {object} o
 * @param {number} o.hole
 * @param {number} o.grip
 * @param {number} o.gap diametral gap to the hole (the snug fit)
 * @returns {PrintedPiece}
 */
export function rivet(wasm, o) {
  const d = o.hole - o.gap;
  const r = d / 2;
  const headH = Math.max(1.2, 0.45 * d);
  const headR = r + Math.max(1.2, 0.45 * d);
  const tail = Math.max(1.5, 1.2 * d);
  const prof = [[0, 0], [headR, 0], [headR, headH], [r, headH], [r, headH + o.grip + tail - 0.3], [r - 0.3, headH + o.grip + tail], [0, headH + o.grip + tail]];
  const cs = new wasm.CrossSection([prof]);
  const pin = wasm.Manifold.revolve(cs, 72);
  cs.delete();
  const flat = sitOnFlat(wasm, alongX(wasm, pin), 0.75 * r);
  const bb = flat.boundingBox();
  return { name: `Rivet \u00d8${d.toFixed(2)} x ${o.grip.toFixed(1)}`, solid: flat, size: [0, 1, 2].map((i) => bb.max[i] - bb.min[i]) };
}

/**
 * The metric size whose clearance hole a diameter matches, if any.
 * @param {number} diameter hole diameter, mm
 * @param {Record<string, number>} clearance size -> clearance hole diameter
 * @param {boolean} [strict] only holes close to the clearance size (for finding joints on their own, so a hinge-pin
 *   hole isn't taken for a bolt hole); otherwise anything from the bolt's own diameter up
 * @returns {string | null}
 */
export function sizeForHole(diameter, clearance, strict = false) {
  let best = null, bestErr = Infinity;
  for (const [k, c] of Object.entries(clearance)) {
    const s = METRIC[k];
    if (!s) continue;
    const lo = strict ? c - Math.max(0.2, 0.05 * s.d) : s.d - 0.05;
    if (diameter < lo || diameter > c + 0.35) continue;
    const err = Math.abs(diameter - c);
    if (err < bestErr) { bestErr = err; best = k; }
  }
  return best;
}

/**
 * The metric screw a pilot hole is for: a screw threading into plastic wants
 * a hole about 75 to 95 percent of its diameter.
 * @param {number} diameter
 * @returns {string | null}
 */
export function sizeForPilot(diameter) {
  let best = null, bestErr = Infinity;
  for (const [k, s] of Object.entries(METRIC)) {
    if (diameter < 0.72 * s.d || diameter > 0.97 * s.d) continue;
    const err = Math.abs(diameter - 0.85 * s.d);
    if (err < bestErr) { bestErr = err; best = k; }
  }
  return best;
}

/**
 * Lay pieces out in rows on a bed, a few millimeters apart, and return the
 * placed solids (the inputs are deleted).
 * @param {any} wasm
 * @param {PrintedPiece[]} pieces
 * @param {number} width row width, mm
 * @returns {{ name: string, solid: any }[]}
 */
export function layOut(wasm, pieces, width = 200) {
  const gap = 4;
  let x = 0, y = 0, row = 0;
  /** @type {{ name: string, solid: any }[]} */
  const out = [];
  for (const p of pieces) {
    const bb = p.solid.boundingBox();
    const w = bb.max[0] - bb.min[0], h = bb.max[1] - bb.min[1];
    if (x > 0 && x + w > width) { x = 0; y += row + gap; row = 0; }
    const placed = p.solid.translate([x - bb.min[0], y - bb.min[1], -bb.min[2]]);
    p.solid.delete();
    out.push({ name: p.name, solid: placed });
    x += w + gap;
    row = Math.max(row, h);
  }
  void wasm;
  return out;
}

/**
 * @typedef {object} BoltJoint
 * @property {string} size metric size the holes are clearance holes for
 * @property {number} hole smallest hole diameter in the joint, mm
 * @property {number} grip length a bolt passes through, from the first hole's start to the last hole's end, mm
 * @property {{ part: number, hole: import('./holes.js').Hole }[]} members the holes, in order along the axis
 */

/**
 * Bolt joints: clearance holes in two or more parts lined up on one axis, as
 * when a bolt passes through a stack of parts. Holes must be in one shared
 * set of coordinates.
 * @param {{ part: number, hole: import('./holes.js').Hole }[]} holes
 * @param {Record<string, number>} clearance size -> clearance hole diameter
 * @param {number} [maxGap] largest space between two holes on the line that still counts as one joint, mm
 * @returns {BoltJoint[]}
 */
export function boltJoints(holes, clearance, maxGap = 3) {
  const sized = holes.map((h) => ({ ...h, size: sizeForHole(h.hole.radius * 2, clearance, true) })).filter((h) => h.size);
  /** @type {typeof sized[]} */
  const lines = [];
  for (const h of sized) {
    const line = lines.find((l) => {
      const o = l[0].hole;
      const dot = Math.abs(o.axis[0] * h.hole.axis[0] + o.axis[1] * h.hole.axis[1] + o.axis[2] * h.hole.axis[2]);
      if (dot < 0.998 || Math.abs(o.radius - h.hole.radius) > 0.3) return false;
      const d = [h.hole.center[0] - o.center[0], h.hole.center[1] - o.center[1], h.hole.center[2] - o.center[2]];
      const al = d[0] * o.axis[0] + d[1] * o.axis[1] + d[2] * o.axis[2];
      return Math.hypot(d[0] - al * o.axis[0], d[1] - al * o.axis[1], d[2] - al * o.axis[2]) < 0.2;
    });
    if (line) line.push(h);
    else lines.push([h]);
  }
  /** @type {BoltJoint[]} */
  const out = [];
  for (const line of lines) {
    const a = line[0].hole.axis, c0 = line[0].hole.center;
    const at = (/** @type {number[]} */ p) => (p[0] - c0[0]) * a[0] + (p[1] - c0[1]) * a[1] + (p[2] - c0[2]) * a[2];
    const spans = line.map((h) => { const t = at(h.hole.center); return { h, lo: t - h.hole.length / 2, hi: t + h.hole.length / 2 }; }).sort((x, y) => x.lo - y.lo);
    // split where the holes are too far apart to be one bolt
    /** @type {typeof spans[]} */
    const runs = [];
    for (const s of spans) {
      const last = runs[runs.length - 1];
      if (last && s.lo - last[last.length - 1].hi <= maxGap) last.push(s);
      else runs.push([s]);
    }
    for (const run of runs) {
      if (new Set(run.map((s) => s.h.part)).size < 2) continue;
      out.push({
        size: /** @type {string} */ (run[0].h.size),
        hole: Math.min(...run.map((s) => s.h.hole.radius * 2)),
        grip: run[run.length - 1].hi - run[0].lo,
        members: run.map((s) => ({ part: s.h.part, hole: s.h.hole })),
      });
    }
  }
  return out;
}

/**
 * What to use in place of store-bought hardware, from how the joint is used.
 * Metal stays where a printed part would be a risk.
 * @param {object} o
 * @param {string} o.size
 * @param {'never' | 'sometimes' | 'often'} o.apart how often the joint comes apart
 * @param {'light' | 'weight' | 'heavy'} o.load heavy: knocks, shaking, heat, or a person's weight
 * @param {string} o.material
 * @returns {{ pick: 'bolt' | 'pin' | 'rivet' | 'metal', why: string }}
 */
export function recommendHardware(o) {
  const s = METRIC[o.size];
  if (o.load === 'heavy') return { pick: 'metal', why: 'Knocks, shaking, heat or a person\u2019s weight call for steel. Printed parts creep and crack under that.' };
  if (o.apart === 'never') return { pick: 'rivet', why: 'A rivet is the cheapest permanent joint: print it, push it through, and flare the tail with a soldering iron.' };
  if (o.apart === 'often' && s?.printable && o.material !== 'TPU' && o.load === 'light') return { pick: 'bolt', why: 'A printed bolt and nut come apart as often as you like. Threads this size print well.' };
  if (o.load === 'weight' && s?.printable && o.material !== 'TPU') return { pick: 'bolt', why: 'A bolt and nut clamp the parts together and hold more than a pin.' };
  return { pick: 'pin', why: s && !s.printable ? `Threads as fine as ${o.size} print poorly, so a snap pin does the job instead. It pushes in and squeezes out.` : 'A snap pin pushes in by hand and squeezes out again, with no tools.' };
}
