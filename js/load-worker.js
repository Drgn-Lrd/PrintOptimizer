/**
 * Background loader: reads an STL or 3MF off the main thread and hands the
 * arrays back without copying them.
 */
import { loadModel } from '../../mesh-kit/v0.7.1/src/model-loader.js';
import { blobSource } from '../../mesh-kit/v0.7.1/src/byte-source.js';
import { modelTransferables } from '../../mesh-kit/v0.7.1/src/model-data.js';

self.onmessage = async (/** @type {MessageEvent<{ file: File }>} */ e) => {
  const { file } = e.data;
  try {
    let last = 0;
    const model = await loadModel(blobSource(file), file.name, (phase, done, total) => {
      const now = performance.now();
      if (now - last < 100 && done < total) return;
      last = now;
      self.postMessage({ type: 'progress', phase, done, total });
    });
    self.postMessage({ type: 'done', model }, { transfer: modelTransferables(model) });
  } catch (err) {
    self.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};
