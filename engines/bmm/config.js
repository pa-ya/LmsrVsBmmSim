// ============================================================
// BMM Engine config — defaults from MODEL.md §14.1
// ============================================================
// Port of continues-bmm/packages/core/src/config.ts. Vanilla ES5.
'use strict';

var BMM_DEFAULT_PARAMS = {
  s0: 0.01,            // 1% base spread
  gamma: 0.0005,       // inventory adjustment
  lambda: 0.5,         // adverse selection
  eta: 0.05,           // volatility adjustment
  alpha: 1.0,          // directional signal strength
  beta: 1.0,           // linear signal strength
  lr: 0.01,            // simplified-update learning rate
  decay: 0.05,         // simplified-update variance decay
  reserveAlpha: 0.99,  // reserve VaR confidence
  useSimplifiedUpdate: false,
  qMax: 500,           // max trade size (normalises intensity)
  qThreshold: 10,      // size below which belief impact ~ 0
  sigmaMinRatio: 0.1,  // σ_min = 10% of σ₀
  sigmaEpsRatio: 1.0,  // σ_ε   = 1.0 · σ₀
  // Browser-friendly defaults (interactive UI; production uses 50k samples).
  reserveSamples: 5000,
  reserveSeed: 0x626d6d,
  // Gen·exact shape-adaptation: continues-bmm defaults this to TRUE, running
  // the v2 moment-projection update (posterior Simpson moments + damped
  // Gauss-Newton fit of λ₃/λ₄). The comparison currently ships only the v1
  // fixed-shape path (`bmmBayesUpdateGenExact`), so we keep this flag FALSE
  // here and document the divergence — see the note in bayes.js. Flipping
  // this on once the v2 path is ported will match continues-bmm exactly.
  genExactShapeAdapt: false,
};

// Build a full EngineConfig from market's (μ₀, σ₀) plus optional overrides.
// σ values in the returned config are ABSOLUTE (outcome units), matching
// continues-bmm's contract.
function bmmMakeEngineConfig(mu0, sigma0, overrides) {
  overrides = overrides || {};
  var base = {
    sigmaMin: BMM_DEFAULT_PARAMS.sigmaMinRatio * sigma0,
    sigmaEps: BMM_DEFAULT_PARAMS.sigmaEpsRatio * sigma0,
    s0: BMM_DEFAULT_PARAMS.s0,
    gamma: BMM_DEFAULT_PARAMS.gamma,
    lambda: BMM_DEFAULT_PARAMS.lambda,
    eta: BMM_DEFAULT_PARAMS.eta,
    alpha: BMM_DEFAULT_PARAMS.alpha,
    beta: BMM_DEFAULT_PARAMS.beta,
    qMax: BMM_DEFAULT_PARAMS.qMax,
    qThreshold: BMM_DEFAULT_PARAMS.qThreshold,
    lr: BMM_DEFAULT_PARAMS.lr,
    decay: BMM_DEFAULT_PARAMS.decay,
    reserveAlpha: BMM_DEFAULT_PARAMS.reserveAlpha,
    useSimplifiedUpdate: BMM_DEFAULT_PARAMS.useSimplifiedUpdate,
    reserveSamples: BMM_DEFAULT_PARAMS.reserveSamples,
    reserveSeed: BMM_DEFAULT_PARAMS.reserveSeed,
    genExactShapeAdapt: BMM_DEFAULT_PARAMS.genExactShapeAdapt,
  };
  for (var k in overrides) {
    if (overrides[k] != null && isFinite(overrides[k])) base[k] = overrides[k];
    else if (typeof overrides[k] === 'boolean') base[k] = overrides[k];
  }
  return base;
}
