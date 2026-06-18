// ============================================================
// DekantPM Comparison — BMM engine (Bayesian Market Maker)
// ============================================================
// Loaded after engines/bmm/{numerics, gen-exact, config, pricing, signal,
// bayes, spread, solvency}.js. Provides the BmmMarket class which exposes
// the same surface as L2Market / LmsrMarket so DualMarket can dispatch
// uniformly. BMM does NOT use the SmoothKernel mixin — its settlement
// (point-evaluation of GAUSSIAN payoffs) and portfolio math are different.
//
// Market kind: Gen·exact belief, GAUSSIAN-only contracts.
//
// State:
//   belief          — BmmGenExactBelief
//   mmCash          — MM working cash (vault analogue)
//   book            — { [key]: { spec, mmShort } } aggregate per contract
//   traderHoldings  — { [name]: { lots: {[key]: {spec, q}}, spent, received } }
//   lpProviders     — { [name]: { shares, deposited, withdrawn } }
//   accumulatedLpFees, totalLpShares
//   resolved / winningBin / lastResolveValue / lastResolvePayouts
//
// `winningBin` here is the grid index closest to the resolved θ* (kept for
// dual-engine compatibility — story.js, chart x-axis markers, etc.).
// ============================================================
'use strict';

// --- contract identity (stable rounding so float noise doesn't fork keys) ---
function bmmContractKey(c, w) {
  return Math.round(c * 1e6) + ':' + Math.round(w * 1e6);
}

// Build initial mixture components. If the user supplied a non-empty list,
// shallow-copy and accept it; otherwise seed two symmetric bumps at μ₀ ± σ₀/2
// of width σ₀/√2 each — a sensible "diffuse near μ₀" prior that already lives
// in the mixture's expressive space (single-mode beliefs collapse to one
// component within a couple of trades via the merge step anyway).
function _bmmDefaultMixtureComponents(provided, mu0, sigma0) {
  if (provided && provided.length > 0) {
    var out = new Array(provided.length);
    for (var i = 0; i < provided.length; i++) {
      out[i] = { pi: provided[i].pi, mu: provided[i].mu, sigma2: provided[i].sigma2 };
    }
    return out;
  }
  var hw = sigma0 / Math.SQRT2;
  return [
    { pi: 0.5, mu: mu0 - sigma0 / 2, sigma2: hw * hw },
    { pi: 0.5, mu: mu0 + sigma0 / 2, sigma2: hw * hw },
  ];
}

// --- engine ---
function BmmMarket(N, rangeMin, rangeMax, liquidity, fees) {
  this.engineKind = 'bmm';
  this.N = N;                         // density-grid resolution (for charts)
  this.rangeMin = rangeMin;
  this.rangeMax = rangeMax;
  this.binWidth = (rangeMax - rangeMin) / N;

  this.tradeFeeBps = (fees && typeof fees.tradeFeeBps === 'number') ? fees.tradeFeeBps : 0;
  this.lpFeeSharePct = (fees && typeof fees.lpFeeSharePct === 'number') ? fees.lpFeeSharePct : 0;
  this.redemptionFeeBps = (fees && typeof fees.redemptionFeeBps === 'number') ? fees.redemptionFeeBps : 0;

  // BMM specifics from fees blob (DualMarket carries them through init).
  var beliefKind = (fees && fees.bmmBeliefKind === 'mixture') ? 'mixture' : 'gen_exact';
  var mu0 = (fees && typeof fees.bmmMu0 === 'number') ? fees.bmmMu0 : (rangeMin + rangeMax) / 2;
  var sigma0 = (fees && typeof fees.bmmSigma0 === 'number' && fees.bmmSigma0 > 0)
    ? fees.bmmSigma0
    : Math.max(1e-6, (rangeMax - rangeMin) / 6);
  var lambdas = (fees && fees.bmmLambdas) ? fees.bmmLambdas.slice() : [1, 0, 0];
  var components = (fees && fees.bmmComponents) ? fees.bmmComponents : null;
  var overrides = (fees && fees.bmmCfgOverrides) ? fees.bmmCfgOverrides : {};
  var opsOverrides = (fees && fees.bmmMixtureOps) ? fees.bmmMixtureOps : {};

  this.beliefKind = beliefKind;
  this.belief = (beliefKind === 'mixture')
    ? new BmmMixtureBelief(_bmmDefaultMixtureComponents(components, mu0, sigma0))
    : new BmmGenExactBelief(mu0, sigma0, lambdas);
  this.initBelief = this.belief.serialize();        // snapshot for stories
  this.cfg = bmmMakeEngineConfig(mu0, sigma0, overrides);

  // Mixture-management config (merge with defaults; only used for kind === 'mixture').
  this.mixtureOps = {
    piMin: opsOverrides.piMin != null && isFinite(opsOverrides.piMin) ? opsOverrides.piMin : BMM_DEFAULT_MIXTURE_OPS.piMin,
    tauMerge: opsOverrides.tauMerge != null && isFinite(opsOverrides.tauMerge) ? opsOverrides.tauMerge : BMM_DEFAULT_MIXTURE_OPS.tauMerge,
    maxComponents: opsOverrides.maxComponents != null && isFinite(opsOverrides.maxComponents) ? opsOverrides.maxComponents : BMM_DEFAULT_MIXTURE_OPS.maxComponents,
    allowSpawn: opsOverrides.allowSpawn != null ? !!opsOverrides.allowSpawn : BMM_DEFAULT_MIXTURE_OPS.allowSpawn,
    tauSpawn: opsOverrides.tauSpawn != null && isFinite(opsOverrides.tauSpawn) ? opsOverrides.tauSpawn : BMM_DEFAULT_MIXTURE_OPS.tauSpawn,
    spawnWeightMin: opsOverrides.spawnWeightMin != null && isFinite(opsOverrides.spawnWeightMin) ? opsOverrides.spawnWeightMin : BMM_DEFAULT_MIXTURE_OPS.spawnWeightMin,
    spawnSeedWeight: opsOverrides.spawnSeedWeight != null && isFinite(opsOverrides.spawnSeedWeight) ? opsOverrides.spawnSeedWeight : BMM_DEFAULT_MIXTURE_OPS.spawnSeedWeight,
  };

  // x-axis grid (matches smooth-kernel's bin-center convention).
  this.centers = [];
  for (var j = 0; j < N; j++) {
    this.centers.push(rangeMin + (2 * j + 1) * this.binWidth / 2);
  }

  this.mmCash = liquidity;
  this.initialLiquidity = liquidity;
  this.book = {};                     // { key: { spec, mmShort } }
  this.traderHoldings = {};           // see file header
  this.totalLpShares = liquidity;
  this.lpProviders = {};
  this.lpProviders['Creator'] = { shares: liquidity, deposited: liquidity, withdrawn: 0 };
  this.accumulatedLpFees = 0;
  this.resolved = false;
  this.winningBin = -1;
  this.lastResolveValue = null;
  this.lastResolvePayouts = null;
}

// ============================================================
// 1. Trader/contract bookkeeping helpers
// ============================================================
BmmMarket.prototype.ensureTrader = function (name) {
  if (!this.traderHoldings[name]) {
    this.traderHoldings[name] = { lots: {}, spent: 0, received: 0 };
  }
};

BmmMarket.prototype._getOrCreateLot = function (traderName, key, spec) {
  var th = this.traderHoldings[traderName];
  if (!th.lots[key]) th.lots[key] = { spec: { type: 'GAUSSIAN', center: spec.center, width: spec.width }, q: 0 };
  return th.lots[key];
};

BmmMarket.prototype._getOrCreateBookEntry = function (key, spec) {
  if (!this.book[key]) this.book[key] = { spec: { type: 'GAUSSIAN', center: spec.center, width: spec.width }, mmShort: 0 };
  return this.book[key];
};

BmmMarket.prototype._bookEntries = function () {
  var out = [];
  for (var k in this.book) out.push(this.book[k]);
  return out;
};

BmmMarket.prototype._mmShortFor = function (key) {
  return this.book[key] ? this.book[key].mmShort : 0;
};

BmmMarket.prototype._traderTotalShares = function (name) {
  var th = this.traderHoldings[name];
  if (!th) return 0;
  var s = 0;
  for (var k in th.lots) s += Math.abs(th.lots[k].q);
  return s;
};

// ============================================================
// 2. Display helpers (consumed by UI / charts)
// ============================================================
BmmMarket.prototype.getPool = function () { return this.mmCash; };

BmmMarket.prototype.getBelief = function () { return this.belief; };

BmmMarket.prototype.getReserve = function () {
  return bmmRequiredReserve(this._bookEntries(), this.belief, {
    alpha: this.cfg.reserveAlpha,
    samples: this.cfg.reserveSamples,
    seed: this.cfg.reserveSeed,
  });
};

BmmMarket.prototype.getExpectedLiability = function () {
  return bmmExpectedLiability(this._bookEntries(), this.belief);
};

// Discretised PDF probabilities over the N-grid (sums to ~1 if the belief is
// mostly contained in [rangeMin, rangeMax]). Mirrors L2/LMSR getProbabilities()
// so the existing chart code can plot BMM "probabilities" on the same axes.
BmmMarket.prototype.getProbabilities = function () {
  var probs = [];
  var sum = 0;
  for (var i = 0; i < this.N; i++) {
    var p = this.belief.pdf(this.centers[i]) * this.binWidth;
    probs.push(p);
    sum += p;
  }
  // Renormalise if mass leaked outside the displayed range — keeps the chart
  // honest (each bin shows its share of in-range mass). Cosmetic only.
  if (sum > 0) for (var j = 0; j < this.N; j++) probs[j] = probs[j] / sum;
  return probs;
};

// Raw density samples (for smooth-curve overlay; not normalised).
BmmMarket.prototype.getDensity = function () {
  var d = [];
  for (var i = 0; i < this.N; i++) d.push(this.belief.pdf(this.centers[i]));
  return d;
};

BmmMarket.prototype.getLabels = function () {
  var labels = [];
  for (var i = 0; i < this.N; i++) {
    var lo = this.rangeMin + i * this.binWidth;
    var hi = lo + this.binWidth;
    if (this.N > 100) labels.push(Math.round(lo).toString());
    else labels.push(Math.round(lo) + '-' + Math.round(hi));
  }
  return labels;
};

// Settlement-kernel API stub — BMM doesn't have a kernel. We return the
// belief PDF (normalised so winBin = 1.0) so existing code that calls
// getSettlementKernel(winBin) for charting still has something to draw.
BmmMarket.prototype.getSettlementKernel = function (winBin) {
  var w = [];
  var maxV = 0;
  for (var i = 0; i < this.N; i++) {
    var d = this.belief.pdf(this.centers[i]);
    w.push(d);
    if (d > maxV) maxV = d;
  }
  if (maxV > 0) for (var j = 0; j < this.N; j++) w[j] /= maxV;
  return w;
};

// ============================================================
// 3. Trading — distribution buy/sell (GAUSSIAN-only)
// ============================================================
// Buy: solve for q > 0 such that (fair + spread(q).total) · q == netCollateral.
// Premium(q) is strictly increasing in q (inventory + adverse terms), so
// bisection converges.
BmmMarket.prototype._solveBuyQ = function (c, w, mmShort, netCollateral) {
  if (netCollateral <= 0) return 0;
  var self = this;

  function premiumAt(q) {
    if (q <= 0) return 0;
    var s = bmmComputeSpreadGaussian(c, w, q, mmShort, self.belief, self.cfg);
    return (s.fair + s.total) * q;
  }

  // Initial bracket: roughly q_hi = netCollateral / fair, grown until enough.
  var fair = bmmPriceGaussian(c, w, this.belief);
  var seedQ = fair > 1e-12 ? netCollateral / fair : netCollateral;
  if (seedQ <= 0) seedQ = 1;
  var lo = 0;
  var hi = Math.max(seedQ, 1);
  var guard = 0;
  while (premiumAt(hi) < netCollateral && guard++ < 300) hi *= 2;

  for (var it = 0; it < 200; it++) {
    var mid = 0.5 * (lo + hi);
    var p = premiumAt(mid);
    if (Math.abs(p - netCollateral) <= Math.max(1e-9, 1e-12 * netCollateral)) return mid;
    if (p < netCollateral) lo = mid; else hi = mid;
  }
  return 0.5 * (lo + hi);
};

// Sell: q shares of an existing lot at the bid (fair − spread). Gross collateral
// returned to trader = exec_price · q. Spread is computed at the post-trade
// inventory (mmShort − q), matching the buy-side convention that q signs into
// |mmShort + q|.
//
// The bid is FLOORED at the payoff lower bound (0 for a bounded GAUSSIAN bell,
// since payoff ∈ [0, 1]). This matches continues-bmm's `execPriceFor`:
//   const floor = bounds.bounded ? bounds.min : 0;
//   return Math.max(floor, fair - spreadTotal);
// A flooded spread therefore yields execPrice = 0 (the user gets nothing for
// that lot, but the lot DOES close) rather than rejecting the sell — the MM is
// still relieving the trader of their position, so the lot must be consumed.
// `bidFloored: true` is surfaced so the UI can warn that the bid is sitting on
// the 0 floor (so the seller knows the proceeds will be ~0).
BmmMarket.prototype._sellCollateral = function (c, w, mmShort, q) {
  if (q <= 0) return { grossOut: 0, fair: 0, spread: null, bidFloored: false };
  // For a sell, the signed q passed into spread is −q (decreases inventory).
  var s = bmmComputeSpreadGaussian(c, w, -q, mmShort, this.belief, this.cfg);
  var rawBid = s.fair - s.total;
  // GAUSSIAN payoff is bounded in [0, 1] — bid floor is 0 (continues-bmm
  // tradeMath.ts:42-55 `execPriceFor`).
  var execPrice = Math.max(0, rawBid);
  return {
    grossOut: execPrice * q,
    execPrice: execPrice,
    fair: s.fair,
    spread: s,
    bidFloored: rawBid < 0,
  };
};

BmmMarket.prototype.distributionBuy = function (traderName, mu, sigma, grossCollateral) {
  if (this.resolved) return { error: 'Market is resolved' };
  if (!(sigma > 0)) return { error: 'Sigma must be positive' };
  var gt = globalTraders[traderName];
  if (!gt) return { error: 'Unknown trader: ' + traderName };
  if (gt.wallet < grossCollateral) return { error: 'Insufficient wallet balance' };

  this.ensureTrader(traderName);
  var th = this.traderHoldings[traderName];

  var fee = Math.floor(grossCollateral * this.tradeFeeBps / 10000);
  var lpFee = Math.floor(fee * this.lpFeeSharePct / 100);
  var net = grossCollateral - fee;

  var key = bmmContractKey(mu, sigma);
  var bookEntry = this._getOrCreateBookEntry(key, { center: mu, width: sigma });
  var mmShort = bookEntry.mmShort;
  var q = this._solveBuyQ(mu, sigma, mmShort, net);
  if (!isFinite(q) || q <= 0) return { error: 'Could not solve trade size' };

  var spreadBreakdown = bmmComputeSpreadGaussian(mu, sigma, q, mmShort, this.belief, this.cfg);
  var execPrice = spreadBreakdown.fair + spreadBreakdown.total;

  // Apply the mutation.
  bookEntry.mmShort += q;
  var lot = this._getOrCreateLot(traderName, key, { center: mu, width: sigma });
  lot.q += q;
  this.mmCash += net;
  this.accumulatedLpFees += lpFee;
  th.spent += grossCollateral;
  gt.wallet -= grossCollateral;

  // MM learns from the trade. For gen_basis (mixture) we go through the
  // additive placement update (continues-bmm placement.ts); for gen_exact
  // (single belief) we run the standard (signal, weight) Bayes step.
  var spec = { type: 'GAUSSIAN', center: mu, width: sigma };
  this.belief = bmmUpdateBeliefForTrade(spec, q, this.belief, this.cfg, this.beliefKind, this.mixtureOps);

  // Peak payout = q (GAUSSIAN payoff ≤ 1, max at θ = c) · (1 − redemptionFee).
  var peakPayout = q * (1 - this.redemptionFeeBps / 10000);

  // tokensPerBin analogue for the bumps overlay (q · payoff at each grid x).
  var tokensPerBin = this._projectBumpsOnGrid(traderName, mu, sigma, q);

  return {
    tokensPerBin: tokensPerBin,
    totalTokens: q,                       // BMM's "shares" of this contract
    fee: fee, lpFee: lpFee, net: net,
    fair: spreadBreakdown.fair,
    execPrice: execPrice,
    spread: spreadBreakdown,
    peakPayout: peakPayout,
    peakBin: this._gridIndex(mu),
    cost: grossCollateral,
    maxProfit: peakPayout - grossCollateral,
    // Aliases for the existing chart code that reads newProb-style fields:
    newProb: this.belief.pdf(mu) * this.binWidth,
  };
};

// Enumerate the trader's open Gaussian lots — used by the UI's "Sell"
// position-picker. Returns an array sorted by descending q so the largest
// position appears first. Each entry: { key, mu, sigma, q, fair, bid }.
// `fair` is the current per-share value at the market belief and `bid` is
// the current per-share execution price (after spread) — purely advisory
// for the UI; selling re-evaluates these inside _sellCollateral.
BmmMarket.prototype.getTraderLots = function (name) {
  var out = [];
  var th = this.traderHoldings[name];
  if (!th) return out;
  for (var key in th.lots) {
    var lot = th.lots[key];
    if (!lot || lot.q <= 1e-9) continue;
    var c = lot.spec.center, w = lot.spec.width;
    var fair = bmmPriceGaussian(c, w, this.belief);
    var bookEntry = this.book[key];
    var mmShort = bookEntry ? bookEntry.mmShort : 0;
    var spread = bmmComputeSpreadGaussian(c, w, -lot.q, mmShort, this.belief, this.cfg);
    var rawBid = fair - spread.total;
    // Bid floor at 0 (continues-bmm execPriceFor; GAUSSIAN payoff ∈ [0, 1]).
    var bid = Math.max(0, rawBid);
    out.push({
      key: key,
      mu: c,
      sigma: w,
      q: lot.q,
      fair: fair,
      bid: bid,
      bidFloored: rawBid < 0,
      grossEst: bid * lot.q,
    });
  }
  out.sort(function (a, b) { return b.q - a.q; });
  return out;
};

// BMM analogue of smooth-kernel's `getTraderHoldingsOnGrid`: project the
// trader's open lots onto the chart x-axis grid. For each grid point x, the
// value is Σ_lots q · exp(−(x−c)²/(2w²)) — the post-resolve payout this
// trader would receive at θ = x, before any solvency scaling.
BmmMarket.prototype.getTraderHoldingsOnGrid = function (name) {
  var out = [];
  for (var i = 0; i < this.N; i++) out.push(0);
  var th = this.traderHoldings[name];
  if (!th) return out;
  for (var k in th.lots) {
    var lot = th.lots[k];
    var c = lot.spec.center, w = lot.spec.width;
    var w2 = 2 * w * w;
    for (var i2 = 0; i2 < this.N; i2++) {
      var x = this.centers[i2];
      out[i2] += lot.q * Math.exp(-((x - c) * (x - c)) / w2);
    }
  }
  return out;
};

// Project a hypothetical post-trade `tokens` onto the chart grid as the
// payoff-curve `q · payoff_GAUSSIAN(c, w, x_i)`. This is the BMM analogue of
// smooth-kernel's "per-bin tokens" — gives the overlay something to draw.
BmmMarket.prototype._projectBumpsOnGrid = function (traderName, c, w, q) {
  var arr = [];
  for (var i = 0; i < this.N; i++) {
    var x = this.centers[i];
    arr.push(q * Math.exp(-((x - c) * (x - c)) / (2 * w * w)));
  }
  return arr;
};

BmmMarket.prototype.previewDistributionBuy = function (mu, sigma, grossCollateral) {
  if (!(sigma > 0)) return null;
  if (grossCollateral <= 0) return null;
  var fee = Math.floor(grossCollateral * this.tradeFeeBps / 10000);
  var net = grossCollateral - fee;
  var key = bmmContractKey(mu, sigma);
  var mmShort = this._mmShortFor(key);
  var q = this._solveBuyQ(mu, sigma, mmShort, net);
  if (!isFinite(q) || q <= 0) return null;
  var spread = bmmComputeSpreadGaussian(mu, sigma, q, mmShort, this.belief, this.cfg);
  var execPrice = spread.fair + spread.total;
  var tokensPerBin = this._projectBumpsOnGrid(null, mu, sigma, q);
  var peakPayout = q * (1 - this.redemptionFeeBps / 10000);
  return {
    tokensPerBin: tokensPerBin,
    totalTokens: q,
    fair: spread.fair,
    execPrice: execPrice,
    spread: spread,
    peakPayout: peakPayout,
    peakBin: this._gridIndex(mu),
    fee: fee, cost: grossCollateral,
  };
};

// Discrete buy/sell are not applicable to BMM. We expose stubs so DualMarket
// can route — the right answer when the SMK leg fills is to return an
// explicit "skipped" object (rather than an error) so the orchestrator can
// continue without aborting the smooth-kernel side.
BmmMarket.prototype.discreteBuy = function () {
  return { skipped: 'BMM has no discrete buy — use distribution trade' };
};
BmmMarket.prototype.discreteSell = function () {
  return { skipped: 'BMM has no discrete sell — use distribution trade' };
};

// distributionSell — the unified call passes `totalTokens` as the number of
// shares to sell of the GAUSSIAN(μ, σ) contract. Trader can only sell up to
// the (μ, σ)-keyed lot's q. If the trader has no exact-key match but has
// nearby lots (Gaussian-weighted sell intent), we sell what we can from the
// matching contract; cross-contract Gaussian-weighted unwind is out of scope.
BmmMarket.prototype.distributionSell = function (traderName, mu, sigma, totalTokens) {
  if (this.resolved) return { error: 'Market is resolved' };
  if (!(sigma > 0)) return { error: 'Sigma must be positive' };
  var gt = globalTraders[traderName];
  if (!gt) return { error: 'Unknown trader: ' + traderName };
  this.ensureTrader(traderName);
  var th = this.traderHoldings[traderName];

  var key = bmmContractKey(mu, sigma);
  var lot = th.lots[key];
  if (!lot || lot.q <= 0) return { error: 'No matching contract (μ=' + mu + ', σ=' + sigma + ') to sell' };

  var qSell = Math.min(lot.q, Math.max(0, totalTokens));
  if (qSell < 1e-9) return { error: 'No tokens to sell' };

  var bookEntry = this.book[key];
  var sell = this._sellCollateral(mu, sigma, bookEntry.mmShort, qSell);
  var grossOut = sell.grossOut;
  var fee = Math.floor(grossOut * this.tradeFeeBps / 10000);
  var lpFee = Math.floor(fee * this.lpFeeSharePct / 100);
  var netOut = grossOut - fee;

  // Apply.
  bookEntry.mmShort -= qSell;
  lot.q -= qSell;
  this.mmCash -= grossOut;
  this.accumulatedLpFees += lpFee;
  th.received += netOut;
  gt.wallet += netOut;

  // Belief update from the sell. For mixture beliefs under the gen_basis flow,
  // the trade goes through the additive placement update (continues-bmm
  // placement.ts); otherwise we extract a (signal, weight) and run a standard
  // Bayes step.
  var spec = { type: 'GAUSSIAN', center: mu, width: sigma };
  this.belief = bmmUpdateBeliefForTrade(spec, -qSell, this.belief, this.cfg, this.beliefKind, this.mixtureOps);

  // Clean up zero-q lot/book entries.
  if (lot.q <= 1e-9) delete th.lots[key];
  if (bookEntry.mmShort <= 1e-9) delete this.book[key];

  var tokensPerBin = this._projectBumpsOnGrid(traderName, mu, sigma, qSell);

  return {
    tokensPerBin: tokensPerBin,
    totalSold: qSell,
    collateralOut: netOut,
    grossOut: grossOut,
    fee: fee, lpFee: lpFee,
    fair: sell.fair,
    spread: sell.spread,
    bidFloored: sell.bidFloored,
  };
};

// Liquidate all open lots for the trader at current belief prices.
BmmMarket.prototype.sellAll = function (traderName) {
  if (this.resolved) return { error: 'Market is resolved' };
  var gt = globalTraders[traderName];
  if (!gt) return { error: 'Unknown trader: ' + traderName };
  this.ensureTrader(traderName);
  var th = this.traderHoldings[traderName];

  var lotKeys = [];
  for (var k in th.lots) if (th.lots[k].q > 1e-9) lotKeys.push(k);
  if (lotKeys.length === 0) return { error: 'No tokens to sell' };

  var grossOut = 0, totalSold = 0, flooredCount = 0;
  for (var i = 0; i < lotKeys.length; i++) {
    var key = lotKeys[i];
    var lot = th.lots[key];
    var bookEntry = this.book[key];
    var q = lot.q;
    // Bid is floored at 0 (continues-bmm execPriceFor) — a flooded spread
    // closes the lot at zero proceeds rather than rejecting the unwind.
    var sell = this._sellCollateral(lot.spec.center, lot.spec.width, bookEntry.mmShort, q);
    if (sell.bidFloored) flooredCount++;
    grossOut += sell.grossOut;
    totalSold += q;
    bookEntry.mmShort -= q;
    lot.q = 0;
    if (bookEntry.mmShort <= 1e-9) delete this.book[key];
    delete th.lots[key];
    // Belief update per-lot via the kind-aware dispatcher so gen_basis mixture
    // beliefs get the placement-based unwind and gen_exact gets standard Bayes.
    var spec = { type: 'GAUSSIAN', center: lot.spec.center, width: lot.spec.width };
    this.belief = bmmUpdateBeliefForTrade(spec, -q, this.belief, this.cfg, this.beliefKind, this.mixtureOps);
  }
  if (totalSold === 0) return { error: 'No tokens to sell' };

  var fee = Math.floor(grossOut * this.tradeFeeBps / 10000);
  var lpFee = Math.floor(fee * this.lpFeeSharePct / 100);
  var netOut = grossOut - fee;

  this.mmCash -= grossOut;
  this.accumulatedLpFees += lpFee;
  th.received += netOut;
  gt.wallet += netOut;

  return {
    collateralOut: netOut,
    grossOut: grossOut,
    fee: fee, lpFee: lpFee,
    tokensReturned: totalSold,
    totalSold: totalSold,
    flooredCount: flooredCount,
  };
};

// ============================================================
// 4. LP — NAV-based share pricing
// ============================================================
// NAV: the LP-equity denominator. Mirrors smooth-kernel's choice of using the
// pool (not pool+fees) as the share-price denominator — fees grow separately
// and dilute by the same pool-fraction.
BmmMarket.prototype._navPool = function () {
  return Math.max(1e-9, this.mmCash - this.getExpectedLiability());
};

BmmMarket.prototype.addLiquidity = function (lpName, amount) {
  if (this.resolved) return { error: 'Market is resolved' };
  var gt = globalTraders[lpName];
  if (!gt) return { error: 'Unknown user' };
  if (gt.wallet < amount) return { error: 'Insufficient balance' };
  if (amount <= 0) return { error: 'Amount must be positive' };

  var pool = this._navPool();
  var newShares = this.totalLpShares > 0 ? this.totalLpShares * amount / pool : amount;
  this.mmCash += amount;
  this.totalLpShares += newShares;
  if (!this.lpProviders[lpName]) this.lpProviders[lpName] = { shares: 0, deposited: 0, withdrawn: 0 };
  this.lpProviders[lpName].shares += newShares;
  this.lpProviders[lpName].deposited += amount;
  gt.wallet -= amount;

  return {
    sharesReceived: newShares,
    totalShares: this.totalLpShares,
    poolFraction: this.lpProviders[lpName].shares / this.totalLpShares,
    amount: amount,
  };
};

BmmMarket.prototype.previewAddLiquidity = function (lpName, amount) {
  var lp = this.lpProviders[lpName];
  var existingShares = lp ? lp.shares : 0;
  var pool = this._navPool();
  var newShares = this.totalLpShares > 0 ? this.totalLpShares * amount / pool : amount;
  var newTotalShares = this.totalLpShares + newShares;
  var poolFraction = newTotalShares > 0 ? (existingShares + newShares) / newTotalShares : 0;
  var newPool = pool + amount;
  var feeEarnings = this.accumulatedLpFees * poolFraction;
  var currentValue = newPool * poolFraction + feeEarnings;
  var totalDeposited = (lp ? lp.deposited : 0) + amount;
  var totalWithdrawn = lp ? lp.withdrawn : 0;
  return {
    sharesReceived: newShares,
    totalShares: newTotalShares,
    poolFraction: poolFraction,
    newPool: newPool,
    currentValue: currentValue,
    totalDeposited: totalDeposited,
    unrealizedPnL: currentValue + totalWithdrawn - totalDeposited,
  };
};

BmmMarket.prototype.removeLiquidity = function (lpName, amount) {
  if (this.resolved) return { error: 'Market is resolved' };
  var gt = globalTraders[lpName];
  if (!gt) return { error: 'Unknown user' };
  var lp = this.lpProviders[lpName];
  if (!lp || lp.shares <= 0) return { error: 'No LP position' };

  var pool = this._navPool();
  // Solvency floor: post-remove mmCash must still cover the reserve.
  var reserve = this.getReserve();
  var maxByReserve = Math.max(0, this.mmCash - reserve - 1e-6);
  var maxByShares = pool * lp.shares / this.totalLpShares;
  var actualAmount = Math.min(amount, maxByShares, maxByReserve);
  if (actualAmount <= 0) return { error: 'Withdrawal would breach BMM reserve floor' };

  var sharesToBurn = actualAmount * this.totalLpShares / pool;
  sharesToBurn = Math.min(sharesToBurn, lp.shares);

  var collateralOut = pool * sharesToBurn / this.totalLpShares;
  var feeShare = this.accumulatedLpFees * sharesToBurn / this.totalLpShares;
  var totalPayout = collateralOut + feeShare;

  this.mmCash -= collateralOut;
  this.totalLpShares -= sharesToBurn;
  this.accumulatedLpFees -= feeShare;
  lp.shares -= sharesToBurn;
  lp.withdrawn += totalPayout;
  gt.wallet += totalPayout;

  return {
    sharesBurned: sharesToBurn,
    collateralOut: collateralOut,
    feeShare: feeShare,
    totalPayout: totalPayout,
    remainingShares: lp.shares,
    poolFraction: this.totalLpShares > 0 ? lp.shares / this.totalLpShares : 0,
  };
};

BmmMarket.prototype.previewRemoveLiquidity = function (lpName, amount) {
  var lp = this.lpProviders[lpName];
  if (!lp || lp.shares <= 0) return null;
  var pool = this._navPool();
  var reserve = this.getReserve();
  var maxByReserve = Math.max(0, this.mmCash - reserve - 1e-6);
  var maxByShares = pool * lp.shares / this.totalLpShares;
  var actualAmount = Math.min(amount, maxByShares, maxByReserve);
  if (actualAmount <= 0) return null;
  var sharesToBurn = Math.min(actualAmount * this.totalLpShares / pool, lp.shares);
  var collateralOut = pool * sharesToBurn / this.totalLpShares;
  var feeShare = this.accumulatedLpFees * sharesToBurn / this.totalLpShares;
  var totalPayout = collateralOut + feeShare;
  var remainingShares = lp.shares - sharesToBurn;
  var newTotalShares = this.totalLpShares - sharesToBurn;
  return {
    sharesBurned: sharesToBurn,
    collateralOut: collateralOut,
    feeShare: feeShare,
    totalPayout: totalPayout,
    remainingShares: remainingShares,
    poolFraction: newTotalShares > 0 ? remainingShares / newTotalShares : 0,
  };
};

// ============================================================
// 5. Resolution — point-evaluation of GAUSSIAN payoffs
// ============================================================
BmmMarket.prototype._gridIndex = function (value) {
  var bin = Math.floor((value - this.rangeMin) * this.N / (this.rangeMax - this.rangeMin));
  return Math.max(0, Math.min(this.N - 1, bin));
};

BmmMarket.prototype.resolve = function (value) {
  this.resolved = true;
  this.lastResolveValue = value;
  this.winningBin = this._gridIndex(value);

  var pool = this.mmCash;
  var payouts = [];

  // 1. Per-trader gross payout = Σ_lots q · payoff(spec, θ*).
  var traderGross = {};
  var totalGross = 0;
  for (var name in this.traderHoldings) {
    var th = this.traderHoldings[name];
    var gross = 0;
    for (var key in th.lots) {
      var lot = th.lots[key];
      gross += lot.q * bmmPayoff(lot.spec, value);
    }
    traderGross[name] = gross;
    totalGross += gross;
  }

  // 2. Solvency guard — mirror smooth-kernel's claimScale shape so the UI
  //    can display a comparable "scale" figure. In a well-gated BMM,
  //    claimScale should ≈ 1 (reserve was sized to cover this loss).
  var claimScale = 1;
  if (totalGross > pool && totalGross > 0) claimScale = pool / totalGross;
  var lpResidual = pool - totalGross * claimScale;

  // 3. Build per-trader payout records (smooth-kernel-compatible shape).
  var totalRedemptionFees = 0;
  for (var name2 in this.traderHoldings) {
    var th2 = this.traderHoldings[name2];
    var grossPayout = traderGross[name2] * claimScale;
    var redemptionFee = grossPayout * this.redemptionFeeBps / 10000;
    totalRedemptionFees += redemptionFee;
    var payout = grossPayout - redemptionFee;

    // "kernelBins" analogue: list each lot's realised payout for the table.
    var detailBins = [];
    for (var key2 in th2.lots) {
      var lot2 = th2.lots[key2];
      var lotPay = lot2.q * bmmPayoff(lot2.spec, value) * claimScale;
      if (Math.abs(lotPay) > 0.01) {
        detailBins.push({
          bin: this._gridIndex(lot2.spec.center),
          value: Math.floor(lotPay),
          contract: 'GAUSSIAN(c=' + Math.round(lot2.spec.center) +
                    ', w=' + Math.round(lot2.spec.width) + ')',
          q: lot2.q,
        });
      }
    }
    var scaleSuffix = claimScale < 1 ? ' (scaled ' + (claimScale * 100).toFixed(1) + '%)' : '';
    var shortDetail;
    if (detailBins.length === 0) shortDetail = 'No exposure';
    else if (detailBins.length === 1) {
      shortDetail = detailBins[0].contract + ': ' + detailBins[0].value.toLocaleString() + scaleSuffix;
    } else shortDetail = detailBins.length + ' contracts' + scaleSuffix;

    payouts.push({
      name: name2, type: 'Trader',
      detail: shortDetail, detailBins: detailBins,
      grossPayout: grossPayout,
      payout: payout, fee: redemptionFee,
      spent: th2.spent, received: th2.received,
      netPnL: payout + th2.received - th2.spent,
    });
  }

  // 4. LP payouts — share of (lpResidual + redemptionFees).
  var lpPool = lpResidual + totalRedemptionFees;
  for (var lpName in this.lpProviders) {
    var lp = this.lpProviders[lpName];
    if (lp.shares <= 0 && lp.deposited <= 0) continue;
    var fraction = (this.totalLpShares > 0) ? lp.shares / this.totalLpShares : 0;
    var reserveShare = lpPool * fraction;
    var feeShare = this.accumulatedLpFees * fraction;
    var totalPayout = reserveShare + feeShare;
    var lpWithdrawn = lp.withdrawn || 0;
    payouts.push({
      name: lpName, type: 'LP',
      detail: Math.floor(lp.shares).toLocaleString() + ' shares',
      grossPayout: totalPayout,
      payout: totalPayout, fee: 0,
      spent: lp.deposited, received: lpWithdrawn,
      netPnL: totalPayout + lpWithdrawn - lp.deposited,
    });
  }

  this.lastResolvePayouts = payouts;
  return { winningBin: this.winningBin, payouts: payouts, lpResidual: lpResidual, claimScale: claimScale };
};

// ============================================================
// 6. Portfolios — trader / LP / payout-per-outcome
// ============================================================
// Trader portfolio. solvencyAware caps each outcome's payout by the cross-
// trader claimScale (mmCash / totalClaim), matching the smooth-kernel mode.
BmmMarket.prototype.getTraderPortfolio = function (traderName, solvencyAware) {
  var gt = globalTraders[traderName];
  if (!gt) return null;
  var th = this.traderHoldings[traderName];
  var mSpent = th ? th.spent : 0;
  var mReceived = th ? th.received : 0;

  var totalHoldings = th ? this._traderTotalShares(traderName) : 0;
  var redemptionFactor = 1 - this.redemptionFeeBps / 10000;

  // Expected payout under the current belief.
  // E[payout] = Σ_lots q · E[payoff(spec, θ)] = Σ_lots q · fair(spec)
  var expectedPayout = 0;
  if (th) {
    for (var key in th.lots) {
      var lot = th.lots[key];
      expectedPayout += lot.q * bmmPriceGaussian(lot.spec.center, lot.spec.width, this.belief);
    }
  }
  expectedPayout *= redemptionFactor;

  // Peak payout — scan the grid for the best winning outcome.
  var peakPayout = 0, peakBin = 0;
  if (th) {
    var pool = this.mmCash;
    // Pre-compute per-grid total payout across all traders (for solvency scale).
    var totalAtGrid = null;
    if (solvencyAware) {
      totalAtGrid = new Float64Array(this.N);
      for (var n2 in this.traderHoldings) {
        var th2 = this.traderHoldings[n2];
        for (var k2 in th2.lots) {
          var lot2 = th2.lots[k2];
          for (var i = 0; i < this.N; i++) {
            totalAtGrid[i] += lot2.q * Math.exp(
              -((this.centers[i] - lot2.spec.center) * (this.centers[i] - lot2.spec.center)) /
              (2 * lot2.spec.width * lot2.spec.width)
            );
          }
        }
      }
    }
    for (var i2 = 0; i2 < this.N; i2++) {
      var x = this.centers[i2];
      var pay = 0;
      for (var k3 in th.lots) {
        var lot3 = th.lots[k3];
        pay += lot3.q * Math.exp(
          -((x - lot3.spec.center) * (x - lot3.spec.center)) /
          (2 * lot3.spec.width * lot3.spec.width)
        );
      }
      if (solvencyAware) {
        var t = totalAtGrid[i2];
        var cs = (t > pool && t > 0) ? pool / t : 1;
        pay = pay * cs;
      }
      if (pay > peakPayout) { peakPayout = pay; peakBin = i2; }
    }
    peakPayout *= redemptionFactor;
  }

  var unrealizedPnL = expectedPayout + mReceived - mSpent;
  var pnlPct = mSpent > 0 ? (unrealizedPnL / mSpent * 100) : 0;

  return {
    totalHoldings: totalHoldings, expectedPayout: expectedPayout,
    peakPayout: peakPayout, peakBin: peakBin,
    wallet: gt.wallet, totalSpent: mSpent, totalReceived: mReceived,
    unrealizedPnL: unrealizedPnL, pnlPct: pnlPct,
  };
};

BmmMarket.prototype.getTraderPayoutPerOutcome = function (traderName) {
  var th = this.traderHoldings[traderName];
  if (!th) return null;
  var pool = this.mmCash;
  var rf = 1 - this.redemptionFeeBps / 10000;

  // Total payout per outcome (for the claimScale).
  var totalPerGrid = new Float64Array(this.N);
  for (var n in this.traderHoldings) {
    var thh = this.traderHoldings[n];
    for (var k in thh.lots) {
      var lot = thh.lots[k];
      for (var i = 0; i < this.N; i++) {
        totalPerGrid[i] += lot.q * Math.exp(
          -((this.centers[i] - lot.spec.center) * (this.centers[i] - lot.spec.center)) /
          (2 * lot.spec.width * lot.spec.width)
        );
      }
    }
  }

  var payouts = [];
  for (var ii = 0; ii < this.N; ii++) {
    var x = this.centers[ii];
    var my = 0;
    for (var k2 in th.lots) {
      var lot2 = th.lots[k2];
      my += lot2.q * Math.exp(
        -((x - lot2.spec.center) * (x - lot2.spec.center)) /
        (2 * lot2.spec.width * lot2.spec.width)
      );
    }
    var t = totalPerGrid[ii];
    var cs = (t > pool && t > 0) ? pool / t : 1;
    payouts.push(my * cs * rf);
  }
  return payouts;
};

BmmMarket.prototype.getLpPortfolio = function (lpName) {
  var lp = this.lpProviders[lpName];
  if (!lp) return null;
  var pool = this._navPool();
  var poolFraction = this.totalLpShares > 0 ? lp.shares / this.totalLpShares : 0;
  var feeEarnings = this.accumulatedLpFees * poolFraction;
  var currentValue = pool * poolFraction + feeEarnings;
  var unrealizedPnL = currentValue + lp.withdrawn - lp.deposited;

  // Per-outcome LP payout curve.
  var totalPerGrid = new Float64Array(this.N);
  for (var n in this.traderHoldings) {
    var thh = this.traderHoldings[n];
    for (var k in thh.lots) {
      var lot = thh.lots[k];
      for (var i = 0; i < this.N; i++) {
        totalPerGrid[i] += lot.q * Math.exp(
          -((this.centers[i] - lot.spec.center) * (this.centers[i] - lot.spec.center)) /
          (2 * lot.spec.width * lot.spec.width)
        );
      }
    }
  }
  var payoutPerOutcome = [];
  for (var bin = 0; bin < this.N; bin++) {
    var t = totalPerGrid[bin];
    var cs = (t > this.mmCash && t > 0) ? this.mmCash / t : 1;
    var lpResidual = this.mmCash - t * cs;
    var redemptionFees = t * cs * this.redemptionFeeBps / 10000;
    payoutPerOutcome.push((lpResidual + redemptionFees) * poolFraction + feeEarnings);
  }

  return {
    shares: lp.shares, totalShares: this.totalLpShares, poolFraction: poolFraction,
    deposited: lp.deposited, withdrawn: lp.withdrawn, feeEarnings: feeEarnings,
    currentValue: currentValue, unrealizedPnL: unrealizedPnL,
    pnlPct: lp.deposited > 0 ? unrealizedPnL / lp.deposited * 100 : 0,
    payoutPerOutcome: payoutPerOutcome,
  };
};

BmmMarket.prototype.getAllLpPortfolio = function () {
  var pool = this._navPool();
  var totalDeposited = 0, totalWithdrawn = 0;
  for (var name in this.lpProviders) {
    totalDeposited += this.lpProviders[name].deposited;
    totalWithdrawn += this.lpProviders[name].withdrawn;
  }
  var feeEarnings = this.accumulatedLpFees;
  var currentValue = pool + feeEarnings;
  var unrealizedPnL = currentValue + totalWithdrawn - totalDeposited;

  var totalPerGrid = new Float64Array(this.N);
  for (var n in this.traderHoldings) {
    var thh = this.traderHoldings[n];
    for (var k in thh.lots) {
      var lot = thh.lots[k];
      for (var i = 0; i < this.N; i++) {
        totalPerGrid[i] += lot.q * Math.exp(
          -((this.centers[i] - lot.spec.center) * (this.centers[i] - lot.spec.center)) /
          (2 * lot.spec.width * lot.spec.width)
        );
      }
    }
  }
  var payoutPerOutcome = [];
  for (var bin = 0; bin < this.N; bin++) {
    var t = totalPerGrid[bin];
    var cs = (t > this.mmCash && t > 0) ? this.mmCash / t : 1;
    var lpResidual = this.mmCash - t * cs;
    var redemptionFees = t * cs * this.redemptionFeeBps / 10000;
    payoutPerOutcome.push(lpResidual + redemptionFees + feeEarnings);
  }

  return {
    shares: this.totalLpShares, totalShares: this.totalLpShares, poolFraction: 1,
    deposited: totalDeposited, withdrawn: totalWithdrawn, feeEarnings: feeEarnings,
    currentValue: currentValue, unrealizedPnL: unrealizedPnL,
    pnlPct: totalDeposited > 0 ? unrealizedPnL / totalDeposited * 100 : 0,
    payoutPerOutcome: payoutPerOutcome,
  };
};

// Peak-payout preview for a hypothetical trade tokensPerBin overlay. For
// BMM the "tokens per bin" is the projected bump curve; we max over the
// grid. solvencyAware caps by mmCash + net.
BmmMarket.prototype.previewPeakPayout = function (tokensPerBin, net, solvencyAware) {
  var N = this.N;
  var rf = 1 - this.redemptionFeeBps / 10000;
  var poolAfter = this.mmCash + (net || 0);

  // Cumulative across-trader payout per grid x (post-trade).
  var totalAfter = new Float64Array(N);
  for (var i = 0; i < N; i++) totalAfter[i] = tokensPerBin[i] || 0;
  if (solvencyAware) {
    for (var name in this.traderHoldings) {
      var th = this.traderHoldings[name];
      for (var k in th.lots) {
        var lot = th.lots[k];
        for (var j = 0; j < N; j++) {
          totalAfter[j] += lot.q * Math.exp(
            -((this.centers[j] - lot.spec.center) * (this.centers[j] - lot.spec.center)) /
            (2 * lot.spec.width * lot.spec.width)
          );
        }
      }
    }
  }

  var peakPayout = 0, peakBin = 0;
  for (var w = 0; w < N; w++) {
    var myClaim = tokensPerBin[w] || 0;
    var totalClaim = totalAfter[w];
    var cs = (solvencyAware && totalClaim > poolAfter && totalClaim > 0) ? poolAfter / totalClaim : 1;
    var pay = myClaim * cs * rf;
    if (pay > peakPayout) { peakPayout = pay; peakBin = w; }
  }
  return { peakPayout: peakPayout, peakBin: peakBin };
};

// ============================================================
// 7. Save / Load
// ============================================================
BmmMarket.prototype.getState = function () {
  return {
    engineKind: 'bmm',
    N: this.N, rangeMin: this.rangeMin, rangeMax: this.rangeMax,
    mmCash: this.mmCash,
    belief: this.belief.serialize(),
    book: JSON.parse(JSON.stringify(this.book)),
    totalLpShares: this.totalLpShares,
    lpProviders: JSON.parse(JSON.stringify(this.lpProviders)),
    accumulatedLpFees: this.accumulatedLpFees,
    traderHoldings: JSON.parse(JSON.stringify(this.traderHoldings)),
    resolved: this.resolved, winningBin: this.winningBin,
    lastResolveValue: this.lastResolveValue,
    lastResolvePayouts: this.lastResolvePayouts,
  };
};

BmmMarket.prototype.loadState = function (s) {
  this.mmCash = s.mmCash;
  // Reconstruct belief by serialized kind (gen_exact / mixture).
  if (s.belief && s.belief.kind === 'mixture') {
    this.belief = BmmMixtureBelief.fromDTO(s.belief);
    this.beliefKind = 'mixture';
  } else {
    this.belief = BmmGenExactBelief.fromDTO(s.belief);
    this.beliefKind = 'gen_exact';
  }
  this.book = JSON.parse(JSON.stringify(s.book || {}));
  this.totalLpShares = s.totalLpShares;
  this.lpProviders = JSON.parse(JSON.stringify(s.lpProviders));
  this.accumulatedLpFees = s.accumulatedLpFees;
  this.traderHoldings = JSON.parse(JSON.stringify(s.traderHoldings));
  this.resolved = s.resolved;
  this.winningBin = s.winningBin;
  this.lastResolveValue = s.lastResolveValue;
  this.lastResolvePayouts = s.lastResolvePayouts;
};
