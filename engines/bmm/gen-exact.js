// ============================================================
// BMM Gen·exact belief — max-entropy exp(−poly) density
// ============================================================
// Port of continues-bmm/packages/core/src/gen_exact.ts. Vanilla ES5.
//
//   p(θ) = exp(−E(u)) / (σ·Z),   u = (θ−μ)/σ
//   E(u) = ½λ₂u² + λ₃u³ + λ₄u⁴ + λ₆u⁶
//
// λ₆ = 0.004 + 0.06·max(0, −λ₄) + 0.03·|λ₃|  (auto-stabiliser; any finite
// λ₂/λ₃/λ₄ yields an integrable density). λ₆ is derived, not persisted.
//
// No closed-form normaliser — Z, mean, variance and CDF are cached via
// fixed composite-Simpson over u ∈ [−L, L] (L=7, N=2000), with a
// min-energy shift so the largest exp argument is 0.
'use strict';

var BMM_GEN_EXACT_L = 7;
var BMM_GEN_EXACT_NODES = 2000;

function bmmGenExactLambda6(lam3, lam4) {
  return 0.004 + 0.06 * Math.max(0, -lam4) + 0.03 * Math.abs(lam3);
}

function BmmGenExactBelief(mu, sigma, lambdas) {
  if (!isFinite(mu)) throw new Error('GenExactBelief: mu must be finite, got ' + mu);
  if (!(sigma > 0) || !isFinite(sigma)) {
    throw new Error('GenExactBelief: sigma must be > 0 and finite, got ' + sigma);
  }
  var l2 = lambdas[0], l3 = lambdas[1], l4 = lambdas[2];
  if (!isFinite(l2) || !isFinite(l3) || !isFinite(l4)) {
    throw new Error('GenExactBelief: lambdas must be finite');
  }

  this.kind = 'gen_exact';
  this.mu = mu;
  this.sigma = sigma;
  this.lambdas = [l2, l3, l4];
  this.lambda6 = bmmGenExactLambda6(l3, l4);

  var L = BMM_GEN_EXACT_L;
  var N = BMM_GEN_EXACT_NODES;
  var h = (2 * L) / N;
  this.hStep = h;

  // 1. Min-energy shift so max exp argument is 0 (numerical stability).
  var emin = Number.POSITIVE_INFINITY;
  for (var i = 0; i <= N; i++) {
    var e = this._energy(-L + i * h);
    if (e < emin) emin = e;
  }
  this.emin = emin;

  // 2. Composite Simpson for Z, E[u], E[u²]; cumulative trapezoid for CDF.
  var cum = new Float64Array(N + 1);
  var zS = 0, m1S = 0, m2S = 0;
  var wPrev = 0;
  for (var j = 0; j <= N; j++) {
    var u = -L + j * h;
    var w = Math.exp(-(this._energy(u) - emin));
    var sw = (j === 0 || j === N) ? 1 : (j % 2 ? 4 : 2);
    zS += sw * w;
    m1S += sw * w * u;
    m2S += sw * w * u * u;
    if (j === 0) cum[j] = 0;
    else cum[j] = cum[j - 1] + 0.5 * (wPrev + w) * h;
    wPrev = w;
  }
  var z = (zS * h) / 3;
  var eu = ((m1S * h) / 3) / z;
  var eu2 = ((m2S * h) / 3) / z;
  this.zNorm = z;
  this._meanCache = mu + sigma * eu;
  this._varCache = sigma * sigma * Math.max(1e-9, eu2 - eu * eu);

  // Normalise the cumulative grid so CDF(+L) == 1.
  var total = cum[N];
  for (var k = 0; k <= N; k++) cum[k] = cum[k] / total;
  this.cdfGrid = cum;
}

// Exponent E(u) = ½λ₂u² + λ₃u³ + λ₄u⁴ + λ₆u⁶.
BmmGenExactBelief.prototype._energy = function (u) {
  var l2 = this.lambdas[0], l3 = this.lambdas[1], l4 = this.lambdas[2];
  var u2 = u * u;
  return 0.5 * l2 * u2 + l3 * u2 * u + l4 * u2 * u2 + this.lambda6 * u2 * u2 * u2;
};

BmmGenExactBelief.prototype.mean = function () { return this._meanCache; };
BmmGenExactBelief.prototype.variance = function () { return this._varCache; };
BmmGenExactBelief.prototype.stddev = function () { return Math.sqrt(this._varCache); };

BmmGenExactBelief.prototype.pdf = function (theta) {
  var u = (theta - this.mu) / this.sigma;
  if (Math.abs(u) > BMM_GEN_EXACT_L) return 0;
  return Math.exp(-(this._energy(u) - this.emin)) / (this.sigma * this.zNorm);
};

BmmGenExactBelief.prototype.cdf = function (theta) {
  var u = (theta - this.mu) / this.sigma;
  if (u <= -BMM_GEN_EXACT_L) return 0;
  if (u >= BMM_GEN_EXACT_L) return 1;
  var t = (u + BMM_GEN_EXACT_L) / this.hStep;
  var i = Math.floor(t);
  if (i >= BMM_GEN_EXACT_NODES) return 1;
  var frac = t - i;
  var c0 = this.cdfGrid[i];
  var c1 = this.cdfGrid[i + 1];
  return c0 * (1 - frac) + c1 * frac;
};

BmmGenExactBelief.prototype.quantile = function (p) {
  if (p <= 0) return this.mu - BMM_GEN_EXACT_L * this.sigma;
  if (p >= 1) return this.mu + BMM_GEN_EXACT_L * this.sigma;
  var g = this.cdfGrid;
  var lo = 0, hi = BMM_GEN_EXACT_NODES;
  while (hi - lo > 1) {
    var mid = (lo + hi) >> 1;
    if (g[mid] <= p) lo = mid;
    else hi = mid;
  }
  var c0 = g[lo], c1 = g[hi];
  var frac = c1 > c0 ? (p - c0) / (c1 - c0) : 0;
  var u = -BMM_GEN_EXACT_L + (lo + frac) * this.hStep;
  return this.mu + this.sigma * u;
};

BmmGenExactBelief.prototype.sample = function (n, rng) {
  var out = new Array(n);
  for (var i = 0; i < n; i++) out[i] = this.quantile(rng.nextOpen());
  return out;
};

BmmGenExactBelief.prototype.serialize = function () {
  return {
    kind: 'gen_exact',
    mu: this.mu,
    sigma: this.sigma,
    lambdas: [this.lambdas[0], this.lambdas[1], this.lambdas[2]],
  };
};

BmmGenExactBelief.fromDTO = function (dto) {
  return new BmmGenExactBelief(dto.mu, dto.sigma, dto.lambdas);
};
