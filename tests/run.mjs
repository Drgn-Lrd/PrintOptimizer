/**
 * PrintOptimizer tests (the parts that don't need a browser). Run with:
 *   node tests/run.mjs
 */
import { blobSource } from '../vendor/mesh-kit/src/byte-source.js';
import { loadModel } from '../vendor/mesh-kit/src/model-loader.js';
import { writeStl } from '../vendor/mesh-kit/src/stl-writer.js';
import { openPackage, writePackageWithTransforms } from '../vendor/mesh-kit/src/threemf-package.js';
import { write3mf } from '../vendor/mesh-kit/src/threemf-writer.js';
import { analyzeOverhangs } from '../vendor/mesh-kit/src/overhang.js';
import { Placement } from '../js/placement.js';
import { makeSample } from '../js/sample.js';
import { boxMesh, orcaStyle3mf } from './fixtures.js';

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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
