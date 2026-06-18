// ============================================================
// BMM Numerics — phi, Phi, erf/erfc, normInv, seeded RNG
// ============================================================
// Vanilla ES5 port of continues-bmm/packages/core/src/numerics.ts.
// Single global scope (no module system).
//
// All randomness in the BMM engine flows through `BmmRng` so the
// reserve Monte-Carlo and tests are reproducible.
'use strict';

var BMM_SQRT2 = Math.SQRT2;
var BMM_SQRT2PI = Math.sqrt(2 * Math.PI);
var BMM_INV_SQRT2PI = 1 / BMM_SQRT2PI;

// Standard normal PDF φ(x).
function bmmPhi(x) {
  return BMM_INV_SQRT2PI * Math.exp(-0.5 * x * x);
}

// Maclaurin series for erf, used for |z| < 2 (no catastrophic cancellation there).
function bmmErfSeries(z) {
  var term = z;
  var sum = z;
  for (var n = 0; n < 100; n++) {
    term *= (-z * z) / (n + 1);
    var contribution = term / (2 * n + 3);
    sum += contribution;
    if (Math.abs(contribution) < 1e-18 * Math.abs(sum)) break;
  }
  return (2 / Math.sqrt(Math.PI)) * sum;
}

// Continued fraction for erfc, used for z >= 2 (fast, no cancellation). Modified Lentz.
function bmmErfcCF(z) {
  if (z === Number.POSITIVE_INFINITY) return 0;
  var tiny = 1e-300;
  var f = tiny, c = f, d = 0;
  for (var n = 1; n < 300; n++) {
    var an = n === 1 ? 1 : (n - 1) / 2;
    var bn = z;
    d = bn + an * d;
    if (d === 0) d = tiny;
    c = bn + an / c;
    if (c === 0) c = tiny;
    d = 1 / d;
    var delta = c * d;
    f *= delta;
    if (Math.abs(delta - 1) < 1e-16) break;
  }
  return (Math.exp(-z * z) / Math.sqrt(Math.PI)) * f;
}

function bmmErf(x) {
  if (x === 0) return 0;
  var z = Math.abs(x);
  var r = z < 2 ? bmmErfSeries(z) : 1 - bmmErfcCF(z);
  return x < 0 ? -r : r;
}

function bmmErfc(x) {
  if (x >= 2) return bmmErfcCF(x);
  if (x <= -2) return 2 - bmmErfcCF(-x);
  return 1 - bmmErf(x);
}

// Standard normal CDF Φ(x) = ½·erfc(-x/√2).
function bmmPhiCdf(x) {
  return 0.5 * bmmErfc(-x / BMM_SQRT2);
}

// Inverse standard normal CDF (Acklam rational + Halley step → full double precision).
function bmmNormInv(p) {
  if (p <= 0) return Number.NEGATIVE_INFINITY;
  if (p >= 1) return Number.POSITIVE_INFINITY;

  var a = [
    -3.969683028665376e1, 2.209460984245205e2, -2.759285104469687e2, 1.38357751867269e2,
    -3.066479806614716e1, 2.506628277459239,
  ];
  var b = [
    -5.447609879822406e1, 1.615858368580409e2, -1.556989798598866e2, 6.680131188771972e1,
    -1.328068155288572e1,
  ];
  var cc = [
    -7.784894002430293e-3, -3.223964580411365e-1, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  var dd = [
    7.784695709041462e-3, 3.224671290700398e-1, 2.445134137142996, 3.754408661907416,
  ];

  var pLow = 0.02425;
  var pHigh = 1 - pLow;
  var x;
  if (p < pLow) {
    var q1 = Math.sqrt(-2 * Math.log(p));
    x =
      (((((cc[0] * q1 + cc[1]) * q1 + cc[2]) * q1 + cc[3]) * q1 + cc[4]) * q1 + cc[5]) /
      ((((dd[0] * q1 + dd[1]) * q1 + dd[2]) * q1 + dd[3]) * q1 + 1);
  } else if (p <= pHigh) {
    var q2 = p - 0.5;
    var r = q2 * q2;
    x =
      ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q2) /
      (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    var q3 = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((cc[0] * q3 + cc[1]) * q3 + cc[2]) * q3 + cc[3]) * q3 + cc[4]) * q3 + cc[5]) /
      ((((dd[0] * q3 + dd[1]) * q3 + dd[2]) * q3 + dd[3]) * q3 + 1);
  }

  // Halley refinement; skip when exp() overflows (extreme tails).
  var e = bmmPhiCdf(x) - p;
  var u = e * BMM_SQRT2PI * Math.exp(0.5 * x * x);
  if (!isFinite(u)) return x;
  x = x - u / (1 + (x * u) / 2);
  return x;
}

// Mulberry32 — deterministic seeded PRNG. Reproducible reserve MC.
function BmmRng(seed) {
  this.state = (seed >>> 0) || 0x9e3779b9;
}
BmmRng.prototype.next = function () {
  this.state = (this.state + 0x6d2b79f5) | 0;
  var t = this.state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
BmmRng.prototype.nextOpen = function () {
  // (0, 1) — safe input for normInv.
  return this.next() * (1 - Math.pow(2, -32)) + Math.pow(2, -33);
};
BmmRng.prototype.nextNormal = function () {
  return bmmNormInv(this.nextOpen());
};
