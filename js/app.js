/**
 * PrintOptimizer, milestone 1: open an STL or 3MF, see it on the bed, set
 * the printer, check overhangs, pick or suggest an orientation, and export
 * without losing the 3MF's colors, paint or slicer settings.
 */
import { Viewer } from './viewer.js';
import { Placement } from './placement.js';
import { loadProfile, saveProfile, PRINTERS, MATERIALS } from './profile.js';
import { makeSample } from './sample.js';
import { overhangColors, paintColors, plainColors } from './colors.js';
import { analyzeOverhangs } from '../vendor/mesh-kit/src/overhang.js';
import { suggestOrientations } from '../vendor/mesh-kit/src/orientation.js';
import { buildVertexFaces, buildNeighbors } from '../vendor/mesh-kit/src/mesh-topology.js';
import { writeStl } from '../vendor/mesh-kit/src/stl-writer.js';
import { write3mf } from '../vendor/mesh-kit/src/threemf-writer.js';
import { openPackage, writePackageWithTransforms } from '../vendor/mesh-kit/src/threemf-package.js';
import { loadModel } from '../vendor/mesh-kit/src/model-loader.js';
import { blobSource } from '../vendor/mesh-kit/src/byte-source.js';
import { saveBlob } from '../vendor/mesh-kit/src/save-file.js';
import { SUBDIV } from '../vendor/mesh-kit/src/model-data.js';
import { plateShift } from '../vendor/mesh-kit/src/plates.js';
import { mul12, translation12 } from '../vendor/mesh-kit/src/transform.js';

/** @typedef {import('../vendor/mesh-kit/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../vendor/mesh-kit/src/overhang.js').OverhangResult} OverhangResult */
/** @typedef {import('../vendor/mesh-kit/src/orientation.js').OrientationCandidate} OrientationCandidate */

export const VERSION = '0.1.1';

/**
 * @typedef {object} PlateView
 * @property {string} label
 * @property {number[]} objects
 * @property {number} dx shift that puts this plate's objects on the bed
 * @property {number} dy
 * @property {boolean} fromGrid true when the slicer's plate grid placed it exactly
 */

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));

const state = {
  profile: loadProfile(),
  /** @type {ModelData | null} */
  model: null,
  /** @type {File | null} */
  file: null,
  /** @type {Placement | null} */
  placement: null,
  /** @type {{ cls: Uint8Array, area: { up: number, mild: number, near: number, over: number, bed: number } } | null} */
  overhang: null,
  /** @type {PlateView[]} */
  plates: [],
  plate: 0,
  /** @type {number[]} plate index of each object */
  plateOf: [],
  openEdges: 0,
  /** @type {'overhang' | 'paint' | 'plain'} */
  view: 'overhang',
  object: 0,
  picking: false,
  /** @type {OrientationCandidate[]} */
  suggestions: [],
  busy: false,
};

const viewer = new Viewer($('viewport'));

// ---------- helpers ----------

/** @param {number} n */
const fmt = (n) => (n >= 100 ? Math.round(n).toLocaleString('en-US') : n.toFixed(n >= 10 ? 1 : 2));
/** @param {number} mm2 */
const area = (mm2) => `${fmt(mm2)} mm²`;
/** @param {string} s */
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

/** @param {string} msg @param {'ok' | 'warn' | ''} [kind] */
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = 'toast show ' + kind;
  clearTimeout(/** @type {any} */ (t).timer);
  /** @type {any} */ (t).timer = setTimeout(() => (t.className = 'toast'), 5000);
}

/** @param {boolean} on @param {string} [label] */
function setBusy(on, label = '') {
  state.busy = on;
  $('busy').hidden = !on;
  $('busy-label').textContent = label;
  $('busy-bar').style.width = '0%';
  for (const el of document.querySelectorAll('[data-needs-model], #btn-open, #btn-sample')) /** @type {HTMLButtonElement} */ (el).disabled = on || (el.hasAttribute('data-needs-model') && !state.model);
}

/** @param {number} done @param {number} total @param {string} phase */
function setProgress(phase, done, total) {
  $('busy-label').textContent = phase;
  $('busy-bar').style.width = total > 0 ? `${Math.min(100, (done / total) * 100).toFixed(1)}%` : '0%';
}

// ---------- loading ----------

/** @param {File} file @returns {Promise<ModelData>} */
function loadInWorker(file) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./load-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') setProgress(`Reading ${file.name}: ${d.phase}`, d.done, d.total);
      else {
        w.terminate();
        if (d.type === 'done') resolve(d.model);
        else reject(new Error(d.message));
      }
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || 'The file could not be read.'));
    };
    w.postMessage({ file });
  });
}

/** @param {File} file */
async function openFile(file) {
  if (!/\.(stl|3mf)$/i.test(file.name)) {
    toast('PrintOptimizer opens STL and 3MF files.', 'warn');
    return;
  }
  setBusy(true, `Reading ${file.name}`);
  try {
    const model = await loadInWorker(file);
    showModel(model, file);
  } catch (e) {
    toast(`Couldn't open ${file.name}: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

/** @param {ModelData} model @param {File | null} file */
function showModel(model, file) {
  state.model = model;
  state.file = file;
  state.object = 0;
  state.suggestions = [];
  state.picking = false;
  state.view = model.stats.paintedFaces > 0 || model.parts.some((p) => p.extruder > 1) ? 'paint' : 'overhang';
  state.placement = new Placement(model, { bedX: state.profile.bedX, bedY: state.profile.bedY });
  buildPlates();
  const nb = buildNeighbors(model.indices, buildVertexFaces(model.indices, model.positions.length / 3));
  let open = 0;
  for (let i = 0; i < nb.length; i++) if (nb[i] < 0) open++;
  state.openEdges = open;
  viewer.setModel(model, state.placement.ranges);
  $('empty').hidden = true;
  document.body.classList.add('has-model');
  refresh();
  viewer.frameModel();
}

// ---------- plates ----------

/**
 * Group objects by build plate (one plate for an STL or a plain 3MF) and work
 * out the shift that puts each plate on the bed.
 */
function buildPlates() {
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  const fileBed = m.bed ?? { x: state.profile.bedX, y: state.profile.bedY };
  const groups = m.plates && m.plates.length ? m.plates : [{ id: 1, name: '', objects: m.objects.map((_, i) => i) }];
  const real = groups.filter((g) => g.id > 0).length;
  state.plates = groups
    .filter((g) => g.objects.length > 0)
    .map((g) => {
      const min = [Infinity, Infinity, Infinity];
      const max = [-Infinity, -Infinity, -Infinity];
      for (const i of g.objects) {
        const b = pl.bounds(i);
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k], b.min[k]);
          max[k] = Math.max(max[k], b.max[k]);
        }
      }
      const index = groups.indexOf(g);
      // Objects on no plate are centered on the bed; plates follow the slicer's grid.
      const shift =
        g.id > 0
          ? plateShift(index, real, fileBed, { min, max })
          : { dx: state.profile.bedX / 2 - (min[0] + max[0]) / 2, dy: state.profile.bedY / 2 - (min[1] + max[1]) / 2, fromGrid: false };
      const label = g.id === 0 ? g.name : `Plate ${g.id}${g.name ? ': ' + g.name : ''}`;
      return { label, objects: g.objects.slice(), dx: shift.dx, dy: shift.dy, fromGrid: shift.fromGrid };
    });
  state.plateOf = m.objects.map(() => 0);
  state.plates.forEach((p, pi) => {
    for (const i of p.objects) state.plateOf[i] = pi;
  });
  state.plate = 0;
  state.object = state.plates[0]?.objects[0] ?? 0;
}

/** @param {number} i object @returns {number[]} placement plus the plate shift, for display */
function displayMat(i) {
  const pl = /** @type {Placement} */ (state.placement);
  const p = state.plates[state.plateOf[i]];
  return p ? mul12(pl.mats[i], translation12(p.dx, p.dy, 0)) : pl.mats[i];
}

function renderPlates() {
  const bar = $('plate-bar');
  bar.hidden = state.plates.length < 2;
  const sel = /** @type {HTMLSelectElement} */ ($('plate-select'));
  sel.innerHTML = state.plates
    .map((p, i) => `<option value="${i}" ${i === state.plate ? 'selected' : ''}>${esc(p.label)} (${p.objects.length} object${p.objects.length === 1 ? '' : 's'})</option>`)
    .join('');
}

// ---------- analysis and drawing ----------

/**
 * Overhang classes for every face, with each object judged against its own
 * bed contact, and areas summed for the plate on show.
 * @param {Float32Array} world
 */
function analyze(world) {
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  const cls = new Uint8Array(m.indices.length / 3);
  const area = { up: 0, mild: 0, near: 0, over: 0, bed: 0 };
  pl.ranges.forEach((r, i) => {
    const pos = world.subarray(r.v0 * 3, r.v1 * 3);
    const src = m.indices.subarray(r.f0 * 3, r.f1 * 3);
    const idx = new Uint32Array(src.length);
    for (let k = 0; k < src.length; k++) idx[k] = src[k] - r.v0;
    const res = analyzeOverhangs(pos, idx, { limit: state.profile.overhang });
    cls.set(res.cls, r.f0);
    if (state.plateOf[i] === state.plate) for (const k of /** @type {const} */ (['up', 'mild', 'near', 'over', 'bed'])) area[k] += res.area[k];
  });
  state.overhang = { cls, area };
}

function refresh() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const world = pl.worldPositions();
  analyze(world);
  pl.mats.forEach((_, i) => {
    viewer.setObjectMatrix(i, displayMat(i));
    viewer.setVisible(i, state.plateOf[i] === state.plate);
  });
  recolor();
  renderPlates();
  renderFindings(world);
  renderOrientation();
  renderViewButtons();
  for (const el of document.querySelectorAll('[data-needs-model]')) /** @type {HTMLButtonElement} */ (el).disabled = state.busy;
}

function recolor() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl || !state.overhang) return;
  const cls = state.overhang.cls;
  pl.ranges.forEach((r, i) => {
    const c = state.view === 'overhang' ? overhangColors(cls, r.f0, r.f1) : state.view === 'paint' ? paintColors(m, r.f0, r.f1) : plainColors(r.f0, r.f1);
    viewer.setFaceColors(i, c);
  });
  $('legend').hidden = state.view !== 'overhang';
  $('legend-limit').textContent = `${state.profile.overhang}°`;
}

/** @param {Float32Array} world */
function renderFindings(world) {
  const m = /** @type {ModelData} */ (state.model);
  const o = /** @type {OverhangResult} */ (state.overhang);
  const p = state.profile;
  const plate = state.plates[state.plate];
  const pl = /** @type {Placement} */ (state.placement);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  let faces = 0;
  for (const i of plate.objects) {
    const r = pl.ranges[i];
    faces += r.f1 - r.f0;
    for (let v = r.v0 * 3; v < r.v1 * 3; v += 3) {
      for (let k = 0; k < 3; k++) {
        const val = world[v + k] + (k === 0 ? plate.dx : k === 1 ? plate.dy : 0);
        if (val < min[k]) min[k] = val;
        if (val > max[k]) max[k] = val;
      }
    }
  }
  const size = [0, 1, 2].map((k) => max[k] - min[k]);
  const fitsSize = size[0] <= p.bedX + 0.5 && size[1] <= p.bedY + 0.5 && size[2] <= p.bedZ + 0.5;
  const fitsPlace = min[0] >= -0.5 && min[1] >= -0.5 && max[0] <= p.bedX + 0.5 && max[1] <= p.bedY + 0.5;
  const fits = fitsSize && (fitsPlace || !plate.fromGrid);
  const painted = m.stats.paintedFaces;
  const multi = state.plates.length > 1;

  $('model-name').textContent = m.name;
  $('model-meta').textContent =
    `${m.format.toUpperCase()} · ${multi ? `${state.plates.length} plates · showing ${plate.label} · ` : ''}${faces.toLocaleString('en-US')} triangles · ${plate.objects.length} object${plate.objects.length === 1 ? '' : 's'} · ${size.map((s) => fmt(s)).join(' × ')} mm`;

  /** @type {{ kind: 'ok' | 'wip' | 'warn', title: string, value: string, detail: string, action?: string }[]} */
  const items = [];
  items.push({
    kind: o.area.over > 1 ? 'warn' : 'ok',
    title: 'Overhangs past the limit',
    value: o.area.over > 1 ? area(o.area.over) : 'None',
    detail: o.area.over > 1 ? `Steeper than ${p.overhang}° from vertical, so they need support or a better orientation. Try Suggest under Orientation.` : `Nothing is steeper than ${p.overhang}° from vertical.`,
    action: o.area.over > 1 ? 'show-overhang' : undefined,
  });
  if (o.area.near > 1) {
    items.push({ kind: 'wip', title: 'Close to the limit', value: area(o.area.near), detail: `Within 10° of your ${p.overhang}° limit. These usually print, with a rougher underside.`, action: 'show-overhang' });
  }
  items.push({
    kind: o.area.bed < 25 ? 'warn' : o.area.bed < 150 ? 'wip' : 'ok',
    title: 'Flat on the bed',
    value: area(o.area.bed),
    detail: o.area.bed < 25 ? 'Very little of the part touches the bed, so it may tip or come loose. Mouse ears or another orientation will help.' : o.area.bed < 150 ? 'A small footprint. Mouse ears are worth adding for tall parts.' : 'Plenty of bed contact.',
  });
  items.push({
    kind: state.openEdges ? 'warn' : 'ok',
    title: 'Watertight mesh',
    value: state.openEdges ? `${state.openEdges.toLocaleString('en-US')} open edges` : 'Yes',
    detail: state.openEdges ? 'The mesh has gaps. Slicers usually cope, but later fixes will need it repaired first.' : 'Every edge is shared by two triangles.',
  });
  items.push({
    kind: fits ? 'ok' : 'warn',
    title: `Fits the ${p.printer}`,
    value: fits ? 'Yes' : fitsSize ? 'Off the edge' : 'Too big',
    detail: fits
      ? `${multi ? 'This plate' : 'The model'} takes ${size.map((s) => fmt(s)).join(' × ')} mm of the ${p.bedX} × ${p.bedY} × ${p.bedZ} mm bed.`
      : fitsSize
        ? `Something on ${multi ? 'this plate' : 'the bed'} hangs past the edge of the ${p.bedX} × ${p.bedY} mm bed. Move it in the slicer.`
        : `${multi ? 'This plate' : 'The model'} needs ${size.map((s) => fmt(s)).join(' × ')} mm; the bed is ${p.bedX} × ${p.bedY} × ${p.bedZ} mm.`,
  });
  if (m.format === '3mf') {
    items.push({
      kind: 'ok',
      title: 'Colors and paint',
      value: painted ? `${painted.toLocaleString('en-US')} painted triangles` : 'None painted',
      detail: 'A 3MF export keeps the paint, filament colors, plates and slicer settings exactly as they were.',
      action: painted || m.parts.some((pt) => pt.extruder > 1) ? 'show-paint' : undefined,
    });
  }
  const list = $('findings');
  list.innerHTML = items
    .map(
      (it) => `<li class="finding ${it.kind}">
        <div class="finding-head"><span class="dot ${it.kind}" aria-hidden="true"></span><span class="finding-title">${esc(it.title)}</span><span class="mk-chip ${it.kind}">${esc(it.value)}</span></div>
        <p>${esc(it.detail)}</p>
        ${it.action ? `<button class="link-btn" data-action="${it.action}">${it.action === 'show-paint' ? 'Show the colors' : 'Show on the model'}</button>` : ''}
      </li>`,
    )
    .join('');
  const warn = $('warnings');
  warn.hidden = m.warnings.length === 0;
  warn.innerHTML = m.warnings.length ? `<h3>Notes from reading the file</h3><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '';
}

function renderViewButtons() {
  for (const b of document.querySelectorAll('[data-view]')) {
    const v = /** @type {HTMLElement} */ (b).dataset.view;
    b.setAttribute('aria-pressed', String(v === state.view));
  }
}

function renderOrientation() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const sel = /** @type {HTMLSelectElement} */ ($('object-select'));
  const onPlate = state.plates[state.plate]?.objects ?? [];
  $('object-row').hidden = onPlate.length < 2;
  sel.innerHTML = onPlate.map((i) => `<option value="${i}" ${i === state.object ? 'selected' : ''}>${esc(m.objects[i].name)}</option>`).join('');
  $('btn-pick').setAttribute('aria-pressed', String(state.picking));
  $('pick-hint').hidden = !state.picking;
  viewer.setPickCursor(state.picking);
  const list = $('suggestions');
  if (!state.suggestions.length) {
    list.innerHTML = '';
    return;
  }
  list.innerHTML = state.suggestions
    .map((c, i) => {
      const label = describeDown(c.down);
      return `<li><button class="suggestion" data-suggestion="${i}">
        <span class="s-rank">${i + 1}</span>
        <span class="s-body"><strong>${esc(label)}</strong>
        <span class="mk-muted">${c.overArea > 1 ? `${area(c.overArea)} past the limit` : 'No overhang past the limit'} · ${area(c.bedArea)} on the bed · ${fmt(c.height)} mm tall</span></span>
      </button></li>`;
    })
    .join('');
}

/** @param {number[]} d direction in loaded coordinates that faces the bed */
function describeDown(d) {
  const ax = Math.abs(d[0]), ay = Math.abs(d[1]), az = Math.abs(d[2]);
  if (az > 0.999) return d[2] < 0 ? 'As loaded (bottom down)' : 'Upside down';
  if (ax > 0.999) return d[0] < 0 ? 'On its left side' : 'On its right side';
  if (ay > 0.999) return d[1] < 0 ? 'On its front' : 'On its back';
  return 'On a flat face at an angle';
}

// ---------- orientation actions ----------

function suggest() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const r = pl.ranges[state.object];
  const pos = m.positions.subarray(r.v0 * 3, r.v1 * 3);
  const src = m.indices.subarray(r.f0 * 3, r.f1 * 3);
  const sub = new Uint32Array(src.length);
  for (let i = 0; i < src.length; i++) sub[i] = src[i] - r.v0;
  state.suggestions = suggestOrientations(pos, sub, { limit: state.profile.overhang, max: 6 });
  renderOrientation();
}

/** @param {number} i */
function applySuggestion(i) {
  const c = state.suggestions[i];
  if (!c || !state.placement) return;
  state.placement.layFlatLoaded(state.object, c.down);
  refresh();
  toast(`Turned to: ${describeDown(c.down).toLowerCase()}.`, 'ok');
}

// ---------- export ----------

function baseName() {
  const n = state.model?.name ?? 'model';
  return n.replace(/\.(stl|3mf)$/i, '');
}

async function exportStl() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const bytes = writeStl(pl.worldPositions(), m.indices, { header: `PrintOptimizer ${VERSION}` });
  const res = await saveBlob(new Blob([bytes], { type: 'model/stl' }), `${baseName()}-optimized.stl`);
  toast(res.message, res.ok ? 'ok' : 'warn');
}

async function export3mf() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  setBusy(true, 'Writing the 3MF');
  try {
    /** @type {Blob} */
    let blob;
    if (m.format === '3mf' && state.file) {
      const pkg = openPackage(new Uint8Array(await state.file.arrayBuffer()));
      blob = new Blob([writePackageWithTransforms(pkg, pl.buildTransforms())], { type: 'model/3mf' });
    } else {
      const res = await write3mf({ ...m, positions: pl.worldPositions() }, { appName: `PrintOptimizer ${VERSION}`, onProgress: setProgress });
      blob = res.blob;
    }
    const check = await verify(blob);
    const res = await saveBlob(blob, `${baseName()}-optimized.3mf`);
    toast(res.ok ? `${res.message}. ${check}` : res.message, res.ok ? 'ok' : 'warn');
  } catch (e) {
    toast(`The 3MF couldn't be written: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

/**
 * Read the export back and compare it with what's on screen.
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
async function verify(blob) {
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  setProgress('Checking the export', 0, 1);
  const back = await loadModel(blobSource(blob), 'check.3mf');
  if (back.indices.length !== m.indices.length) return 'Check: the triangle count changed, so look it over in the slicer.';
  const world = pl.exportPositions();
  let worst = 0;
  for (let i = 0; i < world.length && i < back.positions.length; i++) worst = Math.max(worst, Math.abs(world[i] - back.positions[i]));
  let paint = 0;
  for (let f = 0; f < m.faceState.length; f++) {
    if (m.faceState[f] !== back.faceState[f]) paint++;
    else if (m.faceState[f] === SUBDIV && m.subdiv.get(f) !== back.subdiv.get(f)) paint++;
  }
  if (m.format === 'stl') return worst < 0.01 ? 'Read back and checked.' : `Check: positions differ by up to ${worst.toFixed(3)} mm.`;
  if (paint) return `Check: ${paint} triangles read back with different paint.`;
  return worst < 0.01 ? 'Read back and checked: same shape, same paint.' : `Check: positions differ by up to ${worst.toFixed(3)} mm.`;
}

// ---------- profile panel ----------

function renderProfile() {
  const p = state.profile;
  const printer = /** @type {HTMLSelectElement} */ ($('p-printer'));
  printer.innerHTML = Object.keys(PRINTERS).map((k) => `<option ${k === p.printer ? 'selected' : ''}>${esc(k)}</option>`).join('');
  const mat = /** @type {HTMLSelectElement} */ ($('p-material'));
  mat.innerHTML = MATERIALS.map((k) => `<option ${k === p.material ? 'selected' : ''}>${esc(k)}</option>`).join('');
  for (const k of /** @type {const} */ (['bedX', 'bedY', 'bedZ', 'nozzle', 'layer', 'overhang', 'bridge'])) {
    /** @type {HTMLInputElement} */ ($('p-' + k)).value = String(p[k]);
  }
  $('p-overhang-out').textContent = `${p.overhang}°`;
  const custom = p.printer === 'Custom';
  for (const k of ['bedX', 'bedY', 'bedZ']) /** @type {HTMLInputElement} */ ($('p-' + k)).disabled = !custom;
}

function readProfile() {
  const p = state.profile;
  const printer = /** @type {HTMLSelectElement} */ ($('p-printer')).value;
  if (printer !== p.printer) {
    Object.assign(p, PRINTERS[printer]);
  } else if (printer === 'Custom') {
    for (const k of /** @type {const} */ (['bedX', 'bedY', 'bedZ'])) p[k] = Math.max(10, Number(/** @type {HTMLInputElement} */ ($('p-' + k)).value) || p[k]);
  }
  for (const k of /** @type {const} */ (['nozzle', 'layer', 'overhang', 'bridge'])) {
    const v = Number(/** @type {HTMLInputElement} */ ($('p-' + k)).value);
    if (Number.isFinite(v) && v > 0) p[k] = v;
  }
  p.material = /** @type {HTMLSelectElement} */ ($('p-material')).value;
  saveProfile(p);
  viewer.setBed(p.bedX, p.bedY, p.bedZ);
  renderProfile();
  state.suggestions = [];
  refresh();
}

// ---------- theme ----------

const THEME_KEY = 'printoptimizer.theme';
function applyTheme() {
  let t = 'auto';
  try {
    t = localStorage.getItem(THEME_KEY) || 'auto';
  } catch {
    /* ignore */
  }
  if (t === 'auto') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', t);
  $('btn-theme').textContent = t === 'auto' ? 'Theme: system' : t === 'dark' ? 'Theme: dark' : 'Theme: light';
  viewer.applyTheme();
  recolor();
}
function cycleTheme() {
  let t = 'auto';
  try {
    t = localStorage.getItem(THEME_KEY) || 'auto';
  } catch {
    /* ignore */
  }
  const next = t === 'auto' ? 'dark' : t === 'dark' ? 'light' : 'auto';
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    /* ignore */
  }
  applyTheme();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

// ---------- wiring ----------

const fileInput = /** @type {HTMLInputElement} */ ($('file-input'));
$('btn-open').addEventListener('click', () => fileInput.click());
$('btn-open-2').addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  fileInput.value = '';
  if (f) openFile(f);
});
$('btn-sample').addEventListener('click', () => showModel(makeSample(), null));
$('btn-theme').addEventListener('click', cycleTheme);
$('btn-help').addEventListener('click', () => /** @type {HTMLDialogElement} */ ($('help')).showModal());
$('help-close').addEventListener('click', () => /** @type {HTMLDialogElement} */ ($('help')).close());

const stage = $('stage');
stage.addEventListener('dragover', (e) => {
  e.preventDefault();
  stage.classList.add('dragging');
});
stage.addEventListener('dragleave', () => stage.classList.remove('dragging'));
stage.addEventListener('drop', (e) => {
  e.preventDefault();
  stage.classList.remove('dragging');
  const f = e.dataTransfer?.files?.[0];
  if (f) openFile(f);
});

for (const b of document.querySelectorAll('[data-view]')) {
  b.addEventListener('click', () => {
    state.view = /** @type {any} */ (/** @type {HTMLElement} */ (b).dataset.view);
    recolor();
    renderViewButtons();
  });
}
$('findings').addEventListener('click', (e) => {
  const a = /** @type {HTMLElement} */ (e.target).closest('[data-action]');
  if (!a) return;
  state.view = /** @type {HTMLElement} */ (a).dataset.action === 'show-paint' ? 'paint' : 'overhang';
  recolor();
  renderViewButtons();
});

$('plate-select').addEventListener('change', (e) => {
  state.plate = Number(/** @type {HTMLSelectElement} */ (e.target).value) || 0;
  state.object = state.plates[state.plate]?.objects[0] ?? 0;
  state.suggestions = [];
  state.picking = false;
  viewer.hideHighlight();
  refresh();
  viewer.frameModel();
});
$('object-select').addEventListener('change', (e) => {
  state.object = Number(/** @type {HTMLSelectElement} */ (e.target).value) || 0;
  state.suggestions = [];
  renderOrientation();
});
$('btn-pick').addEventListener('click', () => {
  state.picking = !state.picking;
  if (!state.picking) viewer.hideHighlight();
  renderOrientation();
});
viewer.onPick = (hit) => {
  if (!state.picking || !hit || !state.placement) return;
  state.object = hit.object;
  state.placement.layFlat(hit.object, hit.normal);
  state.picking = false;
  viewer.hideHighlight();
  state.suggestions = [];
  refresh();
  toast('That face is now on the bed.', 'ok');
};
$('btn-suggest').addEventListener('click', suggest);
$('suggestions').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-suggestion]');
  if (b) applySuggestion(Number(/** @type {HTMLElement} */ (b).dataset.suggestion));
});
for (const b of document.querySelectorAll('[data-turn]')) {
  b.addEventListener('click', () => {
    if (!state.placement) return;
    const axis = /** @type {HTMLElement} */ (b).dataset.turn;
    state.placement.turn(state.object, axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : [0, 0, 1], 90);
    refresh();
  });
}
$('btn-reset').addEventListener('click', () => {
  if (!state.placement) return;
  state.placement.reset(state.object);
  refresh();
});
$('btn-frame').addEventListener('click', () => viewer.frameModel());
$('btn-stl').addEventListener('click', exportStl);
$('btn-3mf').addEventListener('click', export3mf);
for (const id of ['p-printer', 'p-material', 'p-bedX', 'p-bedY', 'p-bedZ', 'p-nozzle', 'p-layer', 'p-bridge']) $(id).addEventListener('change', readProfile);
$('p-overhang').addEventListener('input', () => {
  $('p-overhang-out').textContent = `${/** @type {HTMLInputElement} */ ($('p-overhang')).value}°`;
});
$('p-overhang').addEventListener('change', readProfile);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.picking) {
    state.picking = false;
    viewer.hideHighlight();
    renderOrientation();
  }
});

$('version').textContent = `v${VERSION}`;
renderProfile();
viewer.setBed(state.profile.bedX, state.profile.bedY, state.profile.bedZ);
viewer.frameBed();
applyTheme();
setBusy(false);
