# makefun-png-squeeze-01

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/vora95/makefun-png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/vora95/makefun-png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Deterministic lossless PNG recompressor for the make.fun `png-squeeze-01-run-20261127` bounty: reads 8 stored 1280×720 RGBA screenshots from `/input`, rewrites each as the smallest lossless PNG it can to `/output`, in under 60 seconds, byte-identical across runs. Node 22, stdlib only.

Pipeline: decode the stored PNG → analyse pixels (opaque/grey/colour count/transparent key) → try colour forms (palette, grey, grey+alpha, RGB, RGBA, tRNS key) × row filters (fixed, minsum, pairs) screened by zlib level 6 → re-deflate the winner with an optimal-parsing (zopfli-style) deflate, falling back to zlib level 9 per instance. Output PNGs contain only IHDR / PLTE / tRNS / IDAT / IEND, bit depth 8.

Practice-set score (kit scorer, verified): **704,508** — 8/8 exact, above the scale-kit milestone 666,661 and the zlib-L9 milestone 702,423. Single-core runtime ≈ 19 s user time, inside the 60 s sandbox wall budget.

## Run it

```sh
MAKEFUN_INPUT_DIR=input MAKEFUN_OUTPUT_DIR=out node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=05axmjqh&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
