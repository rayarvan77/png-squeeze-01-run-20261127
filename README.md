# PNG Squeeze — smallest lossless PNGs for screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/rayarvan77/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/rayarvan77/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

An entry for the [make.fun](https://make.fun) bounty
**"Squeeze screenshots into the smallest PNG, 27 November 2026"** — a
program that reads eight 1280×720 screenshots and writes each one back as a
lossless PNG in as few bytes as it can, in a single run of under a minute.

## How it squeezes

Screenshots are not photographs: a desktop is flat toolbars, repeated glyphs
and long runs of one colour, with a photo patch here and there. The program
exploits that in three layers, and every choice is a pure function of the
input bytes, so two runs write byte-identical files.

1. **The lossless form (`png.ts`).** Each image is decoded to RGBA, then
   every form it can take is tried: a palette when it holds at most 256
   colours (ordered by count and by luminance, transparent entries first),
   grey or grey+alpha when every pixel is grey, RGB or RGBA otherwise — and
   a single transparent colour keyed through `tRNS` when that covers every
   semi-transparent pixel. Each form is tried under every row-filter plan:
   the five fixed filters, the minimum-sum heuristic, the
   fewest-distinct-pairs heuristic, and brute force (each filter compressed
   by zlib after the 32 KiB written before it). The winner is the form and
   filter plan whose zlib level-6 stream is smallest, including its PLTE
   and tRNS chunks.
2. **The deflate (`deflate.ts`).** zlib level 9 leaves about a tenth of the
   bytes on the table for this data, so the winning filtered stream is
   re-compressed by an optimal-parsing encoder in the manner of zopfli:
   a shortest-path parse over the token graph (a literal, a short match at
   a near distance, and a long match far away are all weighed against each
   other at every position), a 512-link hash chain, and a length-limited
   dynamic Huffman table per 256 KiB block, so the tables follow the image
   from a flat toolbar into a photo patch. A palette's one-byte indices are
   already squeezed dry by zlib level 9, so the encoder is skipped there.
3. **The safety net (`main.ts`).** The encoder's stream, zlib level 9 on
   the same filtered data, and the screen's own level-6 stream are all
   weighed, and the smallest is written. A second form that screened within
   5% gets one cheap shot with zlib level 9 as well.

## Validation (practice set, kit scorer)

| instance | theme | bytes | points |
|----------|-------|------:|-------:|
| i001 | flat | 12,496 | 718.4 |
| i002 | rich | 51,754 | 706.7 |
| i003 | alpha | 102,300 | 701.2 |
| i004 | grey | 101,503 | 721.1 |
| i005 | flat | 16,552 | 742.3 |
| i006 | rich | 175,379 | 702.3 |
| i007 | alpha | 60,890 | 701.9 |
| i008 | grey | 24,900 | 714.1 |

**Score 713,490** (mean 713.5 points), passed 8/8, every instance exact.
House baseline fixed-paeth scores 420,399 on the same set; the scale
compressor scores 666,661. The full 8-instance run takes about 32 seconds
on one CPU, inside the 60-second wall, and two runs produce byte-identical
output.

## Running it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` runs on Node 22 as it is (erasable TypeScript only, no
dependencies beyond Node's built-ins). It reads `/input/<id>/image.png`
by default and writes `/output/<id>/image.png`, creating each output
directory itself.

## Files

- `main.ts` — the entrypoint: screen, encode, weigh, write.
- `png.ts` — the PNG codec (decode, chunk writer, CRC-32), row filters,
  and lossless form selection.
- `deflate.ts` — the optimal-parsing DEFLATE encoder and the lazy
  matcher it is built on.
- `LICENSE` — MIT.
