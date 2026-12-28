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
import { findAllHoles, holesInPart, upOf, tiltOf, holeStatus, matchingHoles, applyHoleFixes, sizeOptions, PURPOSES, SHAPE_INFO, leadInSize, findAllCounterbores, bridgeCounterbores, bottomEdges, chamferBottoms } from './hole-work.js';
import { loadGaps, saveGaps, isTuned, FIT_FOR_PURPOSE, guessPin, findAllPins, jointsOn, widenHoles, chamferPins, freePins, closeParts, testPrint3mf, FITS, fitLabel, holeDiameterFor, gapLabel, gapsFromTest } from './fit-work.js';
import { calibrationHoleGaps, RING_GAPS } from '../../mesh-kit/v0.9.0/src/fits.js';
import { jointsOnPlate, jointForHole, choicesFor, hardwareCount, hardware3mf, recommendHardware, boltLength, CHOICES, METRIC, CLEARANCE as BOLT_CLEARANCE } from './hardware-work.js';
import { splitInPrint, featureInPrint, pointOnSide, partBounds, partInPrint, cutFace, latchSize, INSERTS, SIDES } from './feature-work.js';
import { wallThickness } from '../../mesh-kit/v0.9.0/src/features.js';
import { checkInPrint, modelFaces, thickenPlan, thickenInPrint, roundInPrint, leadInInPrint, strainOf, underCeiling, rootCorner } from './check-work.js';
import { partOfFace } from '../../mesh-kit/v0.9.0/src/model-data.js';
import { analyzeOverhangs } from '../../mesh-kit/v0.9.0/src/overhang.js';
import { suggestOrientations } from '../../mesh-kit/v0.9.0/src/orientation.js';
import { buildVertexFaces, buildNeighbors } from '../../mesh-kit/v0.9.0/src/mesh-topology.js';
import { writeStl } from '../../mesh-kit/v0.9.0/src/stl-writer.js';
import { write3mf } from '../../mesh-kit/v0.9.0/src/threemf-writer.js';
import { openPackage, writePackageWithTransforms } from '../../mesh-kit/v0.9.0/src/threemf-package.js';
import { loadModel } from '../../mesh-kit/v0.9.0/src/model-loader.js';
import { blobSource } from '../../mesh-kit/v0.9.0/src/byte-source.js';
import { saveBlob } from '../../mesh-kit/v0.9.0/src/save-file.js';
import { SUBDIV } from '../../mesh-kit/v0.9.0/src/model-data.js';
import { plateShift } from '../../mesh-kit/v0.9.0/src/plates.js';
import { mul12, translation12, invert12, transformPositions, rotationBetween, apply12 } from '../../mesh-kit/v0.9.0/src/transform.js';
import { weldSoup } from '../../mesh-kit/v0.9.0/src/threemf-package.js';

/** @typedef {import('../../mesh-kit/v0.9.0/src/model-data.js').ModelData} ModelData */
/** @typedef {import('../../mesh-kit/v0.9.0/src/overhang.js').OverhangResult} OverhangResult */
/** @typedef {import('../../mesh-kit/v0.9.0/src/orientation.js').OrientationCandidate} OrientationCandidate */
/** @typedef {import('./hole-work.js').FoundHole} FoundHole */
/** @typedef {import('./hole-work.js').FixShape} FixShape */

export const VERSION = '0.8.0';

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
  choice: { purpose: 'hinge', size: 'keep', custom: 0, shape: /** @type {FixShape | 'upright' | 'leave'} */ ('flatTop'), leadIn: true, leadSize: 0, pin: 0, fit: /** @type {import('./fit-work.js').FitKind} */ ('turn') },
  /** @type {{ key: string, list: { a: number, b: number, gap: number }[] } | null} result of the last gap check */
  gapCheck: null,
  /** @type {Map<string, { apart: 'never' | 'sometimes' | 'often', load: 'light' | 'weight' | 'heavy', choice: import('./hardware-work.js').HardwareChoice | null }>} answers for each bolt joint */
  hw: new Map(),
  /** @type {{ id: string, purpose: string }[]} holes the user marked for a bolt or screw */
  hwHoles: [],
  /** @type {{ key: string, list: { part: number, zmin: number, round: number, growth: number, isRound: boolean, area: number }[] } | null} */
  bottom: null,
  /** @type {Map<number, Int32Array>} per edited part: triangle -> triangle in the file as opened */
  origins: new Map(),
  /** @type {{ label: string, mats: number[][], model?: ModelData, holes?: FoundHole[], origins?: Map<number, Int32Array> }[]} */
  undo: [],
  /** @type {{ label: string, mats: number[][], model?: ModelData, holes?: FoundHole[], origins?: Map<number, Int32Array> }[]} */
  redo: [],
  /** bumps whenever the mesh changes, so fins built on the old mesh are dropped */
  modelRev: 0,
  /** @type {Map<number, { res: import('./fin-work.js').FinResult, key: string }>} fins per object */
  fins: new Map(),
  /** @type {string} */
  finNote: '',
  /** @type {Map<number, 'x' | 'y' | 'z'>} the way each object is pulled in use, in its own axes */
  loadDir: new Map(),
  /** turning rings shown on the chosen object */
  rings: true,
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
  /** the feature library's settings and the point a feature goes at */
  ft: newFeatureState(),
  /** deeper checks: results per object, what they were run on, and what is shown */
  dc: newCheckState(),
};

/** Deeper check results, as they start for each model. */
function newCheckState() {
  return {
    key: '',
    /** @type {import('./check-work.js').ObjectChecks[]} */
    results: [],
    /** @type {{ object: number, faces: number[], point?: number[] } | null} */
    show: null,
    radius: 1,
    often: /** @type {'once' | 'sometimes' | 'often'} */ ('sometimes'),
    running: false,
  };
}

/** Feature library settings, as they start for each model. */
function newFeatureState() {
  return {
    part: -1,
    axis: /** @type {'x' | 'y' | 'z'} */ ('z'),
    /** @type {number | null} */
    at: null,
    joint: /** @type {import('../../mesh-kit/v0.9.0/src/features.js').JointKind} */ ('pins'),
    fit: /** @type {'press' | 'snug' | 'slide'} */ ('snug'),
    pin: 'auto',
    stop: true,
    edge: '+y',
    hingePin: '1.75',
    kind: /** @type {import('../../mesh-kit/v0.9.0/src/features.js').FeatureKind} */ ('latch'),
    size: 'M3',
    often: /** @type {'once' | 'sometimes' | 'often'} */ ('sometimes'),
    hook: 1,
    thick: 1.6,
    width: 6,
    flip: false,
    winW: 6,
    /** @type {number | null} */
    winH: null,
    side: /** @type {'+x' | '-x' | '+y' | '-y' | '+z' | '-z'} */ ('-y'),
    u: 0.5,
    v: 0.5,
    /** @type {{ part: number, point: number[], normal: number[], rev: number, how: string } | null} */
    point: null,
    picking: false,
    /** show the cut plane in the view (after the split settings are touched) */
    showPlane: false,
    showMarker: false,
    /** @type {{ key: string, long: number, short: number, area: number } | null} */
    face: null,
    /** @type {{ title: string, notes: string[], warnings: string[] } | null} */
    result: null,
  };
}

/**
 * Stands in for the 3D view when the browser can't draw WebGL, so every
 * check, fix and export still works; only the picture is missing.
 */
class NoView {
  constructor() {
    /** @type {Map<number, any>} */
    this.extras = new Map();
    /** @type {any} */
    this.onPick = null;
  }
  setModel() {} setObjectMatrix() {} setVisible() {} setFaceColors() {} setPickCursor() {} hideHighlight() {}
  frameModel() {} frameBed() {} setBed() {} applyTheme() {} setExtraVisible() {}
  setExtra() {}
  setRings() {} setCutPlane() {} setMarker() {}
  get ringDragging() { return false; }
}

/** @type {Viewer} */
let viewer;
try {
  viewer = new Viewer($('viewport'));
} catch {
  viewer = /** @type {any} */ (new NoView());
  const note = $('no-webgl');
  note.hidden = false;
}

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
  if (on) {
    /** @type {HTMLButtonElement} */ ($('btn-undo')).disabled = true;
    /** @type {HTMLButtonElement} */ ($('btn-redo')).disabled = true;
  } else {
    $('btn-undo').toggleAttribute('disabled', !state.undo.length);
    $('btn-redo').toggleAttribute('disabled', !state.redo.length);
  }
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
  state.redo = [];
  state.origins = new Map();
  state.fins = new Map();
  state.finNote = '';
  state.loadDir = new Map();
  state.modelRev++;
  state.leftRound = new Set();
  state.hw = new Map();
  state.hwHoles = [];
  state.ft = newFeatureState();
  state.dc = newCheckState();
  state.gapCheck = null;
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
  viewer.setRings(state.rings && !state.picking && state.plateOf[state.object] === state.plate ? state.object : -1);
  recolor();
  renderPlates();
  syncFins();
  renderFindings(world);
  renderHoles();
  renderOrientation();
  renderSupports();
  renderStrength();
  renderEdges();
  renderFits();
  renderHardware();
  renderFeatures();
  renderChecks();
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
    const dcs = state.dc.show;
    if (dcs && dcs.object === i && checksCurrent()) markFaces(c, dcs.faces);
    viewer.setFaceColors(i, c);
  });
  $('legend').hidden = state.view !== 'overhang';
  $('legend-sel').hidden = !selectedHole() && !(state.dc.show && checksCurrent());
  $('legend-sel-text').textContent = selectedHole() ? 'Selected hole' : 'Selected check';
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
  items.push(checksFinding());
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
        ${it.action ? `<button class="link-btn" data-action="${it.action}">${it.action === 'show-paint' ? 'Show the colors' : it.action === 'show-holes' ? 'Go to the first one' : it.action === 'show-checks' ? 'Go to Deeper checks' : 'Show on the model'}</button>` : ''}
      </li>`,
    )
    .join('');
  const warn = $('warnings');
  warn.hidden = m.warnings.length === 0;
  warn.innerHTML = m.warnings.length ? `<h3>Notes from reading the file</h3><ul>${m.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : '';
}

// ---------- deeper checks ----------

/** What the checks depend on: the model, the poses of the objects on this plate, and the printer. */
function checkKey() {
  const pl = state.placement;
  const plate = state.plates[state.plate];
  if (!state.model || !pl || !plate) return '';
  const p = state.profile;
  return JSON.stringify([state.modelRev, state.plate, plate.objects.map((i) => Array.from(pl.mats[i], (v) => Math.round(v * 1e4))), p.nozzle, p.layer, p.bridge]);
}

/** The checks on show still match the model as it sits. */
function checksCurrent() {
  return !!state.dc.key && state.dc.key === checkKey();
}

/** Counts across the plate's checked objects. */
function checkCounts() {
  let thin = 0, gone = 0, posts = 0, corners = 0, bridges = 0, arms = 0, armIssues = 0;
  for (const c of state.dc.results) {
    thin += c.r.thin.length;
    gone += c.r.thin.filter((s) => s.severity === 'gone').length;
    posts += c.r.posts.length;
    corners += c.r.corners.filter((k) => k.length >= 5).length;
    bridges += c.r.bridges.length;
    arms += c.r.arms.length;
    armIssues += c.r.arms.filter((a) => armIssuesOf(c, a).length).length;
  }
  return { thin, gone, posts, corners, bridges, arms, armIssues };
}

/** @returns {{ kind: 'ok' | 'wip' | 'warn', title: string, value: string, detail: string, action?: string }} */
function checksFinding() {
  if (!checksCurrent()) {
    return {
      kind: 'wip',
      title: 'Deeper checks',
      value: state.dc.key ? 'Out of date' : 'Not run',
      detail: state.dc.key ? 'The part has turned or changed since the checks ran. Run them again under Deeper checks.' : 'Thin walls, small posts, sharp inside corners, long bridges and latch arms. Run them under Deeper checks.',
      action: 'show-checks',
    };
  }
  const n = checkCounts();
  const bad = n.gone + n.bridges + n.armIssues;
  const soft = n.thin - n.gone + n.posts;
  if (!bad && !soft) {
    return {
      kind: 'ok',
      title: 'Deeper checks',
      value: 'All clear',
      detail: `No thin walls, small posts, long bridges or latch problems${n.arms ? ` (${n.arms === 1 ? 'the latch arm checks out' : `all ${n.arms} latch arms check out`})` : ''}.${n.corners ? ` ${n.corners === 1 ? 'One sharp inside corner' : `${n.corners} sharp inside corners`} could be rounded for strength.` : ''}`,
      action: 'show-checks',
    };
  }
  const parts = [];
  if (n.thin) parts.push(`${n.thin} thin wall${n.thin === 1 ? '' : 's'}`);
  if (n.posts) parts.push(`${n.posts} small post${n.posts === 1 ? '' : 's'}`);
  if (n.bridges) parts.push(`${n.bridges} long bridge${n.bridges === 1 ? '' : 's'}`);
  if (n.armIssues) parts.push(`${n.armIssues} latch arm${n.armIssues === 1 ? '' : 's'} to fix`);
  if (n.corners) parts.push(`${n.corners} sharp inside corner${n.corners === 1 ? '' : 's'}`);
  return {
    kind: bad ? 'warn' : 'wip',
    title: 'Deeper checks',
    value: `${bad + soft} to look at`,
    detail: `Found ${listText(parts)}.`,
    action: 'show-checks',
  };
}

/** @param {string[]} a */
function listText(a) {
  return a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`;
}

/** What's wrong with a latch arm, in short. */
function armIssuesOf(/** @type {import('./check-work.js').ObjectChecks} */ c, /** @type {import('./check-work.js').LatchArm} */ a) {
  const out = [];
  if (a.standsUp) out.push('layers');
  if (a.hook && !strainOf(a, state.profile.material, state.dc.often).ok) out.push('strain');
  if (a.hook && a.leadIn > 60) out.push('lead');
  if (rootCorner(a, c.r.corners)) out.push('root');
  return out;
}

async function runChecks() {
  const m = state.model;
  const pl = state.placement;
  const plate = state.plates[state.plate];
  if (!m || !pl || !plate || state.busy) return;
  setBusy(true, 'Running the deeper checks');
  try {
    /** @type {import('./check-work.js').ObjectChecks[]} */
    const results = [];
    for (const oi of plate.objects) {
      $('busy-label').textContent = `Checking ${m.objects[oi].name}`;
      await new Promise((r) => setTimeout(r, 0));
      results.push(await checkInPrint(m, oi, pl.mats[oi], state.profile));
    }
    state.dc.results = results;
    state.dc.key = checkKey();
    state.dc.show = null;
  } catch (e) {
    toast(`The checks couldn't run: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
  refresh();
}

/**
 * @param {number} ci index into the results
 * @param {number[]} faces checked triangles
 * @param {number[]} [point]
 */
function showCheck(ci, faces, point) {
  const m = /** @type {ModelData} */ (state.model);
  const c = state.dc.results[ci];
  state.dc.show = { object: c.object, faces: modelFaces(m, c, faces), point: point ? toScene(c.object, point) : undefined };
  state.ft.showMarker = false;
  state.view = 'overhang';
  viewer.setMarker(state.dc.show.point ?? null);
  recolor();
  renderViewButtons();
}

const fmt1 = (/** @type {number} */ v) => (Math.round(v * 10) / 10).toString();
const fmt2 = (/** @type {number} */ v) => (Math.round(v * 100) / 100).toString();

function renderChecks() {
  const box = $('dc-results');
  const sum = $('dc-summary');
  const m = state.model;
  const p = state.profile;
  if (!m) {
    box.innerHTML = '';
    return;
  }
  if (!checksCurrent()) {
    if (!state.dc.key) sum.textContent = `Thin walls under ${fmt2(2 * p.nozzle)} mm (two ${p.nozzle} mm nozzle widths), small posts that wobble or snap, sharp inside corners, ceilings wider than your ${p.bridge} mm Longest bridge, and latch arms already in the model. They check the plate on show, as it sits.`;
    else sum.textContent = 'The part has turned or changed, or the printer settings changed, since the checks ran. Run them again to see where things stand now.';
    $('btn-dc-run').textContent = state.dc.key ? 'Run them again' : 'Run the checks';
    box.innerHTML = '';
    if (state.dc.show) { state.dc.show = null; viewer.setMarker(null); }
    return;
  }
  $('btn-dc-run').textContent = 'Run them again';
  const multi = state.dc.results.length > 1;
  const name = (/** @type {number} */ oi) => (multi ? `${esc(m.objects[oi].name)}: ` : '');
  const n = checkCounts();
  sum.textContent = n.thin + n.posts + n.bridges + n.armIssues + n.corners ? 'Show puts each one on the model. Fixes add to or cut the part, and Undo takes any of them back.' : 'Nothing to fix here.';
  /** @type {string[]} */
  const html = [];
  const row = (/** @type {string} */ kind, /** @type {string} */ text, /** @type {string} */ buttons) => `<li class="dc-row ${kind}"><span class="dot ${kind}" aria-hidden="true"></span><span class="dc-text">${text}</span><span class="dc-btns">${buttons}</span></li>`;
  const btn = (/** @type {string} */ act, /** @type {string} */ label, /** @type {string} */ data, primary = false, disabled = false) => `<button class="mk-btn small${primary ? ' primary' : ''}" data-dc="${act}" ${data}${disabled ? ' disabled' : ''}>${label}</button>`;

  // thin walls
  const thinRows = [];
  let canAll = 0;
  state.dc.results.forEach((c, ci) => c.r.thin.forEach((s, si) => {
    const plan = thickenPlan(s);
    if (plan.ok) canAll++;
    const size = s.typical - s.thinnest >= 0.05 ? `${fmt2(s.thinnest)} to ${fmt2(s.typical)} mm` : `${fmt2(s.thinnest)} mm`;
    const what = s.kind === 'side' ? `${size} side wall` : `${size} floor or roof`;
    const why = s.kind === 'side'
      ? s.severity === 'gone' ? `thinner than the ${p.nozzle} mm nozzle, so the slicer may leave it out` : 'only one line thick, so it prints weak'
      : s.severity === 'gone' ? `thinner than one ${p.layer} mm layer, so it may not print at all` : 'only one layer thick, so it prints weak';
    thinRows.push(row(s.severity === 'gone' ? 'warn' : 'wip', `${name(c.object)}<b>${what}</b>, ${fmt1(s.area)} mm², ${why}.${plan.ok ? '' : ' No room to thicken it without closing the gap beside it.'}`,
      btn('show-thin', 'Show', `data-c="${ci}" data-i="${si}"`) + btn('thicken', `Thicken to ${fmt2(s.target)} mm`, `data-c="${ci}" data-i="${si}"`, false, !plan.ok)));
  }));
  html.push(`<h3 class="subhead">Thin walls</h3>`);
  html.push(thinRows.length ? `<ul class="dc-list">${thinRows.slice(0, 8).join('')}</ul>${thinRows.length > 8 ? `<p class="mk-muted small">And ${thinRows.length - 8} more.</p>` : ''}${canAll > 1 ? `<div class="btn-row">${btn('thicken-all', `Thicken all ${canAll}`, '', true)}</div>` : ''}<p class="mk-muted small">Thickening grows the wall out on both sides, or one side where the other sits on the bed or close to another wall, so check any fit it touches.</p>` : `<p class="mk-muted small">None under ${fmt2(2 * p.nozzle)} mm.</p>`);

  // small posts
  const postRows = [];
  state.dc.results.forEach((c, ci) => c.r.posts.forEach((q, qi) => {
    postRows.push(row('wip', `${name(c.object)}<b>${fmt1(q.width)} mm post, ${fmt1(q.height)} mm tall</b>, starting ${fmt1(q.z0 - c.bedZ)} mm up.`, btn('show-post', 'Show', `data-c="${ci}" data-i="${qi}"`)));
  }));
  html.push(`<h3 class="subhead">Small posts</h3>`);
  html.push(postRows.length ? `<ul class="dc-list">${postRows.join('')}</ul><p class="mk-muted small">Tall and thin, so it can wobble as the nozzle passes and snap along a layer. Make it wider if you can, print it slower or with a brim, or print it lying down as its own part.</p>` : '<p class="mk-muted small">None that will wobble.</p>');

  // long bridges
  const brRows = [];
  state.dc.results.forEach((c, ci) => c.r.bridges.forEach((b, bi) => {
    brRows.push(row('warn', `${name(c.object)}<b>${fmt1(b.width)} mm across</b>, ${fmt1(b.z - c.bedZ)} mm up, ${fmt1(b.area)} mm².`, btn('show-bridge', 'Show', `data-c="${ci}" data-i="${bi}"`)));
  }));
  html.push(`<h3 class="subhead">Long bridges</h3>`);
  html.push(brRows.length ? `<ul class="dc-list">${brRows.join('')}</ul><p class="mk-muted small">Flat ceilings wider than your ${p.bridge} mm Longest bridge sag in the middle. Turn the part, add support under them in the slicer, or split the part at that height under Feature library.</p>` : `<p class="mk-muted small">Every flat ceiling is within your ${p.bridge} mm Longest bridge.</p>`);

  // latch arms
  const armRows = [];
  state.dc.results.forEach((c, ci) => c.r.arms.forEach((a, ai) => {
    const issues = armIssuesOf(c, a);
    const st = a.hook ? strainOf(a, p.material, state.dc.often) : null;
    const lines = [];
    lines.push(a.standsUp ? `<span class="ft-warn">Stands up as the part sits, so it would snap along a layer. Turn the part so the arm lies flat.</span>` : 'Lies along the layers.');
    if (!a.hook) lines.push('No hook found near the tip, so the stretch couldn’t be checked.');
    else if (st) {
      const pct = (/** @type {number} */ v) => `${(Math.round(v * 1000) / 10).toFixed(1)}%`;
      lines.push(st.ok ? `A ${fmt2(a.hook)} mm hook stretches the root ${pct(st.strain)}; ${p.material} takes ${pct(st.allowed)} for a latch opened ${state.dc.often === 'once' ? 'once' : state.dc.often}.`
        : `<span class="ft-warn">A ${fmt2(a.hook)} mm hook stretches the root ${pct(st.strain)}, past the ${pct(st.allowed)} ${p.material} takes, so it may crack. Make the arm at least ${fmt1(st.needLength)} mm long or no thicker than ${fmt1(st.maxThickness)} mm.</span>`);
      lines.push(a.leadIn > 60 ? `<span class="ft-warn">The hook’s front is square, so it butts into the catch.</span>` : `The hook has a ${a.leadIn}° lead-in.`);
    }
    const root = rootCorner(a, c.r.corners);
    lines.push(root ? `<span class="ft-warn">The root is a sharp corner, where arms snap.</span>` : 'The root is rounded or chamfered.');
    const buttons = btn('show-arm', 'Show', `data-c="${ci}" data-i="${ai}"`)
      + (a.hook && a.leadIn > 60 ? btn('lead-in', 'Add a lead-in', `data-c="${ci}" data-i="${ai}"`) : '')
      + (root ? btn('round-root', 'Round the root', `data-c="${ci}" data-i="${ai}"`) : '');
    armRows.push(row(issues.length ? 'warn' : 'ok', `${name(c.object)}<b>${fmt2(a.thickness)} × ${fmt1(a.length)} mm arm</b>, ${fmt1(a.width)} mm wide.<br>${lines.join('<br>')}`, buttons));
  }));
  html.push(`<h3 class="subhead">Latch arms</h3>`);
  html.push(armRows.length
    ? `<label class="inline-field">Opened <select id="dc-often" class="mk-input">${[['once', 'once'], ['sometimes', 'sometimes'], ['often', 'often']].map(([v, l]) => `<option value="${v}"${state.dc.often === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label><ul class="dc-list">${armRows.join('')}</ul>`
    : '<p class="mk-muted small">No snap-fit arms found. The Feature library can add one.</p>');

  // sharp inside corners
  /** @type {{ ci: number, k: import('./check-work.js').Corner, ki: number }[]} */
  const long = [];
  let short = 0;
  state.dc.results.forEach((c, ci) => c.r.corners.forEach((k, ki) => (k.length >= 5 ? long.push({ ci, k, ki }) : short++)));
  long.sort((a, b) => b.k.length - a.k.length);
  html.push(`<h3 class="subhead">Sharp inside corners</h3>`);
  if (long.length) {
    const rows = long.slice(0, 8).map(({ ci, k, ki }) => row('wip', `${name(state.dc.results[ci].object)}<b>${k.angle}° corner, ${fmt1(k.length)} mm long</b>${underCeiling(k) ? ', under a ceiling' : ''}.`, btn('show-corner', 'Show', `data-c="${ci}" data-i="${ki}"`) + btn('round-corner', 'Round', `data-c="${ci}" data-i="${ki}"`)));
    html.push(`<ul class="dc-list">${rows.join('')}</ul>${long.length > 8 ? `<p class="mk-muted small">And ${long.length - 8} more.</p>` : ''}
      <label class="inline-field">Radius <select id="dc-radius" class="mk-input">${[0.5, 1, 2, 3].map((r) => `<option value="${r}"${state.dc.radius === r ? ' selected' : ''}>${r} mm</option>`).join('')}</select>${btn('round-all', `Round all ${long.length}`, '', false)}</label>
      <p class="mk-muted small">Stress gathers in a sharp inside corner, so that's where a part cracks under load. A round spreads it. Corners under a ceiling get a straight 45° fill instead, which prints without support. Rounding a pocket's corners makes it a little smaller there, so leave alone any corner something has to sit into. ${short ? `${short} shorter corner${short === 1 ? ' is' : 's are'} left out.` : ''}</p>`);
  } else html.push(`<p class="mk-muted small">None at least 5 mm long.${short ? ` ${short} shorter one${short === 1 ? ' is' : 's are'} left out.` : ''}</p>`);

  box.innerHTML = html.join('');
}

/** @param {HTMLElement} b */
function checkTarget(b) {
  const ci = Number(b.dataset.c), i = Number(b.dataset.i);
  return { ci, i, c: state.dc.results[ci] };
}

/** Run a fix, then the checks again on the changed model. */
async function checkFix(/** @type {string} */ label, /** @type {string} */ busy, /** @type {() => Promise<any>} */ run, /** @type {(res: any) => string} */ done) {
  await runEdit(label, busy, run, done);
  if (state.dc.key && !checksCurrent()) runChecks();
}

$('btn-dc-run').addEventListener('click', () => runChecks());
$('dc-results').addEventListener('change', (e) => {
  const t = /** @type {HTMLSelectElement} */ (e.target);
  if (t.id === 'dc-radius') state.dc.radius = Number(t.value) || 1;
  if (t.id === 'dc-often') {
    state.dc.often = /** @type {any} */ (t.value);
    refresh();
  }
});
$('dc-results').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement | null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-dc]'));
  if (!b || !checksCurrent()) return;
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  const act = b.dataset.dc;
  const { ci, i, c } = checkTarget(b);
  const mat = c ? pl.mats[c.object] : null;
  const s = (/** @type {number} */ n, /** @type {string} */ w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const doneMsg = (/** @type {any} */ res, /** @type {string} */ what) => res.info.done ? `${what}${res.info.skipped ? ` ${res.info.skipped === 1 ? 'One spot was' : `${res.info.skipped} spots were`} left alone, where something sits too close.` : ''} Undo takes it back.` : 'Nothing was changed: something sits too close to each spot.';
  switch (act) {
    case 'show-thin': return showCheck(ci, c.r.thin[i].sides.flat(), c.r.thin[i].center);
    case 'show-post': {
      const q = c.r.posts[i];
      return showCheck(ci, [], [q.center[0], q.center[1], q.z1]);
    }
    case 'show-bridge': return showCheck(ci, c.r.bridges[i].faces);
    case 'show-arm': return showCheck(ci, c.r.arms[i].faces, c.r.arms[i].root);
    case 'show-corner': {
      const k = c.r.corners[i];
      return showCheck(ci, k.faces, k.p0.map((v, j) => (v + k.p1[j]) / 2));
    }
    case 'thicken': {
      const spot = c.r.thin[i];
      return checkFix('thicken a thin wall', 'Thickening the wall', () => thickenInPrint(m, c, [spot], /** @type {any} */ (mat), state.origins, partEditable), (res) => doneMsg(res, `Thickened the wall to ${fmt2(spot.target)} mm.`));
    }
    case 'thicken-all': {
      const jobs = state.dc.results.map((cc) => ({ cc, spots: cc.r.thin.filter((sp) => thickenPlan(sp).ok) })).filter((j) => j.spots.length);
      return checkFix('thicken thin walls', 'Thickening the walls', async () => {
        let model = m, origins = state.origins, done = 0, skipped = 0;
        /** @type {number[]} */
        const parts = [];
        for (const j of jobs) {
          // each object's parts are its own, so the others' edits don't move these spots
          let res;
          try { res = await thickenInPrint(model, j.cc, j.spots, pl.mats[j.cc.object], origins, partEditable); } catch { skipped++; continue; }
          model = res.model; origins = res.origins; done += res.info.done; skipped += res.info.skipped; parts.push(...res.parts);
        }
        if (!done) throw new Error('something sits too close to each spot, or the parts share their meshes in the 3MF, so nothing was changed.');
        return { model, origins, parts, info: { done, skipped } };
      }, (res) => doneMsg(res, `Thickened ${s(res.info.done, 'wall')}.`));
    }
    case 'round-corner': {
      const k = c.r.corners[i];
      const r = state.dc.radius;
      return checkFix('round an inside corner', 'Rounding the corner', () => roundInPrint(m, c, [k], r, /** @type {any} */ (mat), state.origins, partEditable), (res) => doneMsg(res, underCeiling(k) ? `Filled the corner at 45° (${r} mm).` : `Rounded the corner (${r} mm).`));
    }
    case 'round-all': {
      const r = state.dc.radius;
      return checkFix('round inside corners', 'Rounding the corners', async () => {
        let model = m, origins = state.origins, done = 0, skipped = 0;
        /** @type {number[]} */
        const parts = [];
        for (const cc of state.dc.results) {
          const ks = cc.r.corners.filter((k) => k.length >= 5);
          if (!ks.length) continue;
          let res;
          try { res = await roundInPrint(model, cc, ks, r, pl.mats[cc.object], origins, partEditable); } catch { skipped++; continue; }
          model = res.model; origins = res.origins; done += res.info.done; skipped += res.info.skipped; parts.push(...res.parts);
        }
        if (!done) throw new Error('something sits too close to each spot, or the parts share their meshes in the 3MF, so nothing was changed.');
        return { model, origins, parts, info: { done, skipped } };
      }, (res) => doneMsg(res, `Rounded ${s(res.info.done, 'corner')} (${r} mm).`));
    }
    case 'lead-in': {
      const a = c.r.arms[i];
      return checkFix('lead-in on a latch hook', 'Cutting the lead-in', () => leadInInPrint(m, c, a, /** @type {any} */ (mat), state.origins, partEditable), (res) => doneMsg(res, 'Cut a lead-in on the hook\u2019s front.'));
    }
    case 'round-root': {
      const a = c.r.arms[i];
      const k = rootCorner(a, c.r.corners);
      if (!k) return;
      const r = Math.max(0.5, Math.round(a.thickness * 5) / 10);
      return checkFix('round a latch root', 'Rounding the root', () => roundInPrint(m, c, [k], r, /** @type {any} */ (mat), state.origins, partEditable), (res) => doneMsg(res, `Rounded the root (${r} mm).`));
    }
  }
});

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
  $('btn-undo').title = state.undo.length ? `Undo: ${state.undo[state.undo.length - 1].label} (Ctrl+Z)` : 'Nothing to undo';
  $('btn-redo').toggleAttribute('disabled', !state.redo.length || state.busy);
  $('btn-redo').title = state.redo.length ? `Redo: ${state.redo[state.redo.length - 1].label} (Ctrl+Y)` : 'Nothing to redo';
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
  const c0 = state.choice;
  if (!c0.leadSize) c0.leadSize = leadInSize(f.hole.radius);
  const leadSizes = [...new Set([0.3, 0.4, 0.5, 0.6, 0.8, 1, c0.leadSize])].sort((x, y) => x - y);
  const leadPick = `<select class="mk-input" data-hole-field="leadSize">${leadSizes.map((v) => `<option value="${v}" ${v === c0.leadSize ? 'selected' : ''}>${v} mm</option>`).join('')}</select>`;
  if (st === 'fine' || st === 'shaped') {
    const why = st === 'fine'
      ? `It points within ${state.profile.overhang}\u00b0 of upright, so it prints round as the part sits now. Nothing to fix.`
      : 'This hole already has a teardrop, flat top or diamond shape, so it prints without support. Check that its point faces up.';
    const fitForm = st === 'fine' && canEdit(f) ? pinFitFields(f, true) + hwMarkButton(f) : '';
    card.innerHTML = `${head}<p class="why">${why}</p>
      ${fitForm}
      ${canEdit(f) ? `<label class="inline-field">Lead-in chamfer ${leadPick}</label>
      <p class="mk-muted small">A small 45\u00b0 chamfer on each open end, so a pin, bolt or filament finds the hole and slides in.</p>
      <div class="btn-row"><button class="mk-btn" data-hole-act="lead">Add lead-in chamfer</button></div>` : ''}`;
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
      ${c.size === 'fit' ? pinFitFields(f, false) : ''}
      <p class="mk-muted small">Cutting can only make a hole bigger. To make one smaller, change it in your design tool.</p>
      <label class="inline-field"><input type="checkbox" data-hole-field="leadIn" ${c.leadIn ? 'checked' : ''}> Lead-in chamfer on the open ends ${leadPick}</label>`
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
    ${cutting && matches.length > 1 ? `<p class="mk-muted small">\u201cLike it\u201d means round sideways holes on this plate within 0.15 mm of this size.</p>` : ''}
    ${purpose.id === 'bolt' || purpose.id === 'thread' ? hwMarkButton(f) : ''}`;
}

/** A button that adds a hole to Replace the hardware, if it's a bolt or screw size. */
function hwMarkButton(/** @type {FoundHole} */ f) {
  const j = jointForHole(f, state.choice.purpose === 'thread' ? 'thread' : 'bolt');
  if (!j) return '';
  const on = state.hwHoles.some((h) => h.id === f.id);
  return `<div class="btn-row"><button class="mk-btn" data-hole-act="hw" ${on ? 'disabled' : ''}>${on ? `Listed under Replace the hardware (${j.size})` : `Print the ${j.size} hardware for this hole`}</button></div>`;
}

/** The gap table for the filament set in the printer panel. */
function gaps() {
  return loadGaps(state.profile.material);
}

/** Hole diameter the card's pin and fit ask for. */
function fitDiameter(/** @type {FoundHole} */ f) {
  const c = state.choice;
  const g = gaps()[c.fit];
  if (!c.pin) c.pin = guessPin(f.hole.radius * 2, g);
  return holeDiameterFor(c.pin, g);
}

/**
 * Pin size and fit fields for the hole card.
 * @param {FoundHole} f
 * @param {boolean} withButton add a button that resizes the hole now (upright holes)
 */
function pinFitFields(f, withButton) {
  const c = state.choice;
  const d = f.hole.radius * 2;
  const want = fitDiameter(f);
  const mat = state.profile.material;
  const g = gaps();
  const noun = fitLabel(mat, c.fit).toLowerCase().replace(/^(snug|sliding|turning)$/, '$1 fit');
  const note = want > d + 0.01
    ? `The hole becomes \u00d8${want.toFixed(2)} mm: a ${fmt(c.pin)} mm pin plus the ${fmt(g[c.fit])} mm gap for a ${noun} in ${mat}.`
    : `This hole is already \u00d8${d.toFixed(2)} mm, ${want < d - 0.01 ? 'looser than' : 'right at'} a ${noun} for a ${fmt(c.pin)} mm pin (\u00d8${want.toFixed(2)} mm). Cutting can only make holes bigger, so it stays as it is.`;
  return `<div class="form fit-fields">
      <label>Pin or rod diameter (mm) <input class="mk-input" type="number" step="0.05" min="0.3" value="${c.pin}" data-hole-field="pin"></label>
      <label>Fit
        <select class="mk-input" data-hole-field="fit">${FITS.map((x) => `<option value="${x.id}" ${x.id === c.fit ? 'selected' : ''}>${esc(fitLabel(mat, x.id))} (${g[x.id] >= 0 ? '+' : ''}${fmt(g[x.id])} mm)</option>`).join('')}</select>
      </label>
    </div>
    <p class="mk-muted small">${esc(note)} 1.75 mm filament makes a good hinge pin.</p>
    ${withButton && want > d + 0.01 ? `<div class="btn-row"><button class="mk-btn" data-hole-act="fit">Make it \u00d8${want.toFixed(2)} mm</button></div>` : ''}`;
}

/** Open an upright hole to the size the pin and fit ask for. */
function fitUprightHole() {
  const f = selectedHole();
  const pl = state.placement;
  if (!f || !pl) return;
  const d = fitDiameter(f);
  if (d <= f.hole.radius * 2 + 0.01) return;
  runEdit('resize a hole for a pin', 'Resizing the hole', () => widenHoles(/** @type {ModelData} */ (state.model), [{ found: f, radius: d / 2 }], pl.mats, state.profile.overhang, state.origins), `The hole is now \u00d8${d.toFixed(2)} mm. Undo takes it back.`);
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
    state.choice.leadSize = leadInSize(f.hole.radius);
    state.choice.pin = 0;
    state.choice.fit = FIT_FOR_PURPOSE[state.choice.purpose] ?? 'slide';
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
  let want = c.size === 'custom' ? c.custom || d : c.size === 'fit' ? fitDiameter(f) : opt?.d ?? d;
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
  const lead = state.choice.leadIn ? state.choice.leadSize : 0;
  const fixes = targets.map((t) => ({ found: t, shape, radius: t.hole.radius + Math.max(0, extra), up: upOf(pl.mats[t.object]), leadIn: lead }));
  setBusy(true, targets.length > 1 ? `Reshaping ${targets.length} holes` : 'Reshaping the hole');
  try {
    const res = await applyHoleFixes(m, fixes, state.origins);
    pushUndo(`${SHAPE_INFO[shape].label.toLowerCase()} on ${targets.length} hole${targets.length === 1 ? '' : 's'}`, { model: m, holes: state.holes, origins: state.origins });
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
 * Run a mesh edit with the busy screen, undo, and fresh hole lists for the parts it changed.
 * @param {string} label for Undo
 * @param {string} busy
 * @param {() => Promise<{ model: ModelData, origins: Map<number, Int32Array>, parts: number[] }>} run
 * @param {string | ((res: any) => string)} done toast, or a function of the result that writes it
 */
async function runEdit(label, busy, run, done) {
  const m = state.model;
  if (!m || !state.placement || state.busy) return;
  setBusy(true, busy);
  try {
    const res = await run();
    pushUndo(label, { model: m, holes: state.holes, origins: state.origins });
    swapModel(res.model);
    state.origins = res.origins;
    const changed = new Set(res.parts);
    state.holes = [...state.holes.filter((h) => !changed.has(h.part)), ...res.parts.flatMap((pi) => holesInPart(res.model, pi))];
    state.selHole = null;
    state.bottom = null;
    refresh();
    toast(typeof done === 'function' ? done(res) : done, 'ok');
  } catch (e) {
    toast(`That change couldn't be made: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

function addLeadIn() {
  const f = selectedHole();
  const pl = state.placement;
  if (!f || !pl) return;
  const size = state.choice.leadSize;
  runEdit('lead-in chamfer on a hole', 'Cutting the lead-in chamfer', () => applyHoleFixes(/** @type {ModelData} */ (state.model), [{ found: f, shape: null, radius: f.hole.radius, up: upOf(pl.mats[f.object]), leadIn: size }], state.origins), `Added a ${size} mm lead-in chamfer. Undo takes it back.`);
}

/** Counterbores on the plate on show, as the parts sit now. */
function plateCounterbores() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return [];
  return findAllCounterbores(m, state.holes.filter((h) => state.plateOf[h.object] === state.plate && canEdit(h)), (o) => upOf(pl.mats[o]));
}

/** @param {number | 'all'} which */
function bridgeCounterbore(which) {
  const all = plateCounterbores();
  const list = which === 'all' ? all : all.slice(which, which + 1);
  if (!list.length) return;
  runEdit(`stepped bridge in ${list.length} counterbore${list.length === 1 ? '' : 's'}`, 'Cutting the stepped bridges', () => bridgeCounterbores(/** @type {ModelData} */ (state.model), list, state.profile.layer, state.origins), `Stepped bridge cut into ${list.length} counterbore${list.length === 1 ? '' : 's'}. Undo takes it back.`);
}

let bottomJob = 0;
/** Measure the chosen object's bottom edge (once per pose and mesh). */
async function measureBottom() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const key = `${state.modelRev}|${state.object}|${pl.mats[state.object].map((x) => x.toFixed(5)).join(',')}`;
  if (state.bottom?.key === key) return;
  const job = ++bottomJob;
  try {
    const list = await bottomEdges(m, state.object, pl.mats[state.object]);
    if (job !== bottomJob) return;
    state.bottom = { key, list };
    renderEdges();
  } catch (e) {
    $('bottom-result').textContent = `The bottom edge couldn't be checked: ${e instanceof Error ? e.message : e}`;
  }
}

/** @param {number} part */
function partEditable(part) {
  const m = /** @type {ModelData} */ (state.model);
  return m.format !== '3mf' || !!m.parts[part].source?.whole;
}

/** @param {'round' | 'foot'} kind */
function chamferBottom(kind) {
  const m = state.model;
  const pl = state.placement;
  const b = state.bottom;
  if (!m || !pl || !b) return;
  // An elephant-foot chamfer goes on the main part only: inlaid labels and logos keep their exact outline.
  const editable = b.list.filter((p) => partEditable(p.part));
  const biggest = editable.reduce((best, p) => (!best || p.area > best.area ? p : best), /** @type {typeof editable[number] | null} */ (null));
  const parts = kind === 'round' ? editable.filter((p) => p.isRound) : biggest ? [biggest] : [];
  if (!parts.length) {
    toast('This part shares its mesh with another part in the 3MF, so it can\u2019t be cut here yet.', 'warn');
    return;
  }
  const height = kind === 'round' ? Math.max(...parts.filter((p) => p.isRound).map((p) => p.round)) : Number(/** @type {HTMLSelectElement} */ ($('foot-size')).value) || 0.4;
  runEdit(kind === 'round' ? 'chamfer the rounded bottom edge' : 'elephant-foot chamfer', 'Cutting the bottom chamfer', () => chamferBottoms(m, parts, pl.mats[state.object], height, state.profile.layer, state.origins), `The bottom edge is now a ${fmt(height)} mm, 45\u00b0 chamfer. Undo takes it back.`);
}

function renderEdges() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const cbs = plateCounterbores();
  $('cb-summary').textContent = cbs.length
    ? `${cbs.length} pocket${cbs.length === 1 ? '' : 's'} printed face down under a narrower hole. The ring of ceiling hangs in the air and sags.`
    : 'No counterbores printed face down on this plate.';
  const multi = new Set(cbs.map((c) => c.object)).size > 1;
  $('cb-list').innerHTML = cbs
    .map((c, i) => `<li class="hole-row"><span class="h-main"><span>\u00d8${(c.cb.wide.radius * 2).toFixed(1)} mm pocket under a \u00d8${(c.cb.narrow.radius * 2).toFixed(1)} mm hole</span>${multi ? `<span class="h-sub">${esc(m.objects[c.object].name)}</span>` : ''}</span><button class="mk-btn" data-cb="${i}">Bridge it</button></li>`)
    .join('');
  $('btn-cb-all').hidden = cbs.length < 2;
  $('btn-cb-all').textContent = `Bridge all ${cbs.length}`;
  const key = `${state.modelRev}|${state.object}|${pl.mats[state.object].map((x) => x.toFixed(5)).join(',')}`;
  const b = state.bottom?.key === key ? state.bottom : null;
  const out = $('bottom-result');
  const roundBtn = $('btn-bottom-round');
  if (!b) {
    out.textContent = 'Checking the bottom edge\u2026';
    roundBtn.hidden = true;
    measureBottom();
    return;
  }
  const round = Math.max(0, ...b.list.filter((p) => p.isRound).map((p) => p.round));
  const name = m.objects[state.object].name;
  if (round >= 0.4) {
    out.textContent = `${name} has a rounded bottom edge about ${fmt(round)} mm tall. It starts steeper than 45\u00b0, so the first layers can droop or curl. A 45\u00b0 chamfer prints cleaner.`;
    roundBtn.hidden = false;
    roundBtn.textContent = `Make it a ${fmt(round)} mm chamfer`;
  } else {
    const chamfer = Math.max(0, ...b.list.map((p) => p.round));
    out.textContent = chamfer >= 0.2
      ? `${name} already has a bottom chamfer about ${fmt(chamfer)} mm tall, which prints cleanly.`
      : `${name} has a sharp bottom edge. A small chamfer hides elephant foot, the first layer squashed wider than the part.`;
    roundBtn.hidden = true;
  }
}

// ---------- fits and gaps ----------

/** Pins and holes on the plate on show, and the pins sitting in holes. */
function plateFits() {
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  const onPlate = (/** @type {FoundHole} */ f) => state.plateOf[f.object] === state.plate;
  const pins = findAllPins(m).filter(onPlate);
  const holes = state.holes.filter(onPlate);
  const joints = jointsOn(pins, holes, pl.mats);
  return { pins, joints };
}

function renderFits() {
  const mat = state.profile.material;
  const g = gaps();
  $('gap-intro').textContent = `How much bigger a hole is than the pin that goes in it, in ${mat}. ${isTuned(mat) ? 'Tuned from your test print.' : 'Starting values; the test print tunes them to your printer.'}`;
  const rows = /** @type {[keyof typeof g, string, string][]} */ ([
    ...FITS.map((f) => /** @type {[any, string, string]} */ ([f.id, fitLabel(mat, f.id), mat === 'TPU' && f.id === 'press' ? 'The hole is smaller and the TPU stretches over the pin.' : f.detail])),
    ['fuse', 'Printed together', 'Smallest gap between parts printed side by side that still come apart.'],
    ...(mat === 'TPU' ? [] : [/** @type {[any, string, string]} */ (['thread', 'Printed threads', 'Between a printed bolt and its nut, shared between them.'])]),
  ]);
  $('gap-rows').innerHTML = rows
    .map(([k, label, detail]) => `<tr><th scope="row"><span>${esc(label)}</span><span class="g-detail">${esc(detail)}</span></th>
      <td><input class="mk-input" type="number" step="0.05" value="${g[k]}" data-gap="${k}" aria-label="${esc(label)} gap in mm"> mm</td></tr>`)
    .join('');
  renderCalForm();
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const { pins, joints } = plateFits();
  const jointPins = new Set(joints.map((j) => j.pin.id));
  $('joint-summary').textContent = joints.length
    ? `${joints.length} pin${joints.length === 1 ? ' sits' : 's sit'} inside a hole, so ${joints.length === 1 ? 'it prints' : 'they print'} in place. Each needs at least ${fmt(g.fuse)} mm all round in ${mat} to break free.`
    : pins.length
      ? 'No pins sit inside holes on this plate.'
      : 'No round pins on this plate.';
  $('joint-list').innerHTML = joints
    .map((j, i) => {
      const fuses = j.radial < g.fuse - 0.005;
      const want = j.pin.hole.radius * 2 + 2 * g.fuse;
      const edit = partEditable(j.hole.part);
      return `<li class="hole-row"><span class="h-main"><span>\u00d8${(j.pin.hole.radius * 2).toFixed(2)} mm pin in a \u00d8${(j.hole.hole.radius * 2).toFixed(2)} mm hole</span>
        <span class="h-sub">${fmt(j.radial)} mm all round${j.pin.part === j.hole.part ? '' : ` \u00b7 ${esc(m.parts[j.pin.part].name)} in ${esc(m.parts[j.hole.part].name)}`}</span></span>
        ${fuses
          ? edit ? `<button class="mk-btn" data-joint="${i}" title="Open the hole to \u00d8${want.toFixed(2)} mm">Widen to \u00d8${want.toFixed(2)}</button>` : '<span class="mk-chip warn">May fuse</span>'
          : '<span class="mk-chip ok">Has room</span>'}</li>`;
    })
    .join('');
  const free = freePins(m, pins.filter((p) => !jointPins.has(p.id) && partEditable(p.part)));
  const sideways = free.filter((p) => tiltOf(p.hole, upOf(pl.mats[p.object])) > 60).length;
  $('pin-summary').hidden = !free.length;
  $('pin-row').hidden = !free.length;
  $('pin-summary').textContent = free.length
    ? `${free.length} pin${free.length === 1 ? ' has' : 's have'} a free tip. A small chamfer helps a pin find its hole.${sideways ? ` ${sideways} of them lie on their side, so their layers run across the pin and it snaps easily; standing them up makes them stronger.` : ''}`
    : '';
  const key = gapKey();
  const out = $('gap-result');
  if (state.gapCheck?.key === key) {
    const list = state.gapCheck.list;
    out.hidden = false;
    out.textContent = list.length
      ? `${list.length} pair${list.length === 1 ? '' : 's'} of parts come closer than ${fmt(g.fuse)} mm without touching, so they may fuse while printing: ${list.slice(0, 6).map((x) => `${m.parts[x.a].name} and ${m.parts[x.b].name} (${fmt(x.gap)} mm)`).join('; ')}${list.length > 6 ? '; and more' : ''}.`
      : `No parts on this plate come closer than ${fmt(g.fuse)} mm without touching.`;
  } else {
    out.hidden = true;
  }
}

function gapKey() {
  const pl = /** @type {Placement} */ (state.placement);
  return `${state.modelRev}|${state.plate}|${gaps().fuse}|${pl.mats.map((m) => m.map((x) => x.toFixed(4)).join(',')).join(';')}`;
}

/** Fields for what the user saw on the test print. */
function renderCalForm() {
  const mat = state.profile.material;
  const hg = calibrationHoleGaps(mat);
  const opts = (/** @type {number[]} */ list, /** @type {number} */ now) => `<option value="-1">Not sure</option>${list.map((x, i) => `<option value="${i}" ${Math.abs(x - now) < 1e-6 ? 'selected' : ''}>${gapLabel(x)}</option>`).join('')}`;
  const g = gaps();
  const asks = /** @type {[string, string, number[], number][]} */ ([
    ['press', mat === 'TPU' ? 'Smallest hole the pin stretches into' : 'Tightest hole you can press the pin into', hg, g.press],
    ['snug', 'First hole it goes into by hand and stays put', hg, g.snug],
    ['slide', 'First hole it slides in and out of freely', hg, g.slide],
    ['turn', 'First hole it spins freely in', hg, g.turn],
    ['fuse', 'Ring with the smallest number whose disc broke free and turns', RING_GAPS, g.fuse],
  ]);
  const threadAsk = mat === 'TPU' ? '' : `<label>The test nuts on their bolts <select class="mk-input" data-cal="thread">
      <option value="0">Turned on by hand, or not tried</option>
      <option value="1">Too tight, or wouldn't go on</option>
      <option value="-1">Loose or wobbly</option>
    </select></label>`;
  $('cal-form').innerHTML = `<p class="mk-muted small">Numbers are the gap in hundredths of a millimeter, marked on the ${mat} print beside each hole and ring.</p>` +
    asks.map(([k, label, list, now]) => `<label>${esc(label)} <select class="mk-input" data-cal="${k}">${opts(list, now)}</select></label>`).join('') + threadAsk;
}

function saveCal() {
  const mat = state.profile.material;
  /** @type {Record<string, number>} */
  const picks = {};
  for (const el of document.querySelectorAll('[data-cal]')) picks[/** @type {HTMLElement} */ (el).dataset.cal ?? ''] = Number(/** @type {HTMLSelectElement} */ (el).value);
  const next = gapsFromTest(gaps(), calibrationHoleGaps(mat), RING_GAPS, /** @type {any} */ (picks));
  saveGaps(mat, next);
  state.gapCheck = null;
  renderFits();
  renderHoleCard();
  toast(`Gap table for ${mat} updated from your test print.`, 'ok');
}

async function makeTestPrint() {
  if (state.busy) return;
  const mat = state.profile.material;
  setBusy(true, 'Building the fit test print');
  try {
    const res = await testPrint3mf(mat);
    const saved = await saveBlob(res.blob, `printoptimizer-fit-test-${mat}.3mf`);
    toast(saved.ok ? `${saved.message}. Print it in ${mat}, then open \u201cEnter what you found\u201d.` : saved.message, saved.ok ? 'ok' : 'warn');
    /** @type {HTMLDetailsElement} */ ($('cal-read')).open = true;
  } catch (e) {
    toast(`The test print couldn't be built: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

/** @param {number} i joint on the plate */
function widenJoint(i) {
  const pl = state.placement;
  if (!state.model || !pl) return;
  const j = plateFits().joints[i];
  if (!j) return;
  const d = j.pin.hole.radius * 2 + 2 * gaps().fuse;
  runEdit('widen a hole around a pin', 'Widening the hole', () => widenHoles(/** @type {ModelData} */ (state.model), [{ found: j.hole, radius: d / 2, keep: j.pin.hole.radius + 0.02 }], pl.mats, state.profile.overhang, state.origins), `The hole is now \u00d8${d.toFixed(2)} mm, leaving ${fmt(gaps().fuse)} mm all round. Undo takes it back.`);
}

function chamferPinTips() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const { pins, joints } = plateFits();
  const jointPins = new Set(joints.map((j) => j.pin.id));
  const free = freePins(m, pins.filter((p) => !jointPins.has(p.id) && partEditable(p.part)));
  if (!free.length) return;
  const size = Number(/** @type {HTMLSelectElement} */ ($('pin-size')).value) || 0.4;
  runEdit('chamfer pin tips', `Chamfering ${free.length} pin tip${free.length === 1 ? '' : 's'}`, () => chamferPins(m, free, size, state.origins), `Chamfered ${free.length} pin tip${free.length === 1 ? '' : 's'} by ${fmt(size)} mm. Undo takes it back.`);
}

async function checkGaps() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl || state.busy) return;
  const key = gapKey();
  setBusy(true, 'Measuring the gaps between parts');
  try {
    const list = await closeParts(m, state.plates[state.plate].objects, pl.mats, gaps().fuse);
    state.gapCheck = { key, list };
    renderFits();
  } catch (e) {
    toast(`The gaps couldn't be measured: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

// ---------- replace the hardware ----------

/** Bolt joints on the plate on show, found and marked by hand. */
function plateJoints() {
  const onPlate = state.holes.filter((f) => state.plateOf[f.object] === state.plate);
  const found = jointsOnPlate(onPlate);
  const inJoint = new Set(found.flatMap((j) => j.holes.map((h) => h.id)));
  const marked = state.hwHoles
    .map((h) => ({ f: onPlate.find((f) => f.id === h.id), purpose: h.purpose }))
    .filter((x) => x.f && !inJoint.has(x.f.id))
    .map((x) => jointForHole(/** @type {FoundHole} */ (x.f), x.purpose))
    .filter((j) => !!j);
  return [...found, .../** @type {import('./hardware-work.js').Joint[]} */ (marked)];
}

/** The answers for a joint, with the recommended choice filled in. */
function jointAnswers(/** @type {import('./hardware-work.js').Joint} */ j) {
  let a = state.hw.get(j.key);
  if (!a) {
    a = { apart: 'sometimes', load: 'light', choice: null };
    state.hw.set(j.key, a);
  }
  const rec = recommendHardware({ size: j.size, apart: a.apart, load: a.load, material: state.profile.material });
  const allowed = choicesFor(j, state.profile.material);
  const choice = a.choice && allowed.includes(a.choice) ? a.choice : rec.pick;
  return { a, rec, allowed, choice };
}

function renderHardware() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const joints = plateJoints();
  const mat = state.profile.material;
  $('hw-summary').textContent = joints.length
    ? `${joints.length} bolt joint${joints.length === 1 ? '' : 's'} on this plate. Pick what each one gets instead of store-bought hardware.`
    : 'No bolt holes line up through two parts on this plate. To replace a single screw, pick its hole under Holes and say a bolt or screw goes in it.';
  $('hw-list').innerHTML = joints
    .map((j, i) => {
      const { a, rec, allowed, choice } = jointAnswers(j);
      const where = j.parts >= 2 ? `through ${j.parts} parts` : esc(m.parts[j.holes[0].part].name);
      const sel = (/** @type {string} */ field, /** @type {[string, string][]} */ opts, /** @type {string} */ now) => `<select class="mk-input" data-hw="${i}" data-hw-field="${field}">${opts.map(([v, l]) => `<option value="${v}" ${v === now ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
      const len = choice === 'bolt' ? ` \u00b7 ${j.size} x ${boltLength(j, j.size)} mm bolt` : choice === 'up' ? ` \u00b7 M5 x ${boltLength(j, 'M5')} mm bolt` : '';
      return `<li class="hw-row">
        <div class="hw-head"><strong>${j.size} ${j.kind}</strong> ${where}, ${fmt(j.grip)} mm${len}</div>
        <div class="hw-q">
          <label>Comes apart ${sel('apart', [['never', 'Never'], ['sometimes', 'Sometimes'], ['often', 'Often']], a.apart)}</label>
          <label>Load ${sel('load', [['light', 'Light'], ['weight', 'Holds weight'], ['heavy', 'Knocks, heat or a person']], a.load)}</label>
        </div>
        <label class="hw-choice">Use ${sel('choice', allowed.map((c) => /** @type {[string, string]} */ ([c, CHOICES[c] + (c === rec.pick ? ' (suggested)' : '')])), choice)}</label>
        <p class="mk-muted small">${esc(choice === rec.pick ? rec.why : choiceNote(j, choice, mat))}</p>
        ${choice === 'up' ? `<div class="btn-row"><button class="mk-btn" data-hw-widen="${i}">Widen the holes to \u00d85.50</button></div>` : ''}
      </li>`;
    })
    .join('');
  const list = joints.map((j) => ({ joint: j, choice: jointAnswers(j).choice }));
  const before = hardwareCount(list, false);
  const after = hardwareCount(list, true);
  const out = $('hw-count');
  out.hidden = !joints.length;
  out.textContent = joints.length
    ? `Store-bought hardware before: ${before.join(', ')}. After: ${after.length ? after.join(', ') : 'none'}.`
    : '';
  const printable = list.filter((x) => x.choice !== 'metal' && x.choice !== 'up');
  $('btn-hw-save').hidden = !printable.length;
}

/** Why a choice the user picked over the suggestion is still fine, or what it costs. */
function choiceNote(/** @type {import('./hardware-work.js').Joint} */ j, /** @type {string} */ c, /** @type {string} */ mat) {
  if (c === 'bolt') return `A printed ${j.size} bolt and nut, with the ${fmt(gaps().thread)} mm printed-thread gap for ${mat}. Weaker than steel; fine for light loads.`;
  if (c === 'pin') return 'A snap pin pushes in by hand and squeezes out again. It holds less than a bolt.';
  if (c === 'rivet') return 'Push it through, then flare the tail with a soldering iron or a hot nail head. It can\u2019t come apart.';
  if (c === 'up') return `Threads as fine as ${j.size} print poorly. Widening the holes to 5.5 mm lets a printed M5 bolt go through.`;
  return 'Keeps the store-bought screw or bolt.';
}

async function saveHardware() {
  const m = state.model;
  if (!m || state.busy) return;
  const list = plateJoints().map((j) => ({ joint: j, choice: jointAnswers(j).choice })).filter((x) => x.choice !== 'metal' && x.choice !== 'up');
  if (!list.length) return;
  setBusy(true, 'Building the printed hardware');
  try {
    const res = await hardware3mf(list, gaps(), `${baseName()}-hardware`);
    const saved = await saveBlob(res.blob, `${baseName()}-hardware.3mf`);
    toast(saved.ok ? `${saved.message}: ${res.pieces.length} piece${res.pieces.length === 1 ? '' : 's'}, ready to slice.` : saved.message, saved.ok ? 'ok' : 'warn');
  } catch (e) {
    toast(`The hardware couldn't be built: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

/** @param {number} i joint on the plate */
function widenJoint5(i) {
  const pl = state.placement;
  const j = plateJoints()[i];
  if (!state.model || !pl || !j) return;
  const editable = j.holes.filter((f) => partEditable(f.part));
  if (editable.length < j.holes.length) {
    toast('One of these parts shares its mesh with another part in the 3MF, so its hole can\u2019t be widened here yet.', 'warn');
    return;
  }
  const r = BOLT_CLEARANCE.M5 / 2;
  runEdit('widen bolt holes to M5', 'Widening the holes', () => widenHoles(/** @type {ModelData} */ (state.model), editable.map((f) => ({ found: f, radius: Math.max(r, f.hole.radius) })), pl.mats, state.profile.overhang, state.origins), `The holes are now \u00d8${(2 * r).toFixed(2)} mm, ready for a printed M5 bolt. Undo takes it back.`);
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
  state.modelRev++;
  buildTopology();
  viewer.setModel(model, state.placement.ranges);
}

/**
 * Remember the state before a change, for Undo: every object's pose, and the
 * mesh when the change cuts it.
 * @param {string} label
 * @param {{ model: ModelData, holes: FoundHole[], origins: Map<number, Int32Array> }} [mesh]
 */
function pushUndo(label, mesh) {
  const pl = state.placement;
  if (!pl) return;
  state.undo.push({ label, mats: pl.mats.map((m) => [...m]), ...(mesh ?? {}) });
  if (state.undo.length > 30) state.undo.shift();
  state.redo = [];
}

/**
 * The state as it is now, to go back to after an undo or a redo.
 * @param {string} label
 * @param {boolean} withMesh
 */
function snapshot(label, withMesh) {
  const pl = /** @type {Placement} */ (state.placement);
  return { label, mats: pl.mats.map((m) => [...m]), ...(withMesh ? { model: /** @type {ModelData} */ (state.model), holes: state.holes, origins: state.origins } : {}) };
}

function undoLast() {
  const u = state.undo.pop();
  if (!u || !state.placement) return;
  state.redo.push(snapshot(u.label, !!u.model));
  restore(u);
  toast(`Undone: ${u.label}.`, 'ok');
}

function redoLast() {
  const r = state.redo.pop();
  if (!r || !state.placement) return;
  state.undo.push(snapshot(r.label, !!r.model));
  restore(r);
  toast(`Redone: ${r.label}.`, 'ok');
}

/** @param {{ label: string, mats: number[][], model?: ModelData, holes?: FoundHole[], origins?: Map<number, Int32Array> }} u */
function restore(u) {
  if (!state.placement) return;
  if (u.model) {
    swapModel(u.model);
    state.holes = /** @type {FoundHole[]} */ (u.holes);
    state.origins = /** @type {Map<number, Int32Array>} */ (u.origins);
    state.selHole = null;
  }
  state.placement.mats = u.mats.map((m) => [...m]);
  state.suggestions = [];
  refresh();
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
  pushUndo('turn the part so a hole is upright');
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

// ---------- feature library ----------

/** Parts on the plate on show that can be edited. */
function featureParts() {
  const m = /** @type {ModelData} */ (state.model);
  /** @type {number[]} */
  const out = [];
  m.parts.forEach((p, pi) => {
    if (state.plateOf[p.objectIndex] === state.plate && partEditable(pi)) out.push(pi);
  });
  return out;
}

/** The part the feature library works on. */
function featurePart() {
  const list = featureParts();
  if (!list.includes(state.ft.part)) state.ft.part = list.length ? list[0] : -1;
  return state.ft.part;
}

/** @param {number} pi */
function partMat(pi) {
  const m = /** @type {ModelData} */ (state.model);
  return /** @type {Placement} */ (state.placement).mats[m.parts[pi].objectIndex];
}

/** @param {number} pi */
function partLabel(pi) {
  const m = /** @type {ModelData} */ (state.model);
  const p = m.parts[pi];
  const o = m.objects[p.objectIndex];
  return o.partCount > 1 ? `${o.name}: ${p.name}` : o.name;
}

/** Scene position of a print-coordinate point on the object's plate. @param {number} obj @param {number[]} p */
function toScene(obj, p) {
  const plate = state.plates[state.plateOf[obj]];
  return plate ? [p[0] + plate.dx, p[1] + plate.dy, p[2]] : p;
}

const HINGE_EDGES = /** @type {Record<string, [string, string][]>} */ ({
  z: [['+y', 'Back'], ['-y', 'Front'], ['-x', 'Left'], ['+x', 'Right']],
  x: [['+y', 'Back'], ['-y', 'Front'], ['+z', 'Top'], ['-z', 'Bottom']],
  y: [['-x', 'Left'], ['+x', 'Right'], ['+z', 'Top'], ['-z', 'Bottom']],
});

/** @param {string} s like '+y' */
function sideVec(s) {
  const v = [0, 0, 0];
  v[s[1] === 'x' ? 0 : s[1] === 'y' ? 1 : 2] = s[0] === '+' ? 1 : -1;
  return v;
}

/** Which way a direction points, in plain words. @param {number[]} n */
function dirWord(n) {
  const k = [0, 1, 2].reduce((a, b) => (Math.abs(n[b]) > Math.abs(n[a]) ? b : a), 0);
  const pos = n[k] > 0;
  return k === 0 ? (pos ? 'right' : 'left') : k === 1 ? (pos ? 'back' : 'front') : pos ? 'up' : 'down';
}

const JOINT_NOTES = /** @type {Record<string, string>} */ ({
  pins: 'Each half gets matching holes, and the loose pins print lying down, which makes them strong. The fit comes from the gap table.',
  pegs: 'Pegs print on one half and fit holes in the other. Nothing loose, but pegs printed standing up are weaker than loose pins.',
  dovetail: 'A dovetail rail on one half slides into a slot in the other, along the cut face\u2019s long side. It holds against pulling apart and sideways loads.',
  tongue: 'A tongue around the cut face fits a groove in the other half, ready for glue. On a thin wall it becomes a lip, like a box lid.',
  hinge: 'Knuckles along one edge with a pin through them, so the upper half swings open like a box lid.',
  plain: 'A straight cut, to glue the halves or print each one on its flat cut face.',
});

/** The split settings as splitPart takes them. */
function splitOptions() {
  const f = state.ft;
  /** @type {import('../../mesh-kit/v0.9.0/src/features.js').SplitOptions} */
  const o = { axis: f.axis, at: /** @type {number} */ (f.at), joint: f.joint, gaps: gaps(), fit: f.fit, stop: f.stop };
  if ((f.joint === 'pins' || f.joint === 'pegs') && f.pin !== 'auto') o.pin = Number(f.pin);
  if (f.joint === 'hinge') {
    o.pin = Number(f.hingePin);
    o.side = sideVec(f.edge);
  }
  return o;
}

/** The point feature's settings as addFeature takes them. */
function featureOptions() {
  const f = state.ft;
  const pt = /** @type {NonNullable<typeof f.point>} */ (f.point);
  const latch = latchSize({ material: state.profile.material, often: f.often, hook: f.hook, thickness: f.thick });
  return {
    kind: f.kind,
    point: pt.point,
    normal: pt.normal,
    size: f.size,
    layer: state.profile.layer,
    limit: state.profile.overhang,
    material: state.profile.material,
    often: f.often,
    hook: f.hook,
    thickness: f.thick,
    width: f.kind === 'window' ? f.winW : f.width,
    height: f.winH ?? Math.round((f.hook / Math.tan(Math.PI / 6) + 0.4 + (latch.backAngle >= 89 ? 0 : f.hook / Math.tan((latch.backAngle * Math.PI) / 180))) * 10) / 10,
    flip: f.flip,
  };
}

/** Keep the feature's point current: from the side and sliders unless it was clicked on this mesh. */
function ensurePoint() {
  const f = state.ft;
  const pi = f.part;
  if (pi < 0 || !state.model) return;
  if (f.point && f.point.part === pi && f.point.rev === state.modelRev && (f.point.how === 'click' ? true : f.point.how === `${f.side}:${f.u}:${f.v}`)) return;
  if (f.point && f.point.how === 'click' && f.point.part === pi && f.point.rev !== state.modelRev) f.showMarker = false;
  const hit = pointOnSide(state.model, pi, partMat(pi), f.side, f.u, f.v);
  f.point = hit ? { part: pi, point: hit.point, normal: hit.normal, rev: state.modelRev, how: `${f.side}:${f.u}:${f.v}` } : null;
}

let faceTimer = 0;

function renderFeatures() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl) return;
  const f = state.ft;
  const list = featureParts();
  const pi = featurePart();
  $('ft-part-row').hidden = list.length < 2;
  /** @type {HTMLSelectElement} */ ($('ft-part')).innerHTML = list.map((p) => `<option value="${p}" ${p === pi ? 'selected' : ''}>${esc(partLabel(p))}</option>`).join('');
  $('ft-summary').textContent = pi < 0
    ? (m.format === '3mf' ? 'The parts on this plate share their meshes with other parts in the 3MF, so they can\u2019t be changed here yet.' : 'No part on this plate to change.')
    : `Working on ${partLabel(pi)}. Every joint and feature is shaped for the way the part sits now, with gaps from the ${state.profile.material} gap table.`;
  for (const id of ['btn-split', 'btn-ft-add', 'btn-ft-pick']) /** @type {HTMLButtonElement} */ ($(id)).disabled = state.busy || pi < 0;
  if (pi < 0) {
    viewer.setCutPlane(null);
    viewer.setMarker(state.dc.show?.point && checksCurrent() ? state.dc.show.point : null);
    return;
  }
  // the cut
  const b = partBounds(m, pi, partMat(pi));
  const k = f.axis === 'x' ? 0 : f.axis === 'y' ? 1 : 2;
  const lo = Math.round(b.min[k] * 10) / 10, hi = Math.round(b.max[k] * 10) / 10;
  if (f.at === null || f.at <= lo || f.at >= hi) f.at = Math.round(((lo + hi) / 2) * 10) / 10;
  const at = /** @type {HTMLInputElement} */ ($('ft-at'));
  const range = /** @type {HTMLInputElement} */ ($('ft-at-range'));
  at.min = range.min = String(lo);
  at.max = range.max = String(hi);
  if (document.activeElement !== at) at.value = String(f.at);
  range.value = String(f.at);
  /** @type {HTMLSelectElement} */ ($('ft-axis')).value = f.axis;
  /** @type {HTMLSelectElement} */ ($('ft-joint')).value = f.joint;
  const key = `${state.modelRev}|${pi}|${f.axis}|${f.at}|${partMat(pi).join(',')}`;
  if (!f.face || f.face.key !== key) {
    $('ft-face').textContent = 'Measuring the cut face\u2026';
    clearTimeout(faceTimer);
    faceTimer = window.setTimeout(async () => {
      const mm = state.model;
      if (!mm || state.ft.part !== pi) return;
      try {
        const r = await cutFace(mm, pi, partMat(pi), f.axis, /** @type {number} */ (f.at));
        state.ft.face = { key, ...r };
      } catch {
        state.ft.face = { key, long: 0, short: 0, area: 0 };
      }
      renderCutFace();
    }, 150);
  } else renderCutFace();
  renderJointOpts();
  if (f.showPlane) {
    const pad = 4;
    const q = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([u, v]) => {
      const p = [0, 0, 0];
      const [a1, a2] = k === 0 ? [1, 2] : k === 1 ? [0, 2] : [0, 1];
      p[k] = /** @type {number} */ (f.at);
      p[a1] = u ? b.max[a1] + pad : b.min[a1] - pad;
      p[a2] = v ? b.max[a2] + pad : b.min[a2] - pad;
      return toScene(m.parts[pi].objectIndex, p);
    });
    viewer.setCutPlane(q);
  } else viewer.setCutPlane(null);
  // the point feature
  /** @type {HTMLSelectElement} */ ($('ft-kind')).value = f.kind;
  /** @type {HTMLSelectElement} */ ($('ft-side')).value = f.side;
  /** @type {HTMLInputElement} */ ($('ft-u')).value = String(f.u);
  /** @type {HTMLInputElement} */ ($('ft-v')).value = String(f.v);
  $('ft-v-label').firstChild && ($('ft-v-label').firstChild.textContent = f.side[1] === 'z' ? 'Along ' : 'Up ');
  $('btn-ft-pick').setAttribute('aria-pressed', String(f.picking));
  $('btn-ft-pick').textContent = f.picking ? 'Click a spot on the model\u2026' : 'Click the model to place it';
  ensurePoint();
  renderKindOpts();
  const pt = f.point;
  if (pt) {
    const { pos, idx } = partInPrint(m, pi, partMat(pi));
    const wall = wallThickness(pos, idx, pt.point, pt.normal);
    const where = pt.how === 'click' ? 'Where you clicked' : `${SIDES[f.side]}`;
    $('ft-point').textContent = `${where}: ${pt.point.map((v) => fmt(v)).join(', ')} mm, on a face pointing ${dirWord(pt.normal)}${f.kind === 'latch' ? '' : isFinite(wall) ? `, wall ${fmt(wall)} mm thick` : ''}.`;
  } else $('ft-point').textContent = 'That line misses the part. Move the sliders onto it.';
  /** @type {HTMLButtonElement} */ ($('btn-ft-add')).disabled = state.busy || !pt;
  viewer.setMarker(pt && f.showMarker ? toScene(m.parts[pi].objectIndex, pt.point) : state.dc.show?.point && checksCurrent() ? state.dc.show.point : null);
  const res = $('ft-result');
  res.hidden = !f.result;
  if (f.result) {
    res.innerHTML = `<strong>${esc(f.result.title)}</strong>${[...f.result.warnings.map((w) => `<span class="ft-warn">${esc(w)}</span>`), ...f.result.notes.map((n) => esc(n))].map((x) => `<br>${x}`).join('')}`;
  }
}

function renderCutFace() {
  const r = state.ft.face;
  if (!r) return;
  $('ft-face').textContent = r.area > 0.5 ? `The cut face is about ${fmt(r.long)} x ${fmt(r.short)} mm, ${Math.round(r.area)} mm\u00b2.` : 'The cut misses the part here.';
}

function renderJointOpts() {
  const f = state.ft;
  const sel = (/** @type {string} */ id, /** @type {string} */ label, /** @type {[string, string][]} */ opts, /** @type {string} */ now) => `<label>${label} <select id="${id}" class="mk-input">${opts.map(([v, l]) => `<option value="${v}" ${v === now ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  let html = '';
  if (f.joint === 'pins' || f.joint === 'pegs') {
    html = sel('ft-fit', 'Fit', [['snug', 'Snug'], ['press', 'Press fit (for good)'], ['slide', 'Sliding (comes apart)']], f.fit) + sel('ft-pin', 'Pin size', [['auto', 'Sized to fit'], ['3', '3 mm'], ['4', '4 mm'], ['5', '5 mm'], ['6', '6 mm'], ['8', '8 mm']], f.pin);
  } else if (f.joint === 'dovetail') {
    html = `<label class="check"><input id="ft-stop" type="checkbox" ${f.stop ? 'checked' : ''}> Stop at one end</label>`;
  } else if (f.joint === 'hinge') {
    const edges = HINGE_EDGES[f.axis];
    if (!edges.some(([v]) => v === f.edge)) f.edge = edges[0][0];
    html = sel('ft-edge', 'Turns on the', edges, f.edge) + sel('ft-hinge-pin', 'Pin', [['1.75', '1.75 mm filament'], ['3', 'Printed 3 mm pin'], ['4', 'Printed 4 mm pin']], f.hingePin);
  }
  const box = $('ft-joint-opts');
  if (box.dataset.html !== html) {
    box.innerHTML = html;
    box.dataset.html = html;
  }
  $('ft-joint-note').textContent = JOINT_NOTES[f.joint] ?? '';
}

function renderKindOpts() {
  const f = state.ft;
  const sizes = /** @type {[string, string][]} */ (Object.keys(METRIC).map((k) => [k, k]));
  const sel = (/** @type {string} */ id, /** @type {string} */ label, /** @type {[string, string][]} */ opts, /** @type {string} */ now) => `<label>${label} <select id="${id}" class="mk-input">${opts.map(([v, l]) => `<option value="${v}" ${v === now ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></label>`;
  const num = (/** @type {string} */ id, /** @type {string} */ label, /** @type {number} */ v, /** @type {number} */ step, /** @type {number} */ min, /** @type {number} */ max) => `<label>${label} <input id="${id}" class="mk-input" type="number" value="${v}" step="${step}" min="${min}" max="${max}"></label>`;
  let html = '';
  let note = '';
  if (f.kind === 'latch') {
    const L = latchSize({ material: state.profile.material, often: f.often, hook: f.hook, thickness: f.thick });
    html = sel('ft-often', 'Opens', [['once', 'Once (stays shut)'], ['sometimes', 'Sometimes'], ['often', 'Often']], f.often) + num('ft-hook', 'Hook (mm)', f.hook, 0.1, 0.4, 3) + num('ft-thick', 'Arm thickness (mm)', f.thick, 0.4, 0.8, 4) + num('ft-width', 'Arm width (mm)', f.width, 0.5, 2, 30) + `<label class="check"><input id="ft-flip" type="checkbox" ${f.flip ? 'checked' : ''}> Hook on the other side</label>`;
    note = `The arm will be ${fmt(L.length)} mm long, so the hook bends it no more than ${(L.strain * 100).toFixed(1)}% at the root in ${state.profile.material}. ${L.backAngle >= 89 ? 'Its square back holds for good.' : 'Its sloped back lets go with a firm pull.'} Put it on a side face, so the arm lies along the layers.`;
  } else if (f.kind === 'window') {
    const h = featureOptionsHeight();
    html = num('ft-win-w', 'Hook width (mm)', f.winW, 0.5, 2, 30) + num('ft-win-h', 'Hook length (mm)', f.winH ?? h, 0.1, 1, 20);
    note = 'A hole through the wall for a latch hook to catch in, 0.3 mm bigger all round than the hook. It starts out sized for the latch settings above.';
  } else {
    html = sel('ft-size', 'Size', sizes, f.size);
    if (f.kind === 'clearance') note = `A ${BOLT_CLEARANCE[f.size]} mm hole through the wall for an ${f.size} bolt, with a lead-in on the side you pick. A sideways hole gets a teardrop top.`;
    else if (f.kind === 'nut') note = `A hex pocket for an ${f.size} nut on the face you pick, with the bolt hole on through. A sideways pocket turns a corner up so its roof needs no support.`;
    else note = `A ${INSERTS[f.size].hole} mm pocket for a typical ${f.size} x ${INSERTS[f.size].length} mm brass insert, with a lead-in and room below for the melted plastic.`;
  }
  const box = $('ft-kind-opts');
  if (box.dataset.html !== html) {
    box.innerHTML = html;
    box.dataset.html = html;
  }
  $('ft-kind-note').textContent = note;
}

/** Hook length from the latch settings, for sizing a window to match. */
function featureOptionsHeight() {
  const f = state.ft;
  const L = latchSize({ material: state.profile.material, often: f.often, hook: f.hook, thickness: f.thick });
  return Math.round((f.hook / Math.tan(Math.PI / 6) + 0.4 + (L.backAngle >= 89 ? 0 : f.hook / Math.tan((L.backAngle * Math.PI) / 180))) * 10) / 10;
}

const JOINT_DONE = /** @type {Record<string, string>} */ ({ pins: 'pins', pegs: 'pegs', dovetail: 'a dovetail', tongue: 'a tongue and groove', hinge: 'a hinge', plain: 'a plain cut' });

function splitNow() {
  const m = state.model;
  const pl = state.placement;
  const pi = featurePart();
  if (!m || !pl || pi < 0 || state.ft.at === null) return;
  const o = splitOptions();
  runEdit(`split a part with ${JOINT_DONE[o.joint]}`, 'Splitting the part', () => splitInPrint(m, pi, partMat(pi), o, state.origins), (res) => {
    const info = res.info;
    const loose = info.loose.map((/** @type {{ name: string, count: number }} */ l) => `${l.count} x ${l.name}`).join(', ');
    state.ft.result = { title: `Split with ${JOINT_DONE[o.joint]} into ${info.pieces} piece${info.pieces === 1 ? '' : 's'}${loose ? `, including ${loose}` : ''}.`, notes: info.notes, warnings: info.warnings };
    state.ft.showPlane = false;
    state.ft.point = null;
    renderFeatures();
    return `Split ${partLabel(pi)} into ${info.pieces} pieces. Undo takes it back.`;
  });
}

function addFeatureNow() {
  const m = state.model;
  const pl = state.placement;
  const pi = featurePart();
  if (!m || !pl || pi < 0 || !state.ft.point) return;
  const o = featureOptions();
  const name = { latch: 'a snap-fit latch arm', window: 'a latch window', clearance: `an ${o.size} clearance hole`, nut: `an ${o.size} nut trap`, insert: `an ${o.size} insert pocket` }[o.kind];
  runEdit(`add ${name}`, `Adding ${name}`, () => featureInPrint(m, pi, partMat(pi), o, state.origins), (res) => {
    state.ft.result = { title: `Added ${name}.`, notes: res.info.notes, warnings: res.info.warnings };
    state.ft.showMarker = false;
    state.ft.point = null;
    renderFeatures();
    return `Added ${name}. Undo takes it back.`;
  });
}

/** A click on the model while placing a feature. @param {import('./viewer.js').PickResult | null} hit */
function featurePicked(hit) {
  const m = state.model;
  const pl = state.placement;
  if (!hit || !m || !pl) return;
  const pi = partOfFace(m.parts, hit.face);
  if (pi < 0 || !partEditable(pi)) {
    toast('That part shares its mesh with another part in the 3MF, so it can\u2019t be changed here yet.', 'warn');
    return;
  }
  const mat = pl.mats[hit.object];
  const point = [0, 0, 0];
  apply12(mat, hit.local[0], hit.local[1], hit.local[2], point);
  const v = [0, 1, 2].map((k) => {
    const out = [0, 0, 0];
    const vi = m.indices[hit.face * 3 + k] * 3;
    apply12(mat, m.positions[vi], m.positions[vi + 1], m.positions[vi + 2], out);
    return out;
  });
  const e1 = [0, 1, 2].map((i) => v[1][i] - v[0][i]), e2 = [0, 1, 2].map((i) => v[2][i] - v[0][i]);
  const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
  const l = Math.hypot(n[0], n[1], n[2]) || 1;
  state.ft.part = pi;
  state.ft.point = { part: pi, point, normal: n.map((x) => x / l), rev: state.modelRev, how: 'click' };
  state.ft.picking = false;
  state.ft.showMarker = true;
  viewer.setPickCursor(false);
  viewer.hideHighlight();
  renderFeatures();
}

/** Read the feature library's inputs into its state. @param {Event} e */
function featureInput(e) {
  const t = /** @type {HTMLInputElement} */ (e.target);
  const f = state.ft;
  const num = (/** @type {number} */ d) => (isFinite(Number(t.value)) && t.value !== '' ? Number(t.value) : d);
  const split = ['ft-axis', 'ft-at', 'ft-at-range', 'ft-joint', 'ft-fit', 'ft-pin', 'ft-stop', 'ft-edge', 'ft-hinge-pin', 'ft-part'];
  switch (t.id) {
    case 'ft-part': f.part = Number(t.value); f.at = null; f.point = null; break;
    case 'ft-axis': f.axis = /** @type {'x' | 'y' | 'z'} */ (t.value); f.at = null; break;
    case 'ft-at': case 'ft-at-range': f.at = Math.round(num(f.at ?? 0) * 10) / 10; break;
    case 'ft-joint': f.joint = /** @type {any} */ (t.value); break;
    case 'ft-fit': f.fit = /** @type {any} */ (t.value); break;
    case 'ft-pin': f.pin = t.value; break;
    case 'ft-stop': f.stop = t.checked; break;
    case 'ft-edge': f.edge = t.value; break;
    case 'ft-hinge-pin': f.hingePin = t.value; break;
    case 'ft-kind': f.kind = /** @type {any} */ (t.value); break;
    case 'ft-size': f.size = t.value; break;
    case 'ft-often': f.often = /** @type {any} */ (t.value); f.winH = null; break;
    case 'ft-hook': f.hook = Math.min(3, Math.max(0.4, num(f.hook))); f.winH = null; break;
    case 'ft-thick': f.thick = Math.min(4, Math.max(0.8, num(f.thick))); break;
    case 'ft-width': f.width = Math.min(30, Math.max(2, num(f.width))); f.winW = f.width; break;
    case 'ft-flip': f.flip = t.checked; break;
    case 'ft-win-w': f.winW = Math.min(30, Math.max(2, num(f.winW))); break;
    case 'ft-win-h': f.winH = Math.min(20, Math.max(1, num(f.winH ?? 3))); break;
    case 'ft-side': f.side = /** @type {any} */ (t.value); f.showMarker = true; break;
    case 'ft-u': f.u = num(0.5); f.showMarker = true; break;
    case 'ft-v': f.v = num(0.5); f.showMarker = true; break;
    default: return;
  }
  if (split.includes(t.id)) {
    f.showPlane = true;
    f.showMarker = false;
  } else if (!['ft-side', 'ft-u', 'ft-v'].includes(t.id)) f.showPlane = false;
  renderFeatures();
}

// ---------- supports (fins and bed pads, from support-fins) ----------

/** @param {number} i object */
function finKey(i) {
  const pl = /** @type {Placement} */ (state.placement);
  return `${state.modelRev}|${pl.mats[i].map((x) => x.toFixed(6)).join(',')}`;
}

/** Drop fins whose part has turned or been reshaped, and place the rest on their plate. */
function syncFins() {
  for (const [i, f] of state.fins) {
    if (f.key !== finKey(i)) {
      state.fins.delete(i);
      viewer.setExtra(i, null);
      state.finNote = 'The fins were removed because the part moved or changed. Add them again for the new pose.';
      continue;
    }
    const p = state.plates[state.plateOf[i]];
    const mesh = viewer.extras.get(i);
    if (mesh && p) mesh.position.set(p.dx, p.dy, 0);
    viewer.setExtraVisible(i, state.plateOf[i] === state.plate);
  }
  $('legend-fin').hidden = ![...state.fins].some(([i, f]) => state.plateOf[i] === state.plate && f.res.fins.length + f.res.pad.length > 0);
}

/** @param {number} i object @returns {Float32Array} its triangles on the bed, three vertices each */
function objectSoup(i, world) {
  const m = /** @type {ModelData} */ (state.model);
  const r = /** @type {Placement} */ (state.placement).ranges[i];
  const soup = new Float32Array((r.f1 - r.f0) * 9);
  for (let f = r.f0; f < r.f1; f++) {
    for (let k = 0; k < 3; k++) {
      const v = m.indices[f * 3 + k] * 3;
      soup.set(world.subarray(v, v + 3), (f - r.f0) * 9 + k * 3);
    }
  }
  return soup;
}

let finJob = 0;
/**
 * Run the fin build in a worker; fall back to this thread where workers can't load modules.
 * @param {Float32Array} soup
 * @param {object} opts
 * @returns {Promise<import('./fin-work.js').FinResult>}
 */
function runFinBuild(soup, opts) {
  return new Promise((resolve, reject) => {
    let w;
    try {
      w = new Worker(new URL('./fin-worker.js', import.meta.url), { type: 'module' });
    } catch {
      import('./fin-work.js').then((mod) => resolve(mod.buildFinsFor(soup, /** @type {any} */ (opts))), reject);
      return;
    }
    const id = ++finJob;
    w.onmessage = (e) => {
      w.terminate();
      if (e.data.id !== id) return;
      if (e.data.error) reject(new Error(e.data.error));
      else resolve(e.data.result);
    };
    w.onerror = (e) => {
      w.terminate();
      // A browser that can't start a module worker still builds, just on this thread.
      import('./fin-work.js').then((mod) => resolve(mod.buildFinsFor(soup, /** @type {any} */ (opts))), () => reject(new Error(e.message || 'The fin builder could not start.')));
    };
    w.postMessage({ id, soup, opts });
  });
}

async function addFins() {
  const m = state.model;
  const pl = state.placement;
  if (!m || !pl || state.busy) return;
  const i = state.object;
  const soup = objectSoup(i, pl.worldPositions());
  const pad = /** @type {any} */ (/** @type {HTMLSelectElement} */ ($('pad-style')).value);
  setBusy(true, `Building fins for ${m.objects[i].name}`);
  try {
    const res = await runFinBuild(soup, { limit: state.profile.overhang, layer: state.profile.layer, nozzle: state.profile.nozzle, pad });
    state.fins.set(i, { res, key: finKey(i) });
    state.finNote = '';
    const all = new Float32Array(res.fins.length + res.pad.length);
    all.set(res.fins, 0);
    all.set(res.pad, res.fins.length);
    const p = state.plates[state.plateOf[i]];
    viewer.setExtra(i, all.length ? all : null, p?.dx ?? 0, p?.dy ?? 0);
    refresh();
    toast(res.count || res.pad.length ? 'Fins added. They show in a bronze color.' : 'This part needs no fins as it sits now.', 'ok');
  } catch (e) {
    toast(`Fins couldn't be built: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
}

function clearFins() {
  state.fins.delete(state.object);
  viewer.setExtra(state.object, null);
  state.finNote = '';
  refresh();
}

function renderSupports() {
  const m = state.model;
  const out = $('fin-result');
  const f = state.fins.get(state.object);
  $('btn-fins-clear').hidden = !f;
  $('btn-fins').textContent = f ? 'Rebuild fins for this object' : 'Add fins to this object';
  if (!m) return;
  if (!f) {
    out.hidden = !state.finNote;
    out.textContent = state.finNote;
    out.className = 'fin-result';
    return;
  }
  const r = f.res;
  const parts = [];
  parts.push(r.count ? `${r.count} fin${r.count === 1 ? '' : 's'} with ${r.tines} tine${r.tines === 1 ? '' : 's'}` : 'No fins needed as it sits now');
  if (r.pad.length) parts.push('a bed pad');
  let text = parts.join(' and ') + '.';
  if (r.unserved) text += ` ${r.unserved} overhang area${r.unserved === 1 ? '' : 's'} can't be reached from the bed, so ${r.unserved === 1 ? 'it needs' : 'they need'} slicer support or another pose.`;
  let warn = !!r.unserved;
  if (r.seating?.kind === 'point') {
    text += ' The part balances on a point, so no support can hold it. Turn it onto a face or an edge.';
    warn = true;
  } else if (r.seating?.kind === 'edge') {
    text += ' The part stands on an edge, so keep the bed pad on.';
  }
  out.hidden = false;
  out.textContent = text;
  out.className = 'fin-result' + (warn ? ' warn' : '');
}

// ---------- strength (load direction, from support-fins) ----------

const QUALITY_TEXT = {
  good: 'The pull runs along the layers, the strong direction.',
  mixed: 'The pull crosses the layers at a slant: stronger than straight across, weaker than along them.',
  poor: 'The pull runs straight across the layers, where prints split first.',
};

/** @param {'x' | 'y' | 'z'} a */
const axisVec = (a) => (a === 'x' ? [1, 0, 0] : a === 'y' ? [0, 1, 0] : [0, 0, 1]);

/** @type {typeof import('./fin-work.js') | null} */
let finMod = null;
async function finModule() {
  finMod ??= await import('./fin-work.js');
  return finMod;
}

async function renderStrength() {
  const pl = state.placement;
  const sel = /** @type {HTMLSelectElement} */ ($('load-dir'));
  const dir = state.loadDir.get(state.object);
  sel.value = dir ?? '';
  const v = $('strength-verdict');
  const btn = $('btn-strong');
  if (!pl || !dir) {
    v.hidden = true;
    btn.hidden = true;
    return;
  }
  const d = axisVec(dir);
  const m = pl.mats[state.object];
  const w = [0, 1, 2].map((j) => d[0] * m[j] + d[1] * m[3 + j] + d[2] * m[6 + j]);
  const l = Math.hypot(w[0], w[1], w[2]) || 1;
  try {
    const mod = await finModule();
    const res = mod.strengthVerdict(w.map((x) => x / l));
    if (!res) return;
    v.hidden = false;
    v.textContent = QUALITY_TEXT[/** @type {'good' | 'mixed' | 'poor'} */ (res.quality)] ?? '';
    v.className = `verdict ${res.quality}`;
    btn.hidden = res.quality === 'good';
  } catch (e) {
    v.hidden = false;
    v.textContent = `The strength check couldn't load: ${e instanceof Error ? e.message : e}`;
  }
}

async function turnStrongest() {
  const m = state.model;
  const pl = state.placement;
  const dir = state.loadDir.get(state.object);
  if (!m || !pl || !dir) return;
  const i = state.object;
  const r = pl.ranges[i];
  const soup = new Float32Array((r.f1 - r.f0) * 9);
  for (let f = r.f0; f < r.f1; f++) {
    for (let k = 0; k < 3; k++) {
      const v = m.indices[f * 3 + k] * 3;
      soup.set(m.positions.subarray(v, v + 3), (f - r.f0) * 9 + k * 3);
    }
  }
  setBusy(true, 'Looking for the strongest pose that prints well');
  try {
    const mod = await finModule();
    const best = mod.strongestPose(soup, axisVec(dir), state.profile.overhang);
    if (!best) {
      toast('No printable pose is stronger than this one.', 'ok');
      return;
    }
    pushUndo('turn to the strongest pose');
    pl.setRotation(i, best.mat);
    state.suggestions = [];
    refresh();
    toast(`Turned. ${QUALITY_TEXT[/** @type {'good' | 'mixed' | 'poor'} */ (best.quality)] ?? ''} Undo takes it back.`, 'ok');
  } catch (e) {
    toast(`The strength check couldn't run: ${e instanceof Error ? e.message : e}`, 'warn');
  } finally {
    setBusy(false);
  }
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
  pushUndo('use a suggested side');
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
  const withFins = modelWithSupports(m, pl.worldPositions());
  const bytes = writeStl(withFins.positions, withFins.indices, { header: `PrintOptimizer ${VERSION}` });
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
      blob = new Blob([writePackageWithTransforms(pkg, pl.buildTransforms(), meshEdits(), partAdds())], { type: 'model/3mf' });
    } else {
      const res = await write3mf(modelWithSupports(m, pl.worldPositions()), { appName: `PrintOptimizer ${VERSION}`, onProgress: setProgress });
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
 * Fins and bed pads as new parts of their objects in the 3MF, in each
 * object's own coordinates (undo the placement, then the build item).
 */
function partAdds() {
  const m = /** @type {ModelData} */ (state.model);
  const pl = /** @type {Placement} */ (state.placement);
  /** @type {import('../../mesh-kit/v0.9.0/src/threemf-package.js').PartAdd[]} */
  const out = [];
  for (const [i, f] of state.fins) {
    const o = m.objects[i];
    if (o.objectId === undefined || !o.transform) continue;
    const back = mul12(invert12(pl.mats[i]), invert12(o.transform));
    for (const [soup, name] of /** @type {const} */ ([[f.res.fins, 'Support fins'], [f.res.pad, 'Bed pad']])) {
      if (!soup.length) continue;
      const w = weldSoup(soup);
      out.push({ objectId: o.objectId, name, positions: transformPositions(back, w.positions), indices: w.indices });
    }
  }
  return out;
}

/**
 * The model with every object's fins and bed pad added as objects of their
 * own, for STL export and for 3MFs written from scratch.
 * @param {ModelData} m
 * @param {Float32Array} world placed positions
 * @returns {ModelData}
 */
function modelWithSupports(m, world) {
  if (!state.fins.size) return { ...m, positions: world };
  const extra = [];
  for (const [i, f] of state.fins) {
    const both = new Float32Array(f.res.fins.length + f.res.pad.length);
    both.set(f.res.fins, 0);
    both.set(f.res.pad, f.res.fins.length);
    if (both.length) extra.push({ name: `${m.objects[i].name} supports`, ...weldSoup(both) });
  }
  const V = world.length / 3 + extra.reduce((a, e) => a + e.positions.length / 3, 0);
  const F = m.indices.length / 3 + extra.reduce((a, e) => a + e.indices.length / 3, 0);
  const positions = new Float32Array(V * 3);
  positions.set(world, 0);
  const indices = new Uint32Array(F * 3);
  indices.set(m.indices, 0);
  const parts = m.parts.slice();
  const objects = m.objects.slice();
  let v0 = world.length / 3, f0 = m.indices.length / 3;
  for (const e of extra) {
    positions.set(e.positions, v0 * 3);
    for (let k = 0; k < e.indices.length; k++) indices[f0 * 3 + k] = e.indices[k] + v0;
    objects.push({ name: e.name, firstPart: parts.length, partCount: 1 });
    parts.push({ name: e.name, objectIndex: objects.length - 1, firstFace: f0, faceCount: e.indices.length / 3, firstVertex: v0, vertexCount: e.positions.length / 3, extruder: 1 });
    v0 += e.positions.length / 3;
    f0 += e.indices.length / 3;
  }
  const faceState = new Uint8Array(F);
  faceState.set(m.faceState, 0);
  return { ...m, positions, indices, faceState, parts, objects, stats: { ...m.stats, faces: F, vertices: V } };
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
  if (state.fins.size) return back.indices.length >= m.indices.length ? 'Read back with the fins as their own parts.' : 'Check: some triangles are missing, so look it over in the slicer.';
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
  renderFits();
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
  if (/** @type {HTMLElement} */ (a).dataset.action === 'show-checks') {
    $('dc-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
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
  renderSupports();
  renderStrength();
  renderEdges();
  viewer.setRings(state.rings ? state.object : -1);
});
$('btn-pick').addEventListener('click', () => {
  state.picking = !state.picking;
  if (!state.picking) viewer.hideHighlight();
  viewer.setRings(state.rings && !state.picking ? state.object : -1);
  renderOrientation();
});
viewer.onPick = (hit) => {
  if (state.ft.picking) {
    featurePicked(hit);
    return;
  }
  if (!state.picking || !hit || !state.placement) return;
  state.object = hit.object;
  pushUndo('set a face on the bed');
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
    const step = Number(/** @type {HTMLSelectElement} */ ($('turn-step')).value) || 90;
    pushUndo(`turn ${step}\u00b0 around ${axis?.toUpperCase()}`);
    state.placement.turn(state.object, axis === 'x' ? [1, 0, 0] : axis === 'y' ? [0, 1, 0] : [0, 0, 1], step);
    refresh();
  });
}
for (const b of document.querySelectorAll('[data-tilt]')) {
  b.addEventListener('click', () => {
    if (!state.placement) return;
    const axis = /** @type {HTMLElement} */ (b).dataset.tilt;
    pushUndo(`tilt 45\u00b0 around ${axis?.toUpperCase()}`);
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
    c.leadIn = !['wire', 'looks'].includes(t.value);
    c.fit = FIT_FOR_PURPOSE[t.value] ?? c.fit;
  } else if (t.dataset.holeField === 'size') c.size = t.value;
  else if (t.dataset.holeField === 'pin') c.pin = Math.max(0.3, Number(t.value) || 0);
  else if (t.dataset.holeField === 'fit') c.fit = /** @type {any} */ (t.value);
  else if (t.dataset.holeField === 'custom') c.custom = Number(t.value) || 0;
  else if (t.dataset.holeField === 'leadIn') c.leadIn = t.checked;
  else if (t.dataset.holeField === 'leadSize') c.leadSize = Number(t.value) || 0.4;
  renderHoleCard();
});
$('hole-card').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-hole-act]');
  if (!b || state.busy) return;
  const act = /** @type {HTMLElement} */ (b).dataset.holeAct;
  if (act === 'apply') applyHoleChoice(false);
  else if (act === 'apply-all') applyHoleChoice(true);
  else if (act === 'apply-row') applyHoleChoice('row');
  else if (act === 'lead') addLeadIn();
  else if (act === 'upright') turnHoleUpright();
  else if (act === 'leave') leaveHoleRound();
  else if (act === 'fit') fitUprightHole();
  else if (act === 'hw') {
    const f = selectedHole();
    if (f && !state.hwHoles.some((h) => h.id === f.id)) state.hwHoles.push({ id: f.id, purpose: state.choice.purpose === 'thread' ? 'thread' : 'bolt' });
    renderHoleCard();
    renderHardware();
    toast('Added to Replace the hardware, below.', 'ok');
  }
});
$('btn-undo').addEventListener('click', undoLast);
$('btn-redo').addEventListener('click', redoLast);
document.addEventListener('keydown', (e) => {
  const t = /** @type {HTMLElement} */ (e.target);
  if (t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName)) return;
  if (!(e.ctrlKey || e.metaKey) || state.busy) return;
  const k = e.key.toLowerCase();
  if (k === 'z' && !e.shiftKey) {
    e.preventDefault();
    undoLast();
  } else if (k === 'y' || (k === 'z' && e.shiftKey)) {
    e.preventDefault();
    redoLast();
  }
});
$('btn-fins').addEventListener('click', addFins);
$('cb-list').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-cb]');
  if (b) bridgeCounterbore(Number(/** @type {HTMLElement} */ (b).dataset.cb));
});
$('btn-cb-all').addEventListener('click', () => bridgeCounterbore('all'));
$('btn-bottom-round').addEventListener('click', () => chamferBottom('round'));
$('btn-foot').addEventListener('click', () => chamferBottom('foot'));
$('gap-rows').addEventListener('change', (e) => {
  const t = /** @type {HTMLInputElement} */ (e.target);
  const k = t.dataset.gap;
  const v = Number(t.value);
  if (!k || !Number.isFinite(v)) return;
  const g = /** @type {any} */ (gaps());
  g[k] = Math.round(v * 1000) / 1000;
  saveGaps(state.profile.material, g);
  state.gapCheck = null;
  renderFits();
  renderHoleCard();
});
$('btn-gaps-reset').addEventListener('click', () => {
  saveGaps(state.profile.material, null);
  state.gapCheck = null;
  renderFits();
  renderHoleCard();
  toast(`Gap table for ${state.profile.material} is back to the starting values.`, 'ok');
});
$('btn-cal-make').addEventListener('click', makeTestPrint);
$('btn-cal-save').addEventListener('click', saveCal);
$('joint-list').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-joint]');
  if (b && !state.busy) widenJoint(Number(/** @type {HTMLElement} */ (b).dataset.joint));
});
$('btn-pins').addEventListener('click', chamferPinTips);
$('hw-list').addEventListener('change', (e) => {
  const t = /** @type {HTMLSelectElement} */ (e.target);
  const i = Number(t.dataset.hw);
  const field = t.dataset.hwField;
  const j = plateJoints()[i];
  if (!j || !field) return;
  const { a } = jointAnswers(j);
  if (field === 'choice') a.choice = /** @type {any} */ (t.value);
  else {
    /** @type {any} */ (a)[field] = t.value;
    a.choice = null; // follow the new suggestion
  }
  renderHardware();
});
$('hw-list').addEventListener('click', (e) => {
  const b = /** @type {HTMLElement} */ (e.target).closest('[data-hw-widen]');
  if (b && !state.busy) widenJoint5(Number(/** @type {HTMLElement} */ (b).dataset.hwWiden));
});
$('btn-hw-save').addEventListener('click', saveHardware);
$('ft-section').addEventListener('change', featureInput);
$('ft-section').addEventListener('input', (e) => {
  const id = /** @type {HTMLElement} */ (e.target).id;
  if (id === 'ft-at-range' || id === 'ft-u' || id === 'ft-v') featureInput(e);
});
$('btn-split').addEventListener('click', splitNow);
$('btn-ft-add').addEventListener('click', addFeatureNow);
$('btn-ft-pick').addEventListener('click', () => {
  state.ft.picking = !state.ft.picking;
  if (state.ft.picking) state.picking = false;
  viewer.setPickCursor(state.ft.picking);
  if (!state.ft.picking) viewer.hideHighlight();
  renderFeatures();
  if (state.ft.picking && viewer instanceof NoView) toast('This browser can’t show the 3D view, so place it with the side and sliders below.', 'warn');
});
$('btn-gap-check').addEventListener('click', checkGaps);
/** @type {any} */ (viewer).onRotate = (/** @type {number} */ i, /** @type {number[]} */ rot) => {
  if (!state.placement) return;
  pushUndo('turn by dragging the rings');
  state.placement.rotate(i, rot);
  state.suggestions = [];
  refresh();
};
viewer.onSelect = (i) => {
  if (i === state.object) return;
  state.object = i;
  state.suggestions = [];
  refresh();
};
$('btn-rings').addEventListener('click', () => {
  state.rings = !state.rings;
  $('btn-rings').setAttribute('aria-pressed', String(state.rings));
  refresh();
});
$('btn-fins-clear').addEventListener('click', clearFins);
$('load-dir').addEventListener('change', (e) => {
  const v = /** @type {HTMLSelectElement} */ (e.target).value;
  if (v === 'x' || v === 'y' || v === 'z') state.loadDir.set(state.object, v);
  else state.loadDir.delete(state.object);
  renderStrength();
});
$('btn-strong').addEventListener('click', turnStrongest);
$('btn-reset').addEventListener('click', () => {
  if (!state.placement) return;
  pushUndo('reset the orientation');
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

renderProfile();
renderFits();
viewer.setBed(state.profile.bedX, state.profile.bedY, state.profile.bedZ);
viewer.frameBed();
applyTheme();
setBusy(false);
/** @type {any} */ (window).__poReady = true;
