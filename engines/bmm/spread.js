// ============================================================
// BMM Spread — the MM's quoted half-spread around fair value
// ============================================================
// Port (GAUSSIAN-only slice) of continues-bmm/packages/core/src/spread.ts.
//
// 4 terms (TDD §2.3):
//   base               = s₀ · |fair|
//   inventory          = γ · |mmShort + q| · |fair|
//   adverse_selection  = λ · intensity · |∂P/∂μ|·σ      (intensity = |q|/qMax)
//   volatility         = η · (σ/max(|μ|, σ)) · |fair|
//
// Total ≥ 0; exec_price = fair + total (buy) / fair − total (sell).
'use strict';

function bmmComputeSpreadGaussian(c, w, q, mmShort, belief, cfg) {
  var fair = bmmPriceGaussian(c, w, belief);
  var absFair = Math.abs(fair);
  var mu = belief.mean();
  var sigma = belief.stddev();
  var intensity = Math.abs(q) / cfg.qMax;

  var base = cfg.s0 * absFair;
  var inventory = cfg.gamma * Math.abs(mmShort + q) * absFair;

  // |∂P/∂μ|·σ ≈ price move for a 1-σ shift in μ.
  var perSigmaMove = Math.abs(bmmDPriceDMu_Gaussian(c, w, belief)) * sigma;
  var adverseSelection = cfg.lambda * intensity * perSigmaMove;

  var sigmaRel = sigma / Math.max(Math.abs(mu), sigma);
  var volatility = cfg.eta * sigmaRel * absFair;

  var total = base + inventory + adverseSelection + volatility;
  return {
    base: base,
    inventory: inventory,
    adverseSelection: adverseSelection,
    volatility: volatility,
    total: total,
    fair: fair,
  };
}
