/**
 * Replace the hardware: find the bolt joints in a model, decide what each
 * gets in place of store-bought screws and nuts, count the hardware saved,
 * and build the printed bolts, nuts, snap pins and rivets as a 3MF.
 */
import { METRIC, boltJoints, sizeForHole, sizeForPilot, recommendHardware, printedBolt, printedNut, snapPin, rivet, layOut } from '../../mesh-kit/v0.7.1/src/hardware.js';
import { CLEARANCE } from '../../mesh-kit/v0.7.1/src/hole-fix.js';
import { loadManifold } from '../../mesh-kit/v0.7.1/src/csg.js';
import { placed, objectsTo3mf } from './fit-work.js';

export { METRIC, sizeForHole, recommendHardware, CLEARANCE };

/** @typedef {import('./hole-work.js').FoundHole} FoundHole */
/** @typedef {import('../../mesh-kit/v0.7.1/src/fits.js').GapSet} GapSet */
/** @typedef {'bolt' | 'pin' | 'rivet' | 'metal' | 'up'} HardwareChoice */

/**
 * @typedef {object} Joint
 * @property {string} key stable while the holes don't change
 * @property {string} size metric size of the clearance holes
 * @property {number} hole smallest hole diameter, mm
 * @property {number} grip length a bolt passes through, mm
 * @property {FoundHole[]} holes
 * @property {number} parts how many parts the bolt passes through
 * @property {boolean} added true when the user added a single hole by hand
 * @property {'bolt' | 'screw'} kind a bolt with a nut, or a screw threading into the plastic
 */

/** What each choice is called on the page. */
export const CHOICES = /** @type {Record<HardwareChoice, string>} */ ({
  bolt: 'Printed bolt and nut',
  pin: 'Snap pin',
  rivet: 'Rivet (flare the tail with heat)',
  up: 'Printed M5 bolt and nut (widens the holes to 5.5 mm)',
  metal: 'Keep the metal',
});

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];

/**
 * Bolt joints on a plate: clearance holes lined up through two or more parts.
 * Parts are compared as the file has them (as designed), not as each sits on
 * the bed, because a bolt joins parts as they're assembled.
 * @param {FoundHole[]} holes holes on the plate
 * @returns {Joint[]}
 */
export function jointsOnPlate(holes) {
  const P = holes.map((f) => placed({ ...f, object: 0 }, [IDENTITY]));
  return boltJoints(P, CLEARANCE).map((j) => {
    const found = j.members.map((m) => holes[P.findIndex((p) => p.hole === m.hole)]);
    const c = j.members[0].hole.center;
    return {
      key: `${j.size}|${found.map((f) => f.part).join('-')}|${c.map((x) => x.toFixed(1)).join(',')}`,
      size: j.size, hole: j.hole, grip: j.grip, holes: found, parts: new Set(found.map((f) => f.part)).size, added: false, kind: 'bolt',
    };
  });
}

/**
 * A single hole the user marked for a screw or bolt, as a joint.
 * @param {FoundHole} f
 * @param {string} purpose 'bolt' (passes through, with a nut) or 'thread' (a screw threads into the plastic)
 * @returns {Joint | null}
 */
export function jointForHole(f, purpose) {
  const d = f.hole.radius * 2;
  const kind = purpose === 'thread' ? 'screw' : 'bolt';
  const size = kind === 'screw' ? sizeForPilot(d) : sizeForHole(d, CLEARANCE);
  if (!size) return null;
  return { key: `hole|${f.id}|${kind}`, size, hole: d, grip: f.hole.length, holes: [f], parts: 1, added: true, kind };
}

/**
 * The choices that make sense for a joint.
 * @param {Joint} j
 * @param {string} material
 * @returns {HardwareChoice[]}
 */
export function choicesFor(j, material) {
  const s = METRIC[j.size];
  /** @type {HardwareChoice[]} */
  const out = [];
  if (j.kind === 'bolt' && material !== 'TPU' && s.printable) out.push('bolt');
  out.push('pin', 'rivet');
  if (j.kind === 'bolt' && material !== 'TPU' && !s.printable) out.push('up');
  out.push('metal');
  return out;
}

/**
 * Store-bought hardware a set of joints needs, as plain counts.
 * @param {{ joint: Joint, choice: HardwareChoice }[]} list
 * @param {boolean} after count only what stays metal
 * @returns {string[]} lines such as "4 M3 bolts and nuts"
 */
export function hardwareCount(list, after) {
  /** @type {Map<string, { size: string, kind: 'bolt' | 'screw', n: number }>} */
  const n = new Map();
  for (const { joint, choice } of list) {
    if (after && choice !== 'metal') continue;
    const kind = joint.kind;
    const k = `${joint.size}|${kind}`;
    const e = n.get(k) ?? { size: joint.size, kind, n: 0 };
    e.n++;
    n.set(k, e);
  }
  return [...n.values()].map((e) => {
    const s = e.n === 1 ? '' : 's';
    return e.kind === 'bolt' ? `${e.n} ${e.size} bolt${s} and nut${s}` : `${e.n} ${e.size} screw${s}`;
  });
}

/**
 * Length of a printed bolt for a joint: through the parts, the nut, and a
 * thread or two past it, in whole millimeters.
 * @param {Joint} j
 * @param {string} size
 */
export function boltLength(j, size) {
  const s = METRIC[size];
  return Math.ceil(j.grip + Math.max(3, 0.8 * s.d) + 1.5 * s.pitch);
}

/**
 * The printed pieces for some joints, as a 3MF ready to slice.
 * @param {{ joint: Joint, choice: HardwareChoice }[]} list
 * @param {GapSet} gaps
 * @param {string} name file base name
 * @returns {Promise<{ blob: Blob, pieces: string[] }>}
 */
export async function hardware3mf(list, gaps, name) {
  const wasm = await loadManifold();
  /** @type {import('../../mesh-kit/v0.7.1/src/hardware.js').PrintedPiece[]} */
  const pieces = [];
  for (const { joint, choice } of list) {
    if (choice === 'bolt' || choice === 'up') {
      const size = choice === 'up' ? 'M5' : joint.size;
      pieces.push(printedBolt(wasm, { size, length: boltLength(joint, size), clearance: gaps.thread }));
      pieces.push(printedNut(wasm, { size, clearance: gaps.thread }));
    } else if (choice === 'pin') {
      pieces.push(snapPin(wasm, { hole: joint.hole, grip: joint.grip, gap: gaps.slide }));
    } else if (choice === 'rivet') {
      pieces.push(rivet(wasm, { hole: joint.hole, grip: joint.grip, gap: gaps.snug }));
    }
  }
  if (!pieces.length) throw new Error('every joint keeps its metal hardware');
  const names = pieces.map((p) => p.name);
  const laid = layOut(wasm, pieces, 200);
  const objects = laid.map((p) => {
    const mesh = p.solid.getMesh();
    const n = mesh.numProp;
    const V = mesh.vertProperties.length / n;
    const positions = new Float32Array(V * 3);
    for (let i = 0; i < V; i++) for (let k = 0; k < 3; k++) positions[i * 3 + k] = mesh.vertProperties[i * n + k];
    p.solid.delete();
    return { name: p.name, positions, indices: new Uint32Array(mesh.triVerts) };
  });
  return { blob: await objectsTo3mf(objects, name), pieces: names };
}
