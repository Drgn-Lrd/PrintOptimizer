/**
 * Printer profile: the settings every check depends on. Kept in the browser
 * (localStorage) so it survives a reload. The first profile is the
 * Snapmaker U1 with a 0.4 mm hardened nozzle.
 */

/**
 * @typedef {object} PrinterProfile
 * @property {string} printer
 * @property {number} bedX mm
 * @property {number} bedY mm
 * @property {number} bedZ mm
 * @property {number} nozzle mm
 * @property {number} layer mm
 * @property {number} overhang steepest printable overhang, degrees from vertical
 * @property {number} bridge longest reliable bridge, mm
 * @property {string} material
 */

/** @type {Record<string, Omit<PrinterProfile, 'nozzle' | 'layer' | 'overhang' | 'bridge' | 'material'>>} */
export const PRINTERS = {
  'Snapmaker U1': { printer: 'Snapmaker U1', bedX: 270, bedY: 270, bedZ: 270 },
  'Bambu Lab X1 / P1': { printer: 'Bambu Lab X1 / P1', bedX: 256, bedY: 256, bedZ: 256 },
  'Prusa MK4': { printer: 'Prusa MK4', bedX: 250, bedY: 210, bedZ: 220 },
  'Custom': { printer: 'Custom', bedX: 220, bedY: 220, bedZ: 250 },
};

export const MATERIALS = ['PLA', 'PETG', 'ASA-CF', 'TPU'];

/** @type {PrinterProfile} */
export const DEFAULT_PROFILE = {
  printer: 'Snapmaker U1',
  bedX: 270,
  bedY: 270,
  bedZ: 270,
  nozzle: 0.4,
  layer: 0.2,
  overhang: 45,
  bridge: 15,
  material: 'PLA',
};

const KEY = 'printoptimizer.profile.v1';

/** @returns {PrinterProfile} */
export function loadProfile() {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return { ...DEFAULT_PROFILE, ...JSON.parse(raw) };
  } catch {
    /* storage can be blocked; fall back to the default */
  }
  return { ...DEFAULT_PROFILE };
}

/** @param {PrinterProfile} p */
export function saveProfile(p) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}
