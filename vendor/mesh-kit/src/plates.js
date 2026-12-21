/**
 * Build-plate layout for Orca / Snapmaker Orca / Bambu Studio projects.
 * Those slicers keep every plate in one shared coordinate space: plate n
 * sits in a grid of ceil(sqrt(plates)) columns, each plate one bed width
 * plus a fifth apart, rows running toward -Y. To show one plate on a bed
 * that starts at (0, 0), its objects are shifted back by the plate's origin.
 */

/** Gap between plates as a share of the bed size (the slicers' LOGICAL_PART_PLATE_GAP). */
export const PLATE_GAP = 1 / 5;

/**
 * @param {number} index 0-based position in the plate list
 * @param {number} count number of plates
 * @param {{ x: number, y: number }} bed
 * @returns {number[]} [x, y] of the plate's front-left corner
 */
export function plateOrigin(index, count, bed) {
  const cols = Math.max(1, Math.ceil(Math.sqrt(count)));
  const col = index % cols;
  const row = Math.floor(index / cols);
  return [col * bed.x * (1 + PLATE_GAP), -row * bed.y * (1 + PLATE_GAP)];
}

/**
 * The shift that puts a plate's objects onto a bed starting at (0, 0).
 * Uses the slicers' grid when the objects land inside the bed that way;
 * otherwise centers the plate's objects on the bed.
 * @param {number} index
 * @param {number} count
 * @param {{ x: number, y: number }} bed
 * @param {{ min: number[], max: number[] }} box the plate's objects, x and y in file coordinates
 * @returns {{ dx: number, dy: number, fromGrid: boolean }}
 */
export function plateShift(index, count, bed, box) {
  const [ox, oy] = plateOrigin(index, count, bed);
  const tol = 1;
  const inside = box.min[0] - ox >= -tol && box.max[0] - ox <= bed.x + tol && box.min[1] - oy >= -tol && box.max[1] - oy <= bed.y + tol;
  if (inside) return { dx: -ox, dy: -oy, fromGrid: true };
  return { dx: bed.x / 2 - (box.min[0] + box.max[0]) / 2, dy: bed.y / 2 - (box.min[1] + box.max[1]) / 2, fromGrid: false };
}
