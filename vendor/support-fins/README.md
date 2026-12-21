# support-fins (vendored)

The fin support engine from [support-fins](https://github.com/gittrahan/support-fins) by gittrahan,
MIT license (see LICENSE). Copied unchanged from commit 6c816d02b4984d25a5268260b21e14765c613c22, `web/` folder: only the
modules that `fins.js`, `overhangs.js` and `orient.js` import, plus the bundled Clipper library
(Boost Software License, see `web/vendor/clipper-lib-6.4.2/`).

PrintOptimizer calls it from `js/fin-worker.js`: `buildTopology` and `analyze` from
`overhangs.js`, `buildFins` from `fins.js`, and `loadAlignment` and `suggestStrengthPose`
from `orient.js`. To update, copy the same files from a newer commit and run the tests.
