# How fast does Toolroll open?

On the slow phone profile, Work first showed content in **378 → 378 ms** and was ready for input in **806 → 677.4 ms**.

We compared builds **0.9.173 → 0.9.175** on 2026-12-13 UTC. These are lab medians in milliseconds. Your phone, connection and projects can change the times.

## Slow phone over HTTP/1.1

| Page | First paint | Ready for input | Return visit |
|---|---:|---:|---:|
| Work | 378 → 378 | 806 → 677.4 | 274 → 272 |
| Work (board) | 370 → 390 | 776.5 → 701.7 | 298 → 306 |
| Task page | 296 → 344 | 766.2 → 670.1 | 206 → 242 |
| Result tab | 300 → 328 | 827.3 → 737.2 | 196 → 258 |
| Chat | 294 → 314 | 697.2 → 598.2 | 220 → 242 |
| Agents | 280 → 316 | 663.3 → 572.7 | 184 → 216 |
| Agents Live | 256 → 272 | 698 → 620 | 176 → 196 |
| Settings | 260 → 276 | 667 → 590.6 | 152 → 164 |
| Settings: models | 272 → 302 | 690.5 → 613.4 | 212 → 232 |
| Settings: general | 276 → 316 | 667.9 → 560.5 | 180 → 206 |
| Settings: sessions | 270 → 296 | 678.8 → 609.9 | 176 → 194 |
| Spend | 274 → 298 | 672.4 → 600 | 172 → 204 |
| Flows | 260 → 280 | 615.6 → 542 | 168 → 172 |
| Projects | 272 → 296 | 646.8 → 559.4 | 182 → 188 |
| Search | 290 → 308 | 657.9 → 576.6 | 198 → 208 |

## What got slower

Across both phone profiles and both protocols, 5 of 180 comparisons met the regression threshold.

| Page | Phone | Protocol | Measurement | Median (ms) |
|---|---|---|---|---:|
| Settings: general | Slow | HTTP/1.1 | First paint | 276 → 316 |
| Result tab | Slow | HTTP/2 | First paint | 306 → 340 |
| Agents | Slow | HTTP/2 | Return visit | 180 → 208 |
| Settings: general | Slow | HTTP/2 | First paint | 284 → 328 |
| Spend | Slow | HTTP/2 | Return visit | 180 → 208 |

## How we measured

We used Chromium at 390 × 844 with 1,000 synthetic tasks. For each page, profile and protocol we alternated which build went first over 10 rounds. Each round started with an empty cache and repeated the visit with the same cache.

- First paint measures when the browser first showed content. Ready for input includes hydration and the next free turn of the main thread. Return visit measures first contentful paint again.
- The [slow profile](../scripts/speed-measure.mjs) targets 4× CPU slowdown, 60 ms latency and 10/5 Mbps down/up. The recent phone targets 1.5×, 30 ms and 50/20 Mbps. CPU calibration drifted 3.1% against a 20% limit.
- The [comparison](../scripts/speed-stats.mjs) flags a slowdown only when the median rises by more than both 25 ms and 5%, with a Holm-adjusted Mann–Whitney p-value below 0.01. Smaller changes can be noise.

## Transfer limits

These are **limits** used in CI. The [phone budgets](../test/perf/speed-ceilings.json) count the document and styles for paint, then include the scripts needed to take over the page.

| Page | Paint bytes | Critical bytes | Critical requests |
|---|---:|---:|---:|
| Work | 80,041 | 277,025 | 10 |
| Work (board) | 81,290 | 278,275 | 10 |
| Task page | 85,220 | 326,049 | 16 |
| Result tab | 105,934 | 346,763 | 16 |
| Chat | 86,322 | 272,150 | 8 |
| Agents | 79,617 | 276,602 | 10 |
| Agents Live | 76,290 | 347,586 | 14 |
| Settings | 111,421 | 330,033 | 6 |
| Settings: models | 151,414 | 370,026 | 6 |
| Settings: general | 79,219 | 297,831 | 6 |
| Settings: sessions | 115,740 | 334,352 | 6 |
| Spend | 130,610 | 349,222 | 6 |
| Flows | 76,222 | 271,189 | 6 |
| Projects | 77,915 | 274,899 | 10 |
| Search | 76,380 | 273,365 | 10 |

The separate [wire test](../test/perf/wire-ceilings.json) caps the Brotli-compressed HTML document alone for each access level.

| Access | Page | Document bytes |
|---|---|---:|
| operator | Work | 15,758 |
| operator | Work (state filter: failed) | 15,449 |
| operator | Work (board) | 16,563 |
| operator | Roadmap | 17,269 |
| operator | Result | 41,558 |
| operator | Chat | 21,495 |
| project-limited viewer | Work | 11,783 |
| project-limited viewer | Work (board) | 12,360 |
| project-limited viewer | Roadmap | 9,765 |

## Refresh this page

On a quiet machine with both checkouts built, use the [comparison script](../scripts/speed-compare.mjs) and regenerate this page from the saved report and the checked-in budgets.

```sh
node scripts/speed-compare.mjs --base ../previous --candidate . --output evidence/speed
node scripts/speed-docs.mjs evidence/speed/speed-compare.json
```
