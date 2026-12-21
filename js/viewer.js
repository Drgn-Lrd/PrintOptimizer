/**
 * 3D view: the bed, each object as its own mesh (so it can be turned on its
 * own), per-face colors, and click picking. Z is up, like the slicers.
 */
import * as THREE from '../vendor/mesh-kit/lib/three.js';
import { toColumn4 } from '../vendor/mesh-kit/src/transform.js';

/** @typedef {import('../vendor/mesh-kit/src/model-data.js').ModelData} ModelData */
/** @typedef {import('./placement.js').ObjectRange} ObjectRange */

/**
 * @typedef {object} PickResult
 * @property {number} object
 * @property {number} face global face index
 * @property {number[]} normal world-space unit normal of the face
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
    this.raycaster = new THREE.Raycaster();
    this.picking = false;
    this.highlight = this.makeHighlight();
    this.scene.add(this.highlight);
    this.bindPicking();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    this.resize();
    this.applyTheme();
    this.setBed(270, 270, 270);
    this.frameBed();
    const loop = () => {
      this.controls.update();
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
      if (!this.onPick || !this.picking) return;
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
    return { object: oi, face: this.ranges[oi].f0 + local, normal: [n.x, n.y, n.z] };
  }

  hideHighlight() {
    this.highlight.visible = false;
  }
}
