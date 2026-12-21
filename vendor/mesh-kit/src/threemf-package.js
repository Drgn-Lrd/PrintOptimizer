/**
 * Preserving 3MF package editing. The package is opened whole, the few
 * entries that change are rewritten, and every other entry (slicer settings,
 * plates, thumbnails, paint, modifiers) is copied through byte for byte.
 */
import { unzipSync, zipSync } from '../lib/fflate.js';
import { format12 } from './transform.js';
import { formatFloat32 } from './threemf-writer.js';

const dec = new TextDecoder('utf-8');
const enc = new TextEncoder();

/**
 * @typedef {object} Package3mf
 * @property {Map<string, Uint8Array>} entries name -> bytes, in the original order
 * @property {string} mainPath path of the root model part, without a leading slash
 */

/**
 * @param {Uint8Array} bytes
 * @returns {Package3mf}
 */
export function openPackage(bytes) {
  const files = unzipSync(bytes);
  const entries = new Map(Object.entries(files));
  let mainPath = '3D/3dmodel.model';
  const rels = entries.get('_rels/.rels');
  if (rels) {
    for (const m of dec.decode(rels).matchAll(/<Relationship\b[^>]*>/g)) {
      if (/Type="[^"]*\/3dmodel"/.test(m[0])) {
        const t = /Target="([^"]+)"/.exec(m[0]);
        if (t) mainPath = t[1].replace(/^\//, '');
        break;
      }
    }
  }
  return { entries, mainPath };
}

/**
 * Set the transform attribute of chosen <build><item> elements.
 * @param {string} xml root model part
 * @param {Map<number, ArrayLike<number>>} changes build item index -> new transform
 * @returns {string}
 */
export function setBuildTransforms(xml, changes) {
  const b0 = xml.search(/<build[\s>]/);
  if (b0 < 0) throw new Error('The 3MF has no <build> section.');
  const b1 = xml.indexOf('</build>', b0);
  const end = b1 < 0 ? xml.length : b1;
  const head = xml.slice(0, b0);
  const tail = xml.slice(end);
  let n = 0;
  const body = xml.slice(b0, end).replace(/<item\b[^>]*?\/?>/g, (tag) => {
    const m = changes.get(n++);
    if (!m) return tag;
    const value = format12(m);
    if (/\stransform="[^"]*"/.test(tag)) return tag.replace(/(\stransform=")[^"]*(")/, `$1${value}$2`);
    return tag.replace(/^<item\b/, `<item transform="${value}"`);
  });
  if (n < Math.max(-1, ...changes.keys()) + 1) throw new Error('The 3MF has fewer build items than expected.');
  return head + body + tail;
}

/**
 * @typedef {object} MeshEdit
 * @property {string} path model file holding the mesh
 * @property {number} objectId <object> whose mesh is replaced
 * @property {Float32Array} positions new vertices in that object's own coordinates
 * @property {Uint32Array} indices new triangles
 * @property {Int32Array} source for each new triangle, the old triangle it came from (its paint and other
 *   attributes are kept), or -1 for new surface
 */

/**
 * Replace object meshes inside the model files, keeping every attribute of the
 * triangles that survive (paint, seams, support paint), and update the face
 * counts the slicer keeps in model_settings.config.
 * @param {Map<string, Uint8Array>} entries edited in place
 * @param {MeshEdit[]} edits
 */
export function replaceMeshes(entries, edits) {
  /** @type {Map<string, MeshEdit[]>} */
  const byPath = new Map();
  for (const e of edits) {
    const key = e.path.replace(/^\//, '');
    if (!byPath.has(key)) byPath.set(key, []);
    /** @type {MeshEdit[]} */ (byPath.get(key)).push(e);
  }
  /** @type {Map<number, number>} */
  const faceDelta = new Map();
  for (const [path, list] of byPath) {
    const data = entries.get(path);
    if (!data) throw new Error(`The 3MF has no ${path}.`);
    let xml = dec.decode(data);
    for (const e of list) {
      const open = new RegExp(`<object\\b[^>]*\\bid="${e.objectId}"[^>]*>`).exec(xml);
      if (!open) throw new Error(`Object ${e.objectId} is missing from ${path}.`);
      const m0 = xml.indexOf('<mesh', open.index);
      const m1 = xml.indexOf('</mesh>', m0);
      const objEnd = xml.indexOf('</object>', open.index);
      if (m0 < 0 || m1 < 0 || m0 > objEnd) throw new Error(`Object ${e.objectId} in ${path} has no mesh.`);
      const oldMesh = xml.slice(m0, m1);
      /** @type {string[]} */
      const extras = [];
      for (const t of oldMesh.matchAll(/<triangle\b([^>]*?)\/?>/g)) {
        extras.push(t[1].replace(/\s(v1|v2|v3)="[^"]*"/g, ''));
      }
      const parts = ['<mesh>\n    <vertices>\n'];
      const P = e.positions;
      for (let v = 0; v < P.length; v += 3) parts.push(`     <vertex x="${formatFloat32(P[v])}" y="${formatFloat32(P[v + 1])}" z="${formatFloat32(P[v + 2])}"/>\n`);
      parts.push('    </vertices>\n    <triangles>\n');
      const I = e.indices;
      for (let f = 0; f < I.length / 3; f++) {
        const s = e.source[f];
        parts.push(`     <triangle v1="${I[f * 3]}" v2="${I[f * 3 + 1]}" v3="${I[f * 3 + 2]}"${s >= 0 ? extras[s] ?? '' : ''}/>\n`);
      }
      parts.push('    </triangles>\n   ');
      xml = xml.slice(0, m0) + parts.join('') + xml.slice(m1);
      faceDelta.set(e.objectId, (faceDelta.get(e.objectId) ?? 0) + I.length / 3 - extras.length);
    }
    entries.set(path, enc.encode(xml));
  }
  const cfg = entries.get('Metadata/model_settings.config');
  if (cfg && faceDelta.size) entries.set('Metadata/model_settings.config', enc.encode(updateFaceCounts(dec.decode(cfg), faceDelta)));
}

/**
 * Keep model_settings.config's face counts in step with edited meshes: the
 * part (<part id> = the mesh object's id) and the object that holds it.
 * @param {string} xml
 * @param {Map<number, number>} delta mesh object id -> change in triangle count
 * @returns {string}
 */
function updateFaceCounts(xml, delta) {
  return xml.replace(/<object\s+id="(\d+)"[^>]*>([\s\S]*?)<\/object>/g, (whole, _id, body) => {
    let total = 0;
    const newBody = body.replace(/<part\s+id="(\d+)"[\s\S]*?<\/part>/g, (part, pid) => {
      const d = delta.get(Number(pid));
      if (!d) return part;
      total += d;
      return part.replace(/(<mesh_stat\s+face_count=")(\d+)(")/, (_m, a, n, b) => `${a}${Number(n) + d}${b}`);
    });
    if (!total) return whole;
    return whole.replace(body, newBody).replace(/(<metadata\s+face_count=")(\d+)(")/, (_m, a, n, b) => `${a}${Number(n) + total}${b}`);
  });
}

/**
 * Rewrite build-item transforms and zip the package back up.
 * @param {Package3mf} pkg
 * @param {Map<number, ArrayLike<number>>} transforms
 * @param {MeshEdit[]} [meshEdits]
 * @returns {Uint8Array}
 */
export function writePackageWithTransforms(pkg, transforms, meshEdits = []) {
  const entries = new Map(pkg.entries);
  if (meshEdits.length) replaceMeshes(entries, meshEdits);
  if (transforms.size > 0) {
    const main = entries.get(pkg.mainPath);
    if (!main) throw new Error(`The 3MF's main model part (${pkg.mainPath}) is missing.`);
    entries.set(pkg.mainPath, enc.encode(setBuildTransforms(dec.decode(main), transforms)));
  }
  return zipPackage(entries);
}

/**
 * @param {Map<string, Uint8Array>} entries
 * @returns {Uint8Array}
 */
export function zipPackage(entries) {
  /** @type {Record<string, [Uint8Array, { level: 0 | 6 }]>} */
  const files = {};
  for (const [name, data] of entries) {
    const stored = /\.(png|jpe?g|gif|webp)$/i.test(name);
    files[name] = [data, { level: stored ? 0 : 6 }];
  }
  return zipSync(files);
}
