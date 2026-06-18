// ============================================================
// BMM Placement update — gen_basis weight-only mixture update
// ============================================================
// Port of continues-bmm/packages/core/src/placement.ts.
//
// Gen·basis distinguishes itself from gen_exact/gaussian by using an ADDITIVE,
// weight-only update when the user buys/sells a GAUSSIAN bell contract:
//   • BUY at center c (strength > 0):
//       — far from every existing bump (> τ_spawn σ): spawn a new bump at c
//       — near an existing bump: pull that bump's mean toward c, accumulate π
//   • SELL near an existing bump (strength < 0): subtract weight from it
//     (so manageMixture prunes it when π drops below π_min)
//   • SELL far from any bump: no-op
//
// Unlike the responsibility-based bayesUpdateMixture, placement does NOT
// reallocate mass *between* existing modes — repeated bets at distinct centers
// therefore grow distinct persistent modes. This is the "Gen·basis bell
// contract" semantic from continues-bmm placement.ts.
'use strict';

function _bmmPlacementStrength(signedQ, cfg) {
  // Continues-bmm bayes.ts placementStrength(signedQ, cfg). Match exactly.
  var absQ = Math.abs(signedQ);
  var intensity = Math.min(1, absQ / cfg.qMax);
  var reliability = 1 - Math.exp(-absQ / cfg.qThreshold);
  var dir = signedQ >= 0 ? 1 : -1;
  return dir * intensity * reliability;
}

function bmmPlaceBasisBump(belief, center, strength, cfg, opsCfg) {
  opsCfg = opsCfg || BMM_DEFAULT_MIXTURE_OPS;
  var sigmaMin2 = cfg.sigmaMin * cfg.sigmaMin;
  var sigmaEps2 = cfg.sigmaEps * cfg.sigmaEps;
  var mag = Math.abs(strength);

  if (!(mag > 0) || !isFinite(center)) {
    // No information → keep shape, but enforce the per-component variance floor.
    var unchanged = new Array(belief.components.length);
    for (var i = 0; i < belief.components.length; i++) {
      var c0 = belief.components[i];
      unchanged[i] = { pi: c0.pi, mu: c0.mu, sigma2: Math.max(c0.sigma2, sigmaMin2) };
    }
    return new BmmMixtureBelief(unchanged);
  }

  var tauSpawn = (opsCfg.tauSpawn != null) ? opsCfg.tauSpawn : 3;
  var maxK = opsCfg.maxComponents;
  var comps = new Array(belief.components.length);
  for (var k = 0; k < belief.components.length; k++) {
    var s = belief.components[k];
    comps[k] = { pi: s.pi, mu: s.mu, sigma2: s.sigma2 };
  }

  // Nearest existing bump, measured in its own σ units.
  var nearest = -1;
  var minDist = Number.POSITIVE_INFINITY;
  for (var kn = 0; kn < comps.length; kn++) {
    var cn = comps[kn];
    var d = Math.abs(center - cn.mu) / Math.sqrt(cn.sigma2);
    if (d < minDist) { minDist = d; nearest = kn; }
  }

  if (strength > 0) {
    if ((nearest < 0 || minDist > tauSpawn) && comps.length < maxK) {
      // Far from every mode (or empty) → spawn a fresh bump at the placed center.
      comps.push({ pi: mag, mu: center, sigma2: Math.max(sigmaEps2, sigmaMin2) });
    } else if (nearest >= 0) {
      // Near an existing mode → reinforce: accumulate weight, pull the mean
      // toward the placed center (weighted by the added mass). The bump's
      // width is left alone (placement "brush size"); only the floor enforced.
      var c = comps[nearest];
      var wNew = c.pi + mag;
      c.mu = (c.pi * c.mu + mag * center) / wNew;
      c.pi = wNew;
      c.sigma2 = Math.max(c.sigma2, sigmaMin2);
    }
  } else if (nearest >= 0 && minDist <= tauSpawn) {
    // SELL near an existing bump → paint it down (remove mass); manageMixture
    // prunes it once π < piMin. Selling where no nearby mass exists is no-op.
    var ck = comps[nearest];
    ck.pi = Math.max(0, ck.pi - mag);
  }

  // Empty? Keep the (floored) nearest bump so the belief survives.
  var anyMass = false;
  for (var ka = 0; ka < comps.length; ka++) {
    if (comps[ka].pi > 0) { anyMass = true; break; }
  }
  if (!anyMass) {
    var keep = comps[Math.max(0, nearest)];
    return bmmManageMixture(new BmmMixtureBelief([{ pi: 1, mu: keep.mu, sigma2: keep.sigma2 }]), opsCfg);
  }
  // MixtureBelief constructor renormalises Σπ → 1; manageMixture prunes/merges/caps.
  return bmmManageMixture(new BmmMixtureBelief(comps), opsCfg);
}

// Kind-aware dispatcher: decides whether a (spec, signedQ) trade should run
// the placement update (gen_basis + GAUSSIAN + mixture belief) or standard
// (signal, weight) Bayes via bmmUpdateBelief. The `model` argument is the
// engine's belief kind label: 'mixture' is treated as gen_basis here, since
// continues-bmm always tags gen_basis with belief.kind === 'mixture'.
function bmmUpdateBeliefForTrade(spec, signedQ, belief, cfg, model, opsCfg) {
  var isGenBasis = model === 'mixture' && belief && belief.kind === 'mixture' && spec && spec.type === 'GAUSSIAN';
  if (isGenBasis) {
    var strength = _bmmPlacementStrength(signedQ, cfg);
    return bmmPlaceBasisBump(belief, spec.center, strength, cfg, opsCfg);
  }
  // Standard kind-aware Bayes path.
  var sig = bmmExtractSignalGaussian(spec.center, signedQ, belief, cfg);
  return bmmUpdateBelief(belief, sig.signal, sig.weight, cfg, opsCfg);
}
