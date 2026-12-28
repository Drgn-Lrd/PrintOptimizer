# PrintOptimizer

PrintOptimizer finds the parts of an STL or 3MF model that will print badly, asks what each one is for,
and reshapes it to print better for that use. It runs entirely in your browser: nothing is uploaded.

It's built on design-for-printing techniques that Slant 3D shares openly, plus other community techniques,
each credited in the app under **How it works**. PrintOptimizer is an independent project, not made or
endorsed by Slant 3D.

## What works now (milestones 1 to 6)

- Opens STL and 3MF files, including OrcaSlicer, Snapmaker Orca, Bambu Studio and PrusaSlicer projects with paint.
- Shows the model on your printer's bed (Snapmaker U1 by default) with an overhang heat map.
- Multi-plate projects from Orca, Snapmaker Orca and Bambu Studio open one plate at a time, with a plate picker.
- Printer profile: bed size, nozzle, layer height, overhang limit, longest bridge, material.
- Orientation: click the face that goes on the bed, turn the part 90°, or ask for suggestions ranked by
  overhang, bed contact and height.
- Tilt a part 45° around X or Y, the build angle Slant 3D often uses, or turn it in steps down to 5°.
- Strength: say which way a part is pulled in use, and it says whether the layers run with that pull or across it,
  and can turn it to the strongest pose that still prints well.
- Fin supports and bed pads: thin breakaway walls under overhangs and beside tilted parts, and a thin pad that keeps
  a part standing on an edge stuck to the bed. In a 3MF they're saved as their own parts (Support fins, Bed pad), so
  they can be deleted in the slicer. Both come from [support-fins](https://github.com/gittrahan/support-fins).
- Turning rings: drag around a part to turn it, snapping every 5 degrees. A view cube like a slicer's: click a face,
  edge or corner to look from there, or drag it to turn the view.
- Lead-in chamfers on hole ends, so pins, bolts and filament slide in.
- Counterbores printed face down get a stepped bridge (a strip one layer tall, then a square).
- Bottom edges: a rounded edge at the bed becomes a 45 degree chamfer, and a small chamfer on a sharp edge hides
  elephant foot (on the main part only, so inlaid labels keep their outline).
- Fits and gaps: a gap table for press, snug, sliding and turning fits plus the gap parts printed together need to
  come apart, for PLA, PETG, ASA-CF and TPU (TPU's tightest fit is a stretch fit). The starting values can be edited,
  and a fit test print (a bar of labeled holes, a 6 mm test pin and discs printed inside rings) tunes them to your
  printer. Holes for a pin, a hinge or a press fit can be sized for a pin or 1.75 mm filament from the table. Pins
  printed inside holes are checked for room to break free and can be widened around without cutting the pin, pin tips
  can be chamfered, and parts on a plate that come too close together are listed.
- Replace the hardware: clearance holes lined up through two or more parts are found as bolt joints, and any hole can
  be marked for a bolt or a screw. Say how often each joint comes apart and what load it takes, and it suggests a
  printed bolt and nut (M5 and up, ISO coarse threads, laid flat so the layers run along the shaft), a snap pin, a
  rivet, or keeping the metal (always for knocks, shaking, heat or a person's weight). Smaller bolt holes can be
  widened for a printed M5. It counts the store-bought hardware before and after and saves the printed pieces as a
  3MF. The fit test print includes an M6 and an M8 bolt and nut to check printed threads.
- Feature library: split a part across X, Y or Z and join the halves with loose pins (printed lying down), pegs, a
  dovetail with a stop, a tongue and groove (a lip on a thin wall, like a box lid) or a hinge on 1.75 mm filament or a
  printed pin. The halves are laid out beside each other the way each prints best. At a spot on a face, clicked or
  set by side and sliders, it adds a snap-fit latch arm (its length worked out from how far your filament can bend),
  the window a latch hook catches in, a bolt clearance hole, a nut trap or a heat-set insert pocket, shaped for the
  way the part sits.
- Deeper checks, on the plate as it sits: side walls thinner than two nozzle widths and floors thinner than two
  layers (thickened on the sides with room, so a gap beside the wall isn't closed), small posts that will wobble or
  snap, flat ceilings wider than the Longest bridge, sharp inside corners (rounded, or filled at 45 degrees under a
  ceiling), and snap-fit latch arms already in the model: whether the arm lies along the layers, how far the hook
  stretches the root against the filament's limit, the hook's lead-in (cut one on a square hook) and a sharp root
  (round it). An object's parts are checked together, so a label or inlay part doesn't read as a thin wall.
- Undo and Redo (Ctrl+Z, Ctrl+Y) for every turn, tilt and change to the mesh.
- If the browser can't draw 3D (WebGL off), every check, fix and export still works.
- Checks: overhangs past the limit, bed contact, watertight mesh, fits the bed. Short flat ceilings that
  will bridge, faces hidden between parts, and sideways holes are counted separately.
- Sideways holes: every round hole is found and judged against the way the part sits. Pick one, say what
  goes in it (hinge pin, bolt, screw, alignment pin, press fit, heat-set insert, wire, looks), and it suggests
  a teardrop, flat-top teardrop or diamond, with bolt clearance sizes from M2 to M8. Apply to one hole or
  every hole like it, turn the part so the hole is upright, or leave it round. Undo takes any change back.
  Cuts use [Manifold](https://github.com/elalish/manifold), and a reshaped part keeps the paint on every
  surface that wasn't cut.
- Export: a 3MF keeps its paint, filament colors, plates and slicer settings. Only each part's build
  transform and the meshes of reshaped parts change (with the slicer's face counts kept in step); every
  other file inside the 3MF is copied byte for byte. STL export too.
  Every export is read back and checked before it's saved.

## The plan

The full feature plan, with fixes for sideways holes, counterbores, chamfers, overhangs, fin supports,
pins and fits, latches, print-in-place clearances and replacing hardware, lives in the project's plan doc.
Milestones:

1. Foundations (done)
2. Sideways holes (done)
3. Orientation for strength and fin supports (done)
4. Counterbores, lead-in chamfers on hole ends, and bottom edges (done)
5. Fits and clearances, with a calibration print (done)
6. Replace the hardware (done)
7. Feature library (done)
8. Deeper checks (done)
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
| `js/hole-work.js` | Finding sideways holes, what each is for, and cutting the new shapes |
| `js/fit-work.js` | The gap table, pins and joints, gaps between parts, and the fit test print |
| `js/hardware-work.js` | Bolt joints, what replaces each one, the hardware count, and the printed hardware 3MF |
| `js/check-work.js` | Deeper checks on a loaded model, one object at a time as it sits, and their fixes |
| `js/feature-work.js` | The feature library on a loaded model: splits with joints and features at a point, in print coordinates |
| `js/sample.js` | The built-in sample bracket |
| `js/fin-work.js`, `js/fin-worker.js` | Fins, bed pads and the strength check, through support-fins |
| `vendor/three-addons/` | three.js TransformControls (MIT), for the turning rings |
| `vendor/support-fins/` | The [support-fins](https://github.com/gittrahan/support-fins) engine by gittrahan, MIT, copied unchanged (see its README) |
| `js/load-worker.js` | Reads files in the background |
| `../mesh-kit/v0.9.0/` | Not in this repo: [mesh-kit](https://github.com/Drgn-Lrd/mesh-kit), the shared code, served once at drgn-lrd.github.io/mesh-kit/. PrintOptimizer loads the frozen v0.9.0 release, and the shared menu and colors from `mesh-kit/site/`. |
| `tests/` | `node tests/run.mjs` |
| `tools/stamp-imports.mjs` | Run after changing any module: updates the import map in `index.html`, so browsers fetch changed modules fresh after an update |

## License

GPL-3.0. Bundled code keeps its own license: three.js, fflate and support-fins are MIT, Manifold is Apache-2.0, and
support-fins' Clipper library is under the Boost Software License.

## Shared code and working locally

PrintOptimizer doesn't keep its own copy of mesh-kit. It loads it from the same site, at
`drgn-lrd.github.io/mesh-kit/v0.9.0/`, by relative path (`../../mesh-kit/v0.9.0/...` from `js/`). To move to a newer
mesh-kit release, change `v0.9.0` in those paths and run the tests.

To run the tests or try it locally, clone mesh-kit next to this repo (`some-folder/mesh-kit` and
`some-folder/PrintOptimizer`), then run `node tests/run.mjs` here, or serve `some-folder/` and open `/PrintOptimizer/`.
