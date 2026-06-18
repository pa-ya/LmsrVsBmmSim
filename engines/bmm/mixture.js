// ============================================================
// BMM MixtureBelief — Gaussian mixture (Gen·basis)
// ============================================================
// Port of continues-bmm/packages/core/src/mixture.ts +
// mixture_ops.ts. Vanilla ES5, single global scope.
//
//   p(θ) = Σ_k π_k · N(θ; μ_k, σ_k²),   Σπ_k = 1
//
// Implements the same surface as BmmGenExactBelief — mean / variance / pdf /
// cdf / quantile / sample / serialize — so the rest of the BMM engine (pricing,
// bayes, solvency) dispatches the same way. Constructor normalises π
// defensively so the manage-ops (prune/merge) can feed slightly off-sum
// weights without breaking the invariant Σπ = 1.
'use strict';

// ---- Component management config defaults --------------------------------
// Continues-bmm has two mixture-ops presets (mixture_ops.ts):
//   • DEFAULT_MIXTURE_OPS:               { piMin: 0.02, tauMerge: 0.5,
//                                           maxComponents: 6, allowSpawn: false,
//                                           tauSpawn: 3, spawnWeightMin: 0.1,
//                                           spawnSeedWeight: 0.1 }
//   • mixtureOpsForModel('gen_basis'):   { ...DEFAULT, maxComponents: 12,
//                                           allowSpawn: true, tauSpawn: 3 }
//
// The comparison playground only exposes one mixture model (the bmm.beliefKind
// === 'mixture' path IS Gen·basis), so we ship the gen_basis preset as the
// default to keep math/parameter parity with continues-bmm.
var BMM_DEFAULT_MIXTURE_OPS = {
  piMin: 0.02,
  tauMerge: 0.5,
  maxComponents: 12,     // gen_basis preset (was 6, matched non-basis DEFAULT)
  allowSpawn: true,      // gen_basis preset (was false in DEFAULT)
  tauSpawn: 3,
  spawnWeightMin: 0.1,
  spawnSeedWeight: 0.1,
};

// ---- Belief class --------------------------------------------------------
function BmmMixtureBelief(components) {
  if (!components || components.length === 0) {
    throw new Error('BmmMixtureBelief: needs at least one component');
  }
  var wsum = 0;
  for (var i = 0; i < components.length; i++) {
    var c = components[i];
    if (!(c.pi >= 0) || !isFinite(c.pi)) {
      throw new Error('BmmMixtureBelief: pi must be ≥ 0 and finite, got ' + c.pi);
    }
    if (!(c.sigma2 > 0) || !isFinite(c.sigma2)) {
      throw new Error('BmmMixtureBelief: sigma2 must be > 0 and finite, got ' + c.sigma2);
    }
    if (!isFinite(c.mu)) {
      throw new Error('BmmMixtureBelief: mu must be finite, got ' + c.mu);
    }
    wsum += c.pi;
  }
  if (!(wsum > 0)) throw new Error('BmmMixtureBelief: total weight must be > 0');

  this.kind = 'mixture';
  var comps = new Array(components.length);
  for (var j = 0; j < components.length; j++) {
    var s = components[j];
    comps[j] = { pi: s.pi / wsum, mu: s.mu, sigma2: s.sigma2 };
  }
  this.components = comps;
}

BmmMixtureBelief.prototype.mean = function () {
  var m = 0;
  for (var k = 0; k < this.components.length; k++) {
    m += this.components[k].pi * this.components[k].mu;
  }
  return m;
};

BmmMixtureBelief.prototype.variance = function () {
  // Law of total variance: Var = Σπ_k(σ_k² + μ_k²) − (Σπ_k μ_k)².
  var m = this.mean();
  var ex2 = 0;
  for (var k = 0; k < this.components.length; k++) {
    var c = this.components[k];
    ex2 += c.pi * (c.sigma2 + c.mu * c.mu);
  }
  return Math.max(0, ex2 - m * m);
};

BmmMixtureBelief.prototype.stddev = function () {
  return Math.sqrt(this.variance());
};

BmmMixtureBelief.prototype.pdf = function (theta) {
  var d = 0;
  for (var k = 0; k < this.components.length; k++) {
    var c = this.components[k];
    var sigma = Math.sqrt(c.sigma2);
    d += c.pi * (bmmPhi((theta - c.mu) / sigma) / sigma);
  }
  return d;
};

BmmMixtureBelief.prototype.cdf = function (theta) {
  var f = 0;
  for (var k = 0; k < this.components.length; k++) {
    var c = this.components[k];
    f += c.pi * bmmPhiCdf((theta - c.mu) / Math.sqrt(c.sigma2));
  }
  return f;
};

BmmMixtureBelief.prototype.quantile = function (p) {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;
  // Bracket: [muMin − 40·sdMax, muMax + 40·sdMax]; bisect the (monotone) CDF.
  var muMin = Number.POSITIVE_INFINITY, muMax = Number.NEGATIVE_INFINITY, sdMax = 0;
  for (var k = 0; k < this.components.length; k++) {
    var c = this.components[k];
    if (c.mu < muMin) muMin = c.mu;
    if (c.mu > muMax) muMax = c.mu;
    var sd = Math.sqrt(c.sigma2);
    if (sd > sdMax) sdMax = sd;
  }
  var lo = muMin - 40 * sdMax;
  var hi = muMax + 40 * sdMax;
  for (var i = 0; i < 100; i++) {
    var mid = (lo + hi) / 2;
    if (this.cdf(mid) < p) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
};

BmmMixtureBelief.prototype.sample = function (n, rng) {
  // Categorical pick by cumulative π, then a normal draw from that component.
  var K = this.components.length;
  var cum = new Array(K);
  var acc = 0;
  for (var k = 0; k < K; k++) { acc += this.components[k].pi; cum[k] = acc; }
  var out = new Array(n);
  for (var i = 0; i < n; i++) {
    var u = rng.next();
    var j = 0;
    while (j < K - 1 && u > cum[j]) j++;
    var c = this.components[j];
    out[i] = c.mu + Math.sqrt(c.sigma2) * rng.nextNormal();
  }
  return out;
};

BmmMixtureBelief.prototype.serialize = function () {
  var out = new Array(this.components.length);
  for (var k = 0; k < this.components.length; k++) {
    out[k] = { pi: this.components[k].pi, mu: this.components[k].mu, sigma2: this.components[k].sigma2 };
  }
  return { kind: 'mixture', components: out };
};

BmmMixtureBelief.fromDTO = function (dto) {
  var src = dto.components || [];
  var out = new Array(src.length);
  for (var k = 0; k < src.length; k++) out[k] = { pi: src[k].pi, mu: src[k].mu, sigma2: src[k].sigma2 };
  return new BmmMixtureBelief(out);
};

// ---- Component management (prune / merge / cap / spawn) -----------------

// Moment-match two components into one (exact on weight, mean, variance).
function bmmMixtureMergeTwo(a, b) {
  var pi = a.pi + b.pi;
  if (!(pi > 0)) throw new Error('bmmMixtureMergeTwo: combined weight must be > 0');
  var mu = (a.pi * a.mu + b.pi * b.mu) / pi;
  var ex2 = (a.pi * (a.sigma2 + a.mu * a.mu) + b.pi * (b.sigma2 + b.mu * b.mu)) / pi;
  var sigma2 = Math.max(ex2 - mu * mu, 1e-12);
  return { pi: pi, mu: mu, sigma2: sigma2 };
}

// Drop components with π < piMin and renormalise; always keeps ≥ 1 component.
function bmmMixturePrune(comps, piMin) {
  var kept = [];
  for (var i = 0; i < comps.length; i++) if (comps[i].pi >= piMin) kept.push(comps[i]);
  if (kept.length === 0) {
    var best = comps[0];
    for (var j = 1; j < comps.length; j++) if (comps[j].pi > best.pi) best = comps[j];
    kept = [best];
  }
  var total = 0;
  for (var k = 0; k < kept.length; k++) total += kept[k].pi;
  var out = new Array(kept.length);
  for (var m = 0; m < kept.length; m++) {
    out[m] = { pi: kept[m].pi / total, mu: kept[m].mu, sigma2: kept[m].sigma2 };
  }
  return out;
}

function _bmmPairDistance(a, b) {
  var denom = Math.sqrt(a.sigma2) + Math.sqrt(b.sigma2);
  return Math.abs(a.mu - b.mu) / (denom > 0 ? denom : 1e-12);
}

// Merge near-duplicate components (by τ), then force-merge the closest pairs
// until at most maxComponents survive.
function bmmMixtureMerge(comps, cfg) {
  var list = new Array(comps.length);
  for (var i = 0; i < comps.length; i++) {
    list[i] = { pi: comps[i].pi, mu: comps[i].mu, sigma2: comps[i].sigma2 };
  }

  function closestPair() {
    var best = null;
    for (var ii = 0; ii < list.length; ii++) {
      for (var jj = ii + 1; jj < list.length; jj++) {
        var d = _bmmPairDistance(list[ii], list[jj]);
        if (!best || d < best.d) best = { i: ii, j: jj, d: d };
      }
    }
    return best;
  }

  while (list.length > 1) {
    var pair = closestPair();
    if (!pair) break;
    var a = list[pair.i], b = list[pair.j];
    var qualifies = Math.abs(a.mu - b.mu) < cfg.tauMerge * (Math.sqrt(a.sigma2) + Math.sqrt(b.sigma2));
    var overCap = list.length > cfg.maxComponents;
    if (!qualifies && !overCap) break;
    var merged = bmmMixtureMergeTwo(a, b);
    var next = [];
    for (var n = 0; n < list.length; n++) if (n !== pair.i && n !== pair.j) next.push(list[n]);
    next.push(merged);
    list = next;
  }
  return list;
}

// Prune → merge → cap, returning a fresh normalised MixtureBelief.
function bmmManageMixture(belief, cfg) {
  cfg = cfg || BMM_DEFAULT_MIXTURE_OPS;
  var pruned = bmmMixturePrune(belief.components, cfg.piMin);
  var merged = bmmMixtureMerge(pruned, cfg);
  return new BmmMixtureBelief(merged);
}
