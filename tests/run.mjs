/**
 * PrintOptimizer tests (the parts that don't need a browser). Run with:
 *   node tests/run.mjs
 */
import { blobSource } from '../../mesh-kit/v0.9.0/src/byte-source.js';
import { loadModel } from '../../mesh-kit/v0.9.0/src/model-loader.js';
import { writeStl } from '../../mesh-kit/v0.9.0/src/stl-writer.js';
import { openPackage, writePackageWithTransforms } from '../../mesh-kit/v0.9.0/src/threemf-package.js';
import { write3mf } from '../../mesh-kit/v0.9.0/src/threemf-writer.js';
import { analyzeOverhangs } from '../../mesh-kit/v0.9.0/src/overhang.js';
import { Placement } from '../js/placement.js';
import { makeSample } from '../js/sample.js';
import { boxMesh, orcaStyle3mf, twoPlate3mf } from './fixtures.js';
import { plateShift } from '../../mesh-kit/v0.9.0/src/plates.js';
import { makeSampleWithHoles } from '../js/sample.js';
import { findAllHoles, upOf, holeStatus, applyHoleFixes, matchingHoles, sizeOptions, bottomEdges, chamferBottoms, leadInSize } from '../js/hole-work.js';
import { invert12, transformPositions, mul12 } from '../../mesh-kit/v0.9.0/src/transform.js';
import { buildFinsFor, strengthVerdict, strongestPose } from '../js/fin-work.js';
import { weldSoup } from '../../mesh-kit/v0.9.0/src/threemf-package.js';
import { findAllPins, jointsOn, widenHoles, closeParts, testPrint3mf, loadGaps, freePins } from '../js/fit-work.js';
import { loadManifold } from '../../mesh-kit/v0.9.0/src/csg.js';
import { jointsOnPlate, jointForHole, choicesFor, hardwareCount, hardware3mf, boltLength } from '../js/hardware-work.js';
globalThis.localStorage ??= /** @type {any} */ ({ getItem: () => null, setItem() {} });

let failed = 0, passed = 0;
async function test(/** @type {string} */ name, /** @type {() => unknown} */ fn) {
  try { await fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e instanceof Error ? e.stack : e)); }
}
function assert(/** @type {unknown} */ c, /** @type {string} */ msg) { if (!c) throw new Error(msg); }
const near = (/** @type {number} */ a, /** @type {number} */ b, eps = 1e-3) => Math.abs(a - b) <= eps;
const src = (/** @type {Uint8Array | Blob} */ b) => blobSource(b instanceof Blob ? b : new Blob([b]));
const BED = { bedX: 270, bedY: 270 };

/** @param {Float32Array} p */
function bounds(p) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[i + k]); max[k] = Math.max(max[k], p[i + k]); }
  return { min, max };
}

await test('sample bracket is watertight with outward normals and has an overhanging shelf', () => {
  const m = makeSample();
  let vol = 0;
  const p = m.positions, I = m.indices;
  for (let f = 0; f < I.length; f += 3) {
    const a = I[f] * 3, b = I[f + 1] * 3, c = I[f + 2] * 3;
    vol += (p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c])) / 6;
  }
  assert(vol > 0, 'outward winding, volume ' + vol);
  const r = analyzeOverhangs(m.positions, m.indices, { limit: 45 });
  assert(near(r.area.over, 384) && near(r.area.bed, 480), JSON.stringify(r.area));
});

await test('an STL is centered on the bed and set down', async () => {
  const { positions, indices } = boxMesh(20, 10, 6, -50, -50, 7);
  const m = await loadModel(src(writeStl(positions, indices)), 'b.stl');
  const pl = new Placement(m, BED);
  const b = bounds(pl.worldPositions());
  assert(near((b.min[0] + b.max[0]) / 2, 135) && near((b.min[1] + b.max[1]) / 2, 135) && near(b.min[2], 0), JSON.stringify(b));
  assert(!pl.anyChanged(), 'the starting placement is not a change');
});

await test('lay flat: picking the +X face puts it on the bed and keeps the part centered', async () => {
  const { positions, indices } = boxMesh(20, 10, 6);
  const m = await loadModel(src(writeStl(positions, indices)), 'b.stl');
  const pl = new Placement(m, BED);
  pl.layFlat(0, [1, 0, 0]);
  const b = bounds(pl.worldPositions());
  assert(near(b.min[2], 0), 'on the bed ' + b.min[2]);
  assert(near(b.max[2] - b.min[2], 20), 'the 20 mm side now stands up ' + (b.max[2] - b.min[2]));
  assert(near((b.min[0] + b.max[0]) / 2, 135) && near((b.min[1] + b.max[1]) / 2, 135), 'still centered');
  assert(pl.anyChanged(), 'marked as changed');
  pl.reset(0);
  assert(!pl.anyChanged(), 'reset');
});

await test('3MF orientation export: positions match the view, paint and other entries unchanged', async () => {
  const bytes = orcaStyle3mf();
  const m = await loadModel(src(bytes), 'box.3mf');
  const pl = new Placement(m, BED);
  assert(pl.buildTransforms().size === 0, 'no change, no transforms');
  pl.turn(0, [1, 0, 0], 90);
  pl.turn(0, [0, 0, 1], 90);
  const transforms = pl.buildTransforms();
  assert(transforms.size === 1 && transforms.has(0), 'one item changed');
  const out = writePackageWithTransforms(openPackage(bytes), transforms);
  const back = await loadModel(src(out), 'out.3mf');
  const world = pl.worldPositions();
  let worst = 0;
  for (let i = 0; i < world.length; i++) worst = Math.max(worst, Math.abs(world[i] - back.positions[i]));
  assert(worst < 1e-3, 'positions match the view, worst ' + worst);
  assert(back.faceState.every((s, i) => s === m.faceState[i]) && back.subdiv.get(2) === m.subdiv.get(2), 'paint unchanged');
  assert(near(bounds(back.positions).min[2], 0), 'sits on the bed');
});

await test('STL to 3MF export reads back with the same positions', async () => {
  const { positions, indices } = boxMesh(15, 8, 4);
  const m = await loadModel(src(writeStl(positions, indices)), 'b.stl');
  const pl = new Placement(m, BED);
  pl.turn(0, [0, 1, 0], 90);
  const res = await write3mf({ ...m, positions: pl.worldPositions() }, { appName: 'test' });
  const back = await loadModel(src(res.blob), 'b.3mf');
  const world = pl.worldPositions();
  let worst = 0;
  for (let i = 0; i < world.length; i++) worst = Math.max(worst, Math.abs(world[i] - back.positions[i]));
  assert(worst < 1e-3, 'worst ' + worst);
});


await test('two-plate 3MF: each plate lands on the bed, untouched export reads back the same', async () => {
  const bytes = twoPlate3mf();
  const m = await loadModel(src(bytes), 'plates.3mf');
  const pl = new Placement(m, BED);
  assert(m.plates && m.plates.length === 2, 'plates');
  const p2 = m.plates[1];
  const min = [Infinity, Infinity], max = [-Infinity, -Infinity];
  for (const i of p2.objects) { const b = pl.bounds(i); for (let k = 0; k < 2; k++) { min[k] = Math.min(min[k], b.min[k]); max[k] = Math.max(max[k], b.max[k]); } }
  const sh = plateShift(1, 2, m.bed ?? { x: 270, y: 270 }, { min, max });
  assert(sh.fromGrid && min[0] + sh.dx >= 0 && max[0] + sh.dx <= 270, 'plate 2 on the bed ' + JSON.stringify(sh));
  const out = writePackageWithTransforms(openPackage(bytes), pl.buildTransforms());
  const back = await loadModel(src(out), 'o.3mf');
  const exp = pl.exportPositions();
  let worst = 0;
  for (let i = 0; i < exp.length; i++) worst = Math.max(worst, Math.abs(exp[i] - back.positions[i]));
  assert(worst < 1e-4 && back.plates?.length === 2, 'unchanged ' + worst);
  pl.turn(2, [1, 0, 0], 90);
  const out2 = writePackageWithTransforms(openPackage(bytes), pl.buildTransforms());
  const back2 = await loadModel(src(out2), 'o2.3mf');
  const exp2 = pl.exportPositions();
  worst = 0;
  for (let i = 0; i < exp2.length; i++) worst = Math.max(worst, Math.abs(exp2[i] - back2.positions[i]));
  assert(worst < 1e-3, 'turned object matches ' + worst);
  assert(back2.plates?.[1].objects.join() === '1,2', 'still on plate 2');
  const b = pl.bounds(2);
  assert(b.min[0] > 324 && b.max[0] < 324 + 270, 'turned object stays on plate 2 ' + b.min[0]);
});

await test('sample holes: the sideways one needs fixing, the upright one prints round', async () => {
  const m = await makeSampleWithHoles();
  const pl = new Placement(m, BED);
  const holes = findAllHoles(m);
  assert(holes.length === 2, 'two holes, got ' + holes.length);
  const st = holes.map((f) => holeStatus(f.hole, upOf(pl.mats[0]), 45)).sort().join();
  assert(st === 'fine,needs', st);
  // Tilting 45 degrees puts the sideways hole right at the limit, which prints.
  pl.turn(0, [0, 1, 0], 45);
  const side = holes.find((f) => Math.abs(f.hole.axis[0]) > 0.9);
  assert(side && holeStatus(side.hole, upOf(pl.mats[0]), 45) === 'fine', 'tilted hole prints');
});

await test('teardrop cut: hole becomes shaped, orientation kept, undo model untouched', async () => {
  const m = await makeSampleWithHoles();
  const pl = new Placement(m, BED);
  pl.turn(0, [0, 0, 1], 90);
  const holes = findAllHoles(m);
  const status = (/** @type {any} */ f) => holeStatus(f.hole, upOf(pl.mats[f.object]), 45);
  const need = holes.filter((f) => status(f) === 'needs');
  assert(matchingHoles(need[0], holes, status).length === 1, 'one match');
  const res = await applyHoleFixes(m, need.map((f) => ({ found: f, shape: 'teardrop', radius: f.hole.radius, up: upOf(pl.mats[0]) })), new Map());
  assert(res.removed > 0.5 && res.removed < 5, 'removed ' + res.removed);
  const pl2 = pl.withModel(res.model);
  assert(pl2.mats[0].join() === pl.mats[0].join(), 'orientation kept');
  const after = findAllHoles(res.model);
  assert(after.filter((f) => holeStatus(f.hole, upOf(pl2.mats[0]), 45) === 'needs').length === 0, 'nothing left to fix');
  assert(after.some((f) => f.hole.shaped), 'shaped hole found');
  assert(m.indices.length !== res.model.indices.length && findAllHoles(m).length === 2, 'old model untouched');
  assert(sizeOptions('bolt', 3.4).find((o) => o.value === 'M3')?.ok && !sizeOptions('bolt', 3.4).find((o) => o.value === 'M2')?.ok, 'sizes');
});

await test('3MF with a reshaped part saves and reads back with the new mesh and the same plates', async () => {
  const sample = await makeSampleWithHoles();
  const made = await write3mf(sample, { appName: 'test' });
  const bytes = new Uint8Array(await made.blob.arrayBuffer());
  const m = await loadModel(src(bytes), 's.3mf');
  const pl = new Placement(m, BED);
  const need = findAllHoles(m).filter((f) => holeStatus(f.hole, upOf(pl.mats[f.object]), 45) === 'needs');
  assert(need.length === 1 && m.parts[0].source?.whole, 'editable hole');
  const res = await applyHoleFixes(m, need.map((f) => ({ found: f, shape: 'flatTop', radius: f.hole.radius, up: [0, 0, 1] })), new Map());
  const em = res.model;
  const edits = [...res.origins.entries()].map(([pi, source]) => {
    const p = em.parts[pi];
    const s = /** @type {any} */ (p.source);
    const indices = em.indices.slice(p.firstFace * 3, (p.firstFace + p.faceCount) * 3);
    for (let i = 0; i < indices.length; i++) indices[i] -= p.firstVertex;
    return { path: s.path, objectId: s.objectId, positions: transformPositions(invert12(s.matrix), em.positions, p.firstVertex, p.firstVertex + p.vertexCount), indices, source };
  });
  const out = writePackageWithTransforms(openPackage(bytes), new Map(), edits);
  const back = await loadModel(src(out), 'o.3mf');
  assert(back.indices.length === em.indices.length, 'triangle count');
  let worst = 0;
  for (let i = 0; i < em.positions.length; i++) worst = Math.max(worst, Math.abs(em.positions[i] - back.positions[i]));
  assert(worst < 1e-4, 'positions ' + worst);
  const left = findAllHoles(back).filter((f) => holeStatus(f.hole, upOf(pl.mats[f.object]), 45) === 'needs');
  assert(left.length === 0, 'fixed in the file');
});

await test('fins: a part tilted 45 degrees gets fins and a bed pad that stand on the bed beside it', async () => {
  const m = await makeSampleWithHoles();
  const pl = new Placement(m, BED);
  pl.turn(0, [1, 0, 0], 45);
  const world = pl.worldPositions();
  const soup = new Float32Array(m.indices.length * 3);
  for (let i = 0; i < m.indices.length; i++) soup.set(world.subarray(m.indices[i] * 3, m.indices[i] * 3 + 3), i * 3);
  const r = buildFinsFor(soup, { limit: 45, layer: 0.2, nozzle: 0.4, pad: 'auto' });
  assert(r.count > 0 && r.fins.length > 0, 'fins built ' + r.count);
  assert(r.pad.length > 0 && r.seating?.kind === 'edge', 'pad for a part on an edge ' + JSON.stringify(r.seating));
  const b = pl.bounds(0);
  let zmin = Infinity, xmin = Infinity, xmax = -Infinity;
  for (let i = 0; i < r.fins.length; i += 3) { zmin = Math.min(zmin, r.fins[i + 2]); xmin = Math.min(xmin, r.fins[i]); xmax = Math.max(xmax, r.fins[i]); }
  assert(Math.abs(zmin) < 0.01, 'fins start on the bed ' + zmin);
  assert(xmin > b.min[0] - 20 && xmax < b.max[0] + 20, 'fins beside the part');
});

await test('fins save into a slicer 3MF as their own part, under the part where it was turned', async () => {
  // a components-style project, like Orca writes
  const m = await loadModel(src(orcaStyle3mf()), 'o.3mf');
  const pl = new Placement(m, BED);
  pl.turn(0, [1, 0, 0], 45);
  const r0 = pl.ranges[0];
  const world = pl.worldPositions();
  const soup = new Float32Array((r0.f1 - r0.f0) * 9);
  for (let f = r0.f0; f < r0.f1; f++) for (let k = 0; k < 3; k++) { const v = m.indices[f * 3 + k] * 3; soup.set(world.subarray(v, v + 3), (f - r0.f0) * 9 + k * 3); }
  const r = buildFinsFor(soup, { limit: 45, layer: 0.2, nozzle: 0.4, pad: 'light' });
  const both = new Float32Array(r.fins.length + r.pad.length); both.set(r.fins); both.set(r.pad, r.fins.length);
  assert(both.length > 0, 'something to save');
  const o = m.objects[0];
  const back = mul12(invert12(pl.mats[0]), invert12(/** @type {number[]} */ (o.transform)));
  const w = weldSoup(both);
  const out = writePackageWithTransforms(openPackage(orcaStyle3mf()), pl.buildTransforms(), [], [{ objectId: /** @type {number} */ (o.objectId), name: 'Support fins', positions: transformPositions(back, w.positions), indices: w.indices }]);
  const re = await loadModel(src(out), 'r.3mf');
  const ob = re.objects[0];
  assert(ob.partCount === o.partCount + 1, 'new part');
  const fp = re.parts[ob.firstPart + ob.partCount - 1];
  // read back, the fins' first vertex sits where it was built, once the export's placement is the file's own
  const got = [re.positions[fp.firstVertex * 3], re.positions[fp.firstVertex * 3 + 1], re.positions[fp.firstVertex * 3 + 2]];
  const want = [w.positions[0], w.positions[1], w.positions[2]];
  const pl2 = new Placement(re, BED);
  const placed = transformPositions(pl2.mats[0], new Float32Array(got));
  assert(Math.hypot(placed[0] - want[0], placed[1] - want[1], placed[2] - want[2]) < 0.02, 'fin lands where it was built ' + [...placed] + ' vs ' + want);
});

await test('strength: a pull straight up the layers is poor, and the strongest pose lays it along them', async () => {
  assert(strengthVerdict([0, 0, 1])?.quality === 'poor' && strengthVerdict([1, 0, 0])?.quality === 'good', 'verdicts');
  const m = await makeSampleWithHoles();
  const soup = new Float32Array(m.indices.length * 3);
  for (let i = 0; i < m.indices.length; i++) soup.set(m.positions.subarray(m.indices[i] * 3, m.indices[i] * 3 + 3), i * 3);
  const best = strongestPose(soup, [0, 0, 1], 45);
  assert(best && best.quality !== 'poor', 'stronger pose ' + JSON.stringify(best));
});

await test('milestone 4: lead-in on an upright hole and an elephant-foot chamfer, cut as the part sits', async () => {
  const m = await makeSampleWithHoles();
  const pl = new Placement(m, BED);
  const holes = findAllHoles(m);
  const up = holes.find((f) => holeStatus(f.hole, upOf(pl.mats[0]), 45) === 'fine');
  assert(up, 'upright hole');
  const r1 = await applyHoleFixes(m, [{ found: /** @type {any} */ (up), shape: null, radius: up.hole.radius, up: upOf(pl.mats[0]), leadIn: leadInSize(up.hole.radius) }], new Map());
  assert(r1.removed > 0.5, 'lead-in removed ' + r1.removed);
  const pl2 = pl.withModel(r1.model);
  const be = await bottomEdges(r1.model, 0, pl2.mats[0]);
  assert(be.length === 1 && !be[0].isRound, 'sharp bottom ' + JSON.stringify(be));
  const r2 = await chamferBottoms(r1.model, be, pl2.mats[0], 0.4, 0.2, r1.origins);
  assert(r2.removed > 1, 'chamfer removed ' + r2.removed);
  const pl3 = pl2.withModel(r2.model);
  const b = pl3.bounds(0);
  assert(Math.abs(b.min[2]) < 1e-3, 'still sits on the bed ' + b.min[2]);
  const after = await bottomEdges(r2.model, 0, pl3.mats[0]);
  assert(!after[0].isRound && after[0].round >= 0.2, 'now a chamfer ' + JSON.stringify(after));
});

await test('milestone 5: a pin printed inside a hole is found, widened to the print-in-place gap, and the test print saves', async () => {
  const w = await loadManifold();
  const soup = (/** @type {any} */ man) => { const g = man.getMesh(); return { positions: new Float32Array(g.vertProperties), indices: new Uint32Array(g.triVerts) }; };
  const block = w.Manifold.cube([20, 20, 6]).subtract(w.Manifold.cylinder(8, 3.2, 3.2, 96).translate([10, 10, -1]));
  const pin = w.Manifold.cylinder(10, 3, 3, 96).translate([10, 10, 0]);
  const a = soup(block), b = soup(pin);
  block.delete(); pin.delete();
  const nv = a.positions.length / 3;
  const positions = new Float32Array([...a.positions, ...b.positions]);
  const indices = new Uint32Array([...a.indices, ...Array.from(b.indices, (i) => i + nv)]);
  const fa = a.indices.length / 3, fb = b.indices.length / 3;
  const model = /** @type {any} */ ({ name: 'joint', format: '3mf', positions, indices, faceState: new Uint8Array(fa + fb), subdiv: new Map(),
    parts: [{ name: 'Block', objectIndex: 0, firstFace: 0, faceCount: fa, firstVertex: 0, vertexCount: nv, extruder: 1 }, { name: 'Pin', objectIndex: 0, firstFace: fa, faceCount: fb, firstVertex: nv, vertexCount: b.positions.length / 3, extruder: 1 }],
    objects: [{ name: 'Joint', firstPart: 0, partCount: 2 }], filamentColors: [], warnings: [], stats: {} });
  const res = await write3mf(model, {});
  const m = await loadModel(src(res.blob), 'joint.3mf');
  const pl = new Placement(m, BED);
  const pins = findAllPins(m), holes = findAllHoles(m);
  const j = jointsOn(pins, holes, pl.mats);
  assert(j.length === 1 && near(j[0].radial, 0.2, 0.02), 'joint ' + JSON.stringify(j.map((x) => x.radial)));
  const fuse = loadGaps('PLA').fuse;
  const r = await widenHoles(m, [{ found: j[0].hole, radius: j[0].pin.hole.radius + fuse, keep: j[0].pin.hole.radius + 0.02 }], pl.mats, 45, new Map());
  const m2 = r.model;
  const j2 = jointsOn(findAllPins(m2), findAllHoles(m2), pl.withModel(m2).mats);
  assert(j2.length === 1 && near(j2[0].radial, fuse, 0.02), 'widened ' + JSON.stringify(j2.map((x) => x.radial)));
  assert(freePins(m2, findAllPins(m2)).length === 1, 'the pin stands free above the block');
  const tp = await testPrint3mf('PETG');
  const back = await loadModel(src(tp.blob), 'fit-test.3mf');
  assert(back.objects.length === 7 && tp.holeGaps.length === 12, 'test print objects ' + back.objects.length);
});

await test('milestone 6: a bolt joint through two parts gets a printed bolt and nut, counted and saved as a 3MF', async () => {
  const w = await loadManifold();
  const soup = (/** @type {any} */ man) => { const g = man.getMesh(); return { positions: new Float32Array(g.vertProperties), indices: new Uint32Array(g.triVerts) }; };
  // two 30x30 plates stacked with a 5.5 mm (M5 clearance) hole through both, and a 3.4 mm (M3) hole through both
  const plate = (/** @type {number} */ z) => w.Manifold.cube([30, 30, 4]).translate([0, 0, z])
    .subtract(w.Manifold.cylinder(20, 2.75, 2.75, 96).translate([8, 15, -5]))
    .subtract(w.Manifold.cylinder(20, 1.7, 1.7, 96).translate([22, 15, -5]));
  const a = soup(plate(0)), b = soup(plate(4.2));
  const nv = a.positions.length / 3;
  const positions = new Float32Array([...a.positions, ...b.positions]);
  const indices = new Uint32Array([...a.indices, ...Array.from(b.indices, (i) => i + nv)]);
  const fa = a.indices.length / 3, fb = b.indices.length / 3;
  const model = /** @type {any} */ ({ name: 'stack', format: '3mf', positions, indices, faceState: new Uint8Array(fa + fb), subdiv: new Map(),
    parts: [{ name: 'Lower', objectIndex: 0, firstFace: 0, faceCount: fa, firstVertex: 0, vertexCount: nv, extruder: 1 }, { name: 'Upper', objectIndex: 1, firstFace: fa, faceCount: fb, firstVertex: nv, vertexCount: b.positions.length / 3, extruder: 1 }],
    objects: [{ name: 'Lower', firstPart: 0, partCount: 1 }, { name: 'Upper', firstPart: 1, partCount: 1 }], filamentColors: [], warnings: [], stats: {} });
  const res = await write3mf(model, {});
  const m = await loadModel(src(res.blob), 'stack.3mf');
  const pl = new Placement(m, BED);
  const joints = jointsOnPlate(findAllHoles(m)).sort((x, y) => x.size.localeCompare(y.size));
  assert(joints.length === 2 && joints[0].size === 'M3' && joints[1].size === 'M5', 'joints ' + joints.map((j) => j.size));
  assert(near(joints[1].grip, 8.2, 0.05) && joints[1].parts === 2, 'grip ' + joints[1].grip);
  assert(choicesFor(joints[0], 'PLA').includes('up') && !choicesFor(joints[0], 'PLA').includes('bolt'), 'M3 offers size-up, no M3 bolt');
  assert(choicesFor(joints[1], 'PLA').includes('bolt') && !choicesFor(joints[1], 'TPU').includes('bolt'), 'M5 bolt, but not in TPU');
  assert(boltLength(joints[1], 'M5') === Math.ceil(8.2 + 4 + 1.2), 'bolt length');
  const list = [{ joint: joints[0], choice: /** @type {const} */ ('pin') }, { joint: joints[1], choice: /** @type {const} */ ('bolt') }];
  assert(hardwareCount(list, false).join('; ') === '1 M3 bolt and nut; 1 M5 bolt and nut', 'before ' + hardwareCount(list, false));
  assert(hardwareCount(list, true).length === 0, 'after: none');
  const hw = await hardware3mf(list, { press: 0.05, snug: 0.15, slide: 0.25, turn: 0.35, fuse: 0.3, thread: 0.4 }, 'stack-hardware');
  const back = await loadModel(src(hw.blob), 'hw.3mf');
  assert(back.objects.length === 3 && hw.pieces.some((p) => /M5 x 14 bolt/.test(p)), 'pin, bolt and nut saved ' + hw.pieces);
  const one = findAllHoles(m).find((f) => Math.abs(f.hole.radius - 1.7) < 0.05);
  const single = jointForHole(/** @type {any} */ (one), 'bolt');
  assert(single && single.size === 'M3' && single.parts === 1, 'single hole joint');
});

await test('milestone 7: split the sample with pins and add a latch, with paint kept and undo-ready copies', async () => {
  const { splitInPrint, featureInPrint, pointOnSide, partBounds, cutFace } = await import('../js/feature-work.js');
  const { DEFAULT_GAPS } = await import('../../mesh-kit/v0.9.0/src/fits.js');
  const model = await makeSampleWithHoles();
  const pl = new Placement(model, { bedX: 270, bedY: 270 });
  const mat = pl.mats[0];
  const b = partBounds(model, 0, mat);
  const at = (b.min[2] + b.max[2]) / 2;
  const face = await cutFace(model, 0, mat, 'z', at);
  assert(face.area > 10, 'the cut face is measured ' + JSON.stringify(face));
  const r = await splitInPrint(model, 0, mat, { axis: 'z', at, joint: 'pins', gaps: DEFAULT_GAPS.PLA }, new Map());
  assert(r.info.pieces === 4 && r.model !== model && r.model.parts[0].faceCount !== model.parts[0].faceCount, 'two halves and two pins ' + JSON.stringify(r.info));
  const nb = partBounds(r.model, 0, mat);
  assert(Math.abs(nb.min[2] - b.min[2]) < 1e-3, 'the pieces sit on the bed where the part did');
  const src = /** @type {Int32Array} */ (r.origins.get(0));
  assert(src.some((t) => t >= 0) && src.some((t) => t < 0), 'old faces keep their source, new ones are marked new');
  const p = pointOnSide(model, 0, mat, '+x', 0.5, 0.5);
  assert(!!p && p.normal[0] > 0.9, 'a point on the right side ' + JSON.stringify(p));
  const f = await featureInPrint(model, 0, mat, { kind: 'latch', point: /** @type {any} */ (p).point, normal: /** @type {any} */ (p).normal, material: 'PLA', often: 'sometimes' }, new Map());
  assert(f.volumeChange > 50 && f.info.sizes.length === 12.5, 'latch arm added ' + JSON.stringify(f.info.sizes));
});

await test('milestone 8: deeper checks on the sample, and fixes that Undo can take back', async () => {
  const { checkInPrint, modelFaces, roundInPrint, thickenInPrint, thickenPlan } = await import('../js/check-work.js');
  const model = await makeSampleWithHoles();
  const pl = new Placement(model, { bedX: 270, bedY: 270 });
  const c = await checkInPrint(model, 0, pl.mats[0], { nozzle: 0.4, layer: 0.2, bridge: 15 });
  assert(!c.r.thin.length && !c.r.posts.length && !c.r.bridges.length, 'the sample bracket has no thin walls, posts or long bridges');
  const k = c.r.corners.find((q) => q.angle === 90 && q.length >= 5);
  assert(!!k, 'it has a square inside corner ' + JSON.stringify(c.r.corners.map((q) => [q.angle, q.length])));
  const faces = modelFaces(model, c, /** @type {any} */ (k).faces);
  assert(faces.length && faces.every((f) => f >= 0 && f < model.parts[0].faceCount), 'its faces map back to the model');
  const res = await roundInPrint(model, c, [/** @type {any} */ (k)], 1, pl.mats[0], new Map());
  assert(res.info.done === 1 && res.volumeChange > 0 && res.model !== model, 'rounded ' + JSON.stringify(res.info));
  const again = await checkInPrint(res.model, 0, pl.mats[0], { nozzle: 0.4, layer: 0.2, bridge: 15 });
  assert(again.r.corners.filter((q) => q.angle === 90 && q.length >= 5).length < c.r.corners.filter((q) => q.angle === 90 && q.length >= 5).length, 'one fewer sharp corner');
  // a short bridge limit finds the sample's ceilings, and a thin fin added to it gets thickened
  const fin = await (await import('../js/feature-work.js')).editInPrint(model, 0, pl.mats[0], new Map(), (wasm, solid) => {
    const b = solid.boundingBox();
    const plate = wasm.Manifold.cube([0.5, 10, 6]).translate([b.min[0] + 2, (b.min[1] + b.max[1]) / 2 - 5, b.max[2] - 0.5]);
    return { solid: solid.add(plate), info: null };
  });
  const cf = await checkInPrint(fin.model, 0, pl.mats[0], { nozzle: 0.4, layer: 0.2, bridge: 15 });
  const spot = cf.r.thin.find((s) => Math.abs(s.thinnest - 0.5) < 0.02);
  assert(!!spot && thickenPlan(/** @type {any} */ (spot)).ok, 'the 0.5 mm fin is found ' + JSON.stringify(cf.r.thin.map((s) => [s.thinnest, s.area])));
  const th = await thickenInPrint(fin.model, cf, [/** @type {any} */ (spot)], pl.mats[0], fin.origins);
  const after = await checkInPrint(th.model, 0, pl.mats[0], { nozzle: 0.4, layer: 0.2, bridge: 15 });
  assert(!after.r.thin.some((s) => s.area > 20), 'thickened ' + JSON.stringify(after.r.thin.map((s) => [s.thinnest, s.area])));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
