/** Small models built in code, so the tests need no binary files. */
import { zipSync } from '../../mesh-kit/v0.7.1/lib/fflate.js';

const enc = new TextEncoder();

/** A box from (0,0,0) to (sx,sy,sz), outward-facing triangles. */
export function boxMesh(sx = 10, sy = 10, sz = 10, ox = 0, oy = 0, oz = 0) {
  const p = [];
  for (const z of [0, sz]) for (const y of [0, sy]) for (const x of [0, sx]) p.push(x + ox, y + oy, z + oz);
  // vertex index = x + 2y + 4z
  const q = [
    [0, 2, 3, 1], // bottom (z=0), normal -z
    [4, 5, 7, 6], // top, +z
    [0, 1, 5, 4], // y=0, -y
    [2, 6, 7, 3], // y=max, +y
    [0, 4, 6, 2], // x=0, -x
    [1, 3, 7, 5], // x=max, +x
  ];
  const idx = [];
  for (const [a, b, c, d] of q) idx.push(a, b, c, a, c, d);
  return { positions: new Float32Array(p), indices: new Uint32Array(idx) };
}

/** A "T" lying flat: a 30x10x5 bar on top of a 10x10x20 post, so the bar's underside overhangs. */
export function tMesh() {
  const a = boxMesh(10, 10, 20, 10, 0, 0);
  const b = boxMesh(30, 10, 5, 0, 0, 20);
  const positions = new Float32Array([...a.positions, ...b.positions]);
  const indices = new Uint32Array([...a.indices, ...Array.from(b.indices, (i) => i + 8)]);
  return { positions, indices };
}

/**
 * Orca / Bambu style project: the mesh lives in 3D/Objects/object_1.model,
 * the root model has a component wrapper and a build item with a transform.
 * Faces 0 and 1 (the bottom) are painted filament 2; face 2 has a subdivided paint tree.
 */
export function orcaStyle3mf() {
  const { positions, indices } = boxMesh(20, 10, 5);
  let verts = '';
  for (let i = 0; i < positions.length; i += 3) verts += `<vertex x="${positions[i]}" y="${positions[i + 1]}" z="${positions[i + 2]}"/>\n`;
  let tris = '';
  for (let f = 0; f < indices.length / 3; f++) {
    const paint = f < 2 ? ' paint_color="8"' : f === 2 ? ' paint_color="0C83"' : '';
    tris += `<triangle v1="${indices[f * 3]}" v2="${indices[f * 3 + 1]}" v3="${indices[f * 3 + 2]}"${paint}/>\n`;
  }
  const objModel = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">
 <resources>
  <object id="1" p:UUID="00010000-81cb-4c03-9d28-80fed5dfa1dc" type="model">
   <mesh><vertices>
${verts}</vertices><triangles>
${tris}</triangles></mesh>
  </object>
 </resources>
 <build/>
</model>`;
  const root = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021" xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06" requiredextensions="p">
 <metadata name="Application">BambuStudio-02.00.00.00</metadata>
 <resources>
  <object id="2" p:UUID="00000001-61cb-4c03-9d28-80fed5dfa1dc" type="model">
   <components>
    <component p:path="/3D/Objects/object_1.model" objectid="1" p:UUID="00010000-b206-40ff-9872-83e8017abed1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/>
   </components>
  </object>
 </resources>
 <build p:UUID="2c7c17d8-22b5-4d84-8835-1976022ea369">
  <item objectid="2" p:UUID="00000002-b1ec-4553-aec9-835e5b724bb4" transform="1 0 0 0 1 0 0 0 1 128 128 2.5" printable="1"/>
 </build>
</model>`;
  const files = {
    '[Content_Types].xml': enc.encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="png" ContentType="image/png"/></Types>'),
    '_rels/.rels': enc.encode('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': enc.encode(root),
    '3D/_rels/3dmodel.model.rels': enc.encode('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/Objects/object_1.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/Objects/object_1.model': enc.encode(objModel),
    'Metadata/project_settings.config': enc.encode(JSON.stringify({ filament_colour: ['#F2EFE6', '#A24E33', '#426A2F', '#8F5A12'] }, null, 2)),
    'Metadata/model_settings.config': enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <object id="2">\n    <metadata key="name" value="Test box"/>\n    <metadata key="extruder" value="1"/>\n    <part id="1" subtype="normal_part">\n      <metadata key="name" value="box"/>\n    </part>\n  </object>\n</config>\n'),
    'Metadata/plate_1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5]),
  };
  return zipSync(files);
}

/**
 * Two-plate Orca / Bambu style project on a 270 mm bed: object 2 on plate 1,
 * objects 4 and 6 on plate 2, which the slicers place 324 mm to the right.
 */
export function twoPlate3mf() {
  const obj = (/** @type {number} */ id, /** @type {number} */ x, /** @type {number} */ y) => {
    const { positions, indices } = boxMesh(20, 10, 5);
    let v = '';
    for (let i = 0; i < positions.length; i += 3) v += `<vertex x="${positions[i]}" y="${positions[i + 1]}" z="${positions[i + 2]}"/>`;
    let t = '';
    for (let f = 0; f < indices.length / 3; f++) t += `<triangle v1="${indices[f * 3]}" v2="${indices[f * 3 + 1]}" v3="${indices[f * 3 + 2]}"/>`;
    return { xml: `<object id="${id}" type="model"><mesh><vertices>${v}</vertices><triangles>${t}</triangles></mesh></object>`, item: `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 0" printable="1"/>` };
  };
  const a = obj(2, 100, 100), b = obj(4, 324 + 50, 60), c = obj(6, 324 + 150, 200);
  const root = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
 <resources>${a.xml}${b.xml}${c.xml}</resources>
 <build>${a.item}${b.item}${c.item}</build>
</model>`;
  const settings = `<?xml version="1.0" encoding="UTF-8"?>
<config>
  <object id="2"><metadata key="name" value="Box A"/><metadata key="extruder" value="1"/></object>
  <object id="4"><metadata key="name" value="Box B"/><metadata key="extruder" value="2"/></object>
  <object id="6"><metadata key="name" value="Box C"/><metadata key="extruder" value="1"/></object>
  <plate>
    <metadata key="plater_id" value="1"/>
    <metadata key="plater_name" value="Bases"/>
    <metadata key="locked" value="false"/>
    <model_instance>
      <metadata key="object_id" value="2"/>
      <metadata key="instance_id" value="0"/>
      <metadata key="identify_id" value="101"/>
    </model_instance>
  </plate>
  <plate>
    <metadata key="plater_id" value="2"/>
    <metadata key="plater_name" value=""/>
    <model_instance>
      <metadata key="object_id" value="4"/>
      <metadata key="instance_id" value="0"/>
    </model_instance>
    <model_instance>
      <metadata key="object_id" value="6"/>
      <metadata key="instance_id" value="0"/>
    </model_instance>
  </plate>
</config>`;
  return zipSync({
    '[Content_Types].xml': enc.encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>'),
    '_rels/.rels': enc.encode('<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'),
    '3D/3dmodel.model': enc.encode(root),
    'Metadata/model_settings.config': enc.encode(settings),
    'Metadata/project_settings.config': enc.encode(JSON.stringify({ printable_area: ['0x0', '270x0', '270x270', '0x270'], filament_colour: ['#F2EFE6', '#A24E33'] })),
  });
}
