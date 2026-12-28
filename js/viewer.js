/**
 * 3D view: the bed, each object as its own mesh (so it can be turned on its
 * own), per-face colors, and click picking. Z is up, like the slicers.
 */
import * as THREE from '../../mesh-kit/v0.8.0/lib/three.js';
import { toColumn4 } from '../../mesh-kit/v0.8.0/src/transform.js';

/** @typedef {import('../../mesh-kit/v0.8.0/src/model-data.js').ModelData} ModelData */
/** @typedef {import('./placement.js').ObjectRange} ObjectRange */

/**
 * @typedef {object} PickResult
 * @property {number} object
 * @property {number} face global face index
 * @property {number[]} normal world-space unit normal of the face
 * @property {number[]} local where the click met the face, in the object's own (loaded) coordinates
 */

/** @param {string} name @returns {THREE.Color} */
function cssColor(name) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || '#888888';
  return new THREE.Color(v);
}

export class Viewer {
  /** @param {HTMLElement} host */
  constructor(host) {
    this.host = host;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    host.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(40, 1, 0.5, 10000);
    this.camera.up.set(0, 0, 1);
    this.controls = new THREE.OrbitControls(this.camera, this.renderer.domElement);
    /** @type {{ from: THREE.Vector3, to: THREE.Vector3, dist: number, start: number, ms: number } | null} a view-cube swing in progress */
    this.viewTween = null;
    this.controls.addEventListener('start', () => { this.viewTween = null; });
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(0.6, -0.8, 1.4);
    this.camera.add(sun);
    this.scene.add(this.camera);
    /** @type {THREE.Group | null} */
    this.bed = null;
    /** @type {THREE.Mesh[]} */
    this.meshes = [];
    /** @type {Map<number, THREE.Mesh>} support fins and bed pads, per object */
    this.extras = new Map();
    /** @type {ObjectRange[]} */
    this.ranges = [];
    this.bedSize = { x: 270, y: 270, z: 270 };
    /** @type {((p: PickResult | null) => void) | null} */
    this.onPick = null;
    /** @type {((object: number) => void) | null} */
    this.onSelect = null;
    this.raycaster = new THREE.Raycaster();
    this.picking = false;
    this.highlight = this.makeHighlight();
    this.scene.add(this.highlight);
    this.bindPicking();
    this.makeRings();
    this.makeViewCube();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    this.resize();
    this.applyTheme();
    this.setBed(270, 270, 270);
    this.frameBed();
    const loop = () => {
      this.controls.update();
      this.updateViewCube();
      this.renderer.render(this.scene, this.camera);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  resize() {
    const w = Math.max(1, this.host.clientWidth);
    const h = Math.max(1, this.host.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Re-read the theme colors (call after the light/dark mode changes). */
  applyTheme() {
    this.scene.background = cssColor('--viewport');
    for (const m of this.extras?.values() ?? []) /** @type {THREE.MeshStandardMaterial} */ (m.material).color = cssColor('--fin');
    if (this.bed) this.setBed(this.bedSize.x, this.bedSize.y, this.bedSize.z);
  }

  /**
   * @param {number} x
   * @param {number} y
   * @param {number} z
   */
  setBed(x, y, z) {
    this.bedSize = { x, y, z };
    if (this.bed) {
      this.scene.remove(this.bed);
      this.bed.traverse((o) => {
        const m = /** @type {THREE.Mesh} */ (o);
        m.geometry?.dispose();
        /** @type {THREE.Material} */ (m.material)?.dispose?.();
      });
    }
    const g = new THREE.Group();
    const plate = new THREE.Mesh(new THREE.PlaneGeometry(x, y), new THREE.MeshBasicMaterial({ color: cssColor('--raised'), transparent: true, opacity: 0.9 }));
    plate.position.set(x / 2, y / 2, -0.02);
    g.add(plate);
    const lines = [];
    const step = 10;
    for (let i = 0; i <= x + 0.01; i += step) lines.push(i, 0, 0, i, y, 0);
    for (let j = 0; j <= y + 0.01; j += step) lines.push(0, j, 0, x, j, 0);
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.Float32BufferAttribute(lines, 3));
    g.add(new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: cssColor('--grid') })));
    const edge = new THREE.BufferGeometry();
    edge.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, x, 0, 0, x, 0, 0, x, y, 0, x, y, 0, 0, y, 0, 0, y, 0, 0, 0, 0], 3));
    g.add(new THREE.LineSegments(edge, new THREE.LineBasicMaterial({ color: cssColor('--steel') })));
    this.bed = g;
    this.scene.add(g);
  }

  frameBed() {
    const { x, y } = this.bedSize;
    this.controls.target.set(x / 2, y / 2, 0);
    this.camera.position.set(x / 2, -y * 0.75, Math.max(x, y) * 0.9);
    this.controls.update();
  }

  /** Point the camera at whatever is on the bed. */
  frameModel() {
    this.viewTween = null;
    this.scene.updateMatrixWorld(true);
    const box = new THREE.Box3();
    for (const m of this.meshes) if (m.visible) box.expandByObject(m);
    if (box.isEmpty()) return this.frameBed();
    const c = box.getCenter(new THREE.Vector3());
    const r = Math.max(10, box.getSize(new THREE.Vector3()).length() / 2);
    const dist = r / Math.sin((this.camera.fov * Math.PI) / 360) * 1.1;
    this.controls.target.copy(c);
    this.camera.position.set(c.x + dist * 0.45, c.y - dist * 0.75, c.z + dist * 0.5);
    this.camera.near = Math.max(0.1, dist / 1000);
    this.camera.far = dist * 20 + 2000;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  /**
   * Show a model. Each object becomes one non-indexed mesh so faces can be
   * colored one by one.
   * @param {ModelData} model
   * @param {ObjectRange[]} ranges
   */
  setModel(model, ranges) {
    this.clearModel();
    this.ranges = ranges;
    const { positions, indices } = model;
    ranges.forEach((r, oi) => {
      const n = r.f1 - r.f0;
      const pos = new Float32Array(n * 9);
      for (let f = r.f0, o = 0; f < r.f1; f++) {
        for (let k = 0; k < 3; k++, o += 3) {
          const v = indices[f * 3 + k] * 3;
          pos[o] = positions[v];
          pos[o + 1] = positions[v + 1];
          pos[o + 2] = positions[v + 2];
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 9).fill(0.7), 3));
      geo.computeVertexNormals();
      geo.computeBoundingSphere();
      const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.65, metalness: 0.05, flatShading: true, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.matrixAutoUpdate = false;
      mesh.userData.object = oi;
      this.meshes.push(mesh);
      this.scene.add(mesh);
    });
  }

  /**
   * Show support fins and a bed pad for one object, or remove them.
   * @param {number} i object
   * @param {Float32Array | null} soup triangles in bed coordinates, three vertices each
   * @param {number} [dx] plate shift
   * @param {number} [dy]
   */
  setExtra(i, soup, dx = 0, dy = 0) {
    const old = this.extras.get(i);
    if (old) {
      this.scene.remove(old);
      old.geometry.dispose();
      /** @type {THREE.Material} */ (old.material).dispose();
      this.extras.delete(i);
    }
    if (!soup || !soup.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(soup, 3));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    const mat = new THREE.MeshStandardMaterial({ color: cssColor('--fin'), roughness: 0.7, metalness: 0.05, flatShading: true, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(dx, dy, 0);
    this.extras.set(i, mesh);
    this.scene.add(mesh);
  }

  /** @param {number} i @param {boolean} on */
  setExtraVisible(i, on) {
    const m = this.extras.get(i);
    if (m) m.visible = on;
  }

  clearModel() {
    for (const i of [...this.extras.keys()]) this.setExtra(i, null);
    for (const m of this.meshes) {
      this.scene.remove(m);
      m.geometry.dispose();
      /** @type {THREE.Material} */ (m.material).dispose();
    }
    this.meshes = [];
    this.ranges = [];
    this.highlight.visible = false;
  }

  /**
   * @param {number} i object index
   * @param {ArrayLike<number>} mat12 placement (3MF row-vector form)
   */
  setObjectMatrix(i, mat12) {
    const mesh = this.meshes[i];
    if (!mesh) return;
    mesh.matrix.fromArray(toColumn4(mat12));
    mesh.matrixWorldNeedsUpdate = true;
    mesh.geometry.computeBoundingSphere();
  }

  /**
   * @param {number} i
   * @param {boolean} on
   */
  setVisible(i, on) {
    const mesh = this.meshes[i];
    if (mesh) mesh.visible = on;
  }

  /**
   * Set face colors for one object: rgb (0..1) per face, packed.
   * @param {number} i
   * @param {Float32Array} faceRgb
   */
  setFaceColors(i, faceRgb) {
    const mesh = this.meshes[i];
    if (!mesh) return;
    const attr = /** @type {THREE.BufferAttribute} */ (mesh.geometry.getAttribute('color'));
    const a = /** @type {Float32Array} */ (attr.array);
    const n = faceRgb.length / 3;
    // Colors arrive as sRGB (like CSS); three.js lights vertex colors in linear space.
    const lin = (/** @type {number} */ c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
    for (let f = 0; f < n; f++) {
      const r = lin(faceRgb[f * 3]), g = lin(faceRgb[f * 3 + 1]), b = lin(faceRgb[f * 3 + 2]);
      for (let k = 0; k < 3; k++) {
        const o = f * 9 + k * 3;
        a[o] = r; a[o + 1] = g; a[o + 2] = b;
      }
    }
    attr.needsUpdate = true;
  }

  /** @param {boolean} on */
  setPickCursor(on) {
    this.picking = on;
    this.renderer.domElement.style.cursor = on ? 'crosshair' : '';
  }

  makeHighlight() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3));
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: 0xd97757, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.85 }));
    mesh.visible = false;
    mesh.renderOrder = 10;
    return mesh;
  }

  bindPicking() {
    const el = this.renderer.domElement;
    let down = { x: 0, y: 0, t: 0 };
    el.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY, t: performance.now() };
    });
    el.addEventListener('pointerup', (e) => {
      if (Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5 || e.button !== 0) return;
      if (!this.picking) {
        // A plain click on a part chooses it, so the rings and the side panel follow it.
        if (this.onSelect && !this.rings?.dragging && !this.rings?.axis) {
          const hit = this.pick(e.clientX, e.clientY);
          this.highlight.visible = false;
          if (hit) this.onSelect(hit.object);
        }
        return;
      }
      if (!this.onPick) return;
      this.onPick(this.pick(e.clientX, e.clientY));
    });
  }

  /**
   * @param {number} clientX
   * @param {number} clientY
   * @returns {PickResult | null}
   */
  pick(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.meshes.filter((m) => m.visible), false);
    const hit = hits[0];
    if (!hit || hit.faceIndex == null) {
      this.highlight.visible = false;
      return null;
    }
    const mesh = /** @type {THREE.Mesh} */ (hit.object);
    const oi = mesh.userData.object;
    const local = hit.faceIndex;
    const pos = /** @type {Float32Array} */ (mesh.geometry.getAttribute('position').array);
    const v = [0, 1, 2].map((k) => new THREE.Vector3(pos[local * 9 + k * 3], pos[local * 9 + k * 3 + 1], pos[local * 9 + k * 3 + 2]).applyMatrix4(mesh.matrixWorld));
    const n = new THREE.Vector3().subVectors(v[1], v[0]).cross(new THREE.Vector3().subVectors(v[2], v[0])).normalize();
    const hp = /** @type {Float32Array} */ (this.highlight.geometry.getAttribute('position').array);
    v.forEach((p, k) => {
      hp[k * 3] = p.x; hp[k * 3 + 1] = p.y; hp[k * 3 + 2] = p.z;
    });
    this.highlight.geometry.getAttribute('position').needsUpdate = true;
    this.highlight.geometry.computeBoundingSphere();
    this.highlight.visible = true;
    const lp = mesh.worldToLocal(hit.point.clone());
    return { object: oi, face: this.ranges[oi].f0 + local, normal: [n.x, n.y, n.z], local: [lp.x, lp.y, lp.z] };
  }

  hideHighlight() {
    this.highlight.visible = false;
  }

  /**
   * A see-through rectangle where a split will cut, or none.
   * @param {number[][] | null} quad four corners in order, scene coordinates
   */
  setCutPlane(quad) {
    if (!this.cutPlane) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(12), 3));
      geo.setIndex([0, 1, 2, 0, 2, 3]);
      const mat = new THREE.MeshBasicMaterial({ color: 0xd97757, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false });
      this.cutPlane = new THREE.Mesh(geo, mat);
      this.cutPlane.renderOrder = 5;
      this.scene.add(this.cutPlane);
    }
    this.cutPlane.visible = !!quad;
    if (!quad) return;
    const a = /** @type {Float32Array} */ (this.cutPlane.geometry.getAttribute('position').array);
    quad.forEach((p, k) => a.set(p, k * 3));
    this.cutPlane.geometry.getAttribute('position').needsUpdate = true;
    this.cutPlane.geometry.computeBoundingSphere();
  }

  /**
   * A small ball marking where a feature will go, or none.
   * @param {number[] | null} p scene coordinates
   */
  setMarker(p) {
    if (!this.marker) {
      this.marker = new THREE.Mesh(new THREE.SphereGeometry(0.9, 16, 12), new THREE.MeshBasicMaterial({ color: 0xd97757, depthTest: false }));
      this.marker.renderOrder = 11;
      this.scene.add(this.marker);
    }
    this.marker.visible = !!p;
    if (p) this.marker.position.set(p[0], p[1], p[2]);
  }

  // ---------- turning rings ----------

  /**
   * Rings around the chosen object that turn it by dragging, snapping every
   * 5 degrees (three.js TransformControls in rotate mode). The object turns
   * live while dragging; when the drag ends, onRotate gets the turn as a 3MF
   * row-vector rotation and the app applies it like any other turn.
   */
  makeRings() {
    /** @type {((object: number, rot12: number[]) => void) | null} */
    this.onRotate = null;
    this.pivot = new THREE.Object3D();
    this.scene.add(this.pivot);
    this.ringObject = -1;
    /** @type {any} */
    this.rings = null;
    // Loaded on its own, so the page still works if this one file can't load.
    import('../vendor/three-addons/TransformControls.js')
      .then(({ TransformControls }) => this.initRings(TransformControls))
      .catch(() => {});
  }

  /** @param {any} TransformControls */
  initRings(TransformControls) {
    this.rings = new TransformControls(this.camera, this.renderer.domElement);
    this.rings.setMode('rotate');
    this.rings.setSize(0.85);
    this.rings.setRotationSnap((5 * Math.PI) / 180);
    this.ringHelper = this.rings.getHelper ? this.rings.getHelper() : /** @type {any} */ (this.rings);
    this.scene.add(this.ringHelper);
    this.ringObject = -1;
    /** @type {THREE.Matrix4 | null} */
    this.dragStart = null;
    this.ringReadout = document.createElement('div');
    this.ringReadout.className = 'ring-readout';
    this.ringReadout.hidden = true;
    this.host.appendChild(this.ringReadout);
    this.rings.addEventListener('dragging-changed', (e) => {
      this.controls.enabled = !e.value;
      const mesh = this.meshes[this.ringObject];
      if (!mesh) return;
      if (e.value) {
        this.dragStart = mesh.matrix.clone();
        this.ringReadout.hidden = false;
        return;
      }
      this.ringReadout.hidden = true;
      const q = this.pivot.quaternion.clone();
      this.pivot.quaternion.identity();
      if (this.dragStart) mesh.matrix.copy(this.dragStart);
      this.dragStart = null;
      if (Math.abs(q.w) > 0.99999) return;
      const e4 = new THREE.Matrix4().makeRotationFromQuaternion(q).elements;
      // three's matrix turns column vectors; the 3MF row-vector form is its transpose,
      // which reads the same nine numbers in column order.
      this.onRotate?.(this.ringObject, [e4[0], e4[1], e4[2], e4[4], e4[5], e4[6], e4[8], e4[9], e4[10], 0, 0, 0]);
    });
    this.rings.addEventListener('objectChange', () => {
      const mesh = this.meshes[this.ringObject];
      if (!mesh || !this.dragStart) return;
      const c = this.pivot.position;
      const turn = new THREE.Matrix4().makeTranslation(c.x, c.y, c.z)
        .multiply(new THREE.Matrix4().makeRotationFromQuaternion(this.pivot.quaternion))
        .multiply(new THREE.Matrix4().makeTranslation(-c.x, -c.y, -c.z));
      mesh.matrix.copy(turn.multiply(this.dragStart));
      mesh.matrixWorldNeedsUpdate = true;
      const a = (2 * Math.acos(Math.min(1, Math.abs(this.pivot.quaternion.w))) * 180) / Math.PI;
      this.ringReadout.textContent = `${Math.round(a)}\u00b0`;
    });
    // The rings come in red, green and blue; keep red and green for X and Y and draw Z in bronze, to suit the page.
    this.ringHelper.traverse((/** @type {any} */ o) => {
      const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
      for (const m of mats) if (m.color && m.color.b > 0.6 && m.color.r < 0.4 && m.color.g < 0.4) m.color.setHex(0xc9a66b);
    });
    this.rings.detach();
    if (this.wantRings !== undefined) this.setRings(this.wantRings);
  }

  /**
   * Put the rings on an object, centered on it as drawn (plate shift included), or take them away.
   * @param {number} i object, or -1 for none
   */
  setRings(i) {
    this.wantRings = i;
    if (!this.rings || this.rings.dragging) return;
    const mesh = this.meshes[i];
    if (!mesh || !mesh.visible || i < 0) {
      this.rings.detach();
      this.ringObject = -1;
      return;
    }
    mesh.updateMatrixWorld(true);
    mesh.geometry.computeBoundingBox();
    const box = /** @type {THREE.Box3} */ (mesh.geometry.boundingBox).clone().applyMatrix4(mesh.matrixWorld);
    box.getCenter(this.pivot.position);
    this.pivot.quaternion.identity();
    this.pivot.updateMatrixWorld(true);
    this.ringObject = i;
    this.rings.attach(this.pivot);
  }

  /** @returns {boolean} true while a ring is being dragged */
  get ringDragging() {
    return !!this.rings?.dragging;
  }

  // ---------- view cube ----------

  /**
   * A small labeled cube in the corner that turns with the camera, like the
   * one in slicers. Each face is a 3 by 3 grid: the middle looks square at
   * that side, the strips along the border look along an edge, and the
   * corners look from a corner. Dragging the cube orbits the view. The
   * button under it goes back to the starting view.
   */
  makeViewCube() {
    const root = document.createElement('div');
    root.className = 'view-cube';
    root.setAttribute('aria-label', 'View cube');
    const stage = document.createElement('div');
    stage.className = 'vc-stage';
    stage.title = 'Click a face, edge or corner to look from there. Drag to turn the view.';
    const cube = document.createElement('div');
    cube.className = 'vc-cube';
    // Each face: label, CSS placement, world normal, and the world directions
    // of the face's own right (CSS +x) and down (CSS +y).
    const faces = /** @type {[string, string, number[], number[], number[]][]} */ ([
      ['Front', 'translateZ(26px)', [0, -1, 0], [1, 0, 0], [0, 0, -1]],
      ['Back', 'rotateY(180deg) translateZ(26px)', [0, 1, 0], [-1, 0, 0], [0, 0, -1]],
      ['Right', 'rotateY(90deg) translateZ(26px)', [1, 0, 0], [0, 1, 0], [0, 0, -1]],
      ['Left', 'rotateY(-90deg) translateZ(26px)', [-1, 0, 0], [0, -1, 0], [0, 0, -1]],
      ['Top', 'rotateX(90deg) translateZ(26px)', [0, 0, 1], [1, 0, 0], [0, -1, 0]],
      ['Bottom', 'rotateX(-90deg) translateZ(26px)', [0, 0, -1], [1, 0, 0], [0, 1, 0]],
    ]);
    /** @param {number[]} d */
    const nameOf = (d) => {
      const parts = [];
      if (d[2] > 0) parts.push('top'); else if (d[2] < 0) parts.push('bottom');
      if (d[1] < 0) parts.push('front'); else if (d[1] > 0) parts.push('back');
      if (d[0] > 0) parts.push('right'); else if (d[0] < 0) parts.push('left');
      return parts.join(' ');
    };
    for (const [label, tf, n, u, dn] of faces) {
      const face = document.createElement('div');
      face.className = 'vc-face';
      face.style.transform = tf;
      for (const j of [-1, 0, 1]) {
        for (const i of [-1, 0, 1]) {
          const dir = [0, 1, 2].map((k) => n[k] + i * u[k] + j * dn[k]);
          const b = document.createElement('button');
          const kind = i === 0 && j === 0 ? 'face' : i === 0 || j === 0 ? 'edge' : 'corner';
          b.className = `vc-zone vc-${kind}`;
          if (kind === 'face') b.textContent = label;
          const where = nameOf(dir);
          b.title = kind === 'face' ? `Look from the ${where}` : kind === 'edge' ? `Look along the ${where} edge` : `Look from the ${where} corner`;
          b.setAttribute('aria-label', b.title);
          b.addEventListener('click', (e) => {
            if (this.vcDragged) { e.preventDefault(); return; }
            this.lookFrom(dir);
          });
          face.appendChild(b);
        }
      }
      cube.appendChild(face);
    }
    stage.appendChild(cube);
    root.appendChild(stage);
    this.bindCubeDrag(stage);
    const home = document.createElement('button');
    home.className = 'vc-home';
    home.textContent = 'Home';
    home.title = 'Back to the starting view';
    home.addEventListener('click', () => this.frameModel());
    root.appendChild(home);
    this.host.appendChild(root);
    this.cubeEl = cube;
  }

  /**
   * Dragging on the cube orbits the camera around the target, with Z kept up.
   * A drag of more than a few pixels doesn't count as a click.
   * @param {HTMLElement} stage
   */
  bindCubeDrag(stage) {
    this.vcDragged = false;
    /** @type {{ x: number, y: number, id: number } | null} */
    let down = null;
    stage.addEventListener('pointerdown', (e) => {
      down = { x: e.clientX, y: e.clientY, id: e.pointerId };
      this.vcDragged = false;
    });
    stage.addEventListener('pointermove', (e) => {
      if (!down || e.pointerId !== down.id) return;
      const dx = e.clientX - down.x, dy = e.clientY - down.y;
      if (!this.vcDragged && Math.hypot(dx, dy) < 4) return;
      if (!this.vcDragged) { this.vcDragged = true; stage.setPointerCapture(e.pointerId); }
      down.x = e.clientX; down.y = e.clientY;
      this.orbitBy(-dx * 0.012, dy * 0.012);
    });
    const up = (/** @type {PointerEvent} */ e) => {
      if (!down || e.pointerId !== down.id) return;
      down = null;
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      // The click that follows a drag is swallowed, then clicks work again.
      setTimeout(() => { this.vcDragged = false; }, 0);
    };
    stage.addEventListener('pointerup', up);
    stage.addEventListener('pointercancel', up);
  }

  /**
   * Turn the camera around the target.
   * @param {number} dAz radians around Z
   * @param {number} dEl radians up or down
   */
  orbitBy(dAz, dEl) {
    this.viewTween = null;
    const t = this.controls.target;
    const o = this.camera.position.clone().sub(t);
    const r = o.length();
    let az = Math.atan2(o.y, o.x) + dAz;
    let el = Math.asin(Math.max(-1, Math.min(1, o.z / r))) + dEl;
    const lim = (89.5 * Math.PI) / 180;
    el = Math.max(-lim, Math.min(lim, el));
    this.camera.position.set(t.x + r * Math.cos(el) * Math.cos(az), t.y + r * Math.cos(el) * Math.sin(az), t.z + r * Math.sin(el));
    this.camera.up.set(0, 0, 1);
    this.controls.update();
  }

  /** Turn the cube to match the camera. */
  updateViewCube() {
    if (!this.cubeEl) return;
    this.stepViewTween();
    this.camera.updateMatrixWorld();
    const v = this.camera.matrixWorldInverse.elements;
    // cube CSS frame -> world: x = x, y (down) = -z (up), z (toward you) = -y (back)
    // world -> camera: v; camera -> CSS screen: flip y.
    // M = C * V * P^-1, with P^-1 columns (1,0,0), (0,0,-1), (0,-1,0).
    const V = [[v[0], v[4], v[8]], [v[1], v[5], v[9]], [v[2], v[6], v[10]]];
    const Pinv = [[1, 0, 0], [0, 0, -1], [0, -1, 0]];
    const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
      let sum = 0;
      for (let k = 0; k < 3; k++) sum += V[r][k] * Pinv[k][c];
      M[r][c] = r === 1 ? -sum : sum;
    }
    const css = [M[0][0], M[1][0], M[2][0], 0, M[0][1], M[1][1], M[2][1], 0, M[0][2], M[1][2], M[2][2], 0, 0, 0, 0, 1];
    this.cubeEl.style.transform = `matrix3d(${css.map((x) => x.toFixed(5)).join(',')})`;
  }

  /**
   * Look at the current target from a direction, keeping the distance. The
   * camera swings there over a quarter second.
   * @param {number[]} dir direction from the target to the camera (any length)
   */
  lookFrom(dir) {
    const t = this.controls.target;
    const dist = this.camera.position.distanceTo(t);
    const d = new THREE.Vector3(dir[0], dir[1], dir[2]).normalize();
    // Straight down or up would leave "up" undefined; lean a hair toward the front.
    if (Math.abs(d.x) < 1e-6 && Math.abs(d.y) < 1e-6) d.set(0, -0.002, Math.sign(d.z)).normalize();
    const from = this.camera.position.clone().sub(t).normalize();
    this.viewTween = { from, to: d, dist, start: performance.now(), ms: 250 };
  }

  /** Advance a lookFrom swing, if one is running. */
  stepViewTween() {
    const tw = this.viewTween;
    if (!tw) return;
    const k = Math.min(1, (performance.now() - tw.start) / tw.ms);
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    const dir = tw.from.clone().lerp(tw.to, e);
    if (dir.lengthSq() < 1e-8) dir.copy(tw.to);
    dir.normalize();
    this.camera.position.copy(this.controls.target).addScaledVector(dir, tw.dist);
    this.camera.up.set(0, 0, 1);
    this.controls.update();
    if (k >= 1) this.viewTween = null;
  }
}
