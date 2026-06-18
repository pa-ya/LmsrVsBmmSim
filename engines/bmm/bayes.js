// ============================================================
// BMM Bayesian update — fixed-shape Gen·exact
// ============================================================
// Port (Gen·exact slice) of continues-bmm/packages/core/src/bayes.ts.
//
// v1: λ's (the SHAPE) are frozen at market creation; only the location μ
// and the scale σ move. Equivalent to: moment-match prior to a Gaussian
// of the same variance, do the precision-weighted conjugate step in the
// variance domain, then map back to σ at fixed shape (variance ∝ σ²).
'use strict';

function bmmBayesUpdateGenExact(belief, signal, weight, cfg) {
  var sigmaMin2 = cfg.sigmaMin * cfg.sigmaMin;
  var priorVar = belief.variance();
  var lambdas = belief.lambdas;

  function withVariance(mu, targetVar) {
    var safeVar = Math.max(targetVar, sigmaMin2);
    var sigmaNew = belief.sigma * Math.sqrt(safeVar / priorVar);
    return new BmmGenExactBelief(mu, sigmaNew, lambdas);
  }

  if (weight <= 0) {
    // No information → unchanged, but respect the variance floor.
    return withVariance(belief.mu, Math.max(priorVar, sigmaMin2));
  }

  if (cfg.useSimplifiedUpdate) {
    var muNewS = belief.mu + cfg.lr * (signal - belief.mu) * weight;
    return withVariance(muNewS, priorVar * (1 - cfg.decay * weight));
  }

  // Precision-weighted update in the variance domain.
  var precisionPrior = 1 / priorVar;
  var precisionSignal = weight / (cfg.sigmaEps * cfg.sigmaEps);
  var total = precisionPrior + precisionSignal;
  var muNew = (precisionPrior * belief.mu + precisionSignal * signal) / total;
  return withVariance(muNew, 1 / total);
}
