/**
 * Bottom edges. A rounded edge where a part meets the bed starts as an
 * overhang far steeper than 45 degrees and droops; a 45 degree chamfer prints
 * cleanly. A small chamfer on a sharp bottom edge also hides "elephant foot",
 * the first layer squashed wider than the part. Both are made the same way:
 * layer by layer, keep the outline found at the chamfer's top, pulled in by
 * the height left to go, so each layer steps in one layer height, which is
 * exactly a 45 degree chamfer once the slicer cuts it into layers.
 */

/**
 * Measure a rounded bottom edge: how far up the outline keeps growing, and how
 * steep it starts. A 45 degree chamfer grows the outline by 1 mm per mm of
 * height; a rounded edge starts much faster than that (it is nearly flat at
 * the bed), which is what droops.
 * @param {any} part Manifold in print coordinates (Z up)
 * @param {number} zmin
 * @returns {{ height: number, growth: number, steep: number, round: boolean, area: number }}
 *   growth = how much bigger the outline gets, as a fraction; steep = outward growth per mm of
 *   height over the first 0.25 mm (1 = 45 degrees); round = a droopy rounded edge worth fixing;
 *   area = the footprint on the bed, mm2
 */
export function measureBottomRound(part, zmin) {
  const slice = (/** @type {number} */ z) => part.slice(zmin + z);
  const area = (/** @type {number} */ z) => {
    const s = slice(z);
    const a = s.area();
    s.delete();
    return a;
  };
  const a0 = area(0.05);
  let height = 0, prev = a0, last = a0;
  for (let z = 0.25; z <= 6.01; z += 0.25) {
    const a = area(z);
    if (a - prev <= Math.max(0.002 * prev, 0.05)) {
      height = z - 0.25;
      last = prev;
      break;
    }
    prev = a;
    last = a;
    height = z;
  }
  // outline length, from how much a thin offset adds
  const s0 = slice(0.05);
  const grown = s0.offset(0.05, 'Round');
  const perimeter = Math.max(1e-6, (grown.area() - s0.area()) / 0.05);
  s0.delete();
  grown.delete();
  const steep = (area(0.3) - a0) / perimeter / 0.25;
  height = Math.round(height * 100) / 100;
  return { height, growth: a0 > 0 ? last / a0 - 1 : 0, steep: Math.round(steep * 100) / 100, round: height >= 0.4 && steep > 1.3, area: a0 };
}

/**
 * Cutters that turn the bottom of a part into a 45 degree chamfer of the given height.
 * @param {any} wasm Manifold module
 * @param {any} part Manifold in print coordinates
 * @param {{ height: number, layer: number, zmin: number }} o
 * @returns {any[]}
 */
export function bottomChamferCutters(wasm, part, o) {
  const { CrossSection } = wasm;
  const top = part.slice(o.zmin + o.height);
  const bb = part.boundingBox();
  const pad = 5;
  const big = CrossSection.square([bb.max[0] - bb.min[0] + 2 * pad, bb.max[1] - bb.min[1] + 2 * pad]).translate([bb.min[0] - pad, bb.min[1] - pad]);
  /** @type {any[]} */
  const out = [];
  const n = Math.max(1, Math.round(o.height / o.layer));
  const step = o.height / n;
  for (let k = 0; k < n; k++) {
    const inset = o.height - k * step;
    const keep = top.offset(-inset, 'Miter');
    const ring = big.subtract(keep);
    const z0 = o.zmin + k * step - (k === 0 ? 0.5 : 0);
    const h = step + (k === 0 ? 0.5 : 0) + 0.002;
    out.push(ring.extrude(h).translate([0, 0, z0]));
    keep.delete();
    ring.delete();
  }
  top.delete();
  big.delete();
  return out;
}
