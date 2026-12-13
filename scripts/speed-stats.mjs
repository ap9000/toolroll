/** Compare each calibration to the faster of the two runs, in either direction. */
export function calibrationDrift(before, after) {
  return Math.max(...["browserBenchMs", "nodeBenchMs"].map(key =>
    Math.abs(after[key] - before[key]) / Math.min(after[key], before[key])));
}

const ascending = (a, b) => a - b;
function median(values) {
  const sorted = [...values].sort(ascending);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Exact two-sided Mann–Whitney test for the two equal-sized groups. Count permutations of the
 * labels conditional on the observed values, including ties (common for first paint). The rank
 * sum differs from U by a constant. Double ranks so even the midranks are integers. */
function mannWhitney(base, candidate) {
  const n = base.length;
  const pooled = [...base, ...candidate].sort(ascending);
  const ranks = new Map();
  for (let i = 0; i < pooled.length;) {
    let end = i + 1;
    while (end < pooled.length && pooled[end] === pooled[i]) end++;
    ranks.set(pooled[i], i + 1 + end);
    i = end;
  }
  const center = n * (2 * n + 1);
  const distance = Math.abs(base.reduce((sum, value) => sum + ranks.get(value), 0) - center);
  if (distance === 0) return 1;

  // counts[k][s] counts ways to choose k observations with rank sum s. Descending k
  // uses each observation only once. At ten per build the total is C(20,10) = 184756.
  const counts = Array.from({ length: n + 1 }, () => new Float64Array(4 * n * n + 1));
  counts[0][0] = 1;
  for (const value of pooled) {
    const rank = ranks.get(value);
    for (let k = n; k > 0; k--) {
      for (let s = rank; s <= 4 * n * k; s++) counts[k][s] += counts[k - 1][s - rank];
    }
  }
  let extreme = 0, total = 0;
  counts[n].forEach((count, sum) => {
    total += count;
    if (Math.abs(sum - center) >= distance) extreme += count;
  });
  return extreme / total;
}

/** Percentile interval for candidate median minus base median. Resample entire rounds
 * together to preserve shared load. A fixed seed makes the report reproducible. */
function bootstrap(base, candidate) {
  let seed = 0x51eed;
  const deltas = [];
  for (let draw = 0; draw < 5000; draw++) {
    const a = [], b = [];
    for (let i = 0; i < base.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const index = Math.floor(seed / 2 ** 32 * base.length);
      a.push(base[index]);
      b.push(candidate[index]);
    }
    deltas.push(median(b) - median(a));
  }
  deltas.sort(ascending);
  return [deltas[Math.floor(0.025 * deltas.length)], deltas[Math.ceil(0.975 * deltas.length) - 1]];
}

export function judgeTimings(measurements, stable) {
  const rows = measurements.map(({ base, candidate, ...key }) => {
    if (base.length < 10 || base.length !== candidate.length ||
        [...base, ...candidate].some(ms => !Number.isFinite(ms) || ms <= 0)) {
      throw new Error("Each comparison needs at least ten complete pairs of positive timings");
    }
    const baseMs = median(base), candidateMs = median(candidate);
    const deltaMs = candidateMs - baseMs;
    return { ...key, baseMs, candidateMs, deltaMs, deltaPercent: 100 * deltaMs / baseMs,
      ci95Ms: bootstrap(base, candidate), p: mannWhitney(base, candidate), samples: { base, candidate } };
  });
  // Holm step-down over the whole release, before filtering on magnitude. Retain display order.
  let adjusted = 0;
  [...rows].sort((a, b) => a.p - b.p).forEach((row, i) => {
    adjusted = Math.max(adjusted, Math.min(1, (rows.length - i) * row.p));
    row.holmP = adjusted;
    const flag = adjusted < 0.01 && Math.abs(row.deltaMs) > Math.max(25, row.baseMs * 0.05);
    row.verdict = !stable ? "INCONCLUSIVE" : !flag ? "SAME" : row.deltaMs > 0 ? "REGRESSION" : "IMPROVED";
  });
  const verdict = !stable ? "INCONCLUSIVE" : rows.some(row => row.verdict === "REGRESSION") ? "REGRESSION"
    : rows.some(row => row.verdict === "IMPROVED") ? "IMPROVED" : "SAME";
  return { rows, verdict };
}
