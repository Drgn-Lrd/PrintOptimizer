/**
 * Preserving 3MF package editing. The package is opened whole, the few
 * entries that change are rewritten, and every other entry (slicer settings,
 * plates, thumbnails, paint, modifiers) is copied through byte for byte.
 */
import { unzipSync, zipSync } from '../lib/fflate.js';
import { format12 } from './transform.js';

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
 * Rewrite build-item transforms and zip the package back up.
 * @param {Package3mf} pkg
 * @param {Map<number, ArrayLike<number>>} transforms
 * @returns {Uint8Array}
 */
export function writePackageWithTransforms(pkg, transforms) {
  const entries = new Map(pkg.entries);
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
