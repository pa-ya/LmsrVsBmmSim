// ============================================================
// BMM Signal extraction — infer (signal, weight) from a trade
// ============================================================
// Port (GAUSSIAN-only slice) of continues-bmm/packages/core/src/signal.ts.
//
// Convention: q > 0 is a user BUY, q < 0 is a user SELL.
// For a GAUSSIAN contract (a "point bet" on θ ≈ c):
//   buy  → belief pulled toward c
//   sell → belief pushed away from c in μ's current direction
'use strict';

function bmmExtractSignalGaussian(c, q, belief, cfg) {
  var mu = belief.mean();
  var sigma = belief.stddev();
  var absQ = Math.abs(q);
  var direction = q >= 0 ? 1 : -1;
  // Clamp intensity so weight ≤ 1 (matches the TS clamp).
  var intensity = Math.min(1, absQ / cfg.qMax);
  var a = cfg.alpha;

  var signal;
  if (direction > 0) {
    signal = c; // buy → pull toward the bet's center
  } else {
    var away = (mu - c) >= 0 ? 1 : -1;
    if (mu - c === 0) away = 1;
    signal = mu + away * a * sigma * (1 + intensity);
  }

  // Reliability scales with size; trades below qThreshold are mostly noise.
  var weight = intensity * (1 - Math.exp(-absQ / cfg.qThreshold));
  return { signal: signal, weight: weight };
}
