// ============================================================
// BMM Bayesian update — Gen·exact + Gen·basis (mixture)
// ============================================================
// Port of continues-bmm/packages/core/src/bayes.ts
// (the slices covering GenExactBelief + MixtureBelief).
//
// Gen·exact (fixed shape): moment-match to a Gaussian of the same variance,
// precision-weighted conjugate step in the variance domain, then map back to σ
// at fixed shape (variance ∝ σ²).
//
// Gen·basis (mixture): two coupled updates — membership/weight (responsibility
// step, log-sum-exp in log-space) and per-component conjugate update — then
// prune/merge/cap (and optional spawn for genuinely new modes).
'use strict';

// ---- Gen·exact (fixed shape; v1) ----------------------------------------
// Continues-bmm exposes two gen_exact paths:
//   • v1 (fixed-shape, `bayesUpdateGenExact`): λ₂/λ₃/λ₄ held constant;
//     μ + σ move via precision-weighted update in the variance domain.
//   • v2 (shape-adapting, `bayesUpdateGenExactShape`): the posterior is
//     formed via Simpson quadrature over θ ∈ [μ−7σ, μ+7σ], its first four
//     moments are computed, then (λ₃, λ₄) are re-fit to the posterior
//     skew/exKurt via damped Gauss-Newton (λ₂ held fixed). v2 is the
//     production default (`genExactShapeAdapt: true` in continues-bmm).
// This comparison port currently ships only v1; the cfg flag
// `genExactShapeAdapt` defaults to FALSE here so the math is consistent
// regardless of the user's choice. TODO: port v2 for full parity.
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
    return withVariance(belief.mu, Math.max(priorVar, sigmaMin2));
  }

  if (cfg.useSimplifiedUpdate) {
    var muNewS = belief.mu + cfg.lr * (signal - belief.mu) * weight;
    return withVariance(muNewS, priorVar * (1 - cfg.decay * weight));
  }

  var precisionPrior = 1 / priorVar;
  var precisionSignal = weight / (cfg.sigmaEps * cfg.sigmaEps);
  var total = precisionPrior + precisionSignal;
  var muNew = (precisionPrior * belief.mu + precisionSignal * signal) / total;
  return withVariance(muNew, 1 / total);
}

// ---- Gen·basis (mixture) ------------------------------------------------
// Tempered log-evidence per component → log-sum-exp normalisation →
// responsibility-weighted conjugate update → optional spawn → prune/merge/cap.
function bmmBayesUpdateMixture(belief, signal, weight, cfg, opsCfg) {
  opsCfg = opsCfg || BMM_DEFAULT_MIXTURE_OPS;
  var sigmaMin2 = cfg.sigmaMin * cfg.sigmaMin;
  var comps = belief.components.slice();

  if (weight <= 0) {
    // Unchanged shape; respect the per-component variance floor.
    var unchanged = new Array(comps.length);
    for (var i = 0; i < comps.length; i++) {
      unchanged[i] = { pi: comps[i].pi, mu: comps[i].mu, sigma2: Math.max(comps[i].sigma2, sigmaMin2) };
    }
    return new BmmMixtureBelief(unchanged);
  }

  var sigmaEps2 = cfg.sigmaEps * cfg.sigmaEps;
  var LOG_2PI = Math.log(2 * Math.PI);

  // 0. Adaptive mode-spawn: a confident signal far from every existing mode
  //    seeds a new narrow component. The responsibility step below then grows
  //    a mode there instead of dragging an existing one across the gap.
  if (opsCfg.allowSpawn && weight >= (opsCfg.spawnWeightMin != null ? opsCfg.spawnWeightMin : 0.1)) {
    var tauSpawn = opsCfg.tauSpawn != null ? opsCfg.tauSpawn : 3;
    var maxK = opsCfg.maxComponents;
    if (comps.length < maxK) {
      var minDist = Number.POSITIVE_INFINITY;
      for (var kc = 0; kc < comps.length; kc++) {
        var d = Math.abs(signal - comps[kc].mu) / Math.sqrt(comps[kc].sigma2);
        if (d < minDist) minDist = d;
      }
      if (minDist > tauSpawn) {
        var seedVar = Math.max(sigmaEps2, sigmaMin2);
        var seedPi = opsCfg.spawnSeedWeight != null ? opsCfg.spawnSeedWeight : 0.1;
        comps = comps.concat([{ pi: seedPi, mu: signal, sigma2: seedVar }]);
      }
    }
  }

  // 1. Tempered log-evidence per component: w · log N(s; μ_k, σ_k² + σ_ε²).
  var K = comps.length;
  var logNum = new Array(K);
  var maxLog = Number.NEGATIVE_INFINITY;
  for (var k = 0; k < K; k++) {
    var c = comps[k];
    var vk = c.sigma2 + sigmaEps2;
    var logEvidence = -0.5 * ((signal - c.mu) * (signal - c.mu) / vk + Math.log(vk) + LOG_2PI);
    var ln = Math.log(c.pi) + weight * logEvidence;
    logNum[k] = ln;
    if (ln > maxLog) maxLog = ln;
  }
  // Normalise via log-sum-exp → responsibilities r_k.
  var z = 0;
  var r = new Array(K);
  for (var k2 = 0; k2 < K; k2++) {
    var e = Math.exp(logNum[k2] - maxLog);
    r[k2] = e;
    z += e;
  }
  for (var k3 = 0; k3 < K; k3++) r[k3] = r[k3] / z;

  // 2. Responsibility-weighted conjugate update of each component.
  var updated = new Array(K);
  for (var k4 = 0; k4 < K; k4++) {
    var co = comps[k4];
    var rk = r[k4];
    var precisionPrior = 1 / co.sigma2;
    var precisionSignal = (weight * rk) / sigmaEps2;
    var total = precisionPrior + precisionSignal;
    var mu = (precisionPrior * co.mu + precisionSignal * signal) / total;
    var sigma2 = Math.max(1 / total, sigmaMin2);
    updated[k4] = { pi: rk, mu: mu, sigma2: sigma2 };
  }

  // 3. Prune / merge / cap.
  return bmmManageMixture(new BmmMixtureBelief(updated), opsCfg);
}

// ---- Dispatcher (kind-agnostic) -----------------------------------------
function bmmUpdateBelief(belief, signal, weight, cfg, opsCfg) {
  if (belief.kind === 'gen_exact') return bmmBayesUpdateGenExact(belief, signal, weight, cfg);
  if (belief.kind === 'mixture') return bmmBayesUpdateMixture(belief, signal, weight, cfg, opsCfg);
  throw new Error('bmmUpdateBelief: unsupported belief kind ' + belief.kind);
}
