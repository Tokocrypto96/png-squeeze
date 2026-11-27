# png-squeeze

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Tokocrypto96/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Tokocrypto96/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A lossless PNG recompressor for 1280×720 screenshots, written for make.fun's
["Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
It reads every screenshot in a set of eight and rewrites each one losslessly
in as few bytes as it can — every pixel's R, G, B and A decode exactly as
they were, including the colour of fully transparent pixels.

Practice-set score: **704,892** (house baseline fixed-paeth: ~420,000;
make.fun's scale: 666,670).

## How it works

`main.ts` (Node 22, standard library only) runs in one pass over the set:

1. **Decode** each input PNG (inflate + unfilter) to RGBA.
2. **Colour-type reduction**, always exact: palette (≤ 256 distinct RGBA
   colours, frequency-ordered, with tRNS), grey, grey+alpha, RGB, or RGBA.
3. **Filter search**: one pass computes all five PNG filters per row and
   keeps them; the strategies (fixed None/Sub/Up/Average/Paeth and
   minimum-signed-sum adaptive) are assembled by copying and ranked by
   zlib level 6 size.
4. **DEFLATE**: a two-pass lazy-matching LZ77 tokenizer (hash chains, with
   a cost-aware lazy decision on small inputs) encoded by a hand-written
   dynamic-Huffman DEFLATE encoder with block splitting (2,048 / 8,192
   tokens), raced against several zlib level 9 variants (memLevel 7/8/9,
   filtered strategy); the smallest stream wins.

Everything is deterministic: no wall clock, no environment input, no reads
outside `/input` and `/bot` — two runs produce byte-identical outputs, and
the whole set finishes in about 40 seconds, inside the 60-second budget.

## Run it

```sh
node main.ts
```

It reads `/input/<id>/image.png` and writes `/output/<id>/image.png`,
creating the output directories itself. The directories can be overridden
with `MAKEFUN_INPUT_DIR` and `MAKEFUN_OUTPUT_DIR` (handy for a local run
against the kit's practice set).

## License

MIT — see [LICENSE](LICENSE).
