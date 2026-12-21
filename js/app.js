/**
 * PrintOptimizer: open an STL or 3MF, see it on the bed, set the printer,
 * check overhangs, find and reshape sideways holes, pick or suggest an
 * orientation, and export without losing the 3MF's colors, paint or slicer
 * settings.
 */
import { Viewer } from './viewer.js';
import { Placement } from './placement.js';
import { loadProfile, saveProfile, PRINTERS, MATERIALS } from './profile.js';
import { makeSampleWithHoles } from './sample.js';
import { overhangColors, paintColors, plainColors, markFaces } from './colors.js';
import { findAllHoles, holesInPart, upOf, tiltOf, holeStatus, matchingHoles, applyHoleFixes, sizeOptions, PURPOSES, SHAPE_INFO } from './hole-work.js';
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
import { mul12, translation12, invert12, transformPositions, rotationBetween } from '../vendor/mesh-kit/src/transform.js';

/** @typedef {import('../vendor/mesh-kit/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../vendor/mesh-kit/src/overhang.js').OverhangResult} OverhangResult */
/** @typedef {import('../vendor/mesh-kit/src/orientation.js').OrientationCandidate} OrientationCandidate */
/** @typedef {import('./hole-work.js').FoundHole} FoundHole */
/** @typedef {import('./hole-work.js').FixShape} FixShape */

export const VERSION = '0.2.1';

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
  /** @type {{ cls: Uint8Array, area: { up: number, mild: number, near: number, over: number, bed: number, bridge: number, hole: number } } | null} */
  overhang: null,
  /** @type {{ idx: Uint32Array, nb: Int32Array, group: Uint16Array }[]} per object, local triangles and edge neighbors */
  topo: [],
  /** @type {FoundHole[]} */
  holes: [],
  /** @type {string | null} */
  selHole: null,
  /** @type {Set<string>} holes the user chose to leave round */
  leftRound: new Set(),
  /** what the hole card is set to */
  choice: { purpose: 'hinge', size: 'keep', custom: 0, shape: /** @type {FixShape | 'upright' | 'leave'} */ ('flatTop') },
  /** @type {Map<number, Int32Array>} per edited part: triangle -> triangle in the file as opened */
  origins: new Map(),
  /** @type {{ model: ModelData, holes: FoundHole[], origins: Map<number, Int32Array>, label: string }[]} */
  undo: [],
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
  if (on) /** @type {HTMLButtonElement} */ ($('btn-undo')).disabled = true;
  else $('btn-undo').toggleAttribute('disabled', !state.undo.length);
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
  state.undo = [];
  state.origins = new Map();
  state.leftRound = new Set();
  state.selHole = null;
  buildPlates();
  buildTopology();
  state.holes = findAllHoles(model);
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

/**
 * Per-object triangles, edge neighbors and part numbers, which the overhang
 * check needs for bridges and for faces hidden between parts. Also counts
 * open edges.
 */
function buildTopology() {
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  let open = 0;
  state.topo = pl.ranges.map((r, oi) => {
    const src = m.indices.subarray(r.f0 * 3, r.f1 * 3);
    const idx = new Uint32Array(src.length);
    for (let k = 0; k < src.length; k++) idx[k] = src[k] - r.v0;
    const nb = buildNeighbors(idx, buildVertexFaces(idx, r.v1 - r.v0));
    for (let i = 0; i < nb.length; i++) if (nb[i] < 0) open++;
    const group = new Uint16Array(r.f1 - r.f0);
    const o = m.objects[oi];
    for (let k = 0; k < o.partCount; k++) {
      const p = m.parts[o.firstPart + k];
      group.fill(k, p.firstFace - r.f0, p.firstFace - r.f0 + p.faceCount);
    }
    return { idx, nb, group };
  });
  state.openEdges = open;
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
  const area = { up: 0, mild: 0, near: 0, over: 0, bed: 0, bridge: 0, hole: 0 };
  pl.ranges.forEach((r, i) => {
    const pos = world.subarray(r.v0 * 3, r.v1 * 3);
    const t = state.topo[i];
    // Sideways holes get their own color and list; their roofs aren't counted as overhangs.
    const holeFaces = new Uint8Array(r.f1 - r.f0);
    for (const f of state.holes) {
      if (f.object !== i || statusOf(f) === 'fine') continue;
      const base = m.parts[f.part].firstFace - r.f0;
      for (const face of f.hole.faces) holeFaces[base + face] = 1;
    }
    const res = analyzeOverhangs(pos, t.idx, { limit: state.profile.overhang, bridge: state.profile.bridge, neighbors: t.nb, group: t.group, holeFaces });
    cls.set(res.cls, r.f0);
    if (state.plateOf[i] === state.plate) for (const k of /** @type {const} */ (['up', 'mild', 'near', 'over', 'bed', 'bridge', 'hole'])) area[k] += res.area[k] ?? 0;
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
  renderHoles();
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
    const sel = selectedHole();
    if (sel && sel.object === i) {
      const base = m.parts[sel.part].firstFace - r.f0;
      markFaces(c, sel.hole.faces.map((f) => f + base));
    }
    viewer.setFaceColors(i, c);
  });
  $('legend').hidden = state.view !== 'overhang';
  $('legend-sel').hidden = !selectedHole();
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
  const small = o.area.over > 1 && o.area.over < 100;
  items.push({
    kind: o.area.over > 1 ? (small ? 'wip' : 'warn') : 'ok',
    title: 'Overhangs past the limit',
    value: o.area.over > 1 ? area(o.area.over) : 'None',
    detail:
      o.area.over <= 1
        ? `Nothing is steeper than ${p.overhang}° from vertical.${o.area.bridge > 1 ? ` ${area(o.area.bridge)} of short flat ceilings will bridge.` : ''}`
        : small
          ? `A small area steeper than ${p.overhang}° from vertical. Small spots like this often print fine; check them on the model.`
          : `Steeper than ${p.overhang}° from vertical, so they need support or a better orientation. Try Suggest under Orientation.`,
    action: o.area.over > 1 ? 'show-overhang' : undefined,
  });
  const onPlate = state.holes.filter((f) => state.plateOf[f.object] === state.plate);
  const needs = onPlate.filter((f) => statusOf(f) === 'needs');
  if (onPlate.length) {
    items.push({
      kind: needs.length ? 'warn' : 'ok',
      title: 'Sideways holes',
      value: needs.length ? `${needs.length} to fix` : 'All set',
      detail: needs.length
        ? `${needs.length === 1 ? 'One round hole lies' : `${needs.length} round holes lie`} on its side, so the top will sag and the hole prints undersized. Pick one under Holes to reshape it for what it holds.`
        : `${onPlate.length === 1 ? 'The hole' : `All ${onPlate.length} holes`} will print cleanly as the part sits now.`,
      action: needs.length ? 'show-holes' : undefined,
    });
  }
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
      detail: state.origins.size
        ? 'A 3MF export keeps the paint, filament colors, plates and slicer settings. Reshaped parts keep the paint on every surface that wasn\u2019t cut.'
        : 'A 3MF export keeps the paint, filament colors, plates and slicer settings exactly as they were.',
      action: painted || m.parts.some((pt) => pt.extruder > 1) ? 'show-paint' : undefined,
    });
  }
  const list = $('findings');
  list.innerHTML = items
    .map(
      (it) => `<li class="finding ${it.kind}">
        <div class="finding-head"><span class="dot ${it.kind}" aria-hidden="true"></span><span class="finding-title">${esc(it.title)}</span><span class="mk-chip ${it.kind}">${esc(it.value)}</span></div>
        <p>${esc(it.detail)}</p>
        ${it.action ? `<button class="link-btn" data-action="${it.action}">${it.action === 'show-paint' ? 'Show the colors' : it.action === 'show-holes' ? 'Go to the first one' : 'Show on the model'}</button>` : ''}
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

// ---------- holes ----------

/** @param {FoundHole} f @returns {'fine' | 'shaped' | 'needs' | 'left'} */
function statusOf(f) {
  const pl = /** @type {Placement} */ (state.placement);
  const s = holeStatus(f.hole, upOf(pl.mats[f.object]), state.profile.overhang);
  return s === 'needs' && state.leftRound.has(f.id) ? 'left' : s;
}

/** @returns {FoundHole | undefined} */
function selectedHole() {
  return state.selHole ? state.holes.find((f) => f.id === state.selHole) : undefined;
}

/** @param {FoundHole} f */
function canEdit(f) {
  const m = /** @type {ModelData} */ (state.model);
  if (m.format !== '3mf') return true;
  return !!m.parts[f.part].source?.whole;
}

const STATUS_CHIP = {
  needs: { kind: 'warn', text: 'Will sag' },
  shaped: { kind: 'ok', text: 'Shaped' },
  fine: { kind: 'ok', text: 'Upright' },
  left: { kind: 'wip', text: 'Left round' },
};
const STATUS_ORDER = { needs: 0, left: 1, shaped: 2, fine: 3 };

function renderHoles() {
  const m = state.model;
  $('btn-undo').toggleAttribute('disabled', !state.undo.length || state.busy);
  $('btn-undo').title = state.undo.length ? `Undo: ${state.undo[state.undo.length - 1].label}` : 'Nothing to undo';
  const list = $('hole-list');
  if (!m) return;
  const onPlate = state.holes.filter((f) => state.plateOf[f.object] === state.plate);
  const needs = onPlate.filter((f) => statusOf(f) === 'needs').length;
  const left = onPlate.filter((f) => statusOf(f) === 'left').length;
  const found = `${onPlate.length} hole${onPlate.length === 1 ? '' : 's'} found`;
  $('holes-summary').textContent = !onPlate.length
    ? 'No round holes found on this plate.'
    : needs
      ? `${found}; ${needs} will sag as the part sits now. Pick one to fix it.`
      : left
        ? `${found}. You chose to leave ${left === 1 ? 'one' : left} round; the rest will print cleanly.`
        : `${found}, and all will print cleanly as the parts sit now.`;
  const multi = new Set(onPlate.map((f) => f.object)).size > 1;
  const sorted = onPlate.slice().sort((a, b) => STATUS_ORDER[statusOf(a)] - STATUS_ORDER[statusOf(b)] || b.hole.radius - a.hole.radius);
  list.innerHTML = sorted
    .map((f) => {
      const st = STATUS_CHIP[statusOf(f)];
      const name = m.objects[f.object].name;
      return `<li><button class="hole-row" data-hole="${esc(f.id)}" aria-current="${f.id === state.selHole}">
        <span class="h-main"><span>\u00d8${(f.hole.radius * 2).toFixed(2)} mm, ${fmt(f.hole.length)} mm long</span>
        <span class="h-sub">${multi ? esc(name) + ' \u00b7 ' : ''}${(f.hole.segments ?? 1) > 1 ? `${(f.hole.segment ?? 0) + 1} of ${f.hole.segments} in a row \u00b7 ` : ''}${Math.round(tiltOf(f.hole, upOf(/** @type {Placement} */ (state.placement).mats[f.object])))}\u00b0 from upright</span></span>
        <span class="mk-chip ${st.kind}">${st.text}</span>
      </button></li>`;
    })
    .join('');
  renderHoleCard();
}

function renderHoleCard() {
  const card = $('hole-card');
  const f = selectedHole();
  if (!f || state.plateOf[f.object] !== state.plate) {
    card.hidden = true;
    card.innerHTML = '';
    return;
  }
  card.hidden = false;
  const st = statusOf(f);
  const d = f.hole.radius * 2;
  const row = (f.hole.segments ?? 1) > 1 ? `, ${(f.hole.segment ?? 0) + 1} of ${f.hole.segments} in a row` : '';
  const head = `<h3>\u00d8${d.toFixed(2)} mm hole, ${fmt(f.hole.length)} mm long${row}</h3>`;
  if (st === 'fine') {
    card.innerHTML = `${head}<p class="why">It points within ${state.profile.overhang}\u00b0 of upright, so it prints round as the part sits now. Nothing to fix.</p>`;
    return;
  }
  if (st === 'shaped') {
    card.innerHTML = `${head}<p class="why">This hole already has a teardrop, flat top or diamond shape, so it prints without support. Check that its point faces up.</p>`;
    return;
  }
  if (!canEdit(f)) {
    card.innerHTML = `${head}<p class="why">This part shares its mesh with another part in the 3MF, so it can't be reshaped here yet. Turning the part so the hole is upright still works.</p>
      <div class="btn-row"><button class="mk-btn" data-hole-act="upright">Turn upright</button></div>`;
    return;
  }
  const c = state.choice;
  const purpose = PURPOSES.find((p) => p.id === c.purpose) ?? PURPOSES[0];
  const sizes = sizeOptions(purpose.id, d);
  if (!sizes.some((o) => o.value === c.size && o.ok)) c.size = 'keep';
  const shapes = /** @type {const} */ (['teardrop', 'flatTop', 'diamond', 'upright', 'leave']);
  const matches = matchingHoles(f, state.holes.filter((h) => state.plateOf[h.object] === state.plate && canEdit(h)), statusOf);
  const inRow = rowHoles(f);
  const cutting = c.shape === 'teardrop' || c.shape === 'flatTop' || c.shape === 'diamond';
  card.innerHTML = `${head}
    <div class="form">
      <label>What goes in it?
        <select class="mk-input" data-hole-field="purpose">${PURPOSES.map((p) => `<option value="${p.id}" ${p.id === purpose.id ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select>
      </label>
    </div>
    <p class="why"><strong>Suggested: ${esc(SHAPE_INFO[purpose.shape].label)}.</strong> ${esc(purpose.why)}</p>
    <fieldset class="shapes">
      <legend>Shape</legend>
      ${shapes
        .map(
          (k) => `<label class="shape-opt"><input type="radio" name="hole-shape" value="${k}" ${k === c.shape ? 'checked' : ''}>
          <span>${esc(SHAPE_INFO[k].label)}${k === purpose.shape ? '<span class="tag">Suggested</span>' : ''}</span>
          <span class="s-detail">${esc(SHAPE_INFO[k].detail)}</span></label>`,
        )
        .join('')}
    </fieldset>
    ${
      cutting
        ? `<div class="form"><label>Size
        <select class="mk-input" data-hole-field="size">${sizes.map((o) => `<option value="${o.value}" ${o.value === c.size ? 'selected' : ''} ${o.ok ? '' : 'disabled'}>${esc(o.label)}${o.ok ? '' : ' (smaller than the hole)'}</option>`).join('')}</select>
      </label>
      ${c.size === 'custom' ? `<label>Diameter (mm) <input class="mk-input" type="number" step="0.05" min="${d.toFixed(2)}" value="${(c.custom || d).toFixed(2)}" data-hole-field="custom"></label>` : ''}
      </div>
      <p class="mk-muted small">Cutting can only make a hole bigger. To make one smaller, change it in your design tool.</p>`
        : ''
    }
    <div class="btn-row">
      ${
        cutting
          ? `<button class="mk-btn primary" data-hole-act="apply">Apply to this hole</button>
             ${inRow.length > 1 && inRow.length < matches.length ? `<button class="mk-btn" data-hole-act="apply-row">Apply to the ${inRow.length} in this row</button>` : ''}
             ${matches.length > 1 ? `<button class="mk-btn" data-hole-act="apply-all">Apply to all ${matches.length} like it</button>` : ''}`
          : c.shape === 'upright'
            ? '<button class="mk-btn primary" data-hole-act="upright">Turn the part</button>'
            : '<button class="mk-btn" data-hole-act="leave">Leave it round</button>'
      }
    </div>
    ${cutting && matches.length > 1 ? `<p class="mk-muted small">\u201cLike it\u201d means round sideways holes on this plate within 0.15 mm of this size.</p>` : ''}`;
}

/**
 * Holes on the same axis line in the same part (hinge knuckles) that still need fixing.
 * @param {FoundHole} f
 * @returns {FoundHole[]}
 */
function rowHoles(f) {
  if ((f.hole.segments ?? 1) < 2) return [f];
  return state.holes.filter((h) => h.part === f.part && h.hole.line === f.hole.line && statusOf(h) === 'needs');
}

/** @param {string} id */
function selectHole(id) {
  const f = state.holes.find((h) => h.id === id);
  if (!f) return;
  if (state.selHole !== id) {
    state.selHole = id;
    const p = PURPOSES.find((q) => q.id === state.choice.purpose) ?? PURPOSES[0];
    state.choice.shape = p.shape;
    state.choice.size = 'keep';
    state.choice.custom = 0;
  }
  state.object = f.object;
  renderHoles();
  recolor();
}

/** The radius the card's size setting asks for. */
function chosenRadius(/** @type {FoundHole} */ f) {
  const c = state.choice;
  const d = f.hole.radius * 2;
  const opt = sizeOptions(c.purpose, d).find((o) => o.value === c.size);
  let want = c.size === 'custom' ? c.custom || d : opt?.d ?? d;
  if (want < d) want = d;
  return want / 2;
}

/** @param {boolean | 'row'} all */
async function applyHoleChoice(all) {
  const f = selectedHole();
  const m = state.model;
  const pl = state.placement;
  if (!f || !m || !pl) return;
  const shape = /** @type {FixShape} */ (state.choice.shape);
  const targets = all === 'row' ? rowHoles(f) : all ? matchingHoles(f, state.holes.filter((h) => state.plateOf[h.object] === state.plate && canEdit(h)), statusOf) : [f];
  // Keep each matching hole's own size unless a bigger size was asked for.
  const extra = chosenRadius(f) - f.hole.radius;
  const fixes = targets.map((t) => ({ found: t, shape, radius: t.hole.radius + Math.max(0, extra), up: upOf(pl.mats[t.object]) }));
  setBusy(true, targets.length > 1 ? `Reshaping ${targets.length} holes` : 'Reshaping the hole');
  try {
    const res = await applyHoleFixes(m, fixes, state.origins);
    state.undo.push({ model: m, holes: state.holes, origins: state.origins, label: `${SHAPE_INFO[shape].label.toLowerCase()} on ${targets.length} hole${targets.length === 1 ? '' : 's'}` });
    if (state.undo.length > 20) state.undo.shift();
    swapModel(res.model);
    state.origins = res.origins;
    const changed = new Set(res.parts);
    state.holes = [...state.holes.filter((h) => !changed.has(h.part)), ...res.parts.flatMap((pi) => holesInPart(res.model, pi))];
    const next = state.holes.find((h) => state.plateOf[h.object] === state.plate && statusOf(h) === 'needs');
    state.selHole = next ? next.id : null;
    refresh();
    toast(`${SHAPE_INFO[shape].label} cut into ${targets.length} hole${targets.length === 1 ? '' : 's'}. Undo takes it back.`, 'ok');
  } catch (e) {
    toast(`The hole couldn't be reshaped: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

/**
 * Show an edited model in place of the current one, keeping every object's
 * orientation, the plate on show and the camera.
 * @param {ModelData} model
 */
function swapModel(model) {
  const pl = /** @type {Placement} */ (state.placement);
  state.model = model;
  state.placement = pl.withModel(model);
  buildTopology();
  viewer.setModel(model, state.placement.ranges);
}

function undoHoles() {
  const u = state.undo.pop();
  if (!u) return;
  swapModel(u.model);
  state.holes = u.holes;
  state.origins = u.origins;
  state.selHole = null;
  refresh();
  toast(`Undone: ${u.label}.`, 'ok');
}

function turnHoleUpright() {
  const f = selectedHole();
  const pl = state.placement;
  if (!f || !pl) return;
  const r = pl.mats[f.object];
  // The hole's axis in the bed's coordinates; turn whichever end is nearer to up.
  const a = f.hole.axis;
  const w = [a[0] * r[0] + a[1] * r[3] + a[2] * r[6], a[0] * r[1] + a[1] * r[4] + a[2] * r[7], a[0] * r[2] + a[1] * r[5] + a[2] * r[8]];
  const dir = w[2] >= 0 ? w : w.map((x) => -x);
  pl.rotate(f.object, rotationBetween(dir, [0, 0, 1]));
  state.suggestions = [];
  refresh();
  toast('Turned the part so that hole points straight up. Check the overhangs it made elsewhere.', 'ok');
}

function leaveHoleRound() {
  const f = selectedHole();
  if (!f) return;
  state.leftRound.add(f.id);
  const next = state.holes.find((h) => state.plateOf[h.object] === state.plate && statusOf(h) === 'needs');
  state.selHole = next ? next.id : null;
  refresh();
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
      blob = new Blob([writePackageWithTransforms(pkg, pl.buildTransforms(), meshEdits())], { type: 'model/3mf' });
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
 * The reshaped parts, in their own 3MF coordinates, with each triangle's
 * original triangle so its paint and other attributes carry over.
 */
function meshEdits() {
  const m = /** @type {ModelData} */ (state.model);
  return [...state.origins.entries()].map(([pi, source]) => {
    const p = m.parts[pi];
    const src = /** @type {NonNullable<typeof p.source>} */ (p.source);
    const indices = m.indices.slice(p.firstFace * 3, (p.firstFace + p.faceCount) * 3);
    for (let i = 0; i < indices.length; i++) indices[i] -= p.firstVertex;
    return { path: src.path, objectId: src.objectId, positions: transformPositions(invert12(src.matrix), m.positions, p.firstVertex, p.firstVertex + p.vertexCount), indices, source };
  });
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
$('btn-sample').addEventListener('click', async () => {
  setBusy(true, 'Building the sample');
  try {
    showModel(await makeSampleWithHoles(), null);
  } finally {
    setBusy(false);
  }
});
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
  if (/** @type {HTMLElement} */ (a).dataset.action === 'show-holes') {
    const first = state.holes.find((h) => state.plateOf[h.object] === state.plate && statusOf(h) === 'needs');
    if (first) selectHole(first.id);
    $('holes-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    state.view = 'overhang';
    recolor();
    renderViewButtons();
    return;
  }
  state.view = /** @type {HTMLElement} */ (a).dataset.action === 'show-paint' ? 'paint' : 'overhang';
  recolor();
  renderViewButtons();
});

$('plate-select').addEventListener('change', (e) => {
  state.plate = Number(/** @type {HTMLSelectElement} */ (e.target).value) || 0;
  state.selHole = null;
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
for (const b of document.querySelectorAll('[data-tilt]')) {
  b.addEventListener('click', () => {
    if (!state.placement) return;
    const axis = /** @type {HTMLElement} */ (b).dataset.tilt;
    state.placement.turn(state.object, axis === 'x' ? [1, 0, 0] : [0, 1, 0], 45);
    state.suggestions = [];
    refresh();
    toast('Tilted 45\u00b0. The part now stands on an edge, so it will need mouse ears or fins to hold it.', 'ok');
  });
}
$('hole-list').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-hole]');
  if (b) selectHole(/** @type {string} */ (/** @type {HTMLElement} */ (b).dataset.hole));
});
$('hole-card').addEventListener('change', (e) => {
  const t = /** @type {HTMLInputElement} */ (e.target);
  const c = state.choice;
  if (t.name === 'hole-shape') c.shape = /** @type {any} */ (t.value);
  else if (t.dataset.holeField === 'purpose') {
    c.purpose = t.value;
    c.shape = (PURPOSES.find((p) => p.id === t.value) ?? PURPOSES[0]).shape;
    c.size = 'keep';
  } else if (t.dataset.holeField === 'size') c.size = t.value;
  else if (t.dataset.holeField === 'custom') c.custom = Number(t.value) || 0;
  renderHoleCard();
});
$('hole-card').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-hole-act]');
  if (!b || state.busy) return;
  const act = /** @type {HTMLElement} */ (b).dataset.holeAct;
  if (act === 'apply') applyHoleChoice(false);
  else if (act === 'apply-all') applyHoleChoice(true);
  else if (act === 'apply-row') applyHoleChoice('row');
  else if (act === 'upright') turnHoleUpright();
  else if (act === 'leave') leaveHoleRound();
});
$('btn-undo').addEventListener('click', undoHoles);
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
