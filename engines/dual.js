// ============================================================
// DekantPM Comparison — DualMarket orchestrator (SMK ↔ BMM)
// ============================================================
// Loaded after the smooth-kernel engines (l2.js, lmsr.js) and the BMM
// engine (bmm/*.js). Wraps:
//   this.smk  — the user-chosen smooth-kernel engine (L2 / LMSR / LS-LMSR)
//   this.bmm  — the BMM engine (Gen·exact belief, GAUSSIAN contracts)
// and applies every action to both with separate wallet snapshots.
//
// History (action timeline) is captured for the Stories report (see
// story.js). Each entry is a compact scalar-only record so the full run
// serialises to localStorage cheaply.
'use strict';

// ============================================================
// DUAL MARKET ORCHESTRATOR
// ============================================================
function DualMarket() {
  this.smk = null;       // smooth-kernel engine (L2 / LMSR / LS-LMSR)
  this.bmm = null;       // BmmMarket
  this.smkVariant = null;
  this.traders = {};     // { name: { smkWallet, bmmWallet, initialBalance } }
  this.initialized = false;
  this.history = [];
}

// --- Action-history capture ------------------------------------------------
// Trim an engine result to scalar fields (drop per-bin arrays).
DualMarket._RESULT_KEYS = [
  'tokensOut', 'totalTokens', 'totalSold', 'cost', 'fee', 'lpFee', 'net',
  'newProb', 'peakPayout', 'peakBin', 'maxProfit', 'collateralOut', 'grossOut',
  'tokensReturned', 'sharesReceived', 'totalShares', 'poolFraction', 'amount',
  'sharesBurned', 'feeShare', 'totalPayout', 'remainingShares',
  'winningBin', 'lpResidual', 'claimScale',
  // BMM-specific scalars worth keeping in the digest:
  'fair', 'execPrice',
];
DualMarket._trimResult = function (r) {
  if (!r || typeof r !== 'object') return null;
  var out = {};
  for (var i = 0; i < DualMarket._RESULT_KEYS.length; i++) {
    var k = DualMarket._RESULT_KEYS[i];
    if (typeof r[k] === 'number' && isFinite(r[k])) out[k] = r[k];
  }
  // Carry spread breakdown explicitly (it's a sub-object).
  if (r.spread && typeof r.spread === 'object') {
    out.spread = {
      base: r.spread.base, inventory: r.spread.inventory,
      adverseSelection: r.spread.adverseSelection, volatility: r.spread.volatility,
      total: r.spread.total, fair: r.spread.fair,
    };
  }
  return out;
};

// Compact, scalar-only state digest of ONE engine. Discriminates on
// `engine.engineKind` (BMM sets this; smooth-kernel engines don't, so
// we treat absence as 'smk').
DualMarket.prototype._digestEngine = function (eng) {
  var isBmm = eng.engineKind === 'bmm';
  var probs = eng.getProbabilities();
  var N = eng.N, peakBin = 0, peakProb = -1, mean = 0, entropy = 0;
  for (var i = 0; i < N; i++) {
    var p = probs[i];
    if (p > peakProb) { peakProb = p; peakBin = i; }
    mean += eng.centers[i] * p;
    if (p > 1e-12) entropy -= p * Math.log(p);
  }
  entropy = N > 1 ? entropy / Math.log(N) : 0;

  var d = {
    engineKind: isBmm ? 'bmm' : 'smk',
    pool: eng.getPool(),
    peakBin: peakBin, peakProb: peakProb, peakValue: eng.centers[peakBin],
    mean: mean, entropy: entropy,
    lpFees: eng.accumulatedLpFees, lpShares: eng.totalLpShares,
  };

  if (isBmm) {
    // BMM-specific digest fields (read by stats panel + stories).
    // Use .mean()/.stddev() so the digest is belief-kind-agnostic
    // (gen-exact carries .mu/.sigma directly; mixture has neither — it sums components).
    d.beliefKind = eng.beliefKind || 'gen_exact';
    d.beliefMu = eng.belief.mean();
    d.beliefSigma = eng.belief.stddev();
    d.expectedLiability = eng.getExpectedLiability();
    d.reserve = eng.getReserve();
    var totalQ = 0;
    for (var k in eng.book) totalQ += eng.book[k].mmShort;
    d.traderTokens = totalQ;
    d.contractCount = Object.keys(eng.book).length;
    if (d.beliefKind === 'mixture') d.componentCount = eng.belief.components.length;
  } else {
    // smooth-kernel digest fields.
    var sumTraderTokens = 0;
    for (var nm in eng.traderHoldings) {
      var h = eng.traderHoldings[nm].holdings;
      for (var j = 0; j < N; j++) sumTraderTokens += h[j];
    }
    d.traderTokens = sumTraderTokens;
    if (typeof eng.k === 'number') d.k = eng.k;
    if (typeof eng.b === 'number') d.b = eng.b;
    if (typeof eng.seed === 'number') d.seed = eng.seed;
    if (eng.mode) d.mode = eng.mode;
  }
  return d;
};

DualMarket.prototype._digest = function () {
  if (!this.initialized) return null;
  return { smk: this._digestEngine(this.smk), bmm: this._digestEngine(this.bmm) };
};

// Trim trader/LP portfolios to scalar fields for compact per-step history.
DualMarket._PF_KEYS = ['totalHoldings', 'expectedPayout', 'peakPayout', 'peakBin',
  'wallet', 'totalSpent', 'totalReceived', 'unrealizedPnL', 'pnlPct'];
DualMarket._LP_KEYS = ['shares', 'poolFraction', 'deposited', 'withdrawn',
  'feeEarnings', 'currentValue', 'unrealizedPnL', 'pnlPct'];
DualMarket._pick = function (obj, keys) {
  if (!obj) return null;
  var out = {};
  for (var i = 0; i < keys.length; i++) {
    if (typeof obj[keys[i]] === 'number' && isFinite(obj[keys[i]])) out[keys[i]] = obj[keys[i]];
  }
  return out;
};

DualMarket.prototype._actorSnapshot = function (name) {
  if (!name || !this.traders[name]) return null;
  var pf = this.getPortfolios(name);
  var snap = {
    trader: {
      smk: pf ? DualMarket._pick(pf.smk, DualMarket._PF_KEYS) : null,
      bmm: pf ? DualMarket._pick(pf.bmm, DualMarket._PF_KEYS) : null,
    },
    lp: null,
  };
  var hasLp = (this.smk.lpProviders[name] && this.smk.lpProviders[name].shares > 0) ||
    (this.bmm.lpProviders[name] && this.bmm.lpProviders[name].shares > 0);
  if (hasLp) {
    var lp = this.getLpPortfolios(name);
    snap.lp = {
      smk: lp ? DualMarket._pick(lp.smk, DualMarket._LP_KEYS) : null,
      bmm: lp ? DualMarket._pick(lp.bmm, DualMarket._LP_KEYS) : null,
    };
  }
  return snap;
};

DualMarket.prototype._record = function (type, actor, params, before, result) {
  var entry = {
    seq: this.history.length,
    type: type, actor: actor || null,
    params: params || {},
    before: before || null, after: this._digest(),
    result: result || null,
  };
  if (actor && this.traders[actor] && type !== 'join') {
    entry.actorState = this._actorSnapshot(actor);
  }
  this.history.push(entry);
};

// --- Init ------------------------------------------------------------------
// Signature: init(N, rangeMin, rangeMax, liquidity, fees, kernelWidth)
//   fees carries:
//     tradeFeeBps, lpFeeSharePct, redemptionFeeBps
//     smkVariant      — 'l2' | 'lmsr' | 'lslmsr' (default 'l2')
//     lsSensitivity   — only used when smkVariant === 'lslmsr'
//     bmmMu0, bmmSigma0, bmmLambdas, bmmCfgOverrides
DualMarket.prototype.init = function (N, rangeMin, rangeMax, liquidity, fees, kernelWidth) {
  var kw = (typeof kernelWidth === 'number') ? kernelWidth : DEFAULT_KERNEL_WIDTH;
  fees = fees || {};

  var smkVariant = fees.smkVariant === 'lmsr' ? 'lmsr'
    : fees.smkVariant === 'lslmsr' ? 'lslmsr'
    : 'l2';
  var lsSensitivity = (typeof fees.lsSensitivity === 'number' && fees.lsSensitivity > 0) ? fees.lsSensitivity : 0.3;
  var lsAlpha = lsSensitivity / (N * Math.log(N));

  // Common fees blob (passed unchanged to both engines).
  var commonFees = {
    tradeFeeBps: fees.tradeFeeBps || 0,
    lpFeeSharePct: fees.lpFeeSharePct || 0,
    redemptionFeeBps: fees.redemptionFeeBps || 0,
    kernelWidth: kw,
  };

  // Smooth-kernel construction.
  if (smkVariant === 'l2') {
    this.smk = new L2Market(N, rangeMin, rangeMax, liquidity, commonFees);
  } else {
    var fLmsr = {
      tradeFeeBps: commonFees.tradeFeeBps, lpFeeSharePct: commonFees.lpFeeSharePct,
      redemptionFeeBps: commonFees.redemptionFeeBps, kernelWidth: kw,
      lmsrMode: smkVariant === 'lslmsr' ? 'lslmsr' : 'lmsr',
      lsAlpha: lsAlpha,
    };
    this.smk = new LmsrMarket(N, rangeMin, rangeMax, liquidity, fLmsr);
  }
  this.smk.engineKind = 'smk';  // marker (smooth-kernel engines didn't carry one)
  this.smkVariant = smkVariant;

  // BMM construction.
  var bmmFees = {
    tradeFeeBps: commonFees.tradeFeeBps,
    lpFeeSharePct: commonFees.lpFeeSharePct,
    redemptionFeeBps: commonFees.redemptionFeeBps,
    bmmBeliefKind: fees.bmmBeliefKind === 'mixture' ? 'mixture' : 'gen_exact',
    bmmMu0: fees.bmmMu0,
    bmmSigma0: fees.bmmSigma0,
    bmmLambdas: fees.bmmLambdas,
    bmmComponents: fees.bmmComponents,
    bmmCfgOverrides: fees.bmmCfgOverrides,
    bmmMixtureOps: fees.bmmMixtureOps,
  };
  this.bmm = new BmmMarket(N, rangeMin, rangeMax, liquidity, bmmFees);

  this.traders = {};
  this.traders['Creator'] = { smkWallet: 0, bmmWallet: 0, initialBalance: liquidity };
  globalTraders = {};
  this.initialized = true;
  this.initConfig = {
    N: N, rangeMin: rangeMin, rangeMax: rangeMax, liquidity: liquidity,
    fees: {
      tradeFeeBps: commonFees.tradeFeeBps,
      lpFeeSharePct: commonFees.lpFeeSharePct,
      redemptionFeeBps: commonFees.redemptionFeeBps,
      smkVariant: smkVariant, lsSensitivity: lsSensitivity,
      bmmBeliefKind: bmmFees.bmmBeliefKind,
      bmmMu0: bmmFees.bmmMu0, bmmSigma0: bmmFees.bmmSigma0,
      bmmLambdas: bmmFees.bmmLambdas,
      bmmComponents: bmmFees.bmmComponents,
      bmmCfgOverrides: bmmFees.bmmCfgOverrides,
      bmmMixtureOps: bmmFees.bmmMixtureOps,
    },
    kernelWidth: kw,
  };

  this.history = [];
  this._record('create', 'Creator', {
    N: N, rangeMin: rangeMin, rangeMax: rangeMax, liquidity: liquidity,
    kernelWidth: kw, smkVariant: smkVariant, lsSensitivity: lsSensitivity,
    tradeFeeBps: commonFees.tradeFeeBps, lpFeeSharePct: commonFees.lpFeeSharePct,
    redemptionFeeBps: commonFees.redemptionFeeBps,
    bmmMu0: bmmFees.bmmMu0, bmmSigma0: bmmFees.bmmSigma0,
    bmmLambdas: bmmFees.bmmLambdas,
  }, null, null);

  return { smk: this.smk, bmm: this.bmm };
};

DualMarket.prototype.addTrader = function (name, balance) {
  if (!this.initialized) return { error: 'Market not initialized' };
  if (this.traders[name]) return { error: 'Trader already exists: ' + name };

  this.traders[name] = { smkWallet: balance, bmmWallet: balance, initialBalance: balance };
  this._record('join', name, { balance: balance }, this._digest(), { amount: balance });
  return { name: name, balance: balance };
};

DualMarket.prototype._setWallets = function (traderName, engine) {
  var t = this.traders[traderName];
  if (!t) return false;
  if (engine === 'smk') globalTraders[traderName] = { wallet: t.smkWallet };
  else globalTraders[traderName] = { wallet: t.bmmWallet };
  return true;
};

DualMarket.prototype._saveWallet = function (traderName, engine) {
  var t = this.traders[traderName];
  if (!t || !globalTraders[traderName]) return;
  if (engine === 'smk') t.smkWallet = globalTraders[traderName].wallet;
  else t.bmmWallet = globalTraders[traderName].wallet;
};

// Dual-engine dispatch — runs `method` on both engines with separate wallets.
// Any engine that returns `{skipped}` is treated as a no-op (e.g. BMM has no
// discreteBuy); the orchestrator keeps the other engine's result.
DualMarket.prototype._dualTrade = function (method, traderName, args) {
  if (!this.initialized) return { error: 'Market not initialized' };
  if (!this.traders[traderName]) return { error: 'Unknown trader: ' + traderName };

  // SMK leg.
  this._setWallets(traderName, 'smk');
  var smkResult = this.smk[method].apply(this.smk, [traderName].concat(args));
  if (smkResult && smkResult.error) {
    return { error: 'Smooth-kernel engine: ' + smkResult.error, smk: smkResult, bmm: null };
  }
  this._saveWallet(traderName, 'smk');

  // BMM leg.
  this._setWallets(traderName, 'bmm');
  var bmmResult = this.bmm[method].apply(this.bmm, [traderName].concat(args));
  if (bmmResult && bmmResult.error) {
    console.warn('Dual trade divergence: SMK succeeded but BMM failed:', bmmResult.error);
  }
  this._saveWallet(traderName, 'bmm');

  return { smk: smkResult, bmm: bmmResult };
};

// Atomic dual-engine dispatch — snapshots both engines + the wallet table
// before invoking either leg. If either leg returns `{error}`, both engines
// (and traders' wallets) are rolled back to the pre-call snapshot. This is
// the "all-or-nothing" path used by sell and sell-all, where the user must
// not be left with one market unwound and the other not. The caller still
// receives both sub-results so toast/UI can surface which side failed.
DualMarket.prototype._atomicDualTrade = function (method, traderName, args) {
  if (!this.initialized) return { error: 'Market not initialized' };
  if (!this.traders[traderName]) return { error: 'Unknown trader: ' + traderName };

  var snapSmk = this.smk.getState();
  var snapBmm = this.bmm.getState();
  var snapTraders = JSON.parse(JSON.stringify(this.traders));

  var self = this;
  function rollback() {
    self.smk.loadState(snapSmk);
    self.smk.engineKind = 'smk';
    self.bmm.loadState(snapBmm);
    self.traders = JSON.parse(JSON.stringify(snapTraders));
  }

  // SMK leg.
  this._setWallets(traderName, 'smk');
  var smkResult = this.smk[method].apply(this.smk, [traderName].concat(args));
  if (smkResult && smkResult.error) {
    rollback();
    return { error: 'Smooth-kernel engine: ' + smkResult.error, smk: smkResult, bmm: null, rolledBack: true };
  }
  this._saveWallet(traderName, 'smk');

  // BMM leg.
  this._setWallets(traderName, 'bmm');
  var bmmResult = this.bmm[method].apply(this.bmm, [traderName].concat(args));
  if (bmmResult && bmmResult.error) {
    rollback();
    return { error: 'BMM engine: ' + bmmResult.error, smk: null, bmm: bmmResult, rolledBack: true };
  }
  this._saveWallet(traderName, 'bmm');

  return { smk: smkResult, bmm: bmmResult };
};

DualMarket.prototype._tradeAndRecord = function (method, traderName, args, type, params) {
  var before = this._digest();
  var r = this._dualTrade(method, traderName, args);
  if (!r.error && r.smk && !r.smk.error) {
    this._record(type, traderName, params, before, {
      smk: DualMarket._trimResult(r.smk),
      bmm: DualMarket._trimResult(r.bmm),
    });
  }
  return r;
};

DualMarket.prototype.discreteBuy = function (traderName, binIdx, amount) {
  return this._tradeAndRecord('discreteBuy', traderName, [binIdx, amount],
    'discreteBuy', { binIdx: binIdx, amount: amount });
};
DualMarket.prototype.discreteSell = function (traderName, binIdx, amount) {
  return this._tradeAndRecord('discreteSell', traderName, [binIdx, amount],
    'discreteSell', { binIdx: binIdx, amount: amount });
};
DualMarket.prototype.distributionBuy = function (traderName, mu, sigma, amount) {
  return this._tradeAndRecord('distributionBuy', traderName, [mu, sigma, amount],
    'distributionBuy', { mu: mu, sigma: sigma, amount: amount });
};
// Sell is atomic — if either engine errors, both are rolled back so the
// markets cannot drift out of sync (e.g. SMK sells a slice but BMM bid
// collapses, leaving the trader holding only on one side).
DualMarket.prototype.distributionSell = function (traderName, mu, sigma, amount) {
  var before = this._digest();
  var r = this._atomicDualTrade('distributionSell', traderName, [mu, sigma, amount]);
  if (!r.error && r.smk && !r.smk.error) {
    this._record('distributionSell', traderName, { mu: mu, sigma: sigma, amount: amount }, before, {
      smk: DualMarket._trimResult(r.smk),
      bmm: DualMarket._trimResult(r.bmm),
    });
  }
  return r;
};

DualMarket.prototype.sellAll = function (traderName) {
  if (!this.initialized) return { error: 'Market not initialized' };
  if (!this.traders[traderName]) return { error: 'Unknown trader: ' + traderName };

  var before = this._digest();
  var r = this._atomicDualTrade('sellAll', traderName, []);
  if (!r.error && r.smk && !r.smk.error) {
    this._record('sellAll', traderName, {}, before,
      { smk: DualMarket._trimResult(r.smk), bmm: DualMarket._trimResult(r.bmm) });
  }
  return r;
};

// Enumerate the active trader's open positions. The canonical positions live
// on the BMM book (Gaussian lots keyed by (μ,σ)); the SMK side mirrors them
// because every distribution-buy is dispatched to both engines. Returns []
// when the trader has no open BMM lots.
DualMarket.prototype.getTraderLots = function (traderName) {
  if (!this.initialized || !this.bmm) return [];
  if (typeof this.bmm.getTraderLots !== 'function') return [];
  return this.bmm.getTraderLots(traderName);
};

DualMarket.prototype.resolve = function (value) {
  if (!this.initialized) return { error: 'Market not initialized' };

  var before = this._digest();
  for (var name in this.traders) this._setWallets(name, 'smk');
  var smkResult = this.smk.resolve(value);

  for (var name2 in this.traders) this._setWallets(name2, 'bmm');
  var bmmResult = this.bmm.resolve(value);

  if (this.history.length && this.history[this.history.length - 1].type === 'resolve') {
    this.history.pop();
  }
  this._record('resolve', null, { value: value }, before,
    { smk: DualMarket._trimResult(smkResult), bmm: DualMarket._trimResult(bmmResult) });
  return { smk: smkResult, bmm: bmmResult };
};

DualMarket.prototype.getPortfolios = function (traderName, solvencyAware) {
  if (!this.initialized || !this.traders[traderName]) return null;
  this._setWallets(traderName, 'smk');
  var smkPortfolio = this.smk.getTraderPortfolio(traderName, solvencyAware);
  this._setWallets(traderName, 'bmm');
  var bmmPortfolio = this.bmm.getTraderPortfolio(traderName, solvencyAware);
  return { smk: smkPortfolio, bmm: bmmPortfolio };
};

DualMarket.prototype.getTraderBalance = function (traderName) {
  var t = this.traders[traderName];
  if (!t) return null;
  return { smk: t.smkWallet, bmm: t.bmmWallet };
};

DualMarket.prototype.verifySync = function () {
  if (!this.initialized) return { synced: false, error: 'Not initialized' };
  var cp = this.smk.getProbabilities();
  var ip = this.bmm.getProbabilities();
  var maxProbDiff = 0;
  for (var j = 0; j < this.smk.N; j++) {
    var diff = Math.abs(cp[j] - ip[j]);
    if (diff > maxProbDiff) maxProbDiff = diff;
  }
  return {
    smkPool: this.smk.getPool(),
    bmmPool: this.bmm.getPool(),
    maxProbDiff: maxProbDiff,
  };
};

DualMarket.prototype.addLiquidity = function (lpName, amount) {
  if (!this.initialized) return { error: 'Market not initialized' };
  if (!this.traders[lpName]) return { error: 'Unknown user: ' + lpName };

  var before = this._digest();
  this._setWallets(lpName, 'smk');
  var smkResult = this.smk.addLiquidity(lpName, amount);
  if (smkResult.error) return { error: smkResult.error, smk: smkResult, bmm: null };
  this._saveWallet(lpName, 'smk');

  this._setWallets(lpName, 'bmm');
  var bmmResult = this.bmm.addLiquidity(lpName, amount);
  this._saveWallet(lpName, 'bmm');

  this._record('addLiquidity', lpName, { amount: amount }, before,
    { smk: DualMarket._trimResult(smkResult), bmm: DualMarket._trimResult(bmmResult) });
  return { smk: smkResult, bmm: bmmResult };
};

DualMarket.prototype.removeLiquidity = function (lpName, amount) {
  if (!this.initialized) return { error: 'Market not initialized' };
  if (!this.traders[lpName]) return { error: 'Unknown user: ' + lpName };

  var before = this._digest();
  this._setWallets(lpName, 'smk');
  var smkResult = this.smk.removeLiquidity(lpName, amount);
  if (smkResult.error) return { error: smkResult.error, smk: smkResult, bmm: null };
  this._saveWallet(lpName, 'smk');

  this._setWallets(lpName, 'bmm');
  var bmmResult = this.bmm.removeLiquidity(lpName, amount);
  this._saveWallet(lpName, 'bmm');

  this._record('removeLiquidity', lpName, { amount: amount }, before,
    { smk: DualMarket._trimResult(smkResult), bmm: DualMarket._trimResult(bmmResult) });
  return { smk: smkResult, bmm: bmmResult };
};

// --- Serialization (Save/Load) ---
DualMarket.prototype.serialize = function () {
  return JSON.stringify({
    version: 2,                       // schema version (v1 = legacy lmsr/l2)
    initConfig: this.initConfig,
    traders: this.traders,
    history: this.history,
    smkVariant: this.smkVariant,
    smk: this.smk.getState(),
    bmm: this.bmm.getState(),
  });
};

DualMarket.loadFromSave = function (json) {
  var d = typeof json === 'string' ? JSON.parse(json) : json;
  var c = d.initConfig;
  var dm = new DualMarket();
  dm.init(c.N, c.rangeMin, c.rangeMax, c.liquidity, c.fees, c.kernelWidth);
  dm.smk.loadState(d.smk);
  dm.bmm.loadState(d.bmm);
  // Re-tag (loadState replaces the engine state but not the marker prototype field).
  dm.smk.engineKind = 'smk';
  dm.traders = d.traders;
  dm.history = Array.isArray(d.history) ? d.history : [];
  return dm;
};

DualMarket.prototype.getLpPortfolios = function (lpName) {
  if (!this.initialized) return null;
  if (lpName === '__ALL__') {
    return { smk: this.smk.getAllLpPortfolio(), bmm: this.bmm.getAllLpPortfolio() };
  }
  return { smk: this.smk.getLpPortfolio(lpName), bmm: this.bmm.getLpPortfolio(lpName) };
};
