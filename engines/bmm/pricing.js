// ============================================================
// BMM Pricing — fair price E_p[f(θ)] for the GAUSSIAN contract
// ============================================================
// Port (GAUSSIAN-only slice) of continues-bmm/packages/core/src/pricing.ts.
//
//   payoff_GAUSSIAN(c, w, θ) = exp(−(θ−c)² / (2w²))
//   price under Gaussian belief N(μ, σ²) (closed form, MODEL.md §4.2.7):
//     P = √(w² / (w² + σ²)) · exp(−(c − μ)² / (2·(w² + σ²)))
//   price under Gen·exact: bell-aware composite-Simpson (no closed form).
'use strict';

// Closed-form price of a GAUSSIAN payoff under a single Gaussian belief.
function bmmPriceGaussianPayoff(c, w, mu, sigma2) {
  var w2 = w * w;
  var denom = w2 + sigma2;
  return Math.sqrt(w2 / denom) * Math.exp(-((c - mu) * (c - mu)) / (2 * denom));
}

// E[exp(−(θ−c)²/(2·bw²))] under an arbitrary belief — the GAUSSIAN "bell"
// integrated via a bell-aware composite Simpson. The window covers BOTH the
// belief support and the bell support; node count resolves the NARROWER of
// the two scales. Matches the TS implementation faithfully.
function bmmExpectGaussianBump(belief, c, bw) {
  var mean = belief.mean();
  var sigma = belief.stddev();
  var L = 12;
  var lo = Math.min(mean - L * sigma, c - L * bw);
  var hi = Math.max(mean + L * sigma, c + L * bw);
  var feature = Math.max(Math.min(sigma, bw), 1e-300);
  var n = Math.ceil((hi - lo) / (feature / 24));
  if (n < 4000) n = 4000;
  if (n > 200000) n = 200000;
  if (n % 2 === 1) n += 1;
  var h = (hi - lo) / n;
  var bw2 = bw * bw;

  function ig(x) {
    return Math.exp(-((x - c) * (x - c)) / (2 * bw2)) * belief.pdf(x);
  }

  var sum = ig(lo) + ig(hi);
  for (var i = 1; i < n; i++) {
    sum += (i % 2 === 0 ? 2 : 4) * ig(lo + i * h);
  }
  return (sum * h) / 3;
}

// Fair price for a GAUSSIAN contract under a belief. Dispatcher mirrors
// continues-bmm's price(spec, belief) but restricted to GAUSSIAN.
//   - Single Gaussian: closed-form (MODEL.md §4.2.7).
//   - Mixture (Gen·basis): by linearity of expectation,
//       Price = Σ π_k · priceGaussianPayoff(c, w, μ_k, σ_k²)    — exact, no quadrature.
//   - Gen·exact: bell-aware composite-Simpson (no closed form for exp(−poly)).
function bmmPriceGaussian(c, w, belief) {
  if (belief.kind === 'mixture') {
    var sum = 0;
    for (var k = 0; k < belief.components.length; k++) {
      var cc = belief.components[k];
      sum += cc.pi * bmmPriceGaussianPayoff(c, w, cc.mu, cc.sigma2);
    }
    return sum;
  }
  // gen_exact — quadrature.
  return bmmExpectGaussianBump(belief, c, w);
}

// ∂Price/∂μ for the GAUSSIAN contract.
//   - Mixture: ∂/∂μ = Σ π_k · ∂priceGaussianPayoff/∂μ_k under a global μ-shift
//     (the closed-form derivative applied per component, then re-weighted).
//   - Gen·exact: central-difference the quadrature price (fixed-shape location
//     family in μ; same trap-avoidance as the TS reference).
function bmmDPriceDMu_Gaussian(c, w, belief) {
  if (belief.kind === 'mixture') {
    var sum = 0;
    for (var k = 0; k < belief.components.length; k++) {
      var cc = belief.components[k];
      var V = w * w + cc.sigma2;
      sum += cc.pi * (bmmPriceGaussianPayoff(c, w, cc.mu, cc.sigma2) * (c - cc.mu)) / V;
    }
    return sum;
  }
  if (belief.kind === 'gen_exact') {
    var h = Math.max(1e-3, belief.stddev() * 1e-3);
    var up = new BmmGenExactBelief(belief.mu + h, belief.sigma, belief.lambdas);
    var dn = new BmmGenExactBelief(belief.mu - h, belief.sigma, belief.lambdas);
    return (bmmExpectGaussianBump(up, c, w) - bmmExpectGaussianBump(dn, c, w)) / (2 * h);
  }
  throw new Error('bmmDPriceDMu_Gaussian: unsupported belief kind ' + belief.kind);
}
