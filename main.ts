// main.ts — squeeze every screenshot of a set into the smallest lossless PNG.
//
// For each instance in /input/<id>/image.png the program decodes the stored
// RGBA PNG, screens every lossless form it can take (palette, grey, grey+alpha,
// RGB, RGBA, with a tRNS key where one covers every transparent pixel) under
// every row-filter plan, and writes the winner with the deflate encoder in
// deflate.ts — falling back to zlib level 9 whenever that stream is smaller.
// One run answers all 8 instances of the set, deterministically: every choice
// is a pure function of the input bytes, so two runs write byte-identical
// files. No clock, no environment, no network is read.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { chunkBytes, decodePng, pngOfForm, screen } from './png.ts';
import type { Form, Screened } from './png.ts';
import { deflateZlibDP } from './deflate.ts';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/** The bytes a finished file takes: signature + IHDR + IDAT header + IEND, plus the form's own chunks. */
const FILE_OVERHEAD = 8 + 25 + 12 + 12;

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
  const { width, height, rgba } = image;

  // Screen every form and filter plan at zlib level 6, brute force included.
  const { best, perForm } = screen(rgba, width, height, { brute: true });

  // The screen's winner, written by this entry's optimal-parsing deflate
  // encoder: shortest-path token choice, a 512-link hash chain, dynamic
  // Huffman tables per 256 KiB block. Eight lengths a position keep the
  // shortest path fast enough for the 60-second wall, and a palette's
  // one-byte indices are already squeezed dry by zlib level 9, so the
  // encoder is skipped there and the level-9 stream is used directly.
  let winForm: Form = best.form;
  let winIdat: Uint8Array =
    best.form.colourType === 3
      ? deflateSync(best.data, { level: 9, memLevel: 9 })
      : deflateZlibDP(best.data, { blockSize: 262144, maxChain: 512, lenCap: 8 });
  let winBytes = winIdat.length + chunkBytes(winForm) + FILE_OVERHEAD;

  // Fallbacks on the same filtered data: zlib level 9, then the screen's own
  // level-6 stream. Whichever is smallest wins; the encoder is only kept
  // when it actually earns its keep.
  const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
  if (z9.length + chunkBytes(winForm) + FILE_OVERHEAD < winBytes) {
    winIdat = z9;
    winBytes = z9.length + chunkBytes(winForm) + FILE_OVERHEAD;
  }
  if (best.zlib.length + chunkBytes(winForm) + FILE_OVERHEAD < winBytes) {
    winIdat = best.zlib;
    winBytes = best.zlib.length + chunkBytes(winForm) + FILE_OVERHEAD;
  }

  // A second form that screened within 5% gets one cheap shot with zlib
  // level 9: the level-6 screen can mis-rank close forms.
  for (const cand of perForm) {
    if (cand === best || cand.bytes > best.bytes * 1.05) continue;
    const z = deflateSync(cand.data, { level: 9, memLevel: 9 });
    const total = z.length + chunkBytes(cand.form) + FILE_OVERHEAD;
    if (total < winBytes) {
      winForm = cand.form;
      winIdat = z;
      winBytes = total;
    }
  }

  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(width, height, winForm, winIdat));
  console.error(`${id}: colour type ${winForm.colourType}, ${winBytes} bytes`);
}
