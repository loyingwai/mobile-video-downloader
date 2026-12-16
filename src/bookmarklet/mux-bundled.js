// Full build: mux.js is bundled into the bookmarklet (about 96 KB in total).
// The lite build replaces this file with mux-cdn.js (see scripts/build.mjs).
import { Transmuxer } from 'mux.js/lib/mp4/transmuxer.js';

export const MUX_SOURCE = 'bundled';

export function loadTransmuxer() {
  return Promise.resolve(Transmuxer);
}
