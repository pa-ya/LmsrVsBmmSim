// ============================================================
// BMM Solvency — book liability, expected liability, required reserve
// ============================================================
// Port (GAUSSIAN-only slice) of continues-bmm/packages/core/src/solvency.ts.
//
//   mmShort[C] = Σ users' positions in C   (units the MM owes f_C(θ*) on)
//   L(θ)       = Σ_C mmShort[C] · f_C(θ)
//   Reserve    = max(0, VaR_α(L)) via seeded Monte Carlo (deterministic).
//
// Each book entry is { spec: {type:'GAUSSIAN', center, width}, mmShort }.
'use strict';

// GAUSSIAN-only payoff f(spec, θ) = exp(−(θ−c)²/(2w²)).
function bmmPayoff(spec, theta) {
  if (spec.type !== 'GAUSSIAN') {
    throw new Error('bmmPayoff: only GAUSSIAN supported in this build');
  }
  var c = spec.center, w = spec.width;
  return Math.exp(-((theta - c) * (theta - c)) / (2 * w * w));
}

// Whole-book MM payout at a single outcome θ.
function bmmLiability(book, theta) {
  var sum = 0;
  for (var i = 0; i < book.length; i++) {
    sum += book[i].mmShort * bmmPayoff(book[i].spec, theta);
  }
  return sum;
}

// E[L(θ)] under the belief = Σ mmShort · fair_price (linearity of expectation).
// Used for NAV (MM's mark-to-model liability) and for the LP NAV computation.
function bmmExpectedLiability(book, belief) {
  var sum = 0;
  for (var i = 0; i < book.length; i++) {
    var spec = book[i].spec;
    sum += book[i].mmShort * bmmPriceGaussian(spec.center, spec.width, belief);
  }
  return sum;
}

// Required reserve = max(0, α-quantile of L(θ)) under the belief via MC.
// Deterministic given (book, belief, opts): the RNG is seeded.
function bmmRequiredReserve(book, belief, opts) {
  if (!book || book.length === 0) return 0;
  opts = opts || {};
  var alpha = opts.alpha != null ? opts.alpha : 0.99;
  var n = opts.samples != null ? opts.samples : 5000;
  var seed = opts.seed != null ? opts.seed : 0x626d6d;
  var rng = new BmmRng(seed);

  var draws = belief.sample(n, rng);
  var losses = new Float64Array(n);
  for (var i = 0; i < n; i++) losses[i] = bmmLiability(book, draws[i]);
  // Sort ascending — Float64Array.prototype.sort sorts numerically by default.
  losses.sort();

  var idx = Math.min(n - 1, Math.max(0, Math.floor(alpha * (n - 1))));
  return Math.max(0, losses[idx]);
}
