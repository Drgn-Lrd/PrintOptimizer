/**
 * Writes the import map in index.html, so each JavaScript module is fetched
 * by a name that changes when its contents change. Browsers and GitHub Pages
 * cache modules for a while, and without this a visitor right after an update
 * can get a new file next to an old one. Run after changing any module:
 *   node tools/stamp-imports.mjs
 * The site itself still needs no build step; this only edits index.html.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
/** @param {string} dir @returns {string[]} */
function walk(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : [];
  });
}
const files = [...walk(join(root, 'js')), ...walk(join(root, 'vendor'))].sort();
const map = {};
for (const f of files) {
  const rel = './' + relative(root, f).split('\\').join('/');
  const hash = createHash('sha256').update(readFileSync(f)).digest('hex').slice(0, 10);
  map[rel] = `${rel}?h=${hash}`;
}
const block = `<script type="importmap" id="module-versions">\n${JSON.stringify({ imports: map }, null, 1)}\n</script>`;
const page = join(root, 'index.html');
let html = readFileSync(page, 'utf8');
const re = /<script type="importmap" id="module-versions">[\s\S]*?<\/script>/;
if (re.test(html)) html = html.replace(re, block);
else html = html.replace(/(<script type="module" src="js\/app\.js[^"]*"><\/script>)/, `${block}\n$1`);
// the entry script itself
html = html.replace(/<script type="module" src="(?:\.\/)?js\/app\.js[^"]*"><\/script>/, `<script type="module" src="${map['./js/app.js']}"></script>`);
writeFileSync(page, html);
console.log(`Stamped ${files.length} modules.`);
