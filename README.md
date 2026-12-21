# PrintOptimizer

PrintOptimizer finds the parts of an STL or 3MF model that will print badly, asks what each one is for,
and reshapes it to print better for that use. It runs entirely in your browser: nothing is uploaded.

It's built on design-for-printing techniques that Slant 3D shares openly, plus other community techniques,
each credited in the app under **How it works**. PrintOptimizer is an independent project, not made or
endorsed by Slant 3D.

## What works now (milestone 1)

- Opens STL and 3MF files, including OrcaSlicer, Snapmaker Orca, Bambu Studio and PrusaSlicer projects with paint.
- Shows the model on your printer's bed (Snapmaker U1 by default) with an overhang heat map.
- Multi-plate projects from Orca, Snapmaker Orca and Bambu Studio open one plate at a time, with a plate picker.
- Printer profile: bed size, nozzle, layer height, overhang limit, longest bridge, material.
- Orientation: click the face that goes on the bed, turn the part 90°, or ask for suggestions ranked by
  overhang, bed contact and height.
- Checks: overhangs past the limit, bed contact, watertight mesh, fits the bed.
- Export: a 3MF keeps its paint, filament colors, plates and slicer settings because only each part's
  build transform changes; every other file inside the 3MF is copied byte for byte. STL export too.
  Every export is read back and checked before it's saved.

## The plan

The full feature plan, with fixes for sideways holes, counterbores, chamfers, overhangs, fin supports,
pins and fits, latches, print-in-place clearances and replacing hardware, lives in the project's plan doc.
Milestones:

1. Foundations (this release)
2. Sideways holes
3. Orientation for strength and fin supports
4. Counterbores and bottom edges
5. Fits and clearances, with a calibration print
6. Replace the hardware
7. Feature library
8. Deeper checks
9. Release polish, then STEP import

## Running it

It's a static site. GitHub Pages serves it as is. To run it on your own computer, serve the folder with
any local web server (browsers block JavaScript modules opened straight from a file).

## Code layout

| Folder | What's in it |
| --- | --- |
| `index.html`, `css/` | The page |
| `js/app.js` | Wiring: loading, checks, orientation, export |
| `js/viewer.js` | The 3D view (three.js) |
| `js/placement.js` | Where each part sits; orientation changes never touch the mesh |
| `js/load-worker.js` | Reads files in the background |
| `vendor/mesh-kit/` | Pinned copy of [mesh-kit](https://github.com/Drgn-Lrd/mesh-kit), the code shared with MeshPainter (version in `VERSION`) |
| `tests/` | `node tests/run.mjs` |

## License

GPL-3.0. Bundled libraries keep their own licenses (three.js and fflate are MIT).
