/** Builds fins off the main thread, so the page stays responsive on big parts. */
import { buildFinsFor } from './fin-work.js';

self.onmessage = (e) => {
  const { id, soup, opts } = e.data;
  try {
    const r = buildFinsFor(soup, opts);
    self.postMessage({ id, result: r }, [r.fins.buffer, r.pad.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
